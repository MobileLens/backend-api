import { and, eq, lt, sql } from "drizzle-orm";
import type { Context, Next } from "hono";
import { db } from "../db/index.js";
import { dailyUsage } from "../db/schema.js";
import { PER_DAY, STAFF_MULTIPLIER } from "../lib/limits.js";
import { isStaff, logLimitOnce, tooMany } from "../lib/rateLimit.js";

export type DailyAction = keyof typeof PER_DAY;
type Who = { id: string; role?: string | null };

/** Doba limitów w UTC, np. "2026-12-22". */
export const usageDay = (now = new Date()) => now.toISOString().slice(0, 10);

/** Sekundy do północy UTC, czyli do odnowienia limitów dziennych. */
export function secondsToNextDay(now = Date.now()): number {
  const day = 24 * 3600 * 1000;
  return Math.max(1, Math.ceil((day - (now % day)) / 1000));
}

const key = (userId: string, action: DailyAction, day: string) =>
  and(eq(dailyUsage.userId, userId), eq(dailyUsage.day, day), eq(dailyUsage.action, action));

/**
 * Zajmuje `n` użyć (i `bytes`) z dziennego limitu. false = limit wyczerpany, licznik się wtedy nie zmienia.
 * Sprawdzenie i zapis to jedno zapytanie, więc równoległe żądania nie przekroczą limitu. 
 * Wołać przed atomically (nie w środku, bo tamta funkcja może zostać powtórzona) i oddać użycie, gdy zapis się nie uda.
 */
export async function takeDaily(user: Who, action: DailyAction, opts: { n?: number; bytes?: number; day?: string } = {}): Promise<boolean> {
  const { n = 1, bytes = 0, day = usageDay() } = opts;
  const rule: { max: number; maxBytes?: number } = PER_DAY[action];
  const times = isStaff(user.role) ? STAFF_MULTIPLIER : 1;
  const max = rule.max * times;
  const maxBytes = rule.maxBytes === undefined ? Number.MAX_SAFE_INTEGER : rule.maxBytes * times;
  if (n > max || bytes > maxBytes) return false;
  const rows = await db.insert(dailyUsage)
    .values({ userId: user.id, day, action, count: n, bytes })
    .onConflictDoUpdate({
      target: [dailyUsage.userId, dailyUsage.day, dailyUsage.action],
      set: { count: sql`${dailyUsage.count} + ${n}`, bytes: sql`${dailyUsage.bytes} + ${bytes}` },
      setWhere: sql`${dailyUsage.count} + ${n} <= ${max} AND ${dailyUsage.bytes} + ${bytes} <= ${maxBytes}`,
    })
    .returning({ count: dailyUsage.count });
  if (rows.length > 0) return true;
  logLimitOnce(`${action} user:${user.id}`, secondsToNextDay());
  return false;
}

/** Oddaje użycie, gdy operacja się nie udała (np. błąd walidacji). `day` = dzień zajęcia, bo żądanie może trwać przez północ. */
export async function giveBackDaily(userId: string, action: DailyAction, day = usageDay(), n = 1): Promise<void> {
  await db.update(dailyUsage).set({ count: sql`${dailyUsage.count} - ${n}` })
    .where(and(key(userId, action, day), sql`${dailyUsage.count} >= ${n}`));
}

/** Poprawia bajty zajęte w takeDaily, gdy prawdziwy rozmiar jest znany dopiero po odebraniu pliku (`bytes` może być ujemne). `day` = dzień zajęcia. */
export async function addDailyBytes(userId: string, action: DailyAction, bytes: number, day: string): Promise<void> {
  await db.update(dailyUsage).set({ bytes: sql`${dailyUsage.bytes} + ${bytes}` })
    .where(and(key(userId, action, day), sql`${dailyUsage.bytes} + ${bytes} >= 0`));
}

/** Limit dzienny jako middleware (po requireAuth). Nieudane żądanie (status >= 400) nie zużywa limitu. */
export function limitDaily(action: DailyAction) {
  return async (c: Context<any, any, any>, next: Next) => {
    const user = c.get("user") as Who;
    const day = usageDay();
    if (!(await takeDaily(user, action, { day }))) return tooMany(c, secondsToNextDay());
    await next();
    if (c.res.status >= 400) await giveBackDaily(user.id, action, day);
  };
}

/** Wiersze starsze niż tydzień nie są już potrzebne. */
export async function deleteOldUsage(now = Date.now()): Promise<number> {
  return (await db.delete(dailyUsage).where(lt(dailyUsage.day, usageDay(new Date(now - 7 * 24 * 3600 * 1000))))).meta.changes;
}
