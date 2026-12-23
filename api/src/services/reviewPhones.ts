import { asc, eq, sql } from "drizzle-orm";
import type { Writes } from "../db/atomically.js";
import { inList, insertRows } from "../db/helpers.js";
import { db } from "../db/index.js";
import { review, reviewMedia, reviewSmartphone, smartphone } from "../db/schema.js";
import { currentPhoneIds } from "./phoneRedirects.js";

// A comparison review concerns several phones. The main phone (the first) is also in review.smartphone_id,
// so old queries, and clients that only know `smartphoneId`, work unchanged.

export const MAX_REVIEW_PHONES = 5;

/**
 * List of phones from the request body: `smartphoneIds` (the first = the main one) and/or `smartphoneId`.
 * When both are given, `smartphoneId` is the main one and the rest of the list follows it. No duplicates.
 * A phone merged into another (e.g. in a draft saved in the app) is replaced with the one it went to.
 * Returns null when the list is invalid; [] when no phone was given.
 */
export async function parseReviewPhones(smartphoneId: unknown, smartphoneIds: unknown): Promise<string[] | null> {
  const out: string[] = [];
  const add = (v: unknown) => {
    if (typeof v !== "string" || v.length === 0 || v.length > 64) return false;
    if (!out.includes(v)) out.push(v);
    return true;
  };
  if (smartphoneId !== undefined && smartphoneId !== null && !add(smartphoneId)) return null;
  if (smartphoneIds !== undefined && smartphoneIds !== null) {
    if (!Array.isArray(smartphoneIds) || smartphoneIds.length === 0) return null;
    // stop as soon as the limit is exceeded
    for (const v of smartphoneIds) if (!add(v) || out.length > MAX_REVIEW_PHONES) return null;
  }
  return out.length > MAX_REVIEW_PHONES ? null : [...new Set(await currentPhoneIds(out))];
}

/** Which of the given phones don't exist. */
export async function missingPhones(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const found = new Set((await db.select({ id: smartphone.id }).from(smartphone).where(inList(smartphone.id, ids))).map((r) => r.id));
  return ids.filter((id) => !found.has(id));
}

/** Saves the review's phones (order = position) and sets the main phone. */
export function setReviewPhones(w: Writes, reviewId: string, ids: string[]): void {
  w.add(
    db.delete(reviewSmartphone).where(eq(reviewSmartphone.reviewId, reviewId)),
    ...insertRows(reviewSmartphone, ids.map((smartphoneId, position) => ({ reviewId, smartphoneId, position }))),
    db.update(review).set({ smartphoneId: ids[0]! }).where(eq(review.id, reviewId)),
  );
}

/** The reviews' phones in order (the main one first); a map reviewId -> list of ids. */
export async function phonesOfReviews(reviewIds: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (reviewIds.length === 0) return map;
  const rows = await db.select().from(reviewSmartphone).where(inList(reviewSmartphone.reviewId, reviewIds))
    .orderBy(asc(reviewSmartphone.reviewId), asc(reviewSmartphone.position));
  for (const r of rows) {
    const list = map.get(r.reviewId) ?? [];
    list.push(r.smartphoneId);
    map.set(r.reviewId, list);
  }
  return map;
}

/** SQL condition: the review concerns the phone (as the main or a compared one). */
export function reviewMentionsPhone(phoneId: string) {
  return sql`(${review.smartphoneId} = ${phoneId} OR ${review.id} IN (SELECT ${reviewSmartphone.reviewId} FROM ${reviewSmartphone} WHERE ${reviewSmartphone.smartphoneId} = ${phoneId}))`;
}

/**
 * Merging phones (inside atomically with the reviews group): in reviews, `targetId` replaces the phone `sourceId`.
 * A review that compared both has it once, and the main phone is always first.
 */
export async function mergeReviewPhones(w: Writes, targetId: string, sourceId: string): Promise<void> {
  const affected = await db.selectDistinct({ id: review.id, main: review.smartphoneId }).from(review)
    .innerJoin(reviewSmartphone, eq(reviewSmartphone.reviewId, review.id)).where(eq(reviewSmartphone.smartphoneId, sourceId));
  const lists = await phonesOfReviews(affected.map((r) => r.id));
  const replaced = (id: string) => (id === sourceId ? targetId : id);
  for (const { id, main } of affected) {
    setReviewPhones(w, id, [...new Set([main, ...lists.get(id)!].map(replaced))]);
  }
  // a review without rows in review_smartphone (there shouldn't be any, but the source phone would take it along)
  w.add(db.update(review).set({ smartphoneId: targetId }).where(eq(review.smartphoneId, sourceId)));
}

/**
 * Before a phone is deleted (inside atomically with the reviews group): comparison reviews in which it was the main one get
 * a new main phone (the next in the list) and stay. Returns the files of reviews that will go with the phone
 * (reviews only about it), so that they can be deleted.
 */
export async function detachPhoneFromReviews(w: Writes, phoneId: string): Promise<string[]> {
  const mains = (await db.select({ id: review.id }).from(review).where(eq(review.smartphoneId, phoneId))).map((r) => r.id);
  const lists = await phonesOfReviews(mains);
  const doomed: string[] = [];
  for (const id of mains) {
    const rest = (lists.get(id) ?? []).filter((p) => p !== phoneId);
    if (rest.length === 0) doomed.push(id);
    else setReviewPhones(w, id, rest);
  }
  if (doomed.length === 0) return [];
  return (await db.select({ u: reviewMedia.storageUrl }).from(reviewMedia).where(inList(reviewMedia.reviewId, doomed))).map((r) => r.u);
}
