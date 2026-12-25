import { Hono, type Context } from "hono";
import { etag } from "hono/etag";
import { atomically } from "../db/atomically.js";
import { count } from "../db/helpers.js";
import { db } from "../db/index.js";
import { smartphone, camera, brand, photo, smartphoneBuildModel } from "../db/schema.js";
import { eq, and, sql, desc, asc, gte, type SQL, inArray } from "drizzle-orm";
import { requireRole, requireAuth, hasRole, optionalUser } from "../middleware/requireAuth.js";
import { pictureUrls, publicUrl, variantUrl } from "../lib/storage.js";
import { detachPhoneFromReviews } from "../services/reviewPhones.js";
import { deleteCameraRows, deleteFiles } from "../services/cameraDeletion.js";
import {
  parseCatalogueQuery, parseCatalogueBody, searchCatalogue, catalogueFacets, catalogueNames, hasCameraFilters,
  type CatalogueQuery, type ParseError,
} from "../services/catalogue.js";
import {
  getSmartphoneDetail, getSmartphoneDetails, parseBuildModels, findPhoneIdByBuildModels,
  attachFreeBuildModels, buildModelConflict, insertBuildModels, replaceBuildModels, mergeSmartphones, buildModelKey,
} from "../services/phones.js";
import { brandIdsNamed, dropBrandIfAbandoned, findBrandId, newBrand, takeNewBrand } from "../services/brands.js";
import { giveBackDaily, usageDay } from "../services/dailyUsage.js";
import { currentPhoneId, currentPhoneIds } from "../services/phoneRedirects.js";
import { photoNotBlockedBy } from "../services/photoBlocks.js";
import { addView } from "../services/phoneViews.js";
import { abandonedPicture } from "../services/pictures.js";
import { FACINGS } from "../lib/cameraSpec.js";
import { clientIp } from "../lib/clientIp.js";
import { take } from "../lib/counter.js";
import { fail } from "../lib/errors.js";
import { COUNTED_ONCE, NEW_PHONES_PER_DAY } from "../lib/limits.js";
import { cleanName, RAW_NAME_MAX, naturalKey } from "../lib/names.js";
import { checkAddress, limitUser, logLimitOnce } from "../lib/rateLimit.js";
import { clampPage } from "../lib/requests.js";
import { logStaffAction } from "../services/staffActions.js";
import type { HonoVariables } from "../types/honoTypes.js";
import { randomUUID } from "node:crypto";

const smartphonesRouter = new Hono<{ Variables: HonoVariables }>();
type Ctx = Context<{ Variables: HonoVariables }>;

// The catalogue holds no user-dependent data (except the gallery for someone signed in), so answers may be kept
// briefly in the client's cache; the ETag allows refreshing them with a 304 without a body.
// The times are short so that moderators' changes (verification, new cameras) show quickly.
const CATALOGUE_CACHE = "public, max-age=30, stale-while-revalidate=120";
function publicCache(c: Ctx) { c.header("Cache-Control", CATALOGUE_CACHE); }

const NEW_BRAND = "new brand"; // phone ids are UUIDs, so it can't be confused with this
const DATE_RE = /^\d{4}(-\d{2}(-\d{2})?)?$/;

const parseFail = (c: Ctx, e: ParseError) =>
  fail(c, 400, e.code, e.message, e.field ? { field: e.field } : undefined);

/** A separate per-address limit for queries with camera filters (the most expensive); null = allowed. */
const checkCameraFilters = async (c: Ctx, q: CatalogueQuery) => (hasCameraFilters(q) ? checkAddress(c, "cameraFilters") : null);

const FACETS_CACHE = "public, max-age=300, stale-while-revalidate=3600";

/**
 * Ranges of the search filters from values present in the catalogue (the pickers in the apps):
 * for each camera type the min/max of equivalent focal length, aperture, sensor, resolution
 * and the list of video mode fps, plus the highest fps for resolution thresholds (videoMaxFpsByWidth).
 * `types` - approved rear cameras by type, `front` - approved front cameras together. ?verified= as in GET /.
 */
