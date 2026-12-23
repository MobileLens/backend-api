import { and, eq, isNull, notExists, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { atomically, type Writes } from "../db/atomically.js";
import { db } from "../db/index.js";
import { brand, dailyUsage, smartphone } from "../db/schema.js";
import { NEW_BRANDS_PER_DAY_ALL } from "../lib/limits.js";
import { brandKey, cleanName, naturalKey } from "../lib/names.js";
import { isStaff, logLimitOnce } from "../lib/rateLimit.js";
import { deleteFiles } from "./cameraDeletion.js";
import { cachedFixed } from "./catalogueCache.js";
import { giveBackDaily, takeDaily, usageDay, secondsToNextDay } from "./dailyUsage.js";
import { abandonedPicture } from "./pictures.js";

export const BRAND_NAME_MAX = 128;

export type BrandCounts = { phoneCount: number; verifiedPhoneCount: number };
const NO_PHONES: BrandCounts = { phoneCount: 0, verifiedPhoneCount: 0 };

/** Number of phones of each brand that has any; the other brands have zeros (countsOf). */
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
 * Ids of brands with this name (ignoring letter case, invisible characters and spaces), the right one first.
 * More than one only when duplicates remain from before the key existed: they don't have it.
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

/** Row of a new brand, ready to save. */
export const newBrand = (name: string, logoUrl: string | null, addedBy: string) => {
  const clean = cleanName(name);
  return { id: randomUUID(), name: clean, logoUrl, nameKey: brandKey(name), sortKey: naturalKey(clean), addedBy, createdAt: new Date() };
};

/** Adds a brand. null = a brand with this name already exists (decided by the unique index, not an earlier check). */
export async function addBrand(name: string, logoUrl: string | null, addedBy: string) {
  const row = newBrand(name, logoUrl, addedBy);
  return (await db.insert(brand).values(row).onConflictDoNothing().returning({ id: brand.id })).length > 0 ? row : null;
}

/**
 * Takes a place in the daily limit of new brands: the user's, and that of all ordinary users together.
 * If the brand isn't created after all, it has to be given back (giveBackDaily "brand").
 */
export async function takeNewBrand(user: { id: string; role?: string | null }): Promise<boolean> {
  if (isStaff(user.role)) return true;
  const day = usageDay();
  if (!(await takeDaily(user, "brand", { day }))) return false;
  // the sum already includes this use, so parallel requests can at most refuse one too many
  const today = (await db.select({ n: sql<number>`coalesce(sum(${dailyUsage.count}), 0)` }).from(dailyUsage)
    .where(and(eq(dailyUsage.day, day), eq(dailyUsage.action, "brand"))))[0]?.n ?? 0;
  if (today <= NEW_BRANDS_PER_DAY_ALL) return true;
  logLimitOnce("brand all users", secondsToNextDay());
  await giveBackDaily(user.id, "brand", day);
  return false;
}

const hasNoPhones = (brandId: string) =>
  notExists(db.select({ one: sql`1` }).from(smartphone).where(eq(smartphone.brandId, brandId)));

/** Deletes a brand that has no phones, together with its logo. false = it has phones or doesn't exist. */
export async function deleteEmptyBrand(brandId: string): Promise<boolean> {
  const files = await atomically(["catalogue"], async (w) => {
    const row = (await db.select({ logoUrl: brand.logoUrl }).from(brand).where(and(eq(brand.id, brandId), hasNoPhones(brandId))))[0];
    if (!row) return null;
    w.add(db.delete(brand).where(eq(brand.id, brandId)));
    return abandonedPicture(row.logoUrl, brandId);
  });
  if (!files) return false;
  await deleteFiles(files);
  return true;
}

/**
 * After a phone is deleted, merged or moved (in the same write, after it): a brand that lost its last
 * phone and has no logo goes with it. Brands with a logo were added by a moderator, so they stay.
 */
export function dropBrandIfAbandoned(w: Writes, brandId: string): void {
  w.add(db.delete(brand).where(and(
    eq(brand.id, brandId), or(isNull(brand.logoUrl), eq(brand.logoUrl, "")), hasNoPhones(brandId),
  )));
}
