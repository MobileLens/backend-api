import { Hono, type Context } from "hono";
import { etag } from "hono/etag";
import { atomically, type Writes } from "../db/atomically.js";
import { changed, count, inList, insertRows } from "../db/helpers.js";
import { db } from "../db/index.js";
import { review, reviewMedia, reviewComment, reviewLike, reviewUpload, user } from "../db/schema.js";
import { eq, and, desc, asc, inArray, sql, type SQL } from "drizzle-orm";
import { requireAuth, requireRole, hasRole, optionalUser } from "../middleware/requireAuth.js";
import {
  storageUrl, mediaUrl, BUCKETS, variantUrl, VARIANTS,
} from "../lib/storage.js";
import { phoneSummaries } from "../services/phones.js";
import {
  parseReviewPhones, missingPhones, setReviewPhones, phonesOfReviews, reviewMentionsPhone, MAX_REVIEW_PHONES,
} from "../services/reviewPhones.js";
import { fail } from "../lib/errors.js";
import { notify, notifyGrouped } from "../lib/notifications.js";
import { limitUser } from "../lib/rateLimit.js";
import { clampPage, parseReason, REASON_ERROR } from "../lib/requests.js";
import { limitDaily } from "../services/dailyUsage.js";
import { hasBlocked, notBlockedBy } from "../services/blocks.js";
import { deleteFiles } from "../services/cameraDeletion.js";
import { currentPhoneId, currentPhoneIds } from "../services/phoneRedirects.js";
import { logStaffAction } from "../services/staffActions.js";
import type { HonoVariables } from "../types/honoTypes.js";
import { randomUUID } from "node:crypto";

const reviewsRouter = new Hono<{ Variables: HonoVariables }>();

const REVIEW_STATUSES = ["draft", "pending", "published", "hidden"] as const;
type ReviewStatus = (typeof REVIEW_STATUSES)[number];
const DECISIONS = { published: "review_published", draft: "review_returned", hidden: "review_hidden", pending: null } as const;

const COMMENT_MAX = 2000;
const TITLE_MAX = 256;
const CONTENT_MAX = 200_000;

type ReviewRow = typeof review.$inferSelect;
type Viewer = { id: string; role?: string } | null;