smartphonesRouter.get("/facets", etag({ weak: true }), async (c) => {
  const v = c.req.query("verified") || undefined;
  if (v !== undefined && v !== "true" && v !== "false") {
    return fail(c, 400, "INVALID_FILTER", "verified must be true or false", { field: "verified" });
  }
  c.header("Cache-Control", FACETS_CACHE);
  return c.json(await catalogueFacets(v === undefined ? undefined : v === "true"));
});

/**
 * Brand and model names from the catalogue (all phones, like GET / without ?verified): a dictionary for correcting
 * typos in the apps' search. Must come before /:id.
 */
smartphonesRouter.get("/names", etag({ weak: true }), async (c) => {
  c.header("Cache-Control", FACETS_CACHE);
  return c.json({ names: await catalogueNames() });
});

smartphonesRouter.get("/compare", etag({ weak: true }), async (c) => {
  const idsParam = c.req.query("ids") ?? "";
  const ids = idsParam.split(",").filter(Boolean).slice(0, 50);
  if (ids.length < 2) return fail(c, 400, "TOO_FEW_IDS", "Provide at least 2 ids");
  if (ids.length > 4) return fail(c, 400, "TOO_MANY_IDS", "You can compare at most 4 phones");
  publicCache(c);
  // merged phones under their old id; two phones merged into one appear in the answer once
  return c.json(await getSmartphoneDetails([...new Set(await currentPhoneIds(ids))]));
});

/**
 * A phone by the model code from the device (Android Build.MODEL, e.g. "SM-S928B"; iOS "iPhone16,1").
 *   model (required) - first an exact match of the code (ignoring letter case), then of the model name
 *   brand (optional) - brand name that narrows the result
 * Returns the same as GET /:id, or 404.
 */
smartphonesRouter.get("/by-model", async (c) => {
  const model = (c.req.query("model") ?? "").trim();
  const brandName = cleanName(c.req.query("brand") ?? "");
  if (!model) return fail(c, 400, "MISSING_FIELDS", "model is required", { field: "model" });

  const brandCond: SQL[] = brandName ? [inArray(smartphone.brandId, await brandIdsNamed(brandName))] : [];
  const byCode = await db.select({ id: smartphone.id }).from(smartphoneBuildModel)
    .innerJoin(smartphone, eq(smartphoneBuildModel.smartphoneId, smartphone.id))
    .leftJoin(brand, eq(smartphone.brandId, brand.id))
    .where(and(eq(smartphoneBuildModel.buildModelKey, buildModelKey(model)), ...brandCond))
    .limit(1);
  let id = byCode[0]?.id;
  if (!id) {
    const byName = await db.select({ id: smartphone.id }).from(smartphone)
      .leftJoin(brand, eq(smartphone.brandId, brand.id))
      .where(and(sql`lower(${smartphone.modelName}) = ${model.toLowerCase()}`, ...brandCond))
      .orderBy(asc(smartphone.createdAt), asc(smartphone.id))
      .limit(1);
    id = byName[0]?.id;
  }
  if (!id) return fail(c, 404, "NOT_FOUND", "Not found");
  return c.json(await getSmartphoneDetail(id));
});

/**
 * Phone catalogue.
 *   q               - phrase; every word must match the model name, the brand OR a model code
 *   brand_id        - brand; several: brand_id=a,b,c or a repeated parameter (max 20)
 *   sort            - name (default, ignoring letter case) | brand (brand, then model) | trending | new
 *   camera_type     - wide | ultrawide | tele | macro | other
 *   facing          - back | front | other
 *   ois             - none | optical | sensor_shift; several, comma-separated
 *   eq_focal_min/max - overlap with the equivalent focal length range (mm, converted to full frame)
 *   eq_aperture_min/max - equivalent f-number (f * crop factor); the camera's aperture range
 *                     (from the widest to the narrowest) must overlap the given range
 *   resolution_min  - minimum sensor resolution (MP)
 *   resolution_max  - maximum sensor resolution (MP)
 *   sensor_id / sensor_model - exact match, ignoring letter case
 *   sensor_den_min/max - sensor size as the denominator of its format ("1/1.28" -> 1.28; smaller = larger sensor)
 *   variable_aperture / optical_zoom - "true": only cameras with variable aperture / optical zoom
 *   video_min_width / video_min_fps - the camera has a video mode with the longer side >= and fps >= (the same mode)
 *   verified        - "true": only verified by a moderator, "false": only unverified
 *   release_from/to - range of release dates (YYYY, YYYY-MM or YYYY-MM-DD)
 * Camera filters must all be met by ONE approved camera of the phone.
 * Several different cameras at once (e.g. wide and tele): POST /search.
 */
