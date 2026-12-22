import { Hono, type Context } from "hono";
import { etag } from "hono/etag";
import { db } from "../db/index.js";
import { review, reviewMedia, reviewComment, reviewLike, smartphone, user } from "../db/schema.js";
import { eq, and, ne, desc, asc, inArray, sql, type SQL } from "drizzle-orm";
import { requireAuth, requireRole, hasRole, optionalUser } from "../middleware/requireAuth.js";
import {
  storageUrl, objectExists, mediaUrl, deleteStoredObject, setVisibility, parseStorageUrl, BUCKETS, variantUrl, storedObjectExistsSync,
  VARIANTS,
} from "../lib/storage.js";
import { phoneSummaries } from "../services/phones.js";
import {
  parseReviewPhones, missingPhones, setReviewPhones, phonesOfReviews, reviewMentionsPhone, MAX_REVIEW_PHONES,
} from "../services/reviewPhones.js";
import { fail } from "../lib/errors.js";
import { notify, notifyGrouped } from "../lib/notifications.js";
import { limitUser } from "../lib/rateLimit.js";
import { clampPage } from "../lib/requests.js";
import { limitDaily } from "../services/dailyUsage.js";
import { hasBlocked, notBlockedBy } from "../services/blocks.js";
import { currentPhoneId } from "../services/phoneRedirects.js";
import type { HonoVariables } from "../types/honoTypes.js";
import { randomUUID } from "node:crypto";

const reviewsRouter = new Hono<{ Variables: HonoVariables }>();

const REVIEW_STATUSES = ["draft", "pending", "published", "hidden"] as const;
type ReviewStatus = (typeof REVIEW_STATUSES)[number];
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const COMMENT_MAX = 2000;
const TITLE_MAX = 256;
const CONTENT_MAX = 200_000;
const REASON_MAX = 500;

/**
 * Media recenzji są publiczne tylko, gdy recenzja jest opublikowana; w pozostałych stanach leżą w katalogu prywatnym.
 * Status jest czytany z bazy przed każdym plikiem i po ostatnim: gdy ktoś zmieni go w trakcie przenoszenia,
 * zaczynamy od nowa, więc na dysku zawsze wygrywa stan z bazy.
 */
async function syncMediaVisibility(reviewId: string) {
  const isPublished = () => {
    const row = db.select({ status: review.status }).from(review).where(eq(review.id, reviewId)).all()[0];
    return row && row.status === "published";
  };
  for (;;) {
    const published = isPublished();
    const media = db.select({ storageUrl: reviewMedia.storageUrl }).from(reviewMedia).where(eq(reviewMedia.reviewId, reviewId)).all();
    for (const m of media) {
      if (isPublished() !== published) break;
      const p = parseStorageUrl(m.storageUrl);
      if (!p) continue;
      try {
        await setVisibility(p.bucket, p.key, published ? "public" : "private");
      } catch (err) {
        console.error("[review-media] visibility change failed:", err);
      }
      // recenzja albo to medium usunięte w trakcie: przeniesiony plik mógł ominąć tamto kasowanie
      if (!db.select({ id: reviewMedia.id }).from(reviewMedia).where(eq(reviewMedia.storageUrl, m.storageUrl)).limit(1).all()[0]) {
        await deleteStoredObject(m.storageUrl).catch((err) => console.error("[review-media] cleanup failed:", err));
      }
    }
    if (isPublished() === published) return;
  }
}

type ReviewRow = typeof review.$inferSelect;
type Viewer = { id: string; role?: string } | null;

