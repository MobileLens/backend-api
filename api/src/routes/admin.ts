import { Hono, type Context } from "hono";
import { atomically } from "../db/atomically.js";
import { count, inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import {
  user, session, roleChangeLog, photo, camera, smartphone, review, userBan, promotionOffer, visitLog,
} from "../db/schema.js";
import { eq, and, or, gte, asc, desc, sql, type SQL } from "drizzle-orm";
import { requireRole, hasRole } from "../middleware/requireAuth.js";
import { mediaUrl, deleteStoredObject, fileExists, variantUrl } from "../lib/storage.js";
import { notify, notifyGrouped } from "../lib/notifications.js";
import { limitUser } from "../lib/rateLimit.js";
import { activeBan, getActiveBan } from "../lib/bans.js";
import { fail } from "../lib/errors.js";
import { tidyNumber } from "../lib/numbers.js";
import { deleteUserAccount } from "../services/userDeletion.js";
import { currentPhoneId } from "../services/phoneRedirects.js";
import { logStaffAction } from "../services/staffActions.js";
import { invalidPage, parsePage, parseReason, REASON_ERROR, wantsPage } from "../lib/requests.js";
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

const USER_QUERY_MAX = 100;

/** The name, e-mail or username contains `q`, ignoring letter case. */
function userMatches(q: string): SQL | undefined {
  // SQLite's lower() changes only the letters A-Z, so for "łukasz" we also search for "Łukasz" and "ŁUKASZ"
  const capitalised = q.toLowerCase().replace(/(^|\s)\S/gu, (m) => m.toUpperCase());
  const variants = [...new Set([q, q.toLowerCase(), q.toUpperCase(), capitalised])];
  return or(...[user.name, user.email, user.username].flatMap((col) =>
    variants.map((v) => sql`instr(lower(${col}), lower(${v})) > 0`)));
}

/** The people behind these ids, for lists that only store ids. */
async function usersById(ids: (string | null)[]) {
  const known = [...new Set(ids.filter((id): id is string => id !== null))];
  const rows = await db.select({ id: user.id, name: user.name, username: user.username }).from(user).where(inList(user.id, known));
  const byId = new Map(rows.map((r) => [r.id, r]));
  return (id: string | null) => (id === null ? null : byId.get(id) ?? null);
}

// Without parameters all users as an array; with any of ?page=, ?limit=, ?q=, ?role=, ?deleted=0 (without deleted
// accounts) a page {data, page, limit, total}, newest first.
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
  if (!wantsPage(c, ["page", "limit", "q", "role", "deleted"])) return c.json(await query);

  const p = parsePage(c);
  if (!p) return invalidPage(c);
  const q = (c.req.query("q") ?? "").trim();
  if (q.length > USER_QUERY_MAX) {
    return fail(c, 400, "INVALID_FIELD", `q must be at most ${USER_QUERY_MAX} characters`, { field: "q" });
  }
  const role = c.req.query("role") as Role | undefined;
  if (role !== undefined && !VALID_ROLES.includes(role)) {
    return fail(c, 400, "INVALID_FILTER", `role must be one of: ${VALID_ROLES.join(", ")}`, { field: "role" });
  }
  const deleted = c.req.query("deleted");
  if (deleted !== undefined && deleted !== "0") {
    return fail(c, 400, "INVALID_FILTER", "deleted can only be 0", { field: "deleted" });
  }
  const where = and(
    q ? userMatches(q) : undefined,
    role && eq(user.role, role),
    deleted === "0" ? eq(user.isDeletedUser, false) : undefined,
  );
  const data = await query.where(where).orderBy(desc(user.createdAt), desc(user.id)).limit(p.limit).offset(p.offset);
  return c.json({ data, page: p.page, limit: p.limit, total: await count(user, where) });
});

/**
 * Role change.
 *  - promoting an ordinary user to reviewer (admin OR moderator) works as in BPMN 2.3:
 *    the user gets a notification with the offer and accepts or declines it themselves
 *    (POST /api/account/promotion/:id/accept|reject); answer 202,
 *  - other changes (moderator, administrator, demotion): administrator only, at once.
 */
