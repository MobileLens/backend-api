import { createHash } from "node:crypto";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { counter } from "../db/schema.js";
import type { Rule } from "./limits.js";

// Dokładne liczniki okien czasowych w D1, wspólne dla wszystkich instancji Workera. Limity na minutę są w lib/rateLimit.ts.

const SALT = process.env["BETTER_AUTH_SECRET"] ?? "dev-only-insecure-secret";

/** W kluczach są adresy IP i e-mail, a tabela trafia do kopii zapasowych, więc zapisujemy tylko skrót. */
const stored = (key: string) => createHash("sha256").update(`${key}|${SALT}`).digest("base64url").slice(0, 32);

const secondsLeft = (resetAt: number, now: number) => Math.max(1, Math.ceil((resetAt - now) / 1000));

/**
 * Zajmuje jedno miejsce w limicie. null = wolno; liczba = odmowa (nic nie zajęto), tyle sekund do końca okna.
 * Sprawdzenie i zapis to jedno zapytanie, więc równoległe żądania nie przekroczą limitu.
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

/** Oddaje miejsce zajęte przez take(). */
export async function release(key: string): Promise<void> {
  await db.update(counter).set({ count: sql`${counter.count} - 1` }).where(and(eq(counter.key, stored(key)), gt(counter.count, 0)));
}

export async function clearCounter(key: string): Promise<void> {
  await db.delete(counter).where(eq(counter.key, stored(key)));
}

/** Liczniki zakończonych okien; wołane raz na dobę. */
export async function deleteExpiredCounters(now = Date.now()): Promise<number> {
  return (await db.delete(counter).where(lt(counter.resetAt, now)).returning({ key: counter.key })).length;
}
