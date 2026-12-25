import { and, inArray, isNotNull, isNull, lt, ne, or } from "drizzle-orm";
import { db } from "../db/index.js";
import { deleteExpiredCounters } from "../lib/counter.js";
import { notification, report, roleChangeLog, session, userBan, verification, visitLog } from "../db/schema.js";
import { deleteOldBugReports } from "./bugReports.js";
import { deleteOldUsage } from "./dailyUsage.js";
import { deleteOldViewDays } from "./phoneViews.js";
import { removeAbandonedReviewImages } from "./reviewImageCleanup.js";
import { deleteOldStaffActions } from "./staffActions.js";

const DAY = 24 * 3600 * 1000;
const BATCH = 1000; // one large deletion would block the database for other requests

// promised in the privacy policy (frontend-web/src/legal)
const MODERATION_YEARS = 3;
const BUG_REPORT_YEARS = 1;

/** The same date and time `years` earlier. 29 February becomes the 28th, so that nothing is deleted a day early. */
function yearsBefore(now: number, years: number): Date {
  const date = new Date(now);
  const month = date.getUTCMonth();
  date.setUTCFullYear(date.getUTCFullYear() - years);
  if (date.getUTCMonth() !== month) date.setUTCDate(0);
  return date;
}

/** Deletes in batches of BATCH rows until nothing is left. */
async function inBatches(deleteBatch: () => PromiseLike<unknown[]>): Promise<number> {
  let total = 0;
  for (;;) {
    const n = (await deleteBatch()).length;
    total += n;
    if (n < BATCH) return total;
  }
}

/** Cleanup once a day. An error in one job doesn't stop the others. */
export async function runDailyMaintenance(now = Date.now()): Promise<Record<string, number>> {
  const ago = (days: number) => new Date(now - days * DAY);
  const moderationCutoff = yearsBefore(now, MODERATION_YEARS);
  const jobs: Record<string, () => Promise<number>> = {
    sessions:      () => inBatches(() => db.delete(session).where(inArray(session.id,
      db.select({ id: session.id }).from(session).where(lt(session.expiresAt, new Date(now))).limit(BATCH))).returning({ id: session.id })),
    verifications: () => inBatches(() => db.delete(verification).where(inArray(verification.id,
      db.select({ id: verification.id }).from(verification).where(lt(verification.expiresAt, new Date(now))).limit(BATCH))).returning({ id: verification.id })),
    // read ones after 90 days, unread ones after a year
    notifications: () => inBatches(() => db.delete(notification).where(inArray(notification.id,
      db.select({ id: notification.id }).from(notification).where(or(
        and(isNotNull(notification.readAt), lt(notification.createdAt, ago(90))),
        and(isNull(notification.readAt), lt(notification.createdAt, ago(365))),
      )).limit(BATCH))).returning({ id: notification.id })),
    // open reports are still waiting for a moderator, so they stay
    reports:       () => inBatches(() => db.delete(report).where(inArray(report.id,
      db.select({ id: report.id }).from(report).where(and(ne(report.status, "open"), lt(report.resolvedAt, moderationCutoff)))
        .limit(BATCH))).returning({ id: report.id })),
    // a ban ends when it expires or is revoked, whichever comes first; one still in force has neither date in the past
    bans:          () => inBatches(() => db.delete(userBan).where(inArray(userBan.id,
      db.select({ id: userBan.id }).from(userBan).where(or(lt(userBan.expiresAt, moderationCutoff), lt(userBan.revokedAt, moderationCutoff)))
        .limit(BATCH))).returning({ id: userBan.id })),
    roleChanges:   () => inBatches(() => db.delete(roleChangeLog).where(inArray(roleChangeLog.id,
      db.select({ id: roleChangeLog.id }).from(roleChangeLog).where(lt(roleChangeLog.changedAt, moderationCutoff))
        .limit(BATCH))).returning({ id: roleChangeLog.id })),
    staffActions:  () => inBatches(() => deleteOldStaffActions(now, BATCH)),
    // the 24 h / week statistics don't need older visits
    visits:        async () => (await db.delete(visitLog).where(lt(visitLog.visitedAt, ago(90)))).meta.changes,
    dailyUsage:    () => deleteOldUsage(now),
    phoneViews:    () => deleteOldViewDays(now),
    counters:      () => deleteExpiredCounters(now),
    bugReports:    () => deleteOldBugReports(yearsBefore(now, BUG_REPORT_YEARS)),
    reviewImages:  () => removeAbandonedReviewImages(now),
  };
  const removed: Record<string, number> = {};
  for (const [name, job] of Object.entries(jobs)) {
    try { removed[name] = await job(); }
    catch (err) { console.error(`[maintenance] ${name} failed:`, err); }
  }
  const parts = Object.entries(removed).filter(([, n]) => n > 0).map(([k, n]) => `${k}: ${n}`);
  if (parts.length) console.log(`[maintenance] removed ${parts.join(", ")}`);
  return removed;
}
