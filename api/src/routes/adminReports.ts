import { Hono } from "hono";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import { camera, photo, report, review, reviewComment, user } from "../db/schema.js";
import { requireRole } from "../middleware/requireAuth.js";
import { fail } from "../lib/errors.js";
import { clampPage } from "../lib/requests.js";
import { limitUser } from "../lib/rateLimit.js";
import { mediaUrl, variantUrl } from "../lib/storage.js";
import { currentPhoneIds } from "../services/phoneRedirects.js";
import { phoneSummaries } from "../services/phones.js";
import type { HonoVariables } from "../types/honoTypes.js";

const adminReportsRouter = new Hono<{ Variables: HonoVariables }>();
adminReportsRouter.use("/*", requireRole("moderator"));

const REPORT_STATUSES = ["open", "resolved", "dismissed"] as const;
type ReportStatus = (typeof REPORT_STATUSES)[number];
type ReportRow = typeof report.$inferSelect;

const targetKey = (r: { targetType: string; targetId: string }) => `${r.targetType}:${r.targetId}`;

/**
 * Zgłoszone treści: mapa `typ:id` -> opis wystarczający do oceny i otwarcia. Jedno zapytanie na typ, nie na wiersz.
 * Treść, której już nie ma (usunięta recenzja, komentarz, zdjęcie, telefon), nie trafia do mapy.
 */
async function targetsOf(rows: ReportRow[]) {
  const ids = (type: ReportRow["targetType"]) => [...new Set(rows.filter((r) => r.targetType === type).map((r) => r.targetId))];
  const map = new Map<string, Record<string, unknown>>();
  const author = { id: user.id, name: user.name };

  const reviews = await db.select({ id: review.id, title: review.title, status: review.status, smartphoneId: review.smartphoneId, author })
    .from(review).innerJoin(user, eq(review.authorId, user.id)).where(inList(review.id, ids("review")));
  for (const r of reviews) map.set(`review:${r.id}`, r);

  const comments = await db.select({
    id: reviewComment.id, content: reviewComment.content, createdAt: reviewComment.createdAt, reviewId: reviewComment.reviewId, author,
  }).from(reviewComment).innerJoin(user, eq(reviewComment.authorId, user.id)).where(inList(reviewComment.id, ids("comment")));
  for (const r of comments) map.set(`comment:${r.id}`, r);

  const photos = await db.select({
    id: photo.id, status: photo.status, storageUrl: photo.storageUrl, cameraId: photo.cameraId, smartphoneId: camera.smartphoneId, uploader: author,
  }).from(photo).innerJoin(camera, eq(photo.cameraId, camera.id)).innerJoin(user, eq(photo.uploaderId, user.id))
    .where(inList(photo.id, ids("photo")));
  for (const { storageUrl, ...p } of photos) {
    if (p.status === "deleted") continue; // wiersz zostaje, ale pliku już nie ma
    const isPublic = p.status === "verified";
    map.set(`photo:${p.id}`, {
      ...p, url: mediaUrl(storageUrl, isPublic),
      thumbUrl: variantUrl(storageUrl, "w480", isPublic), mediumUrl: variantUrl(storageUrl, "w1280", isPublic),
    });
  }

  // telefon scalony po zgłoszeniu: pokazujemy ten, do którego trafił
  const phoneIds = ids("phone");
  const current = await currentPhoneIds(phoneIds);
  const phones = await phoneSummaries(current);
  for (const [i, id] of phoneIds.entries()) {
    const phone = phones.get(current[i]!);
    if (phone) map.set(`phone:${id}`, phone);
  }
  return map;
}

// ?status=open (domyślnie) | resolved | dismissed, ?page=, ?limit= (domyślnie 20, maks. 100).
// Najpierw rzeczy z największą liczbą otwartych zgłoszeń, potem najdłużej czekające; zgłoszenia tej samej rzeczy obok siebie.
adminReportsRouter.get("/", async (c) => {
  const status = (c.req.query("status") ?? "open") as ReportStatus;
  if (!REPORT_STATUSES.includes(status)) {
    return fail(c, 400, "INVALID_STATUS", `status must be one of: ${REPORT_STATUSES.join(", ")}`);
  }
  const { page, limit, offset } = clampPage(c, 20, 100);

  const open = db.select({
    targetType: report.targetType, targetId: report.targetId,
    n: sql<number>`count(*)`.as("n"), since: sql<number>`min(${report.createdAt})`.as("since"),
  }).from(report).where(eq(report.status, "open")).groupBy(report.targetType, report.targetId).as("open_reports");
  const reportCount = sql<number>`coalesce(${open.n}, 0)`;

  const rows = await db.select({ report, reportCount }).from(report)
    .leftJoin(open, and(eq(open.targetType, report.targetType), eq(open.targetId, report.targetId)))
    .where(eq(report.status, status))
    .orderBy(desc(reportCount), asc(sql`coalesce(${open.since}, ${report.createdAt})`),
      asc(report.targetType), asc(report.targetId), asc(report.createdAt), asc(report.id))
    .limit(limit).offset(offset);
  const total = (await db.select({ n: sql<number>`count(*)` }).from(report).where(eq(report.status, status)))[0]?.n ?? 0;

  const targets = await targetsOf(rows.map((r) => r.report));
  const people = [...new Set(rows.flatMap((r) => [r.report.reporterId, r.report.resolvedBy]).filter((id) => id !== null))];
  const names = new Map((await db.select({ id: user.id, name: user.name }).from(user).where(inList(user.id, people))).map((u) => [u.id, u]));

  return c.json({
    data: rows.map(({ report: { reporterId, resolvedBy, ...r }, reportCount: n }) => ({
      ...r,
      reportCount: n,
      reporter:    names.get(reporterId) ?? null,
      resolvedBy:  resolvedBy ? names.get(resolvedBy) ?? null : null,
      target:      targets.get(targetKey(r)) ?? null,
    })),
    page, limit, total,
  });
});

// Zamknięcie zgłoszenia: { status: "resolved" | "dismissed" }. Usunięcie samej treści to osobne żądanie.
adminReportsRouter.patch("/:id", limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  const body = await c.req.json<{ status?: unknown }>().catch(() => null);
  const status = body?.status;
  if (status !== "resolved" && status !== "dismissed") {
    return fail(c, 400, "INVALID_STATUS", "status must be resolved or dismissed");
  }

  // warunek na status w samym zapisie: z dwóch moderatorów naraz zamyka tylko pierwszy
  const closed = await db.update(report).set({ status, resolvedBy: c.get("user").id, resolvedAt: new Date() })
    .where(and(eq(report.id, id), eq(report.status, "open"))).returning({ id: report.id });
  if (closed.length === 0) {
    const exists = (await db.select({ id: report.id }).from(report).where(eq(report.id, id))).length > 0;
    return exists
      ? fail(c, 409, "REPORT_ALREADY_CLOSED", "This report has already been closed")
      : fail(c, 404, "REPORT_NOT_FOUND", "Report not found");
  }
  return c.json({ ok: true, status });
});

export { adminReportsRouter };
