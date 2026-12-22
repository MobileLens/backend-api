import { Hono, type Context } from "hono";
import { db } from "../db/index.js";
import {
  user, session, roleChangeLog, photo, camera, smartphone, review, userBan, promotionOffer, visitLog,
} from "../db/schema.js";
import { eq, and, or, isNull, gt, gte, asc, desc, sql, type SQL } from "drizzle-orm";
import { requireRole, hasRole } from "../middleware/requireAuth.js";
import { mediaUrl, deleteStoredObject, locateFile, setVisibility, parseStorageUrl, variantUrl } from "../lib/storage.js";
import { notify, notifyGrouped } from "../lib/notifications.js";
import { limitUser } from "../lib/rateLimit.js";
import { getActiveBan } from "../lib/bans.js";
import { fail } from "../lib/errors.js";
import { tidyNumber } from "../lib/numbers.js";
import { deleteUserAccount } from "../services/userDeletion.js";
import { currentPhoneId } from "../services/phoneRedirects.js";
import { parsePage, parseReason, REASON_ERROR, wantsPage } from "../lib/requests.js";
import type { HonoVariables, Role } from "../types/honoTypes.js";
import { randomUUID } from "node:crypto";

const adminRouter = new Hono<{ Variables: HonoVariables }>();

adminRouter.use("/*", requireRole("moderator"));

const VALID_ROLES: readonly Role[] = ["user", "reviewer", "moderator", "admin"];

function isPositiveNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

function isPositiveInt(v: unknown): v is number {
  return isPositiveNumber(v) && Number.isInteger(v);
}

const invalidPage = (c: Context<any, any, any>) =>
  fail(c, 400, "INVALID_PAGE", "page must be >= 1 and limit between 1 and 100");

const USER_QUERY_MAX = 100;

/** Nazwa, e-mail albo nazwa użytkownika zawiera `q`, bez względu na wielkość liter. */
function userMatches(q: string): SQL | undefined {
  // LIKE w SQLite nie rozróżnia wielkości tylko liter A-Z, więc "łukasz" szukamy też jako "Łukasz" i "ŁUKASZ"
  const capitalised = q.toLowerCase().replace(/(^|\s)\S/gu, (m) => m.toUpperCase());
  const patterns = [...new Set([q, q.toLowerCase(), q.toUpperCase(), capitalised])]
    .map((v) => `%${v.replace(/[\\%_]/g, "\\$&")}%`);
  return or(...[user.name, user.email, user.username].flatMap((col) =>
    patterns.map((p) => sql`${col} LIKE ${p} ESCAPE '\\'`)));
}

// Bez parametrów wszyscy użytkownicy jako tablica; z ?page=, ?limit= albo ?q= strona {data, page, limit, total}, najnowsi najpierw.
adminRouter.get("/users", async (c) => {
  const query = db.select({
    id:        user.id,
    name:      user.name,
    email:     user.email,
    username:  user.username,
    role:      user.role,
    createdAt: user.createdAt,
    isDeleted: user.isDeletedUser,
  }).from(user);
  if (!wantsPage(c, ["page", "limit", "q"])) return c.json(await query);

  const p = parsePage(c);
  if (!p) return invalidPage(c);
  const q = (c.req.query("q") ?? "").trim();
  if (q.length > USER_QUERY_MAX) {
    return fail(c, 400, "INVALID_FIELD", `q must be at most ${USER_QUERY_MAX} characters`, { field: "q" });
  }
  const where = q ? userMatches(q) : undefined;
  const data = await query.where(where).orderBy(desc(user.createdAt), desc(user.id)).limit(p.limit).offset(p.offset);
  return c.json({ data, page: p.page, limit: p.limit, total: await count(user, where) });
});

/**
 * Zmiana roli.
 *  - awans zwykłego użytkownika na reviewera (admin ALBO moderator) działa jak na BPMN 2.3:
 *    użytkownik dostaje powiadomienie z propozycją i sam ją akceptuje lub odrzuca
 *    (POST /api/account/promotion/:id/accept|reject); odpowiedź 202,
 *  - pozostałe zmiany (moderator, administrator, degradacja) - tylko administrator, od razu.
 */
