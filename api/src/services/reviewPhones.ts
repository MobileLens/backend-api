import { asc, eq, sql } from "drizzle-orm";
import type { Writes } from "../db/atomically.js";
import { inList, insertRows } from "../db/helpers.js";
import { db } from "../db/index.js";
import { review, reviewMedia, reviewSmartphone, smartphone } from "../db/schema.js";
import { currentPhoneIds } from "./phoneRedirects.js";

// Recenzja porównawcza dotyczy kilku telefonów. Telefon główny (pierwszy) jest też w review.smartphone_id,
// więc stare zapytania i klienci, którzy znają tylko `smartphoneId`, działają bez zmian.

export const MAX_REVIEW_PHONES = 5;

/**
 * Lista telefonów z treści żądania: `smartphoneIds` (pierwszy = główny) i/lub `smartphoneId`.
 * Gdy podane oba, `smartphoneId` jest głównym, a reszta listy dochodzi za nim. Bez duplikatów.
 * Telefon scalony z innym (np. w szkicu zapisanym w aplikacji) jest zastępowany tym, do którego trafił.
 * Zwraca null, gdy lista jest niepoprawna; [] gdy nie podano żadnego telefonu.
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
    // koniec od razu po przekroczeniu limitu
    for (const v of smartphoneIds) if (!add(v) || out.length > MAX_REVIEW_PHONES) return null;
  }
  return out.length > MAX_REVIEW_PHONES ? null : [...new Set(await currentPhoneIds(out))];
}

/** Które z podanych telefonów nie istnieją. */
export async function missingPhones(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const found = new Set((await db.select({ id: smartphone.id }).from(smartphone).where(inList(smartphone.id, ids))).map((r) => r.id));
  return ids.filter((id) => !found.has(id));
}

/** Zapisuje telefony recenzji (kolejność = pozycja) i ustawia telefon główny. */
export function setReviewPhones(w: Writes, reviewId: string, ids: string[]): void {
  w.add(
    db.delete(reviewSmartphone).where(eq(reviewSmartphone.reviewId, reviewId)),
    ...insertRows(reviewSmartphone, ids.map((smartphoneId, position) => ({ reviewId, smartphoneId, position }))),
    db.update(review).set({ smartphoneId: ids[0]! }).where(eq(review.id, reviewId)),
  );
}

/** Telefony recenzji w kolejności (główny pierwszy); mapa reviewId -> lista id. */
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

/** Warunek SQL: recenzja dotyczy telefonu (jako głównego albo porównywanego). */
export function reviewMentionsPhone(phoneId: string) {
  return sql`(${review.smartphoneId} = ${phoneId} OR ${review.id} IN (SELECT ${reviewSmartphone.reviewId} FROM ${reviewSmartphone} WHERE ${reviewSmartphone.smartphoneId} = ${phoneId}))`;
}

/**
 * Scalanie telefonów (wewnątrz atomically z grupą reviews): w recenzjach telefon `sourceId` zastępuje `targetId`.
 * Recenzja, która porównywała oba, ma go raz, a telefon główny zawsze jest pierwszy.
 */
export async function mergeReviewPhones(w: Writes, targetId: string, sourceId: string): Promise<void> {
  const affected = await db.selectDistinct({ id: review.id, main: review.smartphoneId }).from(review)
    .innerJoin(reviewSmartphone, eq(reviewSmartphone.reviewId, review.id)).where(eq(reviewSmartphone.smartphoneId, sourceId));
  const lists = await phonesOfReviews(affected.map((r) => r.id));
  const replaced = (id: string) => (id === sourceId ? targetId : id);
  for (const { id, main } of affected) {
    setReviewPhones(w, id, [...new Set([main, ...lists.get(id)!].map(replaced))]);
  }
  // recenzja bez wierszy w review_smartphone (nie powinno takich być, ale telefon źródłowy zabrałby ją ze sobą)
  w.add(db.update(review).set({ smartphoneId: targetId }).where(eq(review.smartphoneId, sourceId)));
}

/**
 * Przed usunięciem telefonu (wewnątrz atomically z grupą reviews): recenzje porównawcze, w których był głównym, dostają
 * nowy telefon główny (następny z listy) i zostają. Zwraca pliki recenzji, które znikną razem z telefonem
 * (recenzje tylko o nim), żeby można je było usunąć.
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