smartphonesRouter.get("/", etag({ weak: true }), async (c) => {
  const parsed = parseCatalogueQuery((n) => c.req.query(n), (n) => c.req.queries(n));
  if (!parsed.ok) return parseFail(c, parsed.error);
  const denied = await checkCameraFilters(c, parsed.value);
  if (denied) return denied;
  publicCache(c);
  return c.json(await searchCatalogue(parsed.value));
});

/**
 * Search with a JSON body (the same answer as GET /):
 * { q?, brandIds?: string[], sort?, verified?: boolean, releaseFrom?, releaseTo?, page?, limit?,
 *   cameras?: [{ type?, facing?, ois?: string[], eqFocalMin?, eqFocalMax?, eqApertureMin?, eqApertureMax?,
 *                resolutionMin?, resolutionMax?, sensorId?, sensorModel?, sensorDenominatorMin?, sensorDenominatorMax?,
 *                variableAperture?, opticalZoom?,
 *                videoMinWidth?, videoMinFps? }],
 *   allBackCamerasVideo?: { minWidth?, minFps? }, frontCameraCountMin?: 1-5 }
 * Each item of `cameras` is a separate camera: the phone must have a camera that meets each of them.
 * videoMinWidth/videoMinFps: the camera has a video mode meeting both conditions (in one mode).
 * allBackCamerasVideo: EVERY approved rear wide/ultrawide/tele camera has such a mode (macro is skipped).
 * frontCameraCountMin: the phone has at least this many approved front cameras.
 */
smartphonesRouter.post("/search", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = parseCatalogueBody(body);
  if (!parsed.ok) return parseFail(c, parsed.error);
  const denied = await checkCameraFilters(c, parsed.value);
  if (denied) return denied;
  return c.json(await searchCatalogue(parsed.value));
});


// Read only: doesn't increase viewCount (see POST /:id/view).
// The id of a merged phone (old links, guest favourites) returns the target phone, with its new id.
smartphonesRouter.get("/:id", etag({ weak: true }), async (c) => {
  const detail = await getSmartphoneDetail(await currentPhoneId(c.req.param("id") as string));
  if (!detail) return fail(c, 404, "NOT_FOUND", "Not found");
  publicCache(c);
  return c.json(detail);
});


/** Gallery filters: camera (camera_id), side of the camera (facing); approved cameras only. */
function galleryFilter(c: Ctx, smartphoneId: string, statusCond: SQL): { where: SQL } | { error: Response } {
  const conds: SQL[] = [eq(camera.smartphoneId, smartphoneId), eq(camera.status, "approved"), statusCond];
  const cameraId = c.req.query("camera_id");
  if (cameraId) conds.push(eq(camera.id, cameraId));
  const facing = c.req.query("facing");
  if (facing) {
    if (!(FACINGS as readonly string[]).includes(facing)) {
      return { error: fail(c, 400, "INVALID_FILTER", `facing must be one of: ${FACINGS.join(", ")}`, { field: "facing" }) };
    }
    conds.push(eq(camera.facing, facing as (typeof FACINGS)[number]));
  }
  return { where: and(...conds)! };
}