/** Tekst recenzji bez znaczników Markdown, skrócony do ok. 200 znaków (podgląd na liście). */
export function markdownExcerpt(md: string, max = 200): string {
  const text = md
    .slice(0, max * 10)                            // dalszy tekst i tak się nie zmieści
    .replace(/```[\s\S]*?```/g, " ")              // bloki kodu
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")        // obrazy
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")      // linki -> sam tekst
    .replace(/<[^>]+>/g, " ")                      // HTML
    .replace(/`([^`]*)`/g, "$1")                   // kod w linii
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "") // nagłówki, cytaty, listy
    .replace(/(\*\*|__|\*|_|~~)/g, "")              // pogrubienia, kursywa, przekreślenia
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** withBlocked: liczba komentarzy obejmuje też autorów zablokowanych przez oglądającego (kolejki moderacji, własne recenzje). */
type DecorateOpts = { summary?: boolean; withBlocked?: boolean };

/**
 * Dokłada autora, telefon (nazwa, marka, zdjęcie), liczniki lajków/komentarzy, flagę likedByMe
 * i media (z właściwymi linkami i miniaturami). Tryb `summary`: zamiast pełnej treści i mediów
 * zwraca excerpt, coverUrl i mediaCount (lista recenzji nie potrzebuje całego tekstu).
 * Powód decyzji moderatora (statusReason) dostają tylko autor i moderatorzy.
 */
async function decorate(rows: ReviewRow[], viewer: Viewer, opts: DecorateOpts = {}) {
  if (rows.length === 0) return [];
  const viewerId = viewer?.id ?? null;
  const isMod = hasRole(viewer?.role, "moderator");
  const ids = rows.map((r) => r.id);

  const authors = new Map(
    (await db.select({ id: user.id, name: user.name }).from(user)
      .where(inArray(user.id, [...new Set(rows.map((r) => r.authorId))]))).map((u) => [u.id, u.name]),
  );
  const likes = new Map(
    (await db.select({ id: reviewLike.reviewId, n: sql<number>`count(*)` }).from(reviewLike)
      .where(inArray(reviewLike.reviewId, ids)).groupBy(reviewLike.reviewId)).map((r) => [r.id, r.n]),
  );
  const comments = new Map(
    (await db.select({ id: reviewComment.reviewId, n: sql<number>`count(*)` }).from(reviewComment)
      .where(and(inArray(reviewComment.reviewId, ids), opts.withBlocked ? undefined : notBlockedBy(viewerId, reviewComment.authorId)))
      .groupBy(reviewComment.reviewId)).map((r) => [r.id, r.n]),
  );
  const liked = new Set(
    viewerId
      ? (await db.select({ id: reviewLike.reviewId }).from(reviewLike)
          .where(and(eq(reviewLike.userId, viewerId), inArray(reviewLike.reviewId, ids)))).map((r) => r.id)
      : [],
  );
  const media = await db.select().from(reviewMedia).where(inArray(reviewMedia.reviewId, ids));
  const phoneLists = phonesOfReviews(ids);
  const listOf = (r: ReviewRow) => {
    const l = phoneLists.get(r.id) ?? [];
    return l[0] === r.smartphoneId ? l : [r.smartphoneId, ...l.filter((x) => x !== r.smartphoneId)];
  };
  const phones = await phoneSummaries(rows.flatMap(listOf));

  return rows.map((r) => {
    const isPublic = r.status === "published";
    const items = media.filter((m) => m.reviewId === r.id)
      .sort((a, b) => a.displayOrder - b.displayOrder)
      .map((m) => ({
        ...m,
        url: mediaUrl(m.storageUrl, isPublic),
        thumbUrl: m.type === "photo" ? variantUrl(m.storageUrl, "w480", isPublic) : null,
        mediumUrl: m.type === "photo" ? variantUrl(m.storageUrl, "w1280", isPublic) : null,
      }));
    const smartphoneIds = listOf(r);
    const { statusReason, ...row } = r;
    const base = {
      ...row,
      ...(isMod || r.authorId === viewerId ? { statusReason } : {}),
      authorName:   authors.get(r.authorId) ?? null,
      likeCount:    likes.get(r.id) ?? 0,
      commentCount: comments.get(r.id) ?? 0,
      likedByMe:    liked.has(r.id),
      phone:        phones.get(r.smartphoneId) ?? null,
      // recenzja porównawcza: wszystkie telefony, główny pierwszy (dla zwykłej recenzji jeden)
      smartphoneIds,
      phones:       smartphoneIds.map((pid) => phones.get(pid)).filter((x) => x !== undefined),
      isComparison: smartphoneIds.length > 1,
    };
    if (!opts.summary) return { ...base, media: items };
    const { contentMarkdown, ...rest } = base;
    const cover = items.find((m) => m.type === "photo");
    return {
      ...rest,
      excerpt:    markdownExcerpt(contentMarkdown),
      coverUrl:   cover ? (cover.thumbUrl ?? cover.url) : null,
      mediaCount: items.length,
    };
  });
}

type Ctx = Context<{ Variables: HonoVariables }>;

/**
 * Wspólna obsługa list recenzji:
 *   summary=1        - bez pełnej treści i mediów (excerpt, coverUrl, mediaCount)
 *   page / limit     - stronicowanie (limit domyślnie 20, maks. 50); gdy podany którykolwiek,
 *                      odpowiedź ma postać { data, page, limit, total }, inaczej zwykła tablica
 */
async function reviewList(c: Ctx, where: SQL, order: SQL[], viewer: Viewer, opts: { withBlocked?: boolean } = {}) {
  const summary = c.req.query("summary") === "1" || c.req.query("summary") === "true";
  const paged = c.req.query("page") !== undefined || c.req.query("limit") !== undefined;
  const { page, limit, offset } = clampPage(c, 20, 50);

  let q = db.select().from(review).where(where).orderBy(...order).$dynamic();
  if (paged) q = q.limit(limit).offset(offset);
  const rows = await q;
  const data = await decorate(rows, viewer, { ...opts, summary });
  if (!paged) return c.json(data);
  const total = (await db.select({ n: sql<number>`count(*)` }).from(review).where(where))[0]?.n ?? 0;
  return c.json({ data, page, limit, total });
}

// Dane zależne od oglądającego (likedByMe, prywatne recenzje, zablokowani autorzy): tylko prywatny cache z potwierdzeniem.
// ETag pozwala odpowiedzieć 304, gdy nic się nie zmieniło (liczony z treści, więc obejmuje też lajki).
reviewsRouter.use("*", async (c, next) => {
  await next();
  if (c.req.method === "GET") {
    c.header("Cache-Control", "private, no-cache");
    c.header("Vary", "Authorization", { append: true });
  }
});
reviewsRouter.get("*", etag({ weak: true }));

function canSeeUnpublished(u: Viewer, row: ReviewRow): boolean {
  if (!u) return false;
  if (u.id === row.authorId || hasRole(u.role, "admin")) return true;
  // moderatorzy widzą recenzje czekające na weryfikację; ukryte tylko administrator i autor
  return hasRole(u.role, "moderator") && row.status === "pending";
}

// Dashboard moderatora: recenzje czekające na weryfikację.
reviewsRouter.get("/pending", requireRole("moderator"), async (c) =>
  reviewList(c, eq(review.status, "pending"), [asc(review.updatedAt), asc(review.id)], c.get("user"), { withBlocked: true }));

// Panel administratora: ukryte recenzje ("Hidden reviews").
reviewsRouter.get("/hidden", requireRole("admin"), async (c) =>
  reviewList(c, eq(review.status, "hidden"), [desc(review.updatedAt), desc(review.id)], c.get("user"), { withBlocked: true }));

// Własne recenzje autora (wszystkie statusy), np. do ekranu edycji.
reviewsRouter.get("/mine", requireAuth, async (c) => {
  const u = c.get("user");
  return reviewList(c, eq(review.authorId, u.id), [desc(review.updatedAt), desc(review.id)], u, { withBlocked: true });
});

reviewsRouter.get("/", async (c) => {
  const smartphoneId = c.req.query("smartphone_id");
  if (!smartphoneId) return fail(c, 400, "SMARTPHONE_ID_REQUIRED", "smartphone_id is required");

  // Także recenzje porównawcze, w których ten telefon jest jednym z porównywanych.
  // ?comparison=only - tylko porównawcze, ?comparison=exclude - bez porównawczych.
  const cmp = c.req.query("comparison");
  // Telefon scalony z innym: recenzje są już przy telefonie docelowym.
  const conds: SQL[] = [reviewMentionsPhone(currentPhoneId(smartphoneId)), eq(review.status, "published")];
  const multi = sql`(SELECT count(*) FROM review_smartphone rs WHERE rs.review_id = ${review.id}) > 1`;
  if (cmp === "only") conds.push(multi);
  else if (cmp === "exclude") conds.push(sql`NOT ${multi}`);

  const viewer = await optionalUser(c);
  return reviewList(c, and(...conds, notBlockedBy(viewer?.id ?? null, review.authorId))!,
    [desc(review.updatedAt), desc(review.id)], viewer);
});

// Komentarz usuwa autor komentarza albo moderator.
reviewsRouter.delete("/comments/:commentId", requireAuth, limitUser("writes"), async (c) => {
  const u = c.get("user");
  const commentId = c.req.param("commentId") as string;
  const row = (await db.select().from(reviewComment).where(eq(reviewComment.id, commentId)))[0];
  if (!row) return fail(c, 404, "COMMENT_NOT_FOUND", "Comment not found");
  if (row.authorId !== u.id && !hasRole(u.role, "moderator")) return fail(c, 403, "FORBIDDEN", "Forbidden");
  await db.delete(reviewComment).where(eq(reviewComment.id, commentId));
  return c.json({ ok: true });
});

reviewsRouter.get("/:id", async (c) => {
  const id = c.req.param("id") as string;
  const row = (await db.select().from(review).where(eq(review.id, id)))[0];
  if (!row) return fail(c, 404, "NOT_FOUND", "Not found");

  const viewer = await optionalUser(c);
  if (row.status !== "published" && !canSeeUnpublished(viewer, row)) {
    return fail(c, 404, "NOT_FOUND", "Not found");
  }

  const item = (await decorate([row], viewer))[0]!;
  // ?include=comments&comment_limit=20 - pierwsza strona komentarzy w tej samej odpowiedzi
  if (c.req.query("include") === "comments" && row.status === "published") {
    const lim = parseInt(c.req.query("comment_limit") ?? "20", 10);
    const limit = Number.isFinite(lim) ? Math.min(100, Math.max(1, lim)) : 20;
    return c.json({ ...item, comments: await commentPage(id, 1, limit, viewer?.id ?? null) });
  }
  return c.json(item);
});

// ── Komentarze ───────────────────────────────────────────────────────────────

reviewsRouter.get("/:id/comments", async (c) => {
  const id = c.req.param("id") as string;
  const row = (await db.select({ status: review.status }).from(review).where(eq(review.id, id)))[0];
  if (!row || row.status !== "published") return fail(c, 404, "REVIEW_NOT_FOUND", "Review not found");

  const { page, limit } = clampPage(c, 50, 100);

  const viewer = await optionalUser(c);
  return c.json(await commentPage(id, page, limit, viewer?.id ?? null));
});

/** Strona komentarzy recenzji (od najstarszych) z łączną liczbą, bez autorów zablokowanych przez oglądającego. */
async function commentPage(reviewId: string, page: number, limit: number, viewerId: string | null) {
  const where = and(eq(reviewComment.reviewId, reviewId), notBlockedBy(viewerId, reviewComment.authorId));
  const rows = await db
    .select({
      id: reviewComment.id, reviewId: reviewComment.reviewId, authorId: reviewComment.authorId,
      authorName: user.name, content: reviewComment.content, createdAt: reviewComment.createdAt,
    })
    .from(reviewComment)
    .innerJoin(user, eq(reviewComment.authorId, user.id))
    .where(where)
    .orderBy(asc(reviewComment.createdAt), asc(reviewComment.id))
    .limit(limit).offset((page - 1) * limit);
  const total = (await db.select({ n: sql<number>`count(*)` }).from(reviewComment)
    .where(where))[0]?.n ?? 0;
  return { data: rows, page, limit, total };
}

reviewsRouter.post("/:id/comments", requireAuth, limitUser("comments"), limitDaily("comment"), async (c) => {
  const u = c.get("user");
  const id = c.req.param("id") as string;

  const body = await c.req.json<{ content?: unknown }>().catch(() => null);
  const content = typeof body?.content === "string" ? body.content.trim() : "";

  // Odczyt i zapis razem, dopiero po odebraniu treści: w tym czasie recenzja mogła zniknąć, a komentujący usunąć konto.
  const comment = { id: randomUUID(), reviewId: id, authorId: u.id, content, createdAt: new Date() };
  const row = db.transaction((tx) => {
    const found = tx.select({ status: review.status, authorId: review.authorId, authorDeleted: user.isDeletedUser })
      .from(review).innerJoin(user, eq(review.authorId, user.id)).where(eq(review.id, id)).all()[0];
    if (!found) return fail(c, 404, "REVIEW_NOT_FOUND", "Review not found");
    if (found.status !== "published") return fail(c, 409, "REVIEW_NOT_PUBLISHED", "Review is not published");
    if (!content || content.length > COMMENT_MAX) {
      return fail(c, 400, "INVALID_FIELD", `content must have 1-${COMMENT_MAX} characters`, { field: "content" });
    }
    if (tx.select({ gone: user.isDeletedUser }).from(user).where(eq(user.id, u.id)).all()[0]?.gone !== false) {
      return fail(c, 401, "UNAUTHORIZED", "Unauthorized");
    }
    tx.insert(reviewComment).values(comment).run();
    return found;
  }, { behavior: "immediate" });
  if (row instanceof Response) return row;
  if (row.authorId !== u.id && !row.authorDeleted && !hasBlocked(row.authorId, u.id)) {
    // authorId pozwala usunąć nazwę z powiadomień, gdy komentujący usunie konto (services/userDeletion.ts)
    notifyGrouped(row.authorId, "review_comment",
      { reviewId: id, commentId: comment.id, authorId: u.id, authorName: u.name }, ["reviewId"]);
  }
  return c.json({ ...comment, authorName: u.name }, 201);
});

// ── Polubienia ───────────────────────────────────────────────────────────────

async function likeCount(reviewId: string): Promise<number> {
  const r = await db.select({ n: sql<number>`count(*)` }).from(reviewLike).where(eq(reviewLike.reviewId, reviewId));
  return r[0]?.n ?? 0;
}

reviewsRouter.post("/:id/like", requireAuth, limitUser("writes"), async (c) => {
  const u = c.get("user");
  const id = c.req.param("id") as string;
  const row = (await db.select({ status: review.status }).from(review).where(eq(review.id, id)))[0];
  if (!row) return fail(c, 404, "REVIEW_NOT_FOUND", "Review not found");
  if (row.status !== "published") return fail(c, 409, "REVIEW_NOT_PUBLISHED", "Review is not published");

  await db.insert(reviewLike).values({ userId: u.id, reviewId: id, createdAt: new Date() }).onConflictDoNothing();
  return c.json({ liked: true, likeCount: await likeCount(id) });
});

reviewsRouter.delete("/:id/like", requireAuth, limitUser("writes"), async (c) => {
  const u = c.get("user");
  const id = c.req.param("id") as string;
  await db.delete(reviewLike).where(and(eq(reviewLike.userId, u.id), eq(reviewLike.reviewId, id)));
  return c.json({ liked: false, likeCount: await likeCount(id) });
});

// ── Tworzenie / edycja / usuwanie ────────────────────────────────────────────

const MAX_REVIEW_MEDIA = 30;
const OBJECT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
// Film wysłany, zanim przestaliśmy je przyjmować, i nigdy niepodpięty - nie może wejść do recenzji jako zdjęcie.
const VIDEO_KEY_RE = /\.(mp4|mov|webm)$/i;
// Miniatura należy do swojego oryginału i nie może być osobnym medium.
const VARIANT_KEY_RE = new RegExp(`\\.(${VARIANTS.join("|")})\\.webp$`, "i");
/** Ten sam plik w obu zapisach adresu (dawne wiersze mają minio://). */
const bothUrls = (url: string) => [url, url.replace(/^storage:/, "minio:")];

type MediaPlanItem = { id: string; type: "photo" | "video"; storageUrl: string; displayOrder: number; isNew: boolean };
type MediaPlan = { ok: true; items: MediaPlanItem[] } | { ok: false; status: 400 | 409; code: string; message: string };

/**
 * Docelowa lista mediów recenzji z `mediaItems`. Każdy element to:
 *  - istniejące medium tej recenzji: { id } albo { objectKey } pliku już podpiętego,
 *  - nowy plik z /api/upload/review-media/upload: { objectKey, type? } - zawsze zdjęcie.
 * `displayOrder` jest opcjonalne (domyślnie kolejność w tablicy); wynik jest numerowany od 0.
 * Plik nie może należeć do innej recenzji i musi istnieć na dysku.
 */
async function planMedia(raw: unknown, reviewId: string | null): Promise<MediaPlan> {
  const bad = (message: string): MediaPlan => ({ ok: false, status: 400, code: "INVALID_MEDIA", message });
  if (!Array.isArray(raw)) return bad("mediaItems must be an array");
  if (raw.length > MAX_REVIEW_MEDIA) return bad(`mediaItems can have at most ${MAX_REVIEW_MEDIA} items`);

  const current = reviewId
    ? await db.select().from(reviewMedia).where(eq(reviewMedia.reviewId, reviewId))
    : [];
  const byId = new Map(current.map((m) => [m.id, m]));
  const byUrl = new Map(current.map((m) => [m.storageUrl.replace(/^minio:/, "storage:"), m]));

  const planned: (MediaPlanItem & { sortKey: number; index: number })[] = [];
  const seen = new Set<string>();
  for (const [index, it] of raw.entries()) {
    if (!it || typeof it !== "object") return bad(`mediaItems[${index}] must be an object`);
    const o = it as { id?: unknown; objectKey?: unknown; type?: unknown; displayOrder?: unknown };
    if (o.displayOrder !== undefined && (typeof o.displayOrder !== "number" || !Number.isFinite(o.displayOrder))) {
      return bad(`mediaItems[${index}].displayOrder must be a number`);
    }
    if (o.type !== undefined && o.type !== "photo" && o.type !== "video") return bad(`mediaItems[${index}].type must be photo`);
    const sortKey = typeof o.displayOrder === "number" ? o.displayOrder : index;

    let existing = typeof o.id === "string" ? byId.get(o.id) : undefined;
    if (o.id !== undefined && !existing) return bad(`mediaItems[${index}].id does not belong to this review`);
    let url: string;
    if (existing) url = existing.storageUrl;
    else {
      if (typeof o.objectKey !== "string" || !OBJECT_KEY_RE.test(o.objectKey) || VARIANT_KEY_RE.test(o.objectKey)) return bad(`mediaItems[${index}] needs an id or a valid objectKey`);
      url = storageUrl(BUCKETS.reviewMedia, o.objectKey);
      existing = byUrl.get(url);
      if (existing) url = existing.storageUrl;
    }
    if (seen.has(url)) return bad(`mediaItems[${index}] is a duplicate`);
    seen.add(url);

    if (existing) {
      if (o.type === "video" && existing.type !== "video") return bad(`mediaItems[${index}].type must be photo`);
      planned.push({ id: existing.id, type: existing.type, storageUrl: url, displayOrder: 0, isNew: false, sortKey, index });
      continue;
    }
    const key = o.objectKey as string;
    if (o.type === "video" || VIDEO_KEY_RE.test(key)) return bad(`mediaItems[${index}]: videos are not accepted`);
    if (!(await objectExists(BUCKETS.reviewMedia, key))) {
      return { ok: false, status: 409, code: "UPLOAD_NOT_FOUND", message: `Uploaded object not found: ${key}` };
    }
    const taken = await db.select({ id: reviewMedia.id }).from(reviewMedia)
      .where(and(inArray(reviewMedia.storageUrl, bothUrls(url)), reviewId ? ne(reviewMedia.reviewId, reviewId) : undefined));
    if (taken[0]) return { ok: false, status: 409, code: "INVALID_MEDIA", message: `Object already used by another review: ${key}` };
    planned.push({ id: randomUUID(), type: "photo", storageUrl: url, displayOrder: 0, isNew: true, sortKey, index });
  }
  planned.sort((a, b) => a.sortKey - b.sortKey || a.index - b.index);
  return { ok: true, items: planned.map(({ sortKey: _s, index: _i, ...m }, i) => ({ ...m, displayOrder: i })) };
}

/**
 * Ostatnie sprawdzenie, już w transakcji zapisu: w czasie planMedia (odczyty z dysku) nowy plik mógł trafić do innej
 * recenzji albo zniknąć (codzienne sprzątanie), a dotychczasowe medium mógł usunąć równoległy zapis autora, razem
 * z plikiem. Wywoływać przed pierwszym zapisem.
 */
function mediaProblem(tx: Tx, items: MediaPlanItem[]): { code: string; message: string } | null {
  for (const m of items) {
    if (!m.isNew) {
      if (tx.select({ id: reviewMedia.id }).from(reviewMedia).where(eq(reviewMedia.id, m.id)).all()[0]) continue;
      return { code: "UPLOAD_NOT_FOUND", message: "This image has just been removed from the review" };
    }
    if (tx.select({ id: reviewMedia.id }).from(reviewMedia).where(inArray(reviewMedia.storageUrl, bothUrls(m.storageUrl))).limit(1).all()[0]) {
      return { code: "INVALID_MEDIA", message: "Object already used by another review" };
    }
    if (!storedObjectExistsSync(m.storageUrl)) return { code: "UPLOAD_NOT_FOUND", message: "Uploaded object not found" };
  }
  return null;
}

/** Telefony recenzji tuż przed zapisem (w transakcji): scalone w międzyczasie zamienione na docelowe. null = któryś zniknął. */
function currentPhones(ids: string[]): string[] | null {
  const now = [...new Set(ids.map(currentPhoneId))];
  return missingPhones(now).length ? null : now;
}

/** Wszystko, co moderator zatwierdza: po zmianie którejkolwiek z tych rzeczy musi obejrzeć recenzję ponownie. */
function reviewContent(tx: Tx | typeof db, id: string): string {
  const row = tx.select({ title: review.title, text: review.contentMarkdown, at: review.updatedAt })
    .from(review).where(eq(review.id, id)).all()[0];
  const media = tx.select({ url: reviewMedia.storageUrl }).from(reviewMedia).where(eq(reviewMedia.reviewId, id))
    .orderBy(asc(reviewMedia.displayOrder), asc(reviewMedia.id)).all().map((m) => m.url);
  return JSON.stringify([row, media]);
}

/** Za długi tytuł albo treść (SQLite nie pilnuje długości ze schematu); null = w porządku. */
function lengthError(c: Ctx, title: string | undefined, contentMarkdown: string | undefined) {
  if (title !== undefined && title.length > TITLE_MAX) {
    return fail(c, 400, "INVALID_FIELD", `title can have at most ${TITLE_MAX} characters`, { field: "title" });
  }
  if (contentMarkdown !== undefined && contentMarkdown.length > CONTENT_MAX) {
    return fail(c, 400, "INVALID_FIELD", `contentMarkdown can have at most ${CONTENT_MAX} characters`, { field: "contentMarkdown" });
  }
  return null;
}

function phonesError(c: Ctx, ids: string[] | null) {
  if (ids === null || ids.length === 0) {
    return fail(c, 400, "INVALID_SMARTPHONES",
      `Provide smartphoneId or smartphoneIds (1-${MAX_REVIEW_PHONES} distinct ids, the first is the main phone)`,
      { field: "smartphoneIds" });
  }
  const missing = missingPhones(ids);
  if (missing.length) return fail(c, 404, "SMARTPHONE_NOT_FOUND", "Smartphone not found", { missing });
  return null;
}

/**
 * Każdy zalogowany użytkownik może napisać recenzję:
 *  - zwykły użytkownik: recenzja trafia do weryfikacji (status "pending"),
 *  - reviewer / moderator / admin: recenzja jest od razu opublikowana ("published").
 * Recenzja porównawcza: `smartphoneIds` (2-5 telefonów, pierwszy = główny).
 */
reviewsRouter.post("/", requireAuth, limitDaily("review"), async (c) => {
  const u = c.get("user");

  const body = await c.req.json<{
    smartphoneId?: unknown;
    smartphoneIds?: unknown;
    title?: unknown;
    contentMarkdown?: unknown;
    mediaItems?: unknown;
  }>().catch(() => null);
  if (!body || typeof body !== "object") return fail(c, 400, "INVALID_BODY", "Request body must be valid JSON");

  if ((body.smartphoneId === undefined && body.smartphoneIds === undefined)
      || typeof body.title !== "string" || !body.title.trim()
      || typeof body.contentMarkdown !== "string" || !body.contentMarkdown) {
    return fail(c, 400, "MISSING_FIELDS", "smartphoneId (or smartphoneIds), title and contentMarkdown are required");
  }
  const title = body.title.trim();
  const tooLong = lengthError(c, title, body.contentMarkdown);
  if (tooLong) return tooLong;

  const phoneIds = parseReviewPhones(body.smartphoneId, body.smartphoneIds);
  const phoneErr = phonesError(c, phoneIds);
  if (phoneErr) return phoneErr;

  // Nie ufamy ślepo objectKey od klienta - sprawdzamy, że plik naprawdę jest w magazynie
  // i nie jest podpięty do innej recenzji, zanim zapiszemy na niego wskaźnik w bazie.
  const plan = body.mediaItems === undefined || body.mediaItems === null
    ? { ok: true as const, items: [] }
    : await planMedia(body.mediaItems, null);
  if (!plan.ok) return fail(c, plan.status, plan.code, plan.message, { field: "mediaItems" });

  const canPublish = hasRole(u.role, "reviewer");

  const newReview = {
    id:              randomUUID(),
    authorId:        u.id,
    smartphoneId:    phoneIds![0]!,
    title,
    contentMarkdown: body.contentMarkdown,
    status:          (canPublish ? "published" : "pending") as ReviewStatus,
    statusReason:    null,
    createdAt:       new Date(),
    updatedAt:       new Date(),
  };

  const saved = db.transaction((tx) => {
    const problem = mediaProblem(tx, plan.items);
    if (problem) return fail(c, 409, problem.code, problem.message, { field: "mediaItems" });
    const ids = currentPhones(phoneIds!);
    if (!ids) return fail(c, 404, "SMARTPHONE_NOT_FOUND", "Smartphone not found");
    newReview.smartphoneId = ids[0]!;
    tx.insert(review).values(newReview).run();
    setReviewPhones(tx, newReview.id, ids);
    if (plan.items.length) {
      tx.insert(reviewMedia).values(plan.items.map((m) => ({
        id: m.id, reviewId: newReview.id, type: m.type, storageUrl: m.storageUrl, displayOrder: m.displayOrder,
      }))).run();
    }
    return ids;
  }, { behavior: "immediate" });
  if (saved instanceof Response) return saved;
  if (plan.items.length) await syncMediaVisibility(newReview.id);

  return c.json({ ...newReview, smartphoneIds: saved, isComparison: saved.length > 1 }, 201);
});

/**
 * Edycja recenzji.
 *  - treść i tytuł: tylko autor,
 *  - administrator: dowolna zmiana statusu (ukrycie "hidden", przywrócenie, publikacja),
 *  - moderator (nie autor): zatwierdza recenzję czekającą na weryfikację ("pending" -> "published")
 *    albo zwraca ją autorowi ("pending" -> "draft"); nie może ukrywać ani usuwać recenzji,
 *  - autor (reviewer+): może przełączać draft / pending / published, ale nie może
 *    sam odkryć recenzji ukrytej przez administratora,
 *  - autor (zwykły użytkownik): draft / pending; edycja treści opublikowanej
 *    recenzji cofa ją do weryfikacji,
 *  - autor ukrytej recenzji może ją zgłosić ponownie ("pending") - odwołanie.
 * Autor dostaje powiadomienie, gdy status zmienia ktoś inny. Ten ktoś może podać powód (`reason`): trafia do
 * powiadomienia i zostaje przy recenzji do następnej decyzji albo publikacji. `reason` od autora jest pomijany.
 */
reviewsRouter.patch("/:id", requireAuth, limitUser("writes"), async (c) => {
  const u = c.get("user");

  const id = c.req.param("id") as string;
  const rows = await db.select().from(review).where(eq(review.id, id));
  if (!rows[0]) return fail(c, 404, "NOT_FOUND", "Not found");

  const current = rows[0];
  const contentAtStart = reviewContent(db, id);
  const isAdmin = hasRole(u.role, "admin");
  const isMod   = hasRole(u.role, "moderator");
  const isOwner = u.id === current.authorId;
  if (!isMod && !isOwner) return fail(c, 403, "FORBIDDEN", "Forbidden");

  const body = await c.req.json<{
    title?: string;
    contentMarkdown?: string;
    status?: ReviewStatus;
    smartphoneId?: unknown;
    smartphoneIds?: unknown;
    mediaItems?: unknown;
    reason?: unknown;
  }>().catch(() => null);
  if (!body || typeof body !== "object") return fail(c, 400, "INVALID_BODY", "Request body must be valid JSON");

  if (body.status !== undefined && !(REVIEW_STATUSES as readonly string[]).includes(body.status)) {
    return fail(c, 400, "INVALID_STATUS", `status must be one of: ${REVIEW_STATUSES.join(", ")}`);
  }
  for (const field of ["title", "contentMarkdown"] as const) {
    if (body[field] !== undefined && typeof body[field] !== "string") {
      return fail(c, 400, "INVALID_FIELD", `${field} must be a string`, { field });
    }
  }
  const title = body.title?.trim();
  const tooLong = lengthError(c, title, body.contentMarkdown);
  if (tooLong) return tooLong;

  let reason: string | null = null;
  if (!isOwner && body.reason !== undefined && body.reason !== null) {
    if (typeof body.reason !== "string" || body.reason.trim().length > REASON_MAX) {
      return fail(c, 400, "INVALID_FIELD", `reason must be a string of at most ${REASON_MAX} characters`, { field: "reason" });
    }
    reason = body.reason.trim() || null;
  }

  const phonesGiven = body.smartphoneId !== undefined || body.smartphoneIds !== undefined;
  const mediaGiven = body.mediaItems !== undefined;
  const contentEdit = Boolean(title || body.contentMarkdown) || phonesGiven || mediaGiven;
  if (contentEdit && !isOwner) {
    return fail(c, 403, "FORBIDDEN", "Only the author can edit the review content");
  }

  if (!isOwner && body.status === undefined) return fail(c, 400, "NOTHING_TO_UPDATE", "Provide a status");

  // Telefony: pełna nowa lista (pierwszy = główny). Media: pełna nowa lista (dodanie, usunięcie, kolejność).
  let phoneIds: string[] | null = null;
  if (phonesGiven) {
    phoneIds = parseReviewPhones(body.smartphoneId, body.smartphoneIds);
    const phoneErr = phonesError(c, phoneIds);
    if (phoneErr) return phoneErr;
  }
  let plan: MediaPlanItem[] | null = null;
  if (mediaGiven) {
    const p = await planMedia(body.mediaItems ?? [], id);
    if (!p.ok) return fail(c, p.status, p.code, p.message, { field: "mediaItems" });
    plan = p.items;
  }

  const updates: Partial<typeof review.$inferInsert> = { updatedAt: new Date() };
  if (title)                updates.title           = title;
  if (body.contentMarkdown) updates.contentMarkdown = body.contentMarkdown;

  if (isAdmin) {
    if (body.status) updates.status = body.status;
  } else if (isOwner) {
    const canPublish = hasRole(u.role, "reviewer");

    if (body.status !== undefined) {
      const s = body.status;
      const allowed =
          s === "draft"     ? current.status !== "hidden"
        : s === "pending"   ? true
        : s === "published" ? canPublish && current.status !== "hidden"
        :                     false;
      if (!allowed) return fail(c, 403, "STATUS_NOT_ALLOWED", "You cannot set this status");
      updates.status = s;
    } else if (contentEdit && current.status === "published" && !canPublish) {
      updates.status = "pending";
    }
  } else if (body.status !== undefined) {
    // moderator, który nie jest autorem
    const decision = body.status === "published" || body.status === "draft";
    if (decision && (current.status === "published" || current.status === "draft")) {
      return fail(c, 409, "ALREADY_REVIEWED", "This review has already been reviewed", { status: current.status });
    }
    const allowed = current.status === "pending" && decision;
    if (!allowed) return fail(c, 403, "STATUS_NOT_ALLOWED", "You cannot set this status");
    updates.status = body.status;
  }

  const finalStatus = (updates.status ?? current.status) as ReviewStatus;
  const statusChanged = finalStatus !== current.status;
  if (statusChanged && finalStatus === "published") updates.statusReason = null;
  else if (statusChanged && !isOwner) updates.statusReason = reason;

  const removedFiles: string[] = [];
  const reloadFirst = () => fail(c, 409, "ALREADY_REVIEWED", "This review has just changed. Reload it and try again.");
  const denied = db.transaction((tx) => {
    // Autor mógł zmienić recenzję w trakcie zatwierdzania: nie publikujemy treści, której moderator nie widział.
    if (!isOwner && statusChanged && finalStatus === "published" && reviewContent(tx, id) !== contentAtStart) return reloadFirst();
    const problem = plan && mediaProblem(tx, plan);
    if (problem) return fail(c, 409, problem.code, problem.message, { field: "mediaItems" });
    if (phoneIds) phoneIds = currentPhones(phoneIds);
    if (phonesGiven && !phoneIds) return fail(c, 404, "SMARTPHONE_NOT_FOUND", "Smartphone not found");
    // Status mógł się zmienić w trakcie żądania. Bez tego warunku edycja recenzji zatwierdzonej przed chwilą
    // zostawiłaby opublikowaną treść, której moderator nie widział.
    const changed = tx.update(review).set(updates).where(and(eq(review.id, id), eq(review.status, current.status))).run().changes;
    if (changed === 0) return reloadFirst();
    if (phoneIds) setReviewPhones(tx, id, phoneIds);
    if (plan) {
      const keep = new Set(plan.map((m) => m.storageUrl));
      for (const m of tx.select().from(reviewMedia).where(eq(reviewMedia.reviewId, id)).all()) {
        if (!keep.has(m.storageUrl)) removedFiles.push(m.storageUrl);
      }
      tx.delete(reviewMedia).where(eq(reviewMedia.reviewId, id)).run();
      if (plan.length) {
        tx.insert(reviewMedia).values(plan.map((m) => ({
          id: m.id, reviewId: id, type: m.type, storageUrl: m.storageUrl, displayOrder: m.displayOrder,
        }))).run();
      }
    }
    return null;
  }, { behavior: "immediate" });
  if (denied) return denied;

  // Usunięte z recenzji pliki znikają z dysku; błąd sprzątania nie cofa zmiany.
  for (const r of await Promise.allSettled(removedFiles.map((u) => deleteStoredObject(u)))) {
    if (r.status === "rejected") console.error("[review-media] cleanup failed:", r.reason);
  }

  if (statusChanged || (plan && plan.some((m) => m.isNew))) {
    await syncMediaVisibility(id);
  }
  if (statusChanged && !isOwner) {
    await notify(current.authorId, "review_status", { reviewId: id, status: finalStatus, ...(reason ? { reason } : {}) });
  }
  const fresh = (await db.select().from(review).where(eq(review.id, id)))[0];
  if (!fresh) return fail(c, 404, "NOT_FOUND", "Not found"); // usunięta tuż po zapisie
  const decorated = (await decorate([fresh], u))[0]!;
  return c.json({ ok: true, status: finalStatus, review: decorated });
});

// Usuwa autor albo administrator (moderator nie usuwa cudzych recenzji).
reviewsRouter.delete("/:id", requireAuth, limitUser("writes"), async (c) => {
  const u = c.get("user");

  const id = c.req.param("id") as string;
  const rows = await db.select().from(review).where(eq(review.id, id));
  if (!rows[0]) return fail(c, 404, "NOT_FOUND", "Not found");

  if (!hasRole(u.role, "admin") && u.id !== rows[0].authorId) return fail(c, 403, "FORBIDDEN", "Forbidden");

  const media = await db.select({ storageUrl: reviewMedia.storageUrl })
    .from(reviewMedia).where(eq(reviewMedia.reviewId, id));

  await db.delete(review).where(eq(review.id, id)); // media, komentarze i lajki usuwają się kaskadowo

  // Pliki recenzji znikają z dysku; błąd sprzątania nie cofa usunięcia recenzji.
  const results = await Promise.allSettled(media.map((m) => deleteStoredObject(m.storageUrl)));
  for (const r of results) {
    if (r.status === "rejected") console.error("[review-delete] storage cleanup failed:", r.reason);
  }

  return c.json({ ok: true });
});

export { reviewsRouter };
