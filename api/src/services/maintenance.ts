import { and, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import { db } from "../db/index.js";
import { deleteExpiredCounters } from "../lib/counter.js";
import { notification, session, verification, visitLog } from "../db/schema.js";
import { deleteOldUsage } from "./dailyUsage.js";
import { removeAbandonedReviewImages } from "./reviewImageCleanup.js";

const DAY = 24 * 3600 * 1000;
const BATCH = 1000; // jedno duże usuwanie blokowałoby bazę dla pozostałych żądań

/** Usuwa partiami po BATCH wierszy, aż nic nie zostanie. */
async function inBatches(deleteBatch: () => PromiseLike<unknown[]>): Promise<number> {
  let total = 0;
  for (;;) {
    const n = (await deleteBatch()).length;
    total += n;
    if (n < BATCH) return total;
  }
}

/** Sprzątanie raz na dobę. Błąd jednego zadania nie zatrzymuje pozostałych. */
export async function runDailyMaintenance(now = Date.now()): Promise<Record<string, number>> {
  const ago = (days: number) => new Date(now - days * DAY);
  const jobs: Record<string, () => Promise<number>> = {
    sessions:      () => inBatches(() => db.delete(session).where(inArray(session.id,
      db.select({ id: session.id }).from(session).where(lt(session.expiresAt, new Date(now))).limit(BATCH))).returning({ id: session.id })),
    verifications: () => inBatches(() => db.delete(verification).where(inArray(verification.id,
      db.select({ id: verification.id }).from(verification).where(lt(verification.expiresAt, new Date(now))).limit(BATCH))).returning({ id: verification.id })),
    // przeczytane po 90 dniach, nieprzeczytane po roku
    notifications: () => inBatches(() => db.delete(notification).where(inArray(notification.id,
      db.select({ id: notification.id }).from(notification).where(or(
        and(isNotNull(notification.readAt), lt(notification.createdAt, ago(90))),
        and(isNull(notification.readAt), lt(notification.createdAt, ago(365))),
      )).limit(BATCH))).returning({ id: notification.id })),
    // do statystyk 24 h / tydzień starsze wizyty nie są potrzebne
    visits:        async () => (await db.delete(visitLog).where(lt(visitLog.visitedAt, ago(90)))).meta.changes,
    dailyUsage:    () => deleteOldUsage(now),
    counters:      () => deleteExpiredCounters(now),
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