// Photo gallery: photo has no smartphoneId, so the join goes through camera.
// Signed-in users see which photos are theirs (isMine) and don't see uploaders they blocked. Who uploaded the others is
// not public, so don't return uploaderId: reviews pair the same id with a name.
// thumbUrl (480 px) and mediumUrl (1280 px) are WebP thumbnails; null when the format has none, then use url.
smartphonesRouter.get("/:id/photos", async (c) => {
  const id = await currentPhoneId(c.req.param("id") as string);
  const { page, limit, offset } = clampPage(c, 20, 50);
  const f = galleryFilter(c, id, eq(photo.status, "verified"));
  if ("error" in f) return f.error;
  const viewerId = (await optionalUser(c))?.id ?? null;
  const where = and(f.where, photoNotBlockedBy(viewerId));

  const rows = await db
    .select({
      id:         photo.id,
      uploaderId: photo.uploaderId, // only for isMine
      cameraId:   photo.cameraId,
      cameraType: camera.type,
      facing:     camera.facing,
      storageUrl: photo.storageUrl,
      widthPx:    photo.widthPx,
      heightPx:   photo.heightPx,
      uploadDate: photo.uploadDate,
      // photo parameters sent by the app (the file has no EXIF, because the app removes metadata)
      exifFocalLength:  photo.exifFocalLength,   // actual focal length, mm
      exifFocalLength35mm: photo.exifFocalLength35mm, // 35 mm equivalent from the photo
      exifAperture:     photo.exifAperture,      // f-number
      exifIso:          photo.exifIso,
      exifShutterSpeed: photo.exifShutterSpeed,  // exposure time in seconds (0.00137 = 1/731 s)
      exifDigitalZoom:  photo.exifDigitalZoom,   // digital zoom of the frame (1 = no zoom, 2 = 2x crop)
    })
    .from(photo)
    .innerJoin(camera, eq(photo.cameraId, camera.id))
    .where(where)
    .orderBy(desc(photo.uploadDate), asc(photo.id))
    .limit(limit)
    .offset(offset);
  const total = (await db.select({ n: sql<number>`count(*)` }).from(photo)
    .innerJoin(camera, eq(photo.cameraId, camera.id)).where(where))[0]?.n ?? 0;

  if (viewerId) c.header("Cache-Control", "private, no-cache");
  else publicCache(c);
  c.header("Vary", "Authorization", { append: true });
  return c.json({
    data: rows.map(({ storageUrl, uploaderId, ...r }) => ({
      ...r,
      isMine:    uploaderId === viewerId,
      url:       publicUrl(storageUrl),
      thumbUrl:  variantUrl(storageUrl, "w480", true),
      mediumUrl: variantUrl(storageUrl, "w1280", true),
    })),
    page,
    limit,
    total,
  });
});


// Counts a view. The frontend calls it once, on entering the detail screen.
// It reaches viewCount with a delay of up to 5 minutes (services/phoneViews.ts).
smartphonesRouter.post("/:id/view", async (c) => {
  const id = await currentPhoneId(c.req.param("id") as string);

  const phone = (await db.select({ id: smartphone.id }).from(smartphone).where(eq(smartphone.id, id)))[0];
  if (!phone) return fail(c, 404, "NOT_FOUND", "Not found");
  // one address increases the counter of the same phone at most once per 30 minutes
  if (await take(`view ${clientIp(c) ?? "unknown"} ${id}`, COUNTED_ONCE) !== null) return c.json({ counted: false });

  await addView(id);
  return c.json({ counted: true });
});


const IMAGE_URL_MAX = 512;

function imageUrlTooLong(c: Ctx): Response {
  return fail(c, 400, "INVALID_FIELD", `imageUrl can be at most ${IMAGE_URL_MAX} characters`, { field: "imageUrl" });
}

/** Where the phone picture comes from, and the maximum length of each field. */
const IMAGE_SOURCE_FIELDS = { imageSourceUrl: 512, imageAuthor: 256, imageLicence: 128 } as const;
type ImageSource = Partial<Record<keyof typeof IMAGE_SOURCE_FIELDS, string | null>>;
const imageSourceKeys = Object.keys(IMAGE_SOURCE_FIELDS) as (keyof typeof IMAGE_SOURCE_FIELDS)[];

function isHttpUrl(s: string): boolean {
  try { return ["http:", "https:"].includes(new URL(s).protocol); } catch { return false; }
}