adminRouter.patch("/users/:id/role", limitUser("writes"), async (c) => {
  const actingUser = c.get("user");

  const targetId = c.req.param("id") as string;
  const body = await c.req.json<{ role: Role }>().catch(() => null);

  if (!body || !VALID_ROLES.includes(body.role)) {
    return fail(c, 400, "INVALID_ROLE", `role must be one of: ${VALID_ROLES.join(", ")}`);
  }

  const targetRows = await db.select({ role: user.role, deleted: user.isDeletedUser })
    .from(user).where(eq(user.id, targetId));
  if (!targetRows[0]) return fail(c, 404, "USER_NOT_FOUND", "User not found");

  const previousRole = targetRows[0].role;

  const isReviewerPromotion = body.role === "reviewer" && previousRole === "user";
  if (isReviewerPromotion) {
    // "Is eligible for promotion?" - nie: konto usunięte lub zablokowane
    if (targetRows[0].deleted || (await getActiveBan(targetId))) {
      return fail(c, 409, "NOT_ELIGIBLE", "This user is not eligible for promotion");
    }
    const offer = { id: randomUUID(), userId: targetId, offeredBy: actingUser.id, createdAt: new Date() };
    // sprawdzenie i zapis razem, żeby dwa żądania naraz nie dały dwóch propozycji
    const added = db.transaction((tx) => {
      const pending = tx.select({ id: promotionOffer.id }).from(promotionOffer)
        .where(and(eq(promotionOffer.userId, targetId), eq(promotionOffer.status, "pending"))).all()[0];
      if (!pending) tx.insert(promotionOffer).values(offer).run();
      return !pending;
    });
    if (!added) return fail(c, 409, "PROMOTION_PENDING", "A promotion offer is already waiting for this user");
    await notify(targetId, "promotion_offer", { offerId: offer.id, offeredBy: actingUser.id });
    return c.json({ ok: true, status: "pending", offerId: offer.id }, 202);
  }

  if (!hasRole(actingUser.role, "admin")) {
    return fail(c, 403, "FORBIDDEN_ROLE_CHANGE", "Moderators can only promote a user to reviewer");
  }

  if (previousRole === body.role) {
    return c.json({ ok: true, previousRole, newRole: body.role });
  }

  db.transaction((tx) => {
    tx.update(user).set({ role: body.role }).where(eq(user.id, targetId)).run();
    tx.insert(roleChangeLog).values({
      id:           randomUUID(),
      targetId:     targetId,
      previousRole: previousRole,
      newRole:      body.role,
      changedAt:    new Date(),
      changedBy:    actingUser.id,
    }).run();
    // zmiana roli unieważnia otwartą propozycję awansu
    tx.update(promotionOffer).set({ status: "cancelled", respondedAt: new Date() })
      .where(and(eq(promotionOffer.userId, targetId), eq(promotionOffer.status, "pending"))).run();
  });
  await notify(targetId, "role_changed", { previousRole, newRole: body.role });

  return c.json({ ok: true, previousRole, newRole: body.role });
});

// Propozycje awansu (BPMN 2.3): lista i wycofanie przez osobę, która je złożyła, albo administratora.
adminRouter.get("/promotions", async (c) => {
  const rows = await db.select({
    id: promotionOffer.id, userId: promotionOffer.userId, userName: user.name,
    offeredBy: promotionOffer.offeredBy, status: promotionOffer.status,
    createdAt: promotionOffer.createdAt, respondedAt: promotionOffer.respondedAt,
  }).from(promotionOffer).innerJoin(user, eq(promotionOffer.userId, user.id))
    .orderBy(desc(promotionOffer.createdAt)).limit(100);
  return c.json(rows);
});

