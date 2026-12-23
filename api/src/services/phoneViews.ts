import { inArray, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { phoneViewPending, smartphone } from "../db/schema.js";

// Views wait in phone_view_pending and every 5 minutes (index.ts) go to smartphone.view_count. Each write changes
// viewCount, and with it the ETag of the phone and lists, so saving them right away would spoil the 304 answers.

/** Call it only for an existing phone. */
export async function addView(smartphoneId: string): Promise<void> {
  await db.insert(phoneViewPending).values({ smartphoneId, n: 1 })
    .onConflictDoUpdate({ target: phoneViewPending.smartphoneId, set: { n: sql`${phoneViewPending.n} + 1` } });
}

/** Adds the waiting views; returns the number of phones. Both queries are one write, so nothing is lost or counted twice. */
export async function flushViews(): Promise<number> {
  const [, flushed] = await db.batch([
    db.update(smartphone)
      .set({ viewCount: sql`${smartphone.viewCount} + (SELECT p.n FROM ${phoneViewPending} p WHERE p.smartphone_id = ${smartphone.id})` })
      .where(inArray(smartphone.id, db.select({ id: phoneViewPending.smartphoneId }).from(phoneViewPending))),
    db.delete(phoneViewPending).returning({ id: phoneViewPending.smartphoneId }),
  ]);
  return flushed.length;
}
