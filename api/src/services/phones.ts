import { and, asc, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import { atomically, type Writes } from "../db/atomically.js";
import { inList, isForeignKeyError, rawStatement } from "../db/helpers.js";
import { db } from "../db/index.js";
import {
  brand, camera, cameraVideoMode, favorite, notification, phoneViewDay, phoneViewPending, report, review, smartphone, smartphoneBuildModel,
} from "../db/schema.js";
import { publicUrl, variantUrl } from "../lib/storage.js";
import { dropBrandIfAbandoned } from "./brands.js";
import { deleteFiles } from "./cameraDeletion.js";
import { cameraDetails, selectCameras } from "./cameraDetails.js";
import { giveBackDaily, takeDaily, usageDay } from "./dailyUsage.js";
import { redirectPhone } from "./phoneRedirects.js";
import { abandonedPicture } from "./pictures.js";
import { mergeReviewPhones } from "./reviewPhones.js";

// ── model codes (Build.MODEL / iOS identifier) ───────────────────────────────────────────────────

export const MAX_BUILD_MODELS = 20;
const BUILD_MODEL_MAX_LEN = 128;

export const buildModelKey = (m: string) => m.trim().toLowerCase();

/** Validates a list of codes; removes duplicates (ignoring letter case). null = error. */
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

/** The phone that any of the codes belongs to (the first found), or null. */
export async function findPhoneIdByBuildModels(models: string[]): Promise<string | null> {
  if (models.length === 0) return null;
  return (await db.select({ smartphoneId: smartphoneBuildModel.smartphoneId }).from(smartphoneBuildModel)
    .where(inArray(smartphoneBuildModel.buildModelKey, models.map(buildModelKey)))
    .orderBy(asc(smartphoneBuildModel.createdAt)).limit(1))[0]?.smartphoneId ?? null;
}

/** INSERT of a phone's codes; codes already assigned to a phone are skipped. `models` must not be empty (at most MAX_BUILD_MODELS). */
const insertCodes = (smartphoneId: string, models: string[], addedBy: string) => db.insert(smartphoneBuildModel)
  .values(models.map((m) => ({ buildModelKey: buildModelKey(m), buildModel: m, smartphoneId, addedBy, createdAt: new Date() })))
  .onConflictDoNothing();

export function insertBuildModels(w: Writes, smartphoneId: string, models: string[], addedBy: string): void {
  if (models.length > 0) w.add(insertCodes(smartphoneId, models, addedBy));
}

/**
 * Adds to an existing phone the codes not yet assigned to any phone, at most as many
 * as the user's daily limit allows (the rest is silently skipped). Codes already taken don't use the limit.
 */
export async function attachFreeBuildModels(user: { id: string; role?: string | null }, smartphoneId: string, models: string[]): Promise<void> {
  if (models.length === 0) return;
  const taken = new Set((await db.select({ key: smartphoneBuildModel.buildModelKey }).from(smartphoneBuildModel)
    .where(inArray(smartphoneBuildModel.buildModelKey, models.map(buildModelKey)))).map((r) => r.key));
  const day = usageDay();
  const allowed: string[] = [];
  for (const m of models.filter((x) => !taken.has(buildModelKey(x)))) {
    if (!(await takeDaily(user, "build_model", { day }))) break;
    allowed.push(m);
  }
  if (allowed.length === 0) return;
  let added = 0;
  try {
    added = (await insertCodes(smartphoneId, allowed, user.id).returning({ key: smartphoneBuildModel.buildModelKey })).length;
  } catch (err) {
    if (!isForeignKeyError(err)) throw err; // the phone was just deleted or merged
  } finally {
    if (added < allowed.length) await giveBackDaily(user.id, "build_model", day, allowed.length - added);
  }
}

/** The first of the codes that belongs to ANOTHER phone (a conflict when setting the list of codes), or null. */
export async function buildModelConflict(smartphoneId: string, models: string[]) {
  if (models.length === 0) return null;
  return (await db.select({ buildModel: smartphoneBuildModel.buildModel, smartphoneId: smartphoneBuildModel.smartphoneId })
    .from(smartphoneBuildModel)
    .where(and(inArray(smartphoneBuildModel.buildModelKey, models.map(buildModelKey)), ne(smartphoneBuildModel.smartphoneId, smartphoneId)))
    .limit(1))[0] ?? null;
}

/**
 * Replaces a phone's list of codes (the caller checks for conflicts first). Codes that stay keep
 * their author and date added; only their spelling may change.
 */
export function replaceBuildModels(w: Writes, smartphoneId: string, models: string[], userId: string): void {
  const own = eq(smartphoneBuildModel.smartphoneId, smartphoneId);
  w.add(db.delete(smartphoneBuildModel)
    .where(and(own, notInArray(smartphoneBuildModel.buildModelKey, models.map(buildModelKey)))));
  for (const m of models) {
    w.add(db.update(smartphoneBuildModel).set({ buildModel: m }).where(and(own, eq(smartphoneBuildModel.buildModelKey, buildModelKey(m)))));
  }
  insertBuildModels(w, smartphoneId, models, userId);
}

async function buildModelsOf(ids: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (ids.length === 0) return map;
  const rows = await db.select().from(smartphoneBuildModel)
    .where(inList(smartphoneBuildModel.smartphoneId, ids))
    // order of adding (rowid decides between codes saved in the same second)
    .orderBy(asc(smartphoneBuildModel.createdAt), asc(sql`${smartphoneBuildModel}.rowid`));
  for (const r of rows) map.set(r.smartphoneId, [...(map.get(r.smartphoneId) ?? []), r.buildModel]);
  return map;
}

// ── video modes in bulk (one query instead of one per camera) ────────────────────────────────────

export async function videoModesOf(cameraIds: string[]) {
  const map = new Map<string, (typeof cameraVideoMode.$inferSelect)[]>();
  if (cameraIds.length === 0) return map;
  const rows = await db.select().from(cameraVideoMode)
    .where(inList(cameraVideoMode.cameraId, cameraIds))
    .orderBy(asc(cameraVideoMode.widthPx), asc(cameraVideoMode.id));
  for (const r of rows) map.set(r.cameraId, [...(map.get(r.cameraId) ?? []), r]);
  return map;
}

// ── phone details ────────────────────────────────────────────────────────────────────────────────

/** Details of several phones at once, in the order of the given ids (missing ones are skipped). */
export async function getSmartphoneDetails(ids: string[]) {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const [rows, cams, codes] = await Promise.all([
    db.select({ phone: smartphone, brandName: brand.name, brandLogoUrl: brand.logoUrl })
      .from(smartphone)
      .leftJoin(brand, eq(smartphone.brandId, brand.id))
      .where(inList(smartphone.id, unique)),
    selectCameras()
      .where(and(inList(camera.smartphoneId, unique), eq(camera.status, "approved")))
      .orderBy(asc(camera.submittedAt), asc(camera.id)),
    buildModelsOf(unique),
  ]);
  const [modes, details] = await Promise.all([videoModesOf(cams.map((c) => c.id)), cameraDetails(cams)]);

  // fields for internal use only: the sort key and the reason for the moderator's decision (the submitter sees it)
  const byId = new Map(rows.map(({ phone: { sortKey: _sortKey, ...phone }, ...r }) => [phone.id, {
    ...phone,
    verified:      phone.verifiedBy !== null,
    imageUrl:      publicUrl(phone.imageUrl),
    imageThumbUrl: variantUrl(phone.imageUrl, "w512", true), imageMediumUrl: variantUrl(phone.imageUrl, "w1024", true),
    brandName:     r.brandName,
    brandLogoUrl:  publicUrl(r.brandLogoUrl),
    buildModels:   codes.get(phone.id) ?? [],
    cameras:       details.filter((c) => c.smartphoneId === phone.id)
      .map(({ reviewReason: _reason, ...c }) => ({ ...c, videoModes: modes.get(c.id) ?? [] })),
  }]));
  return ids.map((id) => byId.get(id)).filter((x): x is NonNullable<typeof x> => x !== undefined);
}

export async function getSmartphoneDetail(id: string) {
  return (await getSmartphoneDetails([id]))[0] ?? null;
}

/** Short description of phones (for the lists "my reviews", "my cameras" etc.), a map id -> description. */
export async function phoneSummaries(ids: string[]) {
  const map = new Map<string, { id: string; modelName: string; brandName: string | null; imageUrl: string | null; imageThumbUrl: string | null; imageMediumUrl: string | null }>();
  const unique = [...new Set(ids)];
  if (unique.length === 0) return map;
  const rows = await db.select({
    id: smartphone.id, modelName: smartphone.modelName, brandName: brand.name, imageUrl: smartphone.imageUrl,
  }).from(smartphone).leftJoin(brand, eq(smartphone.brandId, brand.id)).where(inList(smartphone.id, unique));
  for (const r of rows) {
    map.set(r.id, { ...r, imageUrl: publicUrl(r.imageUrl), imageThumbUrl: variantUrl(r.imageUrl, "w512", true), imageMediumUrl: variantUrl(r.imageUrl, "w1024", true) });
  }
  return map;
}

// ── merging duplicates ───────────────────────────────────────────────────────────────────────────

/**
 * Merges the phone `sourceId` into the phone `targetId`: cameras (with photos), reviews,
 * favourites, reports and model codes move to the target phone, view counters are added up, and the target's
 * empty fields (picture with its source, release date, verification) are filled in from the source. The source's name
 * goes into the model codes (if it was different), so that later submissions under that name reach the target.
 * Finally the source phone is deleted (its id leads to the target from then on), and with it its brand, if left empty
 * and without a logo. All in one write. `missing` = the phone doesn't exist (e.g. someone just merged it).
 */
export async function mergeSmartphones(targetId: string, sourceId: string, userId: string) {
  const result = await atomically(["catalogue", "reviews"], async (w) => {
    const phones = await db.select().from(smartphone).where(inArray(smartphone.id, [targetId, sourceId]));
    const target = phones.find((p) => p.id === targetId), source = phones.find((p) => p.id === sourceId);
    if (!target) return { missing: "target" as const };
    if (!source) return { missing: "source" as const };

    const count = async (rows: PromiseLike<{ n: number }[]>) => (await rows)[0]?.n ?? 0;
    const n = sql<number>`count(*)`;
    const moved = {
      cameras:     await count(db.select({ n }).from(camera).where(eq(camera.smartphoneId, sourceId))),
      reviews:     await count(db.select({ n }).from(review).where(eq(review.smartphoneId, sourceId))),
      favorites:   await count(db.select({ n }).from(favorite).where(and(eq(favorite.smartphoneId, sourceId),
        sql`${favorite.userId} NOT IN (SELECT user_id FROM favorite WHERE smartphone_id = ${targetId})`))),
      buildModels: await count(db.select({ n }).from(smartphoneBuildModel).where(eq(smartphoneBuildModel.smartphoneId, sourceId))),
    };

    w.add(db.update(camera).set({ smartphoneId: targetId }).where(eq(camera.smartphoneId, sourceId)));
    await mergeReviewPhones(w, targetId, sourceId); // reviews, comparisons included

    // favourites: a user who had both phones is left with one entry
    w.add(
      rawStatement(sql`INSERT OR IGNORE INTO ${favorite} (user_id, smartphone_id, added_at)
        SELECT user_id, ${targetId}, added_at FROM ${favorite} WHERE smartphone_id = ${sourceId}`),
      db.delete(favorite).where(eq(favorite.smartphoneId, sourceId)),
      db.update(smartphoneBuildModel).set({ smartphoneId: targetId }).where(eq(smartphoneBuildModel.smartphoneId, sourceId)),
    );
    if (buildModelKey(source.modelName) !== buildModelKey(target.modelName)) {
      insertBuildModels(w, targetId, [source.modelName.trim()], userId);
    }

    const { imageUrl, imageSourceUrl, imageAuthor, imageLicence } = target.imageUrl ? target : source;
    w.add(
      // old notifications should open the target phone
      rawStatement(sql`UPDATE ${notification} SET payload = json_set(payload, '$.smartphoneId', ${targetId})
        WHERE type IN ('camera_reviewed', 'photo_reviewed') AND json_extract(payload, '$.smartphoneId') = ${sourceId}`),
      // reports: someone who reported both phones is left with one open report (index idx_report_open)
      rawStatement(sql`UPDATE OR IGNORE ${report} SET target_id = ${targetId} WHERE target_type = 'phone' AND target_id = ${sourceId}`),
      db.delete(report).where(and(eq(report.targetType, "phone"), eq(report.targetId, sourceId))),
      // views: saved and still waiting (services/phoneViews.ts); added up in the database, because they don't change the version number
      rawStatement(sql`INSERT INTO ${phoneViewPending} (smartphone_id, n)
        SELECT ${targetId}, n FROM ${phoneViewPending} WHERE smartphone_id = ${sourceId}
        ON CONFLICT (smartphone_id) DO UPDATE SET n = n + excluded.n`),
      rawStatement(sql`INSERT INTO ${phoneViewDay} (smartphone_id, day, n)
        SELECT ${targetId}, day, n FROM ${phoneViewDay} WHERE smartphone_id = ${sourceId}
        ON CONFLICT (smartphone_id, day) DO UPDATE SET n = n + excluded.n`),
      db.update(smartphone).set({
        viewCount:   sql`${smartphone.viewCount} + (SELECT s.view_count FROM ${smartphone} s WHERE s.id = ${sourceId})`,
        imageUrl, imageSourceUrl, imageAuthor, imageLicence,
        releaseDate: target.releaseDate ?? source.releaseDate,
        verifiedBy:  target.verifiedBy ?? source.verifiedBy,
      }).where(eq(smartphone.id, targetId)),
    );
    redirectPhone(w, sourceId, targetId);
    w.add(db.delete(smartphone).where(eq(smartphone.id, sourceId)));
    dropBrandIfAbandoned(w, source.brandId);

    return { moved, files: await abandonedPicture(source.imageUrl, sourceId, imageUrl) };
  });

  if ("files" in result && result.files) await deleteFiles(result.files);
  return result;
}