adminRouter.delete("/promotions/:id", limitUser("writes"), async (c) => {
  const actingUser = c.get("user");
  const id = c.req.param("id") as string;
  const offer = (await db.select().from(promotionOffer).where(eq(promotionOffer.id, id)))[0];
  if (!offer) return fail(c, 404, "OFFER_NOT_FOUND", "Promotion offer not found");
  if (offer.offeredBy !== actingUser.id && !hasRole(actingUser.role, "admin")) {
    return fail(c, 403, "FORBIDDEN", "Forbidden");
  }
  // warunkowo: użytkownik mógł w tej samej chwili odpowiedzieć
  const cancelled = db.update(promotionOffer).set({ status: "cancelled", respondedAt: new Date() })
    .where(and(eq(promotionOffer.id, id), eq(promotionOffer.status, "pending"))).run().changes;
  if (!cancelled) return fail(c, 409, "OFFER_ALREADY_ANSWERED", "This offer has already been answered");
  return c.json({ ok: true });
});

// ── Blokady użytkowników (tylko administrator) ───────────────────────────────

adminRouter.post("/users/:id/ban", requireRole("admin"), limitUser("writes"), async (c) => {
  const actingUser = c.get("user");
  const targetId = c.req.param("id") as string;

  const body = await c.req.json<{ reason?: unknown; expiresAt?: unknown }>().catch(() => null);
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if (!reason || reason.length > 500) {
    return fail(c, 400, "INVALID_FIELD", "reason is required (max 500 characters)", { field: "reason" });
  }
  let expiresAt: Date | null = null;
  if (body?.expiresAt !== undefined && body.expiresAt !== null) {
    const raw = body.expiresAt;
    expiresAt = new Date(typeof raw === "string" || typeof raw === "number" ? raw : NaN);
    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
      return fail(c, 400, "INVALID_FIELD", "expiresAt must be a future date", { field: "expiresAt" });
    }
  }

  const target = (await db.select({ role: user.role, deleted: user.isDeletedUser })
    .from(user).where(eq(user.id, targetId)))[0];
  if (!target) return fail(c, 404, "USER_NOT_FOUND", "User not found");
  if (targetId === actingUser.id || target.role === "admin" || target.deleted) {
    return fail(c, 403, "CANNOT_BAN", "This user cannot be banned");
  }
  if (await getActiveBan(targetId)) return fail(c, 409, "ALREADY_BANNED", "This user is already banned");

  const ban = { id: randomUUID(), userId: targetId, bannedBy: actingUser.id, reason, createdAt: new Date(), expiresAt };
  db.transaction((tx) => {
    tx.insert(userBan).values(ban).run();
    tx.delete(session).where(eq(session.userId, targetId)).run(); // natychmiastowe wylogowanie
    tx.update(promotionOffer).set({ status: "cancelled", respondedAt: new Date() })
      .where(and(eq(promotionOffer.userId, targetId), eq(promotionOffer.status, "pending"))).run();
  });
  return c.json(ban, 201);
});

adminRouter.delete("/users/:id/ban", requireRole("admin"), limitUser("writes"), async (c) => {
  const actingUser = c.get("user");
  const targetId = c.req.param("id") as string;
  const ban = await getActiveBan(targetId);
  if (!ban) return fail(c, 404, "BAN_NOT_FOUND", "This user has no active ban");
  await db.update(userBan).set({ revokedAt: new Date(), revokedBy: actingUser.id }).where(eq(userBan.id, ban.id));
  return c.json({ ok: true });
});

// "Recent bans" z panelu administratora.
adminRouter.get("/bans", requireRole("admin"), async (c) => {
  const limit = Math.min(100, Math.max(1, parseInt(c.req.query("limit") ?? "20", 10) || 20));
  return c.json(await recentBans(limit));
});

async function recentBans(limit: number) {
  const rows = await db.select({
    id: userBan.id, userId: userBan.userId, userName: user.name, reason: userBan.reason,
    bannedBy: userBan.bannedBy, createdAt: userBan.createdAt, expiresAt: userBan.expiresAt,
    revokedAt: userBan.revokedAt,
  }).from(userBan).innerJoin(user, eq(userBan.userId, user.id))
    .orderBy(desc(userBan.createdAt)).limit(limit);
  const now = Date.now();
  return rows.map((r) => ({
    ...r,
    active: !r.revokedAt && (!r.expiresAt || r.expiresAt.getTime() > now),
  }));
}

