import { and, eq, isNull, notExists, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { Writes } from "../db/atomically.js";
import { db } from "../db/index.js";
import { brand, dailyUsage, smartphone } from "../db/schema.js";
import { NEW_BRANDS_PER_DAY_ALL } from "../lib/limits.js";
import { brandKey, cleanName, naturalKey } from "../lib/names.js";
import { isStaff, logLimitOnce } from "../lib/rateLimit.js";
import { cachedFixed } from "./catalogueCache.js";
import { giveBackDaily, takeDaily, usageDay, secondsToNextDay } from "./dailyUsage.js";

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
 * Więcej niż jedna tylko wtedy, gdy zostały duplikaty sprzed wprowadzenia klucza: nie mają go.
 */
export async function brandIdsNamed(name: string): Promise<string[]> {
  const key = brandKey(name);
  if (!key) return [];
  const keyed = await db.select({ id: brand.id }).from(brand).where(eq(brand.nameKey, key));
  const duplicates = (await db.select({ id: brand.id, name: brand.name }).from(brand).where(isNull(brand.nameKey)))
    .filter((b) => brandKey(b.name) === key);
  return [...keyed, ...duplicates].map((b) => b.id);
}

export const findBrandId = async (name: string): Promise<string | null> => (await brandIdsNamed(name))[0] ?? null;

/** Wiersz nowej marki, gotowy do zapisania. */
export const newBrand = (name: string, logoUrl: string | null, addedBy: string) => {
  const clean = cleanName(name);
  return { id: randomUUID(), name: clean, logoUrl, nameKey: brandKey(name), sortKey: naturalKey(clean), addedBy, createdAt: new Date() };
};

/** Dodaje markę. null = marka o tej nazwie już jest (rozstrzyga indeks unikalny, nie wcześniejsze sprawdzenie). */
export async function addBrand(name: string, logoUrl: string | null, addedBy: string) {
  const row = newBrand(name, logoUrl, addedBy);
  return (await db.insert(brand).values(row).onConflictDoNothing().returning({ id: brand.id })).length > 0 ? row : null;
}

/**
 * Zajmuje miejsce w dziennym limicie nowych marek: użytkownika i wszystkich zwykłych użytkowników razem.
 * Gdy marka jednak nie powstanie, trzeba je oddać (giveBackDaily "brand").
 */
export async function takeNewBrand(user: { id: string; role?: string | null }): Promise<boolean> {
  if (isStaff(user.role)) return true;
  const day = usageDay();
  if (!(await takeDaily(user, "brand", { day }))) return false;
  // suma obejmuje już to użycie, więc równoległe żądania mogą co najwyżej odmówić o jedno za dużo
  const today = (await db.select({ n: sql<number>`coalesce(sum(${dailyUsage.count}), 0)` }).from(dailyUsage)
    .where(and(eq(dailyUsage.day, day), eq(dailyUsage.action, "brand"))))[0]?.n ?? 0;
  if (today <= NEW_BRANDS_PER_DAY_ALL) return true;
  logLimitOnce("brand all users", secondsToNextDay());
  await giveBackDaily(user.id, "brand", day);
  return false;
}

const hasNoPhones = (brandId: string) =>
  notExists(db.select({ one: sql`1` }).from(smartphone).where(eq(smartphone.brandId, brandId)));

/** Usuwa markę, która nie ma telefonów. false = ma telefony albo nie istnieje. */
export async function deleteEmptyBrand(brandId: string): Promise<boolean> {
  return (await db.delete(brand).where(and(eq(brand.id, brandId), hasNoPhones(brandId))).returning({ id: brand.id })).length > 0;
}

/**
 * Po usunięciu, scaleniu albo przeniesieniu telefonu (w tym samym zapisie, po nim): marka, która straciła ostatni
 * telefon i nie ma logo, znika razem z nim. Marki z logo dodał moderator, więc zostają.
 */
export function dropBrandIfAbandoned(w: Writes, brandId: string): void {
  w.add(db.delete(brand).where(and(
    eq(brand.id, brandId), or(isNull(brand.logoUrl), eq(brand.logoUrl, "")), hasNoPhones(brandId),
  )));
}