/** Picture source fields from the request body; a field left out is not in the result, an empty one = null. Response = error. */
function readImageSource(c: Ctx, body: Record<string, unknown>): ImageSource | Response {
  const out: ImageSource = {};
  for (const field of imageSourceKeys) {
    const v = body[field];
    if (v === undefined) continue;
    const max = IMAGE_SOURCE_FIELDS[field];
    const text = typeof v === "string" ? v.trim() : v;
    if (text !== null && (typeof text !== "string" || text.length > max)) {
      return fail(c, 400, "INVALID_FIELD", `${field} must be a string of at most ${max} characters`, { field });
    }
    if (text && field === "imageSourceUrl" && !isHttpUrl(text)) {
      return fail(c, 400, "INVALID_FIELD", "imageSourceUrl must be an http(s) address", { field });
    }
    out[field] = text || null;
  }
  return out;
}

/** Source of a new picture: required with REQUIRE_IMAGE_SOURCE=true. */
function missingImageSource(c: Ctx, source: ImageSource): Response | null {
  if (process.env["REQUIRE_IMAGE_SOURCE"] !== "true") return null;
  const field = imageSourceKeys.find((k) => !source[k]);
  return field ? fail(c, 400, "MISSING_FIELDS", `${field} is required when setting a picture`, { field }) : null;
}


