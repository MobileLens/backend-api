import { and, asc, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  brand, camera, cameraVideoMode, favorite, notification, report, review, smartphone, smartphoneBuildModel,
} from "../db/schema.js";
import { deleteStoredObject, publicUrl, variantUrl } from "../lib/storage.js";
import { dropBrandIfAbandoned } from "./brands.js";
import { takeDaily } from "./dailyUsage.js";
import { redirectPhone } from "./phoneRedirects.js";
import { flushViews } from "./phoneViews.js";
import { mergeReviewPhones } from "./reviewPhones.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// ── kody modelu (Build.MODEL / identyfikator iOS) ────────────────────────────────────────────────

export const MAX_BUILD_MODELS = 20;
const BUILD_MODEL_MAX_LEN = 128;

export const buildModelKey = (m: string) => m.trim().toLowerCase();

/** Waliduje listę kodów; usuwa duplikaty (bez względu na wielkość liter). null = błąd. */
export function parseBuildModels(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_BUILD_MODELS) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of raw) {
    if (typeof v !== "string") return null;
    const t = v.trim();
    if (!t || t.length > BUILD_MODEL_MAX_LEN) return null;
    if (seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out;
}

/** Telefon, do którego należy którykolwiek z kodów (pierwszy znaleziony), albo null. */
export function findPhoneIdByBuildModels(models: string[], tx: Tx | typeof db = db): string | null {
  if (models.length === 0) return null;
  return tx.select({ smartphoneId: smartphoneBuildModel.smartphoneId }).from(smartphoneBuildModel)
    .where(inArray(smartphoneBuildModel.buildModelKey, models.map(buildModelKey)))
    .orderBy(asc(smartphoneBuildModel.createdAt)).limit(1).all()[0]?.smartphoneId ?? null;
}

/** Zapisuje kody telefonu; kody przypisane już do jakiegoś telefonu są pomijane. Zwraca liczbę dodanych. */
export function insertBuildModels(tx: Tx, smartphoneId: string, models: string[], addedBy: string): number {
  if (models.length === 0) return 0;
  return tx.insert(smartphoneBuildModel)
    .values(models.map((m) => ({ buildModelKey: buildModelKey(m), buildModel: m, smartphoneId, addedBy, createdAt: new Date() })))
    .onConflictDoNothing().run().changes;
}

/**
 * Dopisuje do istniejącego telefonu kody, które nie są jeszcze przypisane do żadnego telefonu - najwyżej tyle,
 * na ile pozwala dzienny limit użytkownika (reszta jest po cichu pomijana). Zajęte kody nie zużywają limitu.
 */
export function attachFreeBuildModels(user: { id: string; role?: string | null }, smartphoneId: string, models: string[]): number {
  if (models.length === 0) return 0;
  return db.transaction((tx) => {
    const taken = new Set(tx.select({ key: smartphoneBuildModel.buildModelKey }).from(smartphoneBuildModel)
      .where(inArray(smartphoneBuildModel.buildModelKey, models.map(buildModelKey))).all().map((r) => r.key));
    const free = models.filter((m) => !taken.has(buildModelKey(m)));
    const allowed: string[] = [];
    for (const m of free) {
      if (!takeDaily(user, "build_model", {}, tx)) break;
      allowed.push(m);
    }
    return insertBuildModels(tx, smartphoneId, allowed, user.id);
  }, { behavior: "immediate" });
}

/** Pierwszy z kodów, który należy do INNEGO telefonu (konflikt przy ustawianiu listy kodów), albo null. */
export function buildModelConflict(tx: Tx, smartphoneId: string, models: string[]) {
  if (models.length === 0) return null;
  return tx.select({ buildModel: smartphoneBuildModel.buildModel, smartphoneId: smartphoneBuildModel.smartphoneId })
    .from(smartphoneBuildModel)
    .where(and(inArray(smartphoneBuildModel.buildModelKey, models.map(buildModelKey)), ne(smartphoneBuildModel.smartphoneId, smartphoneId)))
    .limit(1).all()[0] ?? null;
}

/**
 * Zastępuje listę kodów telefonu (wywołujący sprawdza wcześniej konflikty). Kody, które zostają, zachowują
 * autora i datę dodania; zmienić się może tylko ich pisownia.
 */
export function replaceBuildModels(tx: Tx, smartphoneId: string, models: string[], userId: string): void {
  const own = eq(smartphoneBuildModel.smartphoneId, smartphoneId);
  tx.delete(smartphoneBuildModel)
    .where(and(own, notInArray(smartphoneBuildModel.buildModelKey, models.map(buildModelKey)))).run();
  for (const m of models) {
    tx.update(smartphoneBuildModel).set({ buildModel: m }).where(and(own, eq(smartphoneBuildModel.buildModelKey, buildModelKey(m)))).run();
  }
  insertBuildModels(tx, smartphoneId, models, userId);
}

async function buildModelsOf(ids: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (ids.length === 0) return map;
  const rows = await db.select().from(smartphoneBuildModel)
    .where(inArray(smartphoneBuildModel.smartphoneId, ids))
    // kolejność dodania (rowid rozstrzyga kody zapisane w tej samej sekundzie)
    .orderBy(asc(smartphoneBuildModel.createdAt), asc(sql`${smartphoneBuildModel}.rowid`));
  for (const r of rows) map.set(r.smartphoneId, [...(map.get(r.smartphoneId) ?? []), r.buildModel]);
  return map;
}

// ── tryby wideo zbiorczo (jedno zapytanie zamiast jednego na aparat) ─────────────────────────────

export async function videoModesOf(cameraIds: string[]) {
  const map = new Map<string, (typeof cameraVideoMode.$inferSelect)[]>();
  if (cameraIds.length === 0) return map;
  const rows = await db.select().from(cameraVideoMode)
    .where(inArray(cameraVideoMode.cameraId, cameraIds))
    .orderBy(asc(cameraVideoMode.widthPx), asc(cameraVideoMode.id));
  for (const r of rows) map.set(r.cameraId, [...(map.get(r.cameraId) ?? []), r]);
  return map;
}

// ── szczegóły telefonu ───────────────────────────────────────────────────────────────────────────

/** Szczegóły kilku telefonów naraz, w kolejności podanych id (brakujące są pomijane). */
export async function getSmartphoneDetails(ids: string[]) {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const rows = await db
    .select({ phone: smartphone, brandName: brand.name, brandLogoUrl: brand.logoUrl })
    .from(smartphone)
    .leftJoin(brand, eq(smartphone.brandId, brand.id))
    .where(inArray(smartphone.id, unique));

  const cams = await db.select().from(camera)
    .where(and(inArray(camera.smartphoneId, unique), eq(camera.status, "approved")))
    .orderBy(asc(camera.submittedAt), asc(camera.id));
  const modes = await videoModesOf(cams.map((c) => c.id));
  const codes = await buildModelsOf(unique);

  // pola tylko do użytku wewnętrznego: klucz sortowania i powód decyzji moderatora (widzi go zgłaszający)
  const byId = new Map(rows.map(({ phone: { sortKey: _sortKey, ...phone }, ...r }) => [phone.id, {
    ...phone,
    verified:      phone.verifiedBy !== null,
    imageUrl:      publicUrl(phone.imageUrl),
    imageThumbUrl: variantUrl(phone.imageUrl, "w512", true), imageMediumUrl: variantUrl(phone.imageUrl, "w1024", true),
    brandName:     r.brandName,
    brandLogoUrl:  publicUrl(r.brandLogoUrl),
    buildModels:   codes.get(phone.id) ?? [],
    cameras:       cams.filter((c) => c.smartphoneId === phone.id)
      .map(({ reviewReason: _reason, ...c }) => ({ ...c, videoModes: modes.get(c.id) ?? [] })),
  }]));
  return ids.map((id) => byId.get(id)).filter((x): x is NonNullable<typeof x> => x !== undefined);
}

export async function getSmartphoneDetail(id: string) {
  return (await getSmartphoneDetails([id]))[0] ?? null;
}

/** Krótki opis telefonów (do list "moje recenzje", "moje aparaty" itp.), mapa id -> opis. */
export async function phoneSummaries(ids: string[]) {
  const map = new Map<string, { id: string; modelName: string; brandName: string | null; imageUrl: string | null; imageThumbUrl: string | null; imageMediumUrl: string | null }>();
  const unique = [...new Set(ids)];
  if (unique.length === 0) return map;
  const rows = await db.select({
    id: smartphone.id, modelName: smartphone.modelName, brandName: brand.name, imageUrl: smartphone.imageUrl,
  }).from(smartphone).leftJoin(brand, eq(smartphone.brandId, brand.id)).where(inArray(smartphone.id, unique));
  for (const r of rows) {
    map.set(r.id, { ...r, imageUrl: publicUrl(r.imageUrl), imageThumbUrl: variantUrl(r.imageUrl, "w512", true), imageMediumUrl: variantUrl(r.imageUrl, "w1024", true) });
  }
  return map;
}

// ── scalanie duplikatów ──────────────────────────────────────────────────────────────────────────

/**
 * Scala telefon `sourceId` z telefonem `targetId`: aparaty (razem ze zdjęciami i filmami), recenzje,
 * ulubione, zgłoszenia i kody modelu przechodzą do telefonu docelowego, liczniki wyświetleń się sumują, a puste
 * pola docelowego (zdjęcie razem z jego źródłem, data premiery, weryfikacja) są uzupełniane ze źródła. Nazwa źródła
 * trafia do kodów modelu (jeśli była inna), żeby kolejne zgłoszenia pod tą nazwą trafiały już do celu.
 * Na końcu telefon źródłowy jest usuwany (jego id prowadzi odtąd do celu), a z nim jego marka, jeśli została pusta
 * i bez logo. Wszystko w jednej transakcji. `missing` = telefonu nie ma (np. ktoś właśnie go scalił).
 */
export async function mergeSmartphones(targetId: string, sourceId: string, userId: string) {
  let orphanImage: string | null = null;
  flushViews(); // wyświetlenia źródła czekające w pamięci zginęłyby razem z nim
  const result = db.transaction((tx) => {
    const target = tx.select().from(smartphone).where(eq(smartphone.id, targetId)).all()[0];
    const source = tx.select().from(smartphone).where(eq(smartphone.id, sourceId)).all()[0];
    if (!target) return { missing: "target" as const };
    if (!source) return { missing: "source" as const };

    const cams = tx.update(camera).set({ smartphoneId: targetId }).where(eq(camera.smartphoneId, sourceId)).run().changes;
    const revs = tx.update(review).set({ smartphoneId: targetId }).where(eq(review.smartphoneId, sourceId)).run().changes;
    mergeReviewPhones(tx, targetId, sourceId); // także recenzje porównawcze

    // ulubione: użytkownik, który miał oba telefony, zostaje z jednym wpisem
    const favs = tx.run(sql`INSERT OR IGNORE INTO ${favorite} (user_id, smartphone_id, added_at)
      SELECT user_id, ${targetId}, added_at FROM ${favorite} WHERE smartphone_id = ${sourceId}`).changes;
    tx.delete(favorite).where(eq(favorite.smartphoneId, sourceId)).run();

    const codes = tx.update(smartphoneBuildModel).set({ smartphoneId: targetId })
      .where(eq(smartphoneBuildModel.smartphoneId, sourceId)).run().changes;
    if (buildModelKey(source.modelName) !== buildModelKey(target.modelName)) {
      insertBuildModels(tx, targetId, [source.modelName.trim()], userId);
    }

    // stare powiadomienia mają otwierać telefon docelowy
    tx.run(sql`UPDATE ${notification} SET payload = json_set(payload, '$.smartphoneId', ${targetId})
      WHERE type IN ('camera_reviewed', 'photo_reviewed') AND json_extract(payload, '$.smartphoneId') = ${sourceId}`);

    // zgłoszenia: ktoś, kto zgłosił oba telefony, zostaje z jednym otwartym zgłoszeniem (indeks idx_report_open)
    tx.run(sql`UPDATE OR IGNORE ${report} SET target_id = ${targetId} WHERE target_type = 'phone' AND target_id = ${sourceId}`);
    tx.delete(report).where(and(eq(report.targetType, "phone"), eq(report.targetId, sourceId))).run();

    const { imageUrl, imageSourceUrl, imageAuthor, imageLicence } = target.imageUrl ? target : source;
    tx.update(smartphone).set({
      viewCount:   target.viewCount + source.viewCount,
      imageUrl, imageSourceUrl, imageAuthor, imageLicence,
      releaseDate: target.releaseDate ?? source.releaseDate,
      verifiedBy:  target.verifiedBy ?? source.verifiedBy,
    }).where(eq(smartphone.id, targetId)).run();

    if (target.imageUrl && source.imageUrl && source.imageUrl !== target.imageUrl) orphanImage = source.imageUrl;
    redirectPhone(tx, sourceId, targetId);
    tx.delete(smartphone).where(eq(smartphone.id, sourceId)).run();
    dropBrandIfAbandoned(tx, source.brandId);
    return { moved: { cameras: cams, reviews: revs, favorites: favs, buildModels: codes } };
  });

  if (orphanImage) await deleteStoredObject(orphanImage).catch((err) => console.error("[merge] image cleanup failed:", err));
  return result;
}
