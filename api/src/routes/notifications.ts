import { Hono } from "hono";
import { db } from "../db/index.js";
import { notification, review, smartphoneRedirect } from "../db/schema.js";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { requireAuth } from "../middleware/requireAuth.js";
import { fail } from "../lib/errors.js";
import { phoneSummaries } from "../services/phones.js";
import type { HonoVariables } from "../types/honoTypes.js";

const notificationsRouter = new Hono<{ Variables: HonoVariables }>();
notificationsRouter.use("/*", requireAuth);

function present(n: typeof notification.$inferSelect) {
  let payload: Record<string, unknown> = {};
  try { payload = JSON.parse(n.payload) ?? {}; } catch { /* zostaje {} */ }
  return { id: n.id, type: n.type, payload, read: n.readAt !== null, createdAt: n.createdAt };
}

const texts = (values: unknown[]) => [...new Set(values.filter((v): v is string => typeof v === "string"))];

/** Krótkie opisy telefonów z powiadomień. Id telefonu scalonego z innym prowadzi do tamtego. */
async function phonesOf(ids: string[]) {
  const moved = new Map(db.select({ from: smartphoneRedirect.oldId, to: smartphoneRedirect.smartphoneId })
    .from(smartphoneRedirect).where(inArray(smartphoneRedirect.oldId, ids)).all().map((r) => [r.from, r.to]));
  const phones = await phoneSummaries(ids.map((id) => moved.get(id) ?? id));
  return new Map(ids.map((id) => [id, phones.get(moved.get(id) ?? id)]));
}

/** Tytuły recenzji z powiadomień - tylko tych, które odbiorca może zobaczyć (własne i opublikowane). */
function reviewsOf(ids: string[], userId: string) {
  return new Map(db.select({ id: review.id, title: review.title }).from(review)
    .where(and(inArray(review.id, ids), or(eq(review.authorId, userId), eq(review.status, "published"))))
    .all().map((r) => [r.id, r]));
}

/**
 * Powiadomienia z polami `phone` i `review` (czego dotyczą). Czytane przy wyświetlaniu, nie zapisane w payload,
 * więc nazwy są aktualne; null = telefonu albo recenzji już nie ma, albo ten typ ich nie dotyczy.
 */
async function withSubjects(rows: (typeof notification.$inferSelect)[], userId: string) {
  const list = rows.map(present);
  const phones = await phonesOf(texts(list.map((n) => n.payload["smartphoneId"])));
  const reviews = reviewsOf(texts(list.map((n) => n.payload["reviewId"])), userId);
  return list.map((n) => ({
    ...n,
    phone: phones.get(n.payload["smartphoneId"] as string) ?? null,
    review: reviews.get(n.payload["reviewId"] as string) ?? null,
  }));
}

// ?unread=1 - tylko nieprzeczytane; paginacja ?page=&limit=
notificationsRouter.get("/", async (c) => {
  const u = c.get("user");
  const pageRaw  = parseInt(c.req.query("page")  ?? "1",  10);
  const limitRaw = parseInt(c.req.query("limit") ?? "30", 10);
  const page  = Number.isFinite(pageRaw)  ? Math.max(1, pageRaw) : 1;
  const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, limitRaw)) : 30;
  const onlyUnread = c.req.query("unread") === "1";

  const where = onlyUnread
    ? and(eq(notification.userId, u.id), isNull(notification.readAt))
    : eq(notification.userId, u.id);

  const rows = await db.select().from(notification).where(where)
    .orderBy(desc(notification.createdAt), desc(notification.id))
    .limit(limit).offset((page - 1) * limit);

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