// ── Panel zarządzania: treści + statystyki (rys. 2.37) ───────────────────────

async function count(table: any, where?: any): Promise<number> {
  const q = db.select({ n: sql<number>`count(*)` }).from(table);
  const r = await (where ? q.where(where) : q);
  return r[0]?.n ?? 0;
}

async function computeStats() {
  const now = Date.now();
  const day = new Date(now - 24 * 3600 * 1000);
  const week = new Date(now - 7 * 24 * 3600 * 1000);
  const month = new Date(now - 30 * 24 * 3600 * 1000);

  const activeUsers = (await db.select({ n: sql<number>`count(distinct ${session.userId})` })
    .from(session).where(gte(session.updatedAt, month)))[0]?.n ?? 0;

  return {
    visitsLast24h:          await count(visitLog, gte(visitLog.visitedAt, day)),
    visitsLastWeek:         await count(visitLog, gte(visitLog.visitedAt, week)),
    activeUsers,                                                   // użytkownicy z sesją w ostatnich 30 dniach
    registrationsLast30Days: await count(user, and(gte(user.createdAt, month), eq(user.isDeletedUser, false))),
    activeBans:             await count(userBan, and(isNull(userBan.revokedAt), or(isNull(userBan.expiresAt), gt(userBan.expiresAt, new Date())))),
    totalBans:              await count(userBan),
    publishedReviews:       await count(review, eq(review.status, "published")),
    pendingReviews:         await count(review, eq(review.status, "pending")),
    databaseSubmissions:    await count(camera),
    pendingSubmissions:     await count(camera, eq(camera.status, "pending")),
    phonesInDatabase:       await count(smartphone),
  };
}

adminRouter.get("/stats", async (c) => c.json(await computeStats()));

/**
 * Wszystko, czego potrzebuje ekran "Content management" + "Engagement statistics":
 * 5 najnowszych recenzji do weryfikacji, ostatnie blokady i ukryte recenzje (tylko administrator) oraz statystyki.
 */
adminRouter.get("/dashboard", async (c) => {
  const actingUser = c.get("user");
  const isAdmin = hasRole(actingUser.role, "admin");

  const brief = async (status: "pending" | "hidden") =>
    (await db.select({ id: review.id, title: review.title, authorId: review.authorId, authorName: user.name, updatedAt: review.updatedAt })
      .from(review).innerJoin(user, eq(review.authorId, user.id))
      .where(eq(review.status, status)).orderBy(desc(review.updatedAt)).limit(5));

  return c.json({
    reviewSubmissions: await brief("pending"),
    recentBans:        isAdmin ? await recentBans(5) : null,
    hiddenReviews:     isAdmin ? await brief("hidden") : null,
    stats:             await computeStats(),
  });
});

// Usunięcie konta przez administratora: anonimizacja profilu + usunięcie recenzji użytkownika.
adminRouter.delete("/users/:id", requireRole("admin"), limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  const deleted = await deleteUserAccount(id, "admin");
  if (!deleted) return fail(c, 404, "USER_NOT_FOUND", "User not found");
  return c.json({ ok: true });
});

// Zdjęcia czekające na weryfikację, najstarsze najpierw. ?page= / ?limit= stronicują zdjęcia i dodają page, limit, total.
// `videos` jest zawsze puste (filmów nie można już wysyłać), ale panel WWW czyta to pole.
adminRouter.get("/media/pending", async (c) => {
  const pending = eq(photo.status, "pending");
  const query = db.select().from(photo).where(pending).orderBy(asc(photo.uploadDate), asc(photo.id));
  const present = (rows: (typeof photo.$inferSelect)[]) => ({
    // niezweryfikowane pliki są prywatne: moderator dostaje podpisane, godzinne linki
    photos: rows.map((p) => ({
      ...p, url: mediaUrl(p.storageUrl, false), thumbUrl: variantUrl(p.storageUrl, "w480", false),
    })),
    videos: [],
  });
  if (!wantsPage(c)) return c.json(present(await query));

  const p = parsePage(c);
  if (!p) return invalidPage(c);
  const rows = await query.limit(p.limit).offset(p.offset);
  return c.json({ ...present(rows), page: p.page, limit: p.limit, total: await count(photo, pending) });
});