adminRouter.patch("/users/:id/role", limitUser("writes"), async (c) => {
  const actingUser = c.get("user");

  const targetId = c.req.param("id") as string;
  const body = await c.req.json<{ role: Role }>().catch(() => null);

  if (!body || !VALID_ROLES.includes(body.role)) {
    return fail(c, 400, "INVALID_ROLE", `role must be one of: ${VALID_ROLES.join(", ")}`);
  }

  // Read and write together: two requests at once don't create two offers, and the change log has the true previous role.
  const offer = { id: randomUUID(), userId: targetId, offeredBy: actingUser.id, createdAt: new Date() };
  const result = await atomically(["accounts"], async (w): Promise<Response | { previousRole: Role; offered: boolean }> => {
    const target = (await db.select({ role: user.role, deleted: user.isDeletedUser }).from(user).where(eq(user.id, targetId)))[0];
    if (!target) return fail(c, 404, "USER_NOT_FOUND", "User not found");
    const previousRole = target.role;
    const pendingOffer = and(eq(promotionOffer.userId, targetId), eq(promotionOffer.status, "pending"));

    if (body.role === "reviewer" && previousRole === "user") {
      // "Is eligible for promotion?" - no: the account is deleted or banned
      if (target.deleted || (await getActiveBan(targetId))) {
        return fail(c, 409, "NOT_ELIGIBLE", "This user is not eligible for promotion");
      }
      if ((await db.select({ id: promotionOffer.id }).from(promotionOffer).where(pendingOffer))[0]) {
        return fail(c, 409, "PROMOTION_PENDING", "A promotion offer is already waiting for this user");
      }
      w.add(db.insert(promotionOffer).values(offer));
      return { previousRole, offered: true };
    }

    if (!hasRole(actingUser.role, "admin")) {
      return fail(c, 403, "FORBIDDEN_ROLE_CHANGE", "Moderators can only promote a user to reviewer");
    }
    if (previousRole !== body.role) {
      w.add(
        db.update(user).set({ role: body.role }).where(eq(user.id, targetId)),
        db.insert(roleChangeLog).values({
          id: randomUUID(), targetId, previousRole, newRole: body.role, changedAt: new Date(), changedBy: actingUser.id,
        }),
        // a role change invalidates an open promotion offer
        db.update(promotionOffer).set({ status: "cancelled", respondedAt: new Date() }).where(pendingOffer),
      );
    }
    return { previousRole, offered: false };
  });
  if (result instanceof Response) return result;

  if (result.offered) {
    await notify(targetId, "promotion_offer", { offerId: offer.id, offeredBy: actingUser.id });
    return c.json({ ok: true, status: "pending", offerId: offer.id }, 202);
  }
  const { previousRole } = result;
  if (previousRole !== body.role) {
    await logStaffAction(actingUser.id, "role_changed", "user", targetId);
    await notify(targetId, "role_changed", { previousRole, newRole: body.role });
  }
  return c.json({ ok: true, previousRole, newRole: body.role });
});

// Promotion offers (BPMN 2.3): list, and withdrawal by the person who made them or an administrator.
adminRouter.get("/promotions", async (c) => {
  const rows = await db.select({
    id: promotionOffer.id, userId: promotionOffer.userId, userName: user.name,
    offeredBy: promotionOffer.offeredBy, status: promotionOffer.status,
    createdAt: promotionOffer.createdAt, respondedAt: promotionOffer.respondedAt,
  }).from(promotionOffer).innerJoin(user, eq(promotionOffer.userId, user.id))
    .orderBy(desc(promotionOffer.createdAt)).limit(100);
  const person = await usersById(rows.map((r) => r.offeredBy));
  return c.json(rows.map((r) => ({ ...r, offeredByUser: person(r.offeredBy) })));
});

adminRouter.delete("/promotions/:id", limitUser("writes"), async (c) => {
  const actingUser = c.get("user");
  const id = c.req.param("id") as string;
  const offer = (await db.select().from(promotionOffer).where(eq(promotionOffer.id, id)))[0];
  if (!offer) return fail(c, 404, "OFFER_NOT_FOUND", "Promotion offer not found");
  if (offer.offeredBy !== actingUser.id && !hasRole(actingUser.role, "admin")) {
    return fail(c, 403, "FORBIDDEN", "Forbidden");
  }
  // conditional: the user may have answered at the same moment
  const cancelled = await db.update(promotionOffer).set({ status: "cancelled", respondedAt: new Date() })
    .where(and(eq(promotionOffer.id, id), eq(promotionOffer.status, "pending"))).returning({ id: promotionOffer.id });
  if (cancelled.length === 0) return fail(c, 409, "OFFER_ALREADY_ANSWERED", "This offer has already been answered");
  return c.json({ ok: true });
});

