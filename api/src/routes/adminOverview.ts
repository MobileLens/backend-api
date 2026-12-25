import { Hono } from "hono";
import { eq, isNull, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { db } from "../db/index.js";
import { bugReport, camera, photo, report, review, smartphone } from "../db/schema.js";
import { hasRole, requireRole } from "../middleware/requireAuth.js";
import { clampPage } from "../lib/requests.js";
import { staffActions } from "../services/staffActions.js";
import type { HonoVariables } from "../types/honoTypes.js";

/** The first page of the admin panel: what is waiting, and what the staff decided lately. */
const adminOverviewRouter = new Hono<{ Variables: HonoVariables }>();

/** How many rows wait, and since when the longest. */
async function queue(table: SQLiteTable, where: SQL, since: SQLiteColumn) {
  const row = (await db.select({ count: sql<number>`count(*)`, oldest: sql<number | null>`min(${since})` }).from(table).where(where))[0];
  return { count: row?.count ?? 0, oldestAt: row?.oldest ? new Date(row.oldest * 1000) : null };
}

// The same conditions as in the lists of each queue. A review waits since its last change, which is when it was sent.
adminOverviewRouter.get("/queues", requireRole("moderator"), async (c) => {
  const [reports, bugReports, reviews, cameras, photos, phones] = await Promise.all([
    queue(report, eq(report.status, "open"), report.createdAt),
    queue(bugReport, eq(bugReport.status, "open"), bugReport.createdAt),
    queue(review, eq(review.status, "pending"), review.updatedAt),
    queue(camera, eq(camera.status, "pending"), camera.submittedAt),
    queue(photo, eq(photo.status, "pending"), photo.uploadDate),
    queue(smartphone, isNull(smartphone.verifiedBy), smartphone.createdAt),
  ]);
  return c.json({ reports, bugReports, reviews, cameras, photos, phones });
});

// ?page=, ?limit= (default 20, max 100), newest first.
adminOverviewRouter.get("/actions", requireRole("moderator"), async (c) => {
  const { page, limit, offset } = clampPage(c, 20, 100);
  const { data, total } = await staffActions({ isAdmin: hasRole(c.get("user").role, "admin"), limit, offset });
  return c.json({ data, page, limit, total });
});

export { adminOverviewRouter };