type PhotoStatus = (typeof photo.$inferSelect)["status"];

/** Zapisuje decyzję tylko wtedy, gdy zdjęcie nadal ma status `from`. false = inny moderator był szybszy. */
function setPhotoStatus(id: string, from: PhotoStatus, to: PhotoStatus, reviewReason: string | null): boolean {
  return db.update(photo).set({ status: to, reviewReason })
    .where(and(eq(photo.id, id), eq(photo.status, from))).run().changes > 0;
}

/** Odpowiedź, gdy zdjęcie zmieniło się (albo zniknęło z aparatem) po odczycie. */
function photoConflict(c: Context<{ Variables: HonoVariables }>, id: string) {
  const status = db.select({ status: photo.status }).from(photo).where(eq(photo.id, id)).all()[0]?.status;
  if (!status) return fail(c, 404, "NOT_FOUND", "Not found");
  if (status === "deleted") return fail(c, 409, "MEDIA_ALREADY_DELETED", "This photo has already been deleted");
  return fail(c, 409, "ALREADY_REVIEWED", "This photo has already been reviewed", { status });
}

/** Zweryfikowany plik staje się publiczny (przenosimy z katalogu prywatnego). */
async function publishPhoto(url: string): Promise<void> {
  const parsed = parseStorageUrl(url);
  if (!parsed) return;
  try {
    await setVisibility(parsed.bucket, parsed.key, "public");
  } catch (err) {
    // drugi moderator mógł przenieść ten sam plik w tej samej chwili
    if ((await locateFile(parsed.bucket, parsed.key))?.visibility !== "public") throw err;
    console.error("[media] photo already public, moving it failed:", err);
  }
}

/**
 * Decyzja o zdjęciu, z opcjonalnym powodem (`reason`). "deleted" oznacza trwałe usunięcie pliku z dysku
 * (wiersz zostaje w bazie ze statusem "deleted").
 *
 * Dwóch moderatorów naraz = jedna decyzja i jedno powiadomienie. Kolejność chroni plik:
 *  - usuwanie: najpierw status, potem plik, więc nikt już nie zatwierdzi kasowanego zdjęcia,
 *  - publikacja: najpierw plik, potem status; gdy w tym czasie zdjęcie usunięto, przeniesiony plik kasujemy.
 */
adminRouter.patch("/media/photos/:id", limitUser("writes"), async (c) => {
  const actingUser = c.get("user");
  const id = c.req.param("id") as string;
  const body = await c.req.json<{ status: "verified" | "deleted"; reason?: unknown }>().catch(() => null);
  if (!body || !["verified", "deleted"].includes(body.status)) {
    return fail(c, 400, "INVALID_STATUS", "status must be verified or deleted");
  }
  const { status } = body;
  const reason = parseReason(body.reason);
  if (reason === undefined) return fail(c, 400, "INVALID_FIELD", REASON_ERROR, { field: "reason" });

  const current = (await db.select({
    status: photo.status, storageUrl: photo.storageUrl, uploaderId: photo.uploaderId, reviewReason: photo.reviewReason,
    smartphoneId: camera.smartphoneId,
  }).from(photo).innerJoin(camera, eq(photo.cameraId, camera.id)).where(eq(photo.id, id)))[0];
  if (!current || current.status === "deleted") return photoConflict(c, id);

  let changed: boolean;
  if (status === "deleted") {
    changed = setPhotoStatus(id, current.status, "deleted", reason);
    if (!changed) return photoConflict(c, id);
    try {
      await deleteStoredObject(current.storageUrl);
    } catch (err) {
      console.error("[media] failed to delete photo from storage:", err);
      setPhotoStatus(id, "deleted", current.status, current.reviewReason); // można spróbować ponownie
      return fail(c, 502, "STORAGE_ERROR", "Could not delete the file from storage");
    }
  } else {
    let error: unknown = null;
    try { await publishPhoto(current.storageUrl); } catch (err) { error = err; }

    const now = db.select({ status: photo.status }).from(photo).where(eq(photo.id, id)).all()[0]?.status;
    if (!now || now === "deleted") {
      await deleteStoredObject(current.storageUrl).catch((err) => console.error("[media] failed to delete photo from storage:", err));
      return photoConflict(c, id);
    }
    if (error) {
      console.error("[media] failed to publish photo:", error);
      return fail(c, 502, "STORAGE_ERROR", "Could not publish the file");
    }
    // już zweryfikowane: nic się nie zmienia, więc bez nowego powodu i powiadomienia
    changed = setPhotoStatus(id, "pending", "verified", reason);
  }

  if (changed && current.uploaderId !== actingUser.id) {
    notifyGrouped(current.uploaderId, "photo_reviewed", {
      smartphoneId: currentPhoneId(current.smartphoneId), status, ...(reason !== null && { reason }),
    }, ["smartphoneId", "status", "reason"]); // inny powód = osobne powiadomienie, żeby żaden nie zginął
  }
  return c.json({ ok: true });
});