// ── User bans (administrator only) ───────────────────────────────────────────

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

  const ban = { id: randomUUID(), userId: targetId, bannedBy: actingUser.id, reason, createdAt: new Date(), expiresAt };
  const denied = await atomically(["accounts"], async (w) => {
    const target = (await db.select({ role: user.role, deleted: user.isDeletedUser }).from(user).where(eq(user.id, targetId)))[0];
    if (!target) return fail(c, 404, "USER_NOT_FOUND", "User not found");
    if (targetId === actingUser.id || target.role === "admin" || target.deleted) {
      return fail(c, 403, "CANNOT_BAN", "This user cannot be banned");
    }
    if (await getActiveBan(targetId)) return fail(c, 409, "ALREADY_BANNED", "This user is already banned");
    w.add(
      db.insert(userBan).values(ban),
      db.delete(session).where(eq(session.userId, targetId)), // immediate sign-out
      db.update(promotionOffer).set({ status: "cancelled", respondedAt: new Date() })
        .where(and(eq(promotionOffer.userId, targetId), eq(promotionOffer.status, "pending"))),
    );
    return null;
  });
  if (denied) return denied;
  await logStaffAction(actingUser.id, "user_banned", "user", targetId);
  return c.json(ban, 201);
});

adminRouter.delete("/users/:id/ban", requireRole("admin"), limitUser("writes"), async (c) => {
  const actingUser = c.get("user");
  const targetId = c.req.param("id") as string;
  const ban = await getActiveBan(targetId);
  if (!ban) return fail(c, 404, "BAN_NOT_FOUND", "This user has no active ban");
  await db.update(userBan).set({ revokedAt: new Date(), revokedBy: actingUser.id }).where(eq(userBan.id, ban.id));
  await logStaffAction(actingUser.id, "user_unbanned", "user", targetId);
  return c.json({ ok: true });
});

// "Recent bans" in the administrator's panel.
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
  const person = await usersById(rows.map((r) => r.bannedBy));
  const now = Date.now();
  return rows.map((r) => ({
    ...r,
    bannedByUser: person(r.bannedBy),
    active: !r.revokedAt && (!r.expiresAt || r.expiresAt.getTime() > now),
  }));
}

// ── Management panel: content + statistics (fig. 2.37) ───────────────────────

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
    activeUsers,                                                   // users with a session in the last 30 days
    registrationsLast30Days: await count(user, and(gte(user.createdAt, month), eq(user.isDeletedUser, false))),
    activeBans:             await count(userBan, activeBan()),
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
 * Everything the "Content management" + "Engagement statistics" screen needs:
 * the 5 newest reviews to verify, recent bans and hidden reviews (administrator only), and statistics.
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

// An administrator deletes an account: the profile is anonymised and the user's reviews are deleted.
adminRouter.delete("/users/:id", requireRole("admin"), limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  // a deleted account keeps its row, so deleting it again succeeds without being a new decision
  const before = (await db.select({ gone: user.isDeletedUser }).from(user).where(eq(user.id, id)))[0];
  const deleted = await deleteUserAccount(id, "admin");
  if (!deleted) return fail(c, 404, "USER_NOT_FOUND", "User not found");
  if (before?.gone === false) await logStaffAction(c.get("user").id, "account_deleted", "user", id);
  return c.json({ ok: true });
});

// Photos waiting for verification, oldest first. ?page= / ?limit= paginate the photos and add page, limit, total.
adminRouter.get("/media/pending", async (c) => {
  const pending = eq(photo.status, "pending");
  const query = db.select().from(photo).where(pending).orderBy(asc(photo.uploadDate), asc(photo.id));
  const present = (rows: (typeof photo.$inferSelect)[]) => ({
    // unverified files are private: the moderator gets signed links valid for 1-2 hours
    photos: rows.map((p) => ({
      ...p, url: mediaUrl(p.storageUrl, false), thumbUrl: variantUrl(p.storageUrl, "w480", false),
    })),
  });
  if (!wantsPage(c)) return c.json(present(await query));

  const p = parsePage(c);
  if (!p) return invalidPage(c);
  const rows = await query.limit(p.limit).offset(p.offset);
  return c.json({ ...present(rows), page: p.page, limit: p.limit, total: await count(photo, pending) });
});

