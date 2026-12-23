import { Hono } from "hono";
import { inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import { notification, review } from "../db/schema.js";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import { requireAuth } from "../middleware/requireAuth.js";
import { fail } from "../lib/errors.js";
import { clampPage } from "../lib/requests.js";
import { currentPhoneIds } from "../services/phoneRedirects.js";
import { phoneSummaries } from "../services/phones.js";
import type { HonoVariables } from "../types/honoTypes.js";

const notificationsRouter = new Hono<{ Variables: HonoVariables }>();
notificationsRouter.use("/*", requireAuth);

function present(n: typeof notification.$inferSelect) {
  let payload: Record<string, unknown> = {};
  try { payload = JSON.parse(n.payload) ?? {}; } catch { /* stays {} */ }
  return { id: n.id, type: n.type, payload, read: n.readAt !== null, createdAt: n.createdAt };
}

const texts = (values: unknown[]) => [...new Set(values.filter((v): v is string => typeof v === "string"))];

/** Short descriptions of the phones in notifications. The id of a merged phone leads to the one it was merged into. */
async function phonesOf(ids: string[]) {
  const current = await currentPhoneIds(ids);
  const phones = await phoneSummaries(current);
  return new Map(ids.map((id, i) => [id, phones.get(current[i]!)]));
}

/** Titles of the reviews in notifications, only those the recipient may see (their own and published ones). */
async function reviewsOf(ids: string[], userId: string) {
  return new Map((await db.select({ id: review.id, title: review.title }).from(review)
    .where(and(inList(review.id, ids), or(eq(review.authorId, userId), eq(review.status, "published")))))
    .map((r) => [r.id, r]));
}

/**
 * Notifications with the fields `phone` and `review` (what they concern). Read when shown, not stored in payload,
 * so the names are current; null = the phone or review no longer exists, or this type doesn't concern one.
 */
async function withSubjects(rows: (typeof notification.$inferSelect)[], userId: string) {
  const list = rows.map(present);
  const phones = await phonesOf(texts(list.map((n) => n.payload["smartphoneId"])));
  const reviews = await reviewsOf(texts(list.map((n) => n.payload["reviewId"])), userId);
  return list.map((n) => ({
    ...n,
    phone: phones.get(n.payload["smartphoneId"] as string) ?? null,
    review: reviews.get(n.payload["reviewId"] as string) ?? null,
  }));
}

// ?unread=1 - only unread; pagination ?page=&limit=
notificationsRouter.get("/", async (c) => {
  const u = c.get("user");
  const { page, limit, offset } = clampPage(c, 30, 100);
  const onlyUnread = c.req.query("unread") === "1";

  const where = onlyUnread
    ? and(eq(notification.userId, u.id), isNull(notification.readAt))
    : eq(notification.userId, u.id);

  const rows = await db.select().from(notification).where(where)
    .orderBy(desc(notification.createdAt), desc(notification.id))
    .limit(limit).offset(offset);

  return c.json({ data: await withSubjects(rows, u.id), page, limit });
});

notificationsRouter.get("/unread-count", async (c) => {
  const u = c.get("user");
  const r = await db.select({ n: sql<number>`count(*)` }).from(notification)
    .where(and(eq(notification.userId, u.id), isNull(notification.readAt)));
  return c.json({ unread: r[0]?.n ?? 0 });
});

notificationsRouter.post("/read-all", async (c) => {
  const u = c.get("user");
  await db.update(notification).set({ readAt: new Date() })
    .where(and(eq(notification.userId, u.id), isNull(notification.readAt)));
  return c.json({ ok: true });
});

notificationsRouter.patch("/:id/read", async (c) => {
  const u = c.get("user");
  const id = c.req.param("id") as string;
  const updated = await db.update(notification).set({ readAt: new Date() })
    .where(and(eq(notification.id, id), eq(notification.userId, u.id)))
    .returning({ id: notification.id });
  if (!updated[0]) return fail(c, 404, "NOTIFICATION_NOT_FOUND", "Notification not found");
  return c.json({ ok: true });
});

export { notificationsRouter };