// Edycja metadanych zdjęcia przez moderatora (ogniskowa, przysłona, ISO, migawka, zoom cyfrowy, użyty aparat).
adminRouter.patch("/media/photos/:id/metadata", limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  const body = await c.req.json<{
    cameraId?: string;
    exifFocalLength?: number | null;
    exifAperture?: number | null;
    exifIso?: number | null;
    exifShutterSpeed?: number | null;
    exifDigitalZoom?: number | null;
    widthPx?: number;
    heightPx?: number;
  }>().catch(() => null);
  if (!body || typeof body !== "object") return fail(c, 400, "INVALID_BODY", "Request body must be valid JSON");

  const current = (await db.select({ id: photo.id }).from(photo).where(eq(photo.id, id)))[0];
  if (!current) return fail(c, 404, "NOT_FOUND", "Not found");

  const updates: Partial<typeof photo.$inferInsert> = {};

  for (const key of ["exifFocalLength", "exifAperture", "exifIso", "exifShutterSpeed"] as const) {
    if (!(key in body)) continue;
    const v = body[key];
    if (v !== null && v !== undefined && !isPositiveNumber(v)) {
      return fail(c, 400, "INVALID_FIELD", `${key} must be a positive number or null`);
    }
    updates[key] = v === null || v === undefined ? null : tidyNumber(v);
  }
  // zoom cyfrowy: 1-100 albo null (nieznany); jak inne pola tego endpointu - błędna wartość to 400
  if ("exifDigitalZoom" in body) {
    const z = body.exifDigitalZoom;
    if (z !== null && z !== undefined && !(typeof z === "number" && Number.isFinite(z) && z >= 1 && z <= 100)) {
      return fail(c, 400, "INVALID_FIELD", "exifDigitalZoom must be a number between 1 and 100 or null", { field: "exifDigitalZoom" });
    }
    updates.exifDigitalZoom = z === null || z === undefined ? null : tidyNumber(z);
  }
  for (const key of ["widthPx", "heightPx"] as const) {
    if (body[key] === undefined) continue;
    if (!isPositiveInt(body[key])) return fail(c, 400, "INVALID_FIELD", `${key} must be a positive integer`);
    updates[key] = body[key];
  }
  if (body.cameraId !== undefined) {
    if (typeof body.cameraId !== "string") return fail(c, 400, "INVALID_FIELD", "cameraId must be a string", { field: "cameraId" });
    const cam = (await db.select({ id: camera.id }).from(camera).where(eq(camera.id, body.cameraId)))[0];
    if (!cam) return fail(c, 404, "CAMERA_NOT_FOUND", "Camera not found");
    updates.cameraId = body.cameraId;
  }

  if (Object.keys(updates).length === 0) {
    return fail(c, 400, "NOTHING_TO_UPDATE", "Provide at least one field to update");
  }

  await db.update(photo).set(updates).where(eq(photo.id, id));
  return c.json({ ok: true });
});

adminRouter.get("/role-log", requireRole("admin"), async (c) => {
  const rows = await db.select().from(roleChangeLog);
  return c.json(rows);
});

export { adminRouter };