// Adding a phone to the catalogue.
//  - ordinary user (BPMN 2.4: "My phone" -> "Submit camera data"): creates an UNVERIFIED entry
//    (verifiedBy = null); a moderator confirms it later with PATCH /:id,
//  - moderator/administrator ("Add device"): the entry is verified at once.
// Brand: brandId or brandName (the brand is matched ignoring letter case and invisible characters,
// and created when missing; the mobile app only knows the text from Build.MANUFACTURER).
// buildModels: model codes from the device (Build.MODEL / iOS identifier). If a code is already
// assigned to a phone in the catalogue, the API returns that phone (200, existing:true), even when the name differs.
// The same model of the same brand is not duplicated: the API returns the existing entry (200, existing:true).
// Limits (429 PHONE_LIMIT_REACHED) concern only new phones and brands, and a refusal saves nothing.
// ?include=cameras - answer in the shape of GET /:id (with cameras, brand and codes) + existing.
smartphonesRouter.post("/", requireAuth, async (c) => {
  const user = c.get("user");
  const isStaff = hasRole(user.role, "moderator");
  const includeDetail = c.req.query("include") === "cameras";

  const body = await c.req.json<{
    brandId?: unknown; brandName?: unknown; modelName?: unknown; imageUrl?: unknown; releaseDate?: unknown;
    buildModels?: unknown; imageSourceUrl?: unknown; imageAuthor?: unknown; imageLicence?: unknown;
  }>().catch(() => null);
  if (!body) return fail(c, 400, "INVALID_BODY", "Request body must be valid JSON");

  const modelName = typeof body.modelName === "string" ? body.modelName.trim() : "";
  if (typeof body.brandName === "string" && body.brandName.length > RAW_NAME_MAX) {
    return fail(c, 400, "INVALID_FIELD", "brandName can be at most 128 characters", { field: "brandName" });
  }
  const brandName = typeof body.brandName === "string" ? cleanName(body.brandName) : "";
  const brandIdIn = typeof body.brandId === "string" ? body.brandId : "";
  if (!modelName || (!brandIdIn && !brandName)) {
    return fail(c, 400, "MISSING_FIELDS", "modelName and brandId (or brandName) are required");
  }
  if (modelName.length > 128 || brandName.length > 128) {
    return fail(c, 400, "INVALID_FIELD", "modelName and brandName can be at most 128 characters", { field: modelName.length > 128 ? "modelName" : "brandName" });
  }
  if (body.releaseDate !== undefined && body.releaseDate !== null &&
      (typeof body.releaseDate !== "string" || !DATE_RE.test(body.releaseDate))) {
    return fail(c, 400, "INVALID_FIELD", "releaseDate must be YYYY, YYYY-MM or YYYY-MM-DD", { field: "releaseDate" });
  }
  const buildModels = parseBuildModels(body.buildModels);
  if (buildModels === null) {
    return fail(c, 400, "INVALID_FIELD", "buildModels must be a list of up to 20 non-empty strings (max 128 characters)", { field: "buildModels" });
  }
  // only a moderator may set the device picture (and its source); the /device-image upload is for moderators
  const imageUrl = isStaff && typeof body.imageUrl === "string" && body.imageUrl ? body.imageUrl : null;
  let imageSource: ImageSource = {};
  if (imageUrl) {
    if (imageUrl.length > IMAGE_URL_MAX) return imageUrlTooLong(c);
    const read = readImageSource(c, body);
    if (read instanceof Response) return read;
    const missing = missingImageSource(c, read);
    if (missing) return missing;
    imageSource = read;
  }

  const newPhone = {
    id:          randomUUID(),
    brandId:     brandIdIn,
    addedBy:     user.id,
    verifiedBy:  isStaff ? user.id : null,
    modelName,
    imageUrl,
    imageSourceUrl: imageSource.imageSourceUrl ?? null,
    imageAuthor:    imageSource.imageAuthor ?? null,
    imageLicence:   imageSource.imageLicence ?? null,
    releaseDate: (body.releaseDate as string | null | undefined) ?? null,
    viewCount:   0,
    createdAt:   new Date(),
  };

  // Search, limits and write together; nothing remains after a refusal.
  // Result: the id of an existing phone, a refusal, NEW_BRAND (the brand is missing) or null (newPhone added).
  let brandCreated = false;
  const save = (brandAllowed: boolean) => atomically(["catalogue"], async (w): Promise<string | Response | null> => {
    brandCreated = false;
    // 1. the model code from the device is already in the catalogue
    const byCode = await findPhoneIdByBuildModels(buildModels);
    if (byCode) return byCode;

    // 2. brand (null = new)
    const brandId = brandIdIn
      ? (await db.select({ id: brand.id }).from(brand).where(eq(brand.id, brandIdIn)))[0]?.id ?? null
      : await findBrandId(brandName);
    if (brandIdIn && !brandId) return fail(c, 404, "BRAND_NOT_FOUND", "Brand not found");

    // 3. duplicate: the same brand + the same model (ignoring letter case)
    const dup = brandId && (await db.select({ id: smartphone.id }).from(smartphone).where(and(
      eq(smartphone.brandId, brandId),
      sql`lower(${smartphone.modelName}) = ${modelName.toLowerCase()}`,
    )))[0];
    if (dup) return dup.id;

    // 4. limits
    if (!isStaff) {
      const since = new Date(Date.now() - 24 * 3600 * 1000);
      const n = await count(smartphone, and(eq(smartphone.addedBy, user.id), gte(smartphone.createdAt, since)));
      if (n >= NEW_PHONES_PER_DAY) {
        logLimitOnce(`phone user:${user.id}`, 24 * 3600);
        return fail(c, 429, "PHONE_LIMIT_REACHED", `You can add at most ${NEW_PHONES_PER_DAY} new phones per day`);
      }
    }
    if (!brandId && !brandAllowed) return NEW_BRAND;

    // 5. write
    const added = brandId ? null : newBrand(brandName, null, user.id);
    if (added) { brandCreated = true; w.add(db.insert(brand).values(added)); }
    newPhone.brandId = brandId ?? added!.id;
    w.add(db.insert(smartphone).values({ ...newPhone, sortKey: naturalKey(modelName) }));
    insertBuildModels(w, newPhone.id, buildModels, user.id);
    return null;
  });

  // We take a place in the new-brand limit only when the brand is really missing, and give it back if it isn't created after all.
  let found = await save(false);
  if (found === NEW_BRAND) {
    const day = usageDay();
    if (!(await takeNewBrand(user))) {
      // the same code as for phones: the apps have a "try tomorrow" message for it
      return fail(c, 429, "PHONE_LIMIT_REACHED", "Too many new brands today. Please try again tomorrow.");
    }
    found = await save(true);
    if (!brandCreated && !isStaff) await giveBackDaily(user.id, "brand", day);
  }

  if (found instanceof Response) return found;
  if (typeof found === "string") {
    await attachFreeBuildModels(user, found, buildModels);
    const detail = await getSmartphoneDetail(found);
    if (includeDetail) return c.json({ ...detail, existing: true }, 200);
    if (!detail) return fail(c, 404, "SMARTPHONE_NOT_FOUND", "Smartphone not found"); // deleted a moment ago
    const { cameras: _cameras, brandName: _b, brandLogoUrl: _l, ...row } = detail;
    return c.json({ ...row, existing: true }, 200);
  }

  if (includeDetail) return c.json({ ...(await getSmartphoneDetail(newPhone.id)), existing: false }, 201);
  return c.json({
    ...newPhone,
    ...pictureUrls(newPhone.imageUrl),
    verified: newPhone.verifiedBy !== null,
    buildModels,
    existing: false,
  }, 201);
});


