import { and, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import { db, optimizeDatabase } from "../db/index.js";
import { notification, session, verification, visitLog } from "../db/schema.js";
import { deleteOldUsage } from "./dailyUsage.js";
import { removeAbandonedReviewImages } from "./reviewImageCleanup.js";

const DAY = 24 * 3600 * 1000;
const BATCH = 5000;

/** Oddaje sterowanie, żeby żądania czekające w kolejce nie stały za całym sprzątaniem (zapytania blokują proces). */
const letRequestsIn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Usuwa partiami po BATCH wierszy, aż nic nie zostanie. */
async function inBatches(deleteBatch: () => number): Promise<number> {
  let total = 0;
  for (;;) {
    const n = deleteBatch();
    total += n;
    if (n < BATCH) return total;
    await letRequestsIn();
  }
}

/** Sprzątanie raz na dobę. Błąd jednego zadania nie zatrzymuje pozostałych. */
export async function runDailyMaintenance(now = Date.now()): Promise<Record<string, number>> {
  const ago = (days: number) => new Date(now - days * DAY);
  const jobs: Record<string, () => number | Promise<number>> = {
    sessions:      () => inBatches(() => db.delete(session).where(inArray(session.id,
      db.select({ id: session.id }).from(session).where(lt(session.expiresAt, new Date(now))).limit(BATCH))).run().changes),
    verifications: () => inBatches(() => db.delete(verification).where(inArray(verification.id,
      db.select({ id: verification.id }).from(verification).where(lt(verification.expiresAt, new Date(now))).limit(BATCH))).run().changes),
    // przeczytane po 90 dniach, nieprzeczytane po roku
    notifications: () => inBatches(() => db.delete(notification).where(inArray(notification.id,
      db.select({ id: notification.id }).from(notification).where(or(
        and(isNotNull(notification.readAt), lt(notification.createdAt, ago(90))),
        and(isNull(notification.readAt), lt(notification.createdAt, ago(365))),
      )).limit(BATCH))).run().changes),
    // do statystyk 24 h / tydzień starsze wizyty nie są potrzebne
    visits:        () => db.delete(visitLog).where(lt(visitLog.visitedAt, ago(90))).run().changes,
    dailyUsage:    () => deleteOldUsage(now),
    reviewImages:  () => removeAbandonedReviewImages(now),
  };
  const removed: Record<string, number> = {};
  for (const [name, job] of Object.entries(jobs)) {
    try { removed[name] = await job(); }
    catch (err) { console.error(`[maintenance] ${name} failed:`, err); }
    await letRequestsIn();
  }
  optimizeDatabase();
  const parts = Object.entries(removed).filter(([, n]) => n > 0).map(([k, n]) => `${k}: ${n}`);
  if (parts.length) console.log(`[maintenance] removed ${parts.join(", ")}`);
  return removed;
}