/** Review text without Markdown marks, shortened to about 200 characters (preview in a list). */
function markdownExcerpt(md: string, max = 200): string {
  const text = md
    .slice(0, max * 10)                            // the rest won't fit anyway
    .replace(/```[\s\S]*?```/g, " ")              // code blocks
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")        // images
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")      // links -> just the text
    .replace(/<[^>]+>/g, " ")                      // HTML
    .replace(/`([^`]*)`/g, "$1")                   // inline code
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "") // headings, quotes, lists
    .replace(/(\*\*|__|\*|_|~~)/g, "")              // bold, italics, strikethrough
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** Whether only moderation can publish this review. "hidden" alone is enough: it may have been hidden before the column existed. */
const needsApproval = (r: ReviewRow) => r.approvalRequired || r.status === "hidden";

/** withBlocked: the comment count also includes authors blocked by the viewer (moderation queues, one's own reviews). */
type DecorateOpts = { summary?: boolean; withBlocked?: boolean };

/**
 * Adds the author, phone (name, brand, picture), like/comment counts, the likedByMe flag
 * and media (with the right links and thumbnails). `summary` mode: instead of the full text and media
 * it returns excerpt, coverUrl and mediaCount (a list of reviews doesn't need the whole text).
 * Only the author and moderators get the reason for a moderator's decision (statusReason) and approvalRequired.
 */
async function decorate(rows: ReviewRow[], viewer: Viewer, opts: DecorateOpts = {}) {
  if (rows.length === 0) return [];
  const viewerId = viewer?.id ?? null;
  const isMod = hasRole(viewer?.role, "moderator");
  const ids = rows.map((r) => r.id);

  const [authorRows, likeRows, commentRows, likedRows, media, phoneLists] = await Promise.all([
    db.select({ id: user.id, name: user.name, deleted: user.isDeletedUser }).from(user).where(inList(user.id, [...new Set(rows.map((r) => r.authorId))])),
    db.select({ id: reviewLike.reviewId, n: sql<number>`count(*)` }).from(reviewLike)
      .where(inList(reviewLike.reviewId, ids)).groupBy(reviewLike.reviewId),
    db.select({ id: reviewComment.reviewId, n: sql<number>`count(*)` }).from(reviewComment)
      .where(and(inList(reviewComment.reviewId, ids), opts.withBlocked ? undefined : notBlockedBy(viewerId, reviewComment.authorId)))
      .groupBy(reviewComment.reviewId),
    viewerId
      ? db.select({ id: reviewLike.reviewId }).from(reviewLike).where(and(eq(reviewLike.userId, viewerId), inList(reviewLike.reviewId, ids)))
      : [],
    db.select().from(reviewMedia).where(inList(reviewMedia.reviewId, ids)),
    phonesOfReviews(ids),
  ]);
  const authors = new Map(authorRows.map((u) => [u.id, u]));
  const likes = new Map(likeRows.map((r) => [r.id, r.n]));
  const comments = new Map(commentRows.map((r) => [r.id, r.n]));
  const liked = new Set(likedRows.map((r) => r.id));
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
        thumbUrl: variantUrl(m.storageUrl, "w480", isPublic),
        mediumUrl: variantUrl(m.storageUrl, "w1280", isPublic),
      }));
    const smartphoneIds = listOf(r);
    const { statusReason, approvalRequired: _, ...row } = r;
    const base = {
      ...row,
      ...(isMod || r.authorId === viewerId ? { statusReason, approvalRequired: needsApproval(r) } : {}),
      authorName:   authors.get(r.authorId)?.name ?? null,
      authorDeleted: authors.get(r.authorId)?.deleted ?? false, // the name alone could be anyone's
      likeCount:    likes.get(r.id) ?? 0,
      commentCount: comments.get(r.id) ?? 0,
      likedByMe:    liked.has(r.id),
      phone:        phones.get(r.smartphoneId) ?? null,
      // comparison review: all phones, the main one first (one phone for an ordinary review)
      smartphoneIds,
      phones:       smartphoneIds.map((pid) => phones.get(pid)).filter((x) => x !== undefined),
      isComparison: smartphoneIds.length > 1,
    };
    if (!opts.summary) return { ...base, media: items };
    const { contentMarkdown, ...rest } = base;
    const cover = items[0];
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
 * Shared handling of review lists:
 *   summary=1        - without the full text and media (excerpt, coverUrl, mediaCount)
 *   page / limit     - pagination (limit 20 by default, max 50); when either is given,
 *                      the answer has the form { data, page, limit, total }, otherwise a plain array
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
  const total = await count(review, where);
  return c.json({ data, page, limit, total });
}

// Data that depends on the viewer (likedByMe, private reviews, blocked authors): private cache only, revalidated.
// The ETag allows a 304 when nothing has changed (it is computed from the body, so it covers likes too).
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
  // moderators see reviews waiting for verification; hidden ones only the administrator and the author
  return hasRole(u.role, "moderator") && row.status === "pending";
}

// Moderator's dashboard: reviews waiting for verification.
reviewsRouter.get("/pending", requireRole("moderator"), async (c) =>
  reviewList(c, eq(review.status, "pending"), [asc(review.updatedAt), asc(review.id)], c.get("user"), { withBlocked: true }));

// Administrator's panel: hidden reviews ("Hidden reviews").
reviewsRouter.get("/hidden", requireRole("admin"), async (c) =>
  reviewList(c, eq(review.status, "hidden"), [desc(review.updatedAt), desc(review.id)], c.get("user"), { withBlocked: true }));

// The author's own reviews (all statuses), e.g. for the edit screen.
reviewsRouter.get("/mine", requireAuth, async (c) => {
  const u = c.get("user");
  return reviewList(c, eq(review.authorId, u.id), [desc(review.updatedAt), desc(review.id)], u, { withBlocked: true });
});

reviewsRouter.get("/", async (c) => {
  const smartphoneId = c.req.query("smartphone_id");
  if (!smartphoneId) return fail(c, 400, "SMARTPHONE_ID_REQUIRED", "smartphone_id is required");

  // Also comparison reviews in which this phone is one of those compared.
  // ?comparison=only - only comparisons, ?comparison=exclude - without comparisons.
  const cmp = c.req.query("comparison");
  // Phone merged into another: its reviews are already at the target phone.
  const conds: SQL[] = [reviewMentionsPhone(await currentPhoneId(smartphoneId)), eq(review.status, "published")];
  const multi = sql`(SELECT count(*) FROM review_smartphone rs WHERE rs.review_id = ${review.id}) > 1`;
  if (cmp === "only") conds.push(multi);
  else if (cmp === "exclude") conds.push(sql`NOT ${multi}`);

  const viewer = await optionalUser(c);
  return reviewList(c, and(...conds, notBlockedBy(viewer?.id ?? null, review.authorId))!,
    [desc(review.updatedAt), desc(review.id)], viewer);
});

// A comment can be deleted by its author or a moderator.
reviewsRouter.delete("/comments/:commentId", requireAuth, limitUser("writes"), async (c) => {
  const u = c.get("user");
  const commentId = c.req.param("commentId") as string;
  const row = (await db.select().from(reviewComment).where(eq(reviewComment.id, commentId)))[0];
  if (!row) return fail(c, 404, "COMMENT_NOT_FOUND", "Comment not found");
  if (row.authorId !== u.id && !hasRole(u.role, "moderator")) return fail(c, 403, "FORBIDDEN", "Forbidden");
  const deleted = await changed(db.delete(reviewComment).where(eq(reviewComment.id, commentId)).run());
  // the comment is gone, so its review says more
  if (deleted && row.authorId !== u.id) await logStaffAction(u.id, "comment_deleted", "review", row.reviewId);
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
  // ?include=comments&comment_limit=20 - the first page of comments in the same answer
  if (c.req.query("include") === "comments" && row.status === "published") {
    const lim = parseInt(c.req.query("comment_limit") ?? "20", 10);
    const limit = Number.isFinite(lim) ? Math.min(100, Math.max(1, lim)) : 20;
    return c.json({ ...item, comments: await commentPage(id, 1, limit, viewer?.id ?? null) });
  }
  return c.json(item);
});

// ── Comments ─────────────────────────────────────────────────────────────────

reviewsRouter.get("/:id/comments", async (c) => {
  const id = c.req.param("id") as string;
  const row = (await db.select({ status: review.status }).from(review).where(eq(review.id, id)))[0];
  if (!row || row.status !== "published") return fail(c, 404, "REVIEW_NOT_FOUND", "Review not found");

  const { page, limit } = clampPage(c, 50, 100);

  const viewer = await optionalUser(c);
  return c.json(await commentPage(id, page, limit, viewer?.id ?? null));
});

/** A page of a review's comments (oldest first) with the total count, without authors blocked by the viewer. */
async function commentPage(reviewId: string, page: number, limit: number, viewerId: string | null) {
  const where = and(eq(reviewComment.reviewId, reviewId), notBlockedBy(viewerId, reviewComment.authorId));
  const rows = await db
    .select({
      id: reviewComment.id, reviewId: reviewComment.reviewId, authorId: reviewComment.authorId,
      authorName: user.name, authorDeleted: user.isDeletedUser, content: reviewComment.content, createdAt: reviewComment.createdAt,
    })
    .from(reviewComment)
    .innerJoin(user, eq(reviewComment.authorId, user.id))
    .where(where)
    .orderBy(asc(reviewComment.createdAt), asc(reviewComment.id))
    .limit(limit).offset((page - 1) * limit);
  const total = await count(reviewComment, where);
  return { data: rows, page, limit, total };
}

reviewsRouter.post("/:id/comments", requireAuth, limitUser("comments"), limitDaily("comment"), async (c) => {
  const u = c.get("user");
  const id = c.req.param("id") as string;

  const body = await c.req.json<{ content?: unknown }>().catch(() => null);
  const content = typeof body?.content === "string" ? body.content.trim() : "";

  // Read and write together, only after receiving the body: meanwhile the review may have gone, or the commenter deleted their account.
  const comment = { id: randomUUID(), reviewId: id, authorId: u.id, content, createdAt: new Date() };
  const row = await atomically(["reviews", "accounts"], async (w) => {
    const found = (await db.select({ status: review.status, authorId: review.authorId, authorDeleted: user.isDeletedUser })
      .from(review).innerJoin(user, eq(review.authorId, user.id)).where(eq(review.id, id)))[0];
    if (!found) return fail(c, 404, "REVIEW_NOT_FOUND", "Review not found");
    if (found.status !== "published") return fail(c, 409, "REVIEW_NOT_PUBLISHED", "Review is not published");
    if (!content || content.length > COMMENT_MAX) {
      return fail(c, 400, "INVALID_FIELD", `content must have 1-${COMMENT_MAX} characters`, { field: "content" });
    }
    if ((await db.select({ gone: user.isDeletedUser }).from(user).where(eq(user.id, u.id)))[0]?.gone !== false) {
      return fail(c, 401, "UNAUTHORIZED", "Unauthorized");
    }
    w.add(db.insert(reviewComment).values(comment));
    return found;
  });
  if (row instanceof Response) return row;
  if (row.authorId !== u.id && !row.authorDeleted && !(await hasBlocked(row.authorId, u.id))) {
    // authorId lets us remove the name from notifications when the commenter deletes their account (services/userDeletion.ts)
    await notifyGrouped(row.authorId, "review_comment",
      { reviewId: id, commentId: comment.id, authorId: u.id, authorName: u.name }, ["reviewId"]);
  }
  return c.json({ ...comment, authorName: u.name, authorDeleted: false }, 201);
});

// ── Likes ────────────────────────────────────────────────────────────────────

async function likeCount(reviewId: string): Promise<number> {
  return count(reviewLike, eq(reviewLike.reviewId, reviewId));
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

// ── Creating / editing / deleting ────────────────────────────────────────────

const MAX_REVIEW_MEDIA = 30;
const OBJECT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
// A video sent before we stopped accepting them and never attached; it can't enter a review as a photo.
const VIDEO_KEY_RE = /\.(mp4|mov|webm)$/i;
// A thumbnail belongs to its original and can't be a separate medium.
const VARIANT_KEY_RE = new RegExp(`\\.(${VARIANTS.join("|")})\\.webp$`, "i");
/** The same file in both address notations (old rows have minio://). */
const bothUrls = (url: string) => [url, url.replace(/^storage:/, "minio:")];

type MediaPlanItem = { id: string; type: "photo"; storageUrl: string; displayOrder: number; isNew: boolean };
type MediaPlan = { ok: true; items: MediaPlanItem[] } | { ok: false; status: 400 | 409; code: string; message: string };

/**
 * The review's target media list from `mediaItems`. Each item is:
 *  - an existing medium of this review: { id } or { objectKey } of a file already attached,
 *  - a new file from /api/upload/review-media/upload: { objectKey, type? } - always a photo.
 * `displayOrder` is optional (array order by default); the result is numbered from 0.
 * Whether a new file exists and is free is checked only by mediaProblem, together with the write.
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
    if (o.type !== undefined && o.type !== "photo") return bad(`mediaItems[${index}].type must be photo`);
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
      planned.push({ id: existing.id, type: existing.type, storageUrl: url, displayOrder: 0, isNew: false, sortKey, index });
      continue;
    }
    const key = o.objectKey as string;
    if (VIDEO_KEY_RE.test(key)) return bad(`mediaItems[${index}]: videos are not accepted`);
    planned.push({ id: randomUUID(), type: "photo", storageUrl: url, displayOrder: 0, isNew: true, sortKey, index });
  }
  planned.sort((a, b) => a.sortKey - b.sortKey || a.index - b.index);
  return { ok: true, items: planned.map(({ sortKey: _s, index: _i, ...m }, i) => ({ ...m, displayOrder: i })) };
}

/**
 * A check inside atomically: a new file must be waiting in review_upload (uploaded and in no review), and an existing
 * medium may just have been deleted, with its file, by a parallel write of the author.
 */
async function mediaProblem(items: MediaPlanItem[]): Promise<{ code: string; message: string } | null> {
  const added = items.filter((m) => m.isNew).map((m) => m.storageUrl), kept = items.filter((m) => !m.isNew).map((m) => m.id);
  const keptRows = await db.select({ id: reviewMedia.id }).from(reviewMedia).where(inArray(reviewMedia.id, kept));
  if (keptRows.length < kept.length) {
    return { code: "UPLOAD_NOT_FOUND", message: "This image has just been removed from the review" };
  }
  if (added.length === 0) return null;
  const used = await db.select({ id: reviewMedia.id }).from(reviewMedia).where(inArray(reviewMedia.storageUrl, added.flatMap(bothUrls))).limit(1);
  if (used[0]) return { code: "INVALID_MEDIA", message: "Object already used by another review" };
  const waiting = new Set((await db.select({ url: reviewUpload.storageUrl }).from(reviewUpload)
    .where(inArray(reviewUpload.storageUrl, added))).map((r) => r.url));
  const missing = added.find((url) => !waiting.has(url));
  return missing ? { code: "UPLOAD_NOT_FOUND", message: `Uploaded object not found: ${missing.slice(missing.lastIndexOf("/") + 1)}` } : null;
}

/** Saves the review's media; new files stop waiting in review_upload. */
function saveMedia(w: Writes, reviewId: string, items: MediaPlanItem[]): void {
  w.add(...insertRows(reviewMedia, items.map(({ isNew: _new, ...m }) => ({ reviewId, ...m }))));
  const added = items.filter((m) => m.isNew).map((m) => m.storageUrl);
  if (added.length) w.add(db.delete(reviewUpload).where(inArray(reviewUpload.storageUrl, added)));
}

/** The review's phones just before the write (inside atomically): ones merged meanwhile become their targets. null = one is gone. */
async function currentPhones(ids: string[]): Promise<string[] | null> {
  const now = [...new Set(await currentPhoneIds(ids))];
  return (await missingPhones(now)).length ? null : now;
}

/** Everything a moderator approves: after a change to any of these they have to look at the review again. */
async function reviewContent(id: string): Promise<string> {
  const row = (await db.select({ title: review.title, text: review.contentMarkdown, at: review.updatedAt })
    .from(review).where(eq(review.id, id)))[0];
  const media = (await db.select({ url: reviewMedia.storageUrl }).from(reviewMedia).where(eq(reviewMedia.reviewId, id))
    .orderBy(asc(reviewMedia.displayOrder), asc(reviewMedia.id))).map((m) => m.url);
  return JSON.stringify([row, media]);
}

/** Title or text too long (SQLite doesn't enforce lengths from the schema); null = fine. */
function lengthError(c: Ctx, title: string | undefined, contentMarkdown: string | undefined) {
  if (title !== undefined && title.length > TITLE_MAX) {
    return fail(c, 400, "INVALID_FIELD", `title can have at most ${TITLE_MAX} characters`, { field: "title" });
  }
  if (contentMarkdown !== undefined && contentMarkdown.length > CONTENT_MAX) {
    return fail(c, 400, "INVALID_FIELD", `contentMarkdown can have at most ${CONTENT_MAX} characters`, { field: "contentMarkdown" });
  }
  return null;
}

async function phonesError(c: Ctx, ids: string[] | null) {
  if (ids === null || ids.length === 0) {
    return fail(c, 400, "INVALID_SMARTPHONES",
      `Provide smartphoneId or smartphoneIds (1-${MAX_REVIEW_PHONES} distinct ids, the first is the main phone)`,
      { field: "smartphoneIds" });
  }
  let missing = await missingPhones(ids);
  if (missing.length) missing = await missingPhones(await currentPhoneIds(ids)); // merged already after the id was read from the request
  if (missing.length) return fail(c, 404, "SMARTPHONE_NOT_FOUND", "Smartphone not found", { missing });
  return null;
}

/**
 * Any signed-in user can write a review:
 *  - ordinary user: the review goes to verification (status "pending"),
 *  - reviewer / moderator / admin: the review is published at once ("published").
 * Comparison review: `smartphoneIds` (2-5 phones, the first = the main one).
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

  const phoneIds = await parseReviewPhones(body.smartphoneId, body.smartphoneIds);
  const phoneErr = await phonesError(c, phoneIds);
  if (phoneErr) return phoneErr;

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
    approvalRequired: false,
    createdAt:       new Date(),
    updatedAt:       new Date(),
  };

  const saved = await atomically(["catalogue", "reviews"], async (w) => {
    const problem = await mediaProblem(plan.items);
    if (problem) return fail(c, 409, problem.code, problem.message, { field: "mediaItems" });
    const ids = await currentPhones(phoneIds!);
    if (!ids) return fail(c, 404, "SMARTPHONE_NOT_FOUND", "Smartphone not found");
    newReview.smartphoneId = ids[0]!;
    w.add(db.insert(review).values(newReview));
    setReviewPhones(w, newReview.id, ids);
    saveMedia(w, newReview.id, plan.items);
    return ids;
  });
  if (saved instanceof Response) return saved;

  return c.json({ ...newReview, smartphoneIds: saved, isComparison: saved.length > 1 }, 201);
});

/**
 * Editing a review.
 *  - text and title: the author only,
 *  - administrator: any status change (hiding "hidden", restoring, publishing),
 *  - moderator (not the author): approves a review waiting for verification ("pending" -> "published")
 *    or returns it to the author ("pending" -> "draft"); can't hide or delete reviews,
 *  - author (reviewer+): can switch between draft / pending / published, but can't
 *    unhide a review hidden by the administrator,
 *  - author (ordinary user): draft / pending; editing the text of a published
 *    review sends it back to verification,
 *  - the author of a hidden review can submit it again ("pending"), as an appeal; until moderation publishes it,
 *    the author can't, whatever status it goes through (approvalRequired).
 * The author gets a notification when someone else changes the status. That person can give a reason (`reason`): it goes into
 * the notification and stays with the review until the next decision or publication. A `reason` from the author is ignored.
 */
reviewsRouter.patch("/:id", requireAuth, limitUser("writes"), async (c) => {
  const u = c.get("user");

  const id = c.req.param("id") as string;
  const rows = await db.select().from(review).where(eq(review.id, id));
  if (!rows[0]) return fail(c, 404, "NOT_FOUND", "Not found");

  const current = rows[0];
  const contentAtStart = await reviewContent(id);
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

  const reason = isOwner ? null : parseReason(body.reason);
  if (reason === undefined) return fail(c, 400, "INVALID_FIELD", REASON_ERROR, { field: "reason" });

  const phonesGiven = body.smartphoneId !== undefined || body.smartphoneIds !== undefined;
  const mediaGiven = body.mediaItems !== undefined;
  const contentEdit = Boolean(title || body.contentMarkdown) || phonesGiven || mediaGiven;
  if (contentEdit && !isOwner) {
    return fail(c, 403, "FORBIDDEN", "Only the author can edit the review content");
  }

  if (!isOwner && body.status === undefined) return fail(c, 400, "NOTHING_TO_UPDATE", "Provide a status");

  // Phones: the full new list (the first = the main one). Media: the full new list (adding, removing, order).
  let phoneIds: string[] | null = null;
  if (phonesGiven) {
    phoneIds = await parseReviewPhones(body.smartphoneId, body.smartphoneIds);
    const phoneErr = await phonesError(c, phoneIds);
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
        : s === "published" ? canPublish && !needsApproval(current)
        :                     false;
      if (!allowed) return fail(c, 403, "STATUS_NOT_ALLOWED", "You cannot set this status");
      updates.status = s;
    } else if (contentEdit && current.status === "published" && !canPublish) {
      updates.status = "pending";
    }
  } else if (body.status !== undefined) {
    // a moderator who is not the author
    const decision = body.status === "published" || body.status === "draft";
    if (decision && (current.status === "published" || current.status === "draft")) {
      return fail(c, 409, "ALREADY_REVIEWED", "This review has already been reviewed", { status: current.status });
    }
    const allowed = current.status === "pending" && decision;
    if (!allowed) return fail(c, 403, "STATUS_NOT_ALLOWED", "You cannot set this status");
    updates.status = body.status;
  }

  const finalStatus = updates.status ?? current.status;
  const statusChanged = finalStatus !== current.status;
  if (statusChanged) updates.approvalRequired = finalStatus !== "published" && needsApproval(current);
  if (statusChanged && finalStatus === "published") updates.statusReason = null;
  else if (statusChanged && !isOwner) updates.statusReason = reason;

  const reloadFirst = () => fail(c, 409, "ALREADY_REVIEWED", "This review has just changed. Reload it and try again.");
  // result: a refusal, or the files removed from the review
  const removedFiles = await atomically(["catalogue", "reviews"], async (w): Promise<Response | string[]> => {
    // The author may have changed the review while it was being approved: we don't publish text the moderator hasn't seen.
    if (!isOwner && statusChanged && finalStatus === "published" && await reviewContent(id) !== contentAtStart) return reloadFirst();
    const problem = plan && await mediaProblem(plan);
    if (problem) return fail(c, 409, problem.code, problem.message, { field: "mediaItems" });
    const ids = phoneIds && await currentPhones(phoneIds);
    if (phonesGiven && !ids) return fail(c, 404, "SMARTPHONE_NOT_FOUND", "Smartphone not found");
    // The status may have changed during the request. Without this condition, editing a review approved a moment ago
    // would leave published text that the moderator hasn't seen.
    // approvalRequired: it may also have been hidden and submitted again, which brings the same status back.
    const now = (await db.select({ status: review.status, approvalRequired: review.approvalRequired })
      .from(review).where(eq(review.id, id)))[0];
    if (now?.status !== current.status || now.approvalRequired !== current.approvalRequired) return reloadFirst();

    w.add(db.update(review).set(updates).where(eq(review.id, id)));
    if (ids) setReviewPhones(w, id, ids);
    if (!plan) return [];
    const keep = new Set(plan.map((m) => m.storageUrl));
    const before = await db.select({ url: reviewMedia.storageUrl }).from(reviewMedia).where(eq(reviewMedia.reviewId, id));
    w.add(db.delete(reviewMedia).where(eq(reviewMedia.reviewId, id)));
    saveMedia(w, id, plan);
    return before.map((m) => m.url).filter((url) => !keep.has(url));
  });
  if (removedFiles instanceof Response) return removedFiles;
  await deleteFiles(removedFiles); // a cleanup error doesn't undo the change

  if (statusChanged && !isOwner) {
    const decision = DECISIONS[finalStatus];
    if (decision) await logStaffAction(u.id, decision, "review", id);
    await notify(current.authorId, "review_status", { reviewId: id, status: finalStatus, ...(reason ? { reason } : {}) });
  }
  const fresh = (await db.select().from(review).where(eq(review.id, id)))[0];
  if (!fresh) return fail(c, 404, "NOT_FOUND", "Not found"); // deleted right after the write
  const decorated = (await decorate([fresh], u))[0]!;
  return c.json({ ok: true, status: finalStatus, review: decorated });
});

// Deleted by the author or an administrator (a moderator doesn't delete other people's reviews).
reviewsRouter.delete("/:id", requireAuth, limitUser("writes"), async (c) => {
  const u = c.get("user");

  const id = c.req.param("id") as string;
  const rows = await db.select().from(review).where(eq(review.id, id));
  if (!rows[0]) return fail(c, 404, "NOT_FOUND", "Not found");

  if (!hasRole(u.role, "admin") && u.id !== rows[0].authorId) return fail(c, 403, "FORBIDDEN", "Forbidden");

  const files = await atomically(["reviews"], async (w) => {
    const media = await db.select({ url: reviewMedia.storageUrl }).from(reviewMedia).where(eq(reviewMedia.reviewId, id));
    w.add(db.delete(review).where(eq(review.id, id))); // media, comments and likes are deleted by cascade
    return media.map((m) => m.url);
  });
  await deleteFiles(files); // a cleanup error doesn't undo the deletion of the review
  if (u.id !== rows[0].authorId) await logStaffAction(u.id, "review_deleted", "review", id);

  return c.json({ ok: true });
});

export { reviewsRouter };