/**
 * Merging duplicates (moderator): the phone in the body { sourceId } is merged into the phone in the URL.
 * Cameras with photos, reviews, favourites and model codes move to the target phone,
 * and the duplicate is deleted (its id leads to the target phone from then on). Returns the target's details and the number of moved items.
 */
smartphonesRouter.post("/:id/merge", requireRole("moderator"), limitUser("writes"), async (c) => {
  const targetId = c.req.param("id") as string;
  const body = await c.req.json<{ sourceId?: unknown }>().catch(() => null);
  const sourceId = typeof body?.sourceId === "string" ? body.sourceId : "";
  if (!sourceId) return fail(c, 400, "MISSING_FIELDS", "sourceId is required", { field: "sourceId" });
  if (sourceId === targetId) return fail(c, 400, "MERGE_SAME_PHONE", "A phone cannot be merged into itself");

  const result = await mergeSmartphones(targetId, sourceId, c.get("user").id);
  if ("missing" in result && result.missing === "target") return fail(c, 404, "SMARTPHONE_NOT_FOUND", "Smartphone not found");
  if ("missing" in result) {
    return fail(c, 404, "SMARTPHONE_NOT_FOUND", "Source smartphone not found", { field: "sourceId" });
  }
  return c.json({ ok: true, moved: result.moved, smartphone: await getSmartphoneDetail(targetId) });
});