type PhotoStatus = (typeof photo.$inferSelect)["status"];

/** Saves the decision only when the photo still has the status `from`. false = another moderator was faster. */
async function setPhotoStatus(id: string, from: PhotoStatus, to: PhotoStatus, reviewReason: string | null): Promise<boolean> {
  return (await db.update(photo).set({ status: to, reviewReason })
    .where(and(eq(photo.id, id), eq(photo.status, from))).returning({ id: photo.id })).length > 0;
}

/** The answer when the photo changed (or disappeared with its camera) after it was read. */
async function photoConflict(c: Context<{ Variables: HonoVariables }>, id: string) {
  const status = (await db.select({ status: photo.status }).from(photo).where(eq(photo.id, id)))[0]?.status;
  if (!status) return fail(c, 404, "NOT_FOUND", "Not found");
  if (status === "deleted") return fail(c, 409, "MEDIA_ALREADY_DELETED", "This photo has already been deleted");
  return fail(c, 409, "ALREADY_REVIEWED", "This photo has already been reviewed", { status });
}

/**
 * Decision about a photo, with an optional reason (`reason`). "deleted" means the file is permanently removed
 * (the row stays in the database with the status "deleted").
 *
 * Two moderators at once = one decision and one notification. The status alone decides whether the file is public
 * (routes/media.ts). When deleting, the status changes first and the file goes after, so nobody can approve a photo being deleted.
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
    changed = await setPhotoStatus(id, current.status, "deleted", reason);
    if (!changed) return photoConflict(c, id);
    try {
      await deleteStoredObject(current.storageUrl);
    } catch (err) {
      console.error("[media] failed to delete photo from storage:", err);
      await setPhotoStatus(id, "deleted", current.status, current.reviewReason); // can be tried again
      return fail(c, 502, "STORAGE_ERROR", "Could not delete the file from storage");
    }
  } else {
    if (current.status === "pending" && !(await fileExists(current.storageUrl))) {
      return fail(c, 502, "STORAGE_ERROR", "The file is missing from storage");
    }
    // already verified: nothing changes, so no new reason and no notification
    changed = await setPhotoStatus(id, "pending", "verified", reason);
    if (!changed && (await db.select({ status: photo.status }).from(photo).where(eq(photo.id, id)))[0]?.status !== "verified") {
      return photoConflict(c, id); // deleted in the meantime
    }
  }

  if (changed) await logStaffAction(actingUser.id, `photo_${status}`, "photo", id);
  if (changed && current.uploaderId !== actingUser.id) {
    await notifyGrouped(current.uploaderId, "photo_reviewed", {
      smartphoneId: await currentPhoneId(current.smartphoneId), status, ...(reason !== null && { reason }),
    }, ["smartphoneId", "status", "reason"]); // a different reason = a separate notification, so that none is lost
  }
  return c.json({ ok: true });
});

// A moderator edits a photo's metadata (focal length, aperture, ISO, shutter, digital zoom, camera used).
adminRouter.patch("/media/photos/:id/metadata", limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  const body = await c.req.json<{
    cameraId?: string;
    exifFocalLength?: number | null;
    exifFocalLength35mm?: number | null;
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

  for (const key of ["exifFocalLength", "exifFocalLength35mm", "exifAperture", "exifIso", "exifShutterSpeed"] as const) {
    if (!(key in body)) continue;
    const v = body[key];
    if (v !== null && v !== undefined && !isPositiveNumber(v)) {
      return fail(c, 400, "INVALID_FIELD", `${key} must be a positive number or null`, { field: key });
    }
    updates[key] = v === null || v === undefined ? null : tidyNumber(v);
  }
  // digital zoom: 1-100 or null (unknown); as with this endpoint's other fields, an invalid value is a 400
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
  const person = await usersById(rows.flatMap((r) => [r.targetId, r.changedBy]));
  return c.json(rows.map((r) => ({ ...r, targetUser: person(r.targetId), changedByUser: person(r.changedBy) })));
});

export { adminRouter };
