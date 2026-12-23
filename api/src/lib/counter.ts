import { createHash } from "node:crypto";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { counter } from "../db/schema.js";
import type { Rule } from "./limits.js";

// Exact time window counters in D1, shared by all Worker instances. Per-minute limits are in lib/rateLimit.ts.

const SALT = process.env["BETTER_AUTH_SECRET"] ?? "dev-only-insecure-secret";

/** The keys hold IP addresses and e-mails, and the table goes into backups, so we store only a hash. */
const stored = (key: string) => createHash("sha256").update(`${key}|${SALT}`).digest("base64url").slice(0, 32);

const secondsLeft = (resetAt: number, now: number) => Math.max(1, Math.ceil((resetAt - now) / 1000));

/**
 * Takes one place in a limit. null = allowed; a number = refused (nothing taken), that many seconds until the window ends.
 * The check and the write are one query, so parallel requests can't exceed the limit.
 */
export async function take(key: string, rule: Rule, now = Date.now()): Promise<number | null> {
  const k = stored(key), resetAt = now + rule.windowMs;
  const taken = await db.insert(counter).values({ key: k, count: 1, resetAt }).onConflictDoUpdate({
    target: counter.key,
    set: {
      count: sql`CASE WHEN ${counter.resetAt} <= ${now} THEN 1 ELSE ${counter.count} + 1 END`,
      resetAt: sql`CASE WHEN ${counter.resetAt} <= ${now} THEN ${resetAt} ELSE ${counter.resetAt} END`,
    },
    setWhere: sql`${counter.resetAt} <= ${now} OR ${counter.count} < ${rule.max}`,
  }).returning({ count: counter.count });
  if (taken.length > 0) return null;
  const row = (await db.select({ resetAt: counter.resetAt }).from(counter).where(eq(counter.key, k)))[0];
  return row ? secondsLeft(row.resetAt, now) : 1;
}

/** Gives back a place taken by take(). */
export async function release(key: string): Promise<void> {
  await db.update(counter).set({ count: sql`${counter.count} - 1` }).where(and(eq(counter.key, stored(key)), gt(counter.count, 0)));
}

export async function clearCounter(key: string): Promise<void> {
  await db.delete(counter).where(eq(counter.key, stored(key)));
}

/** Counters of finished windows; called once a day. */
export async function deleteExpiredCounters(now = Date.now()): Promise<number> {
  return (await db.delete(counter).where(lt(counter.resetAt, now)).returning({ key: counter.key })).length;
}
