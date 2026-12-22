import { and, eq, isNull, notExists, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db } from "../db/index.js";
import { brand, dailyUsage, smartphone } from "../db/schema.js";
import { NEW_BRANDS_PER_DAY_ALL } from "../lib/limits.js";
import { brandKey, cleanName } from "../lib/names.js";
import { isStaff, logLimitOnce } from "../lib/rateLimit.js";
import { cachedFixed } from "./catalogueCache.js";
import { takeDaily, usageDay, secondsToNextDay } from "./dailyUsage.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const BRAND_NAME_MAX = 128;

export type BrandCounts = { phoneCount: number; verifiedPhoneCount: number };
const NO_PHONES: BrandCounts = { phoneCount: 0, verifiedPhoneCount: 0 };

/** Liczba telefonów każdej marki, która ma jakieś telefony; reszta marek ma zera (countsOf). */
const loadCounts = async () => new Map((await db.select({
  brandId: smartphone.brandId,
  phoneCount: sql<number>`count(*)`,
  verifiedPhoneCount: sql<number>`count(${smartphone.verifiedBy})`,
}).from(smartphone).groupBy(smartphone.brandId)).map(({ brandId, ...counts }) => [brandId, counts]));

export async function brandCounts(): Promise<(brandId: string) => BrandCounts> {
  const counts = await cachedFixed("brandCounts", loadCounts);
  return (brandId) => counts.get(brandId) ?? NO_PHONES;
}

/**
 * Id marek o tej nazwie (bez względu na wielkość liter, niewidoczne znaki i spacje), właściwa pierwsza.
 * Więcej niż jedna tylko wtedy, gdy zostały duplikaty sprzed wprowadzenia klucza: nie mają go (backfillBrandKeys).
 */
export function brandIdsNamed(name: string, tx: Tx | typeof db = db): string[] {
  const key = brandKey(name);
  if (!key) return [];
  const keyed = tx.select({ id: brand.id }).from(brand).where(eq(brand.nameKey, key)).all();
  const duplicates = tx.select({ id: brand.id, name: brand.name }).from(brand).where(isNull(brand.nameKey)).all()
    .filter((b) => brandKey(b.name) === key);
  return [...keyed, ...duplicates].map((b) => b.id);
}

export const findBrandId = (name: string, tx: Tx | typeof db = db): string | null => brandIdsNamed(name, tx)[0] ?? null;

/** Dodaje markę. null = marka o tej nazwie już jest (rozstrzyga indeks unikalny, nie wcześniejsze sprawdzenie). */
export function addBrand(tx: Tx | typeof db, name: string, logoUrl: string | null, addedBy: string) {
  const row = { id: randomUUID(), name: cleanName(name), logoUrl, nameKey: brandKey(name), addedBy, createdAt: new Date() };
  return tx.insert(brand).values(row).onConflictDoNothing().run().changes > 0 ? row : null;
}

/** Zajmuje miejsce w dziennym limicie nowych marek: użytkownika i wszystkich zwykłych użytkowników razem. */
export function takeNewBrand(tx: Tx, user: { id: string; role?: string | null }): boolean {
  if (isStaff(user.role)) return true;
  const today = tx.select({ n: sql<number>`coalesce(sum(${dailyUsage.count}), 0)` }).from(dailyUsage)
    .where(and(eq(dailyUsage.day, usageDay()), eq(dailyUsage.action, "brand"))).all()[0]?.n ?? 0;
  if (today >= NEW_BRANDS_PER_DAY_ALL) {
    logLimitOnce("brand all users", secondsToNextDay());
    return false;
  }
  return takeDaily(user, "brand", {}, tx);
}

const hasNoPhones = (brandId: string) =>
  notExists(db.select({ one: sql`1` }).from(smartphone).where(eq(smartphone.brandId, brandId)));

/** Usuwa markę, która nie ma telefonów. false = ma telefony albo nie istnieje. */
export function deleteEmptyBrand(brandId: string): boolean {
  return db.delete(brand).where(and(eq(brand.id, brandId), hasNoPhones(brandId))).run().changes > 0;
}

/**
 * Po usunięciu, scaleniu albo przeniesieniu telefonu (w tej samej transakcji): marka, która straciła ostatni
 * telefon i nie ma logo, znika razem z nim. Marki z logo dodał moderator, więc zostają.
 */
export function dropBrandIfAbandoned(tx: Tx, brandId: string): void {
  tx.delete(brand).where(and(
    eq(brand.id, brandId), or(isNull(brand.logoUrl), eq(brand.logoUrl, "")), hasNoPhones(brandId),
  )).run();
}
