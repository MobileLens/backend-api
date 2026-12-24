import { inArray, lt, sql, type SQL } from "drizzle-orm";
import { db } from "../db/index.js";
import { rawStatement } from "../db/helpers.js";
import { phoneViewDay, phoneViewPending, smartphone } from "../db/schema.js";
import { usageDay } from "./dailyUsage.js";

// Views wait in phone_view_pending and every 5 minutes (index.ts) go to smartphone.view_count and phone_view_day. Each write changes
// viewCount, and with it the ETag of the phone and lists, so saving them right away would spoil the 304 answers.

const DAY = 24 * 3600 * 1000;
const TRENDING_DAYS = 30;
const KEPT_DAYS = 90; // more than TRENDING_DAYS, so that the period can be made longer

/** The phone's views in the last TRENDING_DAYS days, today included. */
export const recentViews = (now = Date.now()): SQL<number> => sql<number>`(SELECT COALESCE(SUM(d.n), 0) FROM ${phoneViewDay} d
  WHERE d.smartphone_id = ${smartphone.id} AND d.day >= ${usageDay(new Date(now - (TRENDING_DAYS - 1) * DAY))})`;

/** Call it only for an existing phone. */
export async function addView(smartphoneId: string): Promise<void> {
  await db.insert(phoneViewPending).values({ smartphoneId, n: 1 })
    .onConflictDoUpdate({ target: phoneViewPending.smartphoneId, set: { n: sql`${phoneViewPending.n} + 1` } });
}

/** Adds the waiting views; returns the number of phones. All queries are one write, so nothing is lost or counted twice. */
export async function flushViews(now = new Date()): Promise<number> {
  const [, , flushed] = await db.batch([
    // "WHERE true": without it SQLite reads ON CONFLICT as a join condition
    rawStatement(sql`INSERT INTO ${phoneViewDay} (smartphone_id, day, n)
      SELECT smartphone_id, ${usageDay(now)}, n FROM ${phoneViewPending} WHERE true
      ON CONFLICT (smartphone_id, day) DO UPDATE SET n = n + excluded.n`),
    db.update(smartphone)
      .set({ viewCount: sql`${smartphone.viewCount} + (SELECT p.n FROM ${phoneViewPending} p WHERE p.smartphone_id = ${smartphone.id})` })
      .where(inArray(smartphone.id, db.select({ id: phoneViewPending.smartphoneId }).from(phoneViewPending))),
    db.delete(phoneViewPending).returning({ id: phoneViewPending.smartphoneId }),
  ]);
  return flushed.length;
}

export async function deleteOldViewDays(now = Date.now()): Promise<number> {
  return (await db.delete(phoneViewDay).where(lt(phoneViewDay.day, usageDay(new Date(now - KEPT_DAYS * DAY))))).meta.changes;
}