// A moderator edits and verifies a phone. buildModels replaces the whole list of model codes.
// A new or removed picture without a given source clears the previous picture's source.
smartphonesRouter.patch("/:id", requireRole("moderator"), limitUser("writes"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id") as string;

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body) return fail(c, 400, "INVALID_BODY", "Request body must be valid JSON");

  for (const field of ["modelName", "imageUrl", "releaseDate", "brandId"]) {
    const v = body[field];
    if (v !== undefined && v !== null && typeof v !== "string") {
      return fail(c, 400, "INVALID_FIELD", `${field} must be a string`, { field });
    }
  }
  const { imageUrl, releaseDate, brandId } = body as { imageUrl?: string | null; releaseDate?: string | null; brandId?: string | null };
  const modelName = (body["modelName"] as string | null | undefined)?.trim();
  if (modelName && modelName.length > 128) {
    return fail(c, 400, "INVALID_FIELD", "modelName can be at most 128 characters", { field: "modelName" });
  }
  if (typeof releaseDate === "string" && !DATE_RE.test(releaseDate)) {
    return fail(c, 400, "INVALID_FIELD", "releaseDate must be YYYY, YYYY-MM or YYYY-MM-DD", { field: "releaseDate" });
  }
  const buildModels = body["buildModels"] === undefined ? undefined : parseBuildModels(body["buildModels"]);
  if (buildModels === null) {
    return fail(c, 400, "INVALID_FIELD", "buildModels must be a list of up to 20 non-empty strings (max 128 characters)", { field: "buildModels" });
  }
  const imageSource = readImageSource(c, body);
  if (imageSource instanceof Response) return imageSource;

  // result: a refusal, or the files of the previous picture and whether this was the phone's first check
  const result = await atomically(["catalogue"], async (w): Promise<Response | { oldFiles: string[]; firstCheck: boolean }> => {
    const existing = (await db.select({ brandId: smartphone.brandId, imageUrl: smartphone.imageUrl, verifiedBy: smartphone.verifiedBy }).from(smartphone)
      .where(eq(smartphone.id, id)))[0];
    if (!existing) return fail(c, 404, "NOT_FOUND", "Not found");
    if (brandId && !(await db.select({ id: brand.id }).from(brand).where(eq(brand.id, brandId)))[0]) {
      return fail(c, 404, "BRAND_NOT_FOUND", "Brand not found");
    }
    const conflict = buildModels && await buildModelConflict(id, buildModels);
    if (conflict) {
      return fail(c, 409, "BUILD_MODEL_TAKEN", `Build model ${conflict.buildModel} belongs to another phone`, {
        field: "buildModels", buildModel: conflict.buildModel, smartphoneId: conflict.smartphoneId,
      });
    }

    const updates: Partial<typeof smartphone.$inferInsert> = { verifiedBy: user.id };
    if (existing.imageUrl) Object.assign(updates, imageSource); // without a picture there is nothing to describe
    // the public address sent back is still the same picture
    if (imageUrl !== undefined && (imageUrl || null) !== existing.imageUrl && (imageUrl || null) !== publicUrl(existing.imageUrl)) {
      if (imageUrl && imageUrl.length > IMAGE_URL_MAX) return imageUrlTooLong(c);
      const missing = imageUrl ? missingImageSource(c, imageSource) : null;
      if (missing) return missing;
      updates.imageUrl = imageUrl || null;
      for (const k of imageSourceKeys) updates[k] = (imageUrl && imageSource[k]) || null;
    }
    if (modelName)                 { updates.modelName = modelName; updates.sortKey = naturalKey(modelName); }
    if (releaseDate !== undefined) updates.releaseDate = releaseDate;
    if (brandId)                   updates.brandId     = brandId;

    w.add(db.update(smartphone).set(updates).where(eq(smartphone.id, id)));
    if (buildModels) replaceBuildModels(w, id, buildModels, user.id);
    if (brandId && brandId !== existing.brandId) dropBrandIfAbandoned(w, existing.brandId);
    return {
      oldFiles: updates.imageUrl === undefined ? [] : await abandonedPicture(existing.imageUrl, id, updates.imageUrl),
      firstCheck: existing.verifiedBy === null,
    };
  });
  if (result instanceof Response) return result;
  await deleteFiles(result.oldFiles); // a cleanup error doesn't undo the change
  if (result.firstCheck) await logStaffAction(user.id, "phone_verified", "phone", id);

  return c.json({ ok: true });
});


// Deleting a phone together with its cameras and photos.
smartphonesRouter.delete("/:id", requireRole("admin"), limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  // All rows in one write: either everything goes or nothing does. The files only after it.
  const files = await atomically(["catalogue", "photos", "reviews"], async (w) => {
    const phone = (await db.select({ brandId: smartphone.brandId, imageUrl: smartphone.imageUrl }).from(smartphone).where(eq(smartphone.id, id)))[0];
    if (!phone) return null;
    const cameraIds = (await db.select({ id: camera.id }).from(camera).where(eq(camera.smartphoneId, id))).map((r) => r.id);
    const cameraFiles = (await deleteCameraRows(w, cameraIds)).files;
    // comparison reviews stay (with the next phone as the main one); reviews only about this phone
    // are deleted with it by cascade, and we delete their files
    const reviewFiles = await detachPhoneFromReviews(w, id);
    w.add(db.delete(smartphone).where(eq(smartphone.id, id)));
    dropBrandIfAbandoned(w, phone.brandId);
    return [...cameraFiles, ...reviewFiles, ...await abandonedPicture(phone.imageUrl, id)];
  });
  if (!files) return fail(c, 404, "SMARTPHONE_NOT_FOUND", "Smartphone not found");
  await deleteFiles(files);
  await logStaffAction(c.get("user").id, "phone_deleted", "phone", id);
  return c.json({ ok: true });
});

export { smartphonesRouter };
