import { and, asc, desc, eq, exists, gte, inArray, lte, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import { brand, camera, cameraEquivalence, cameraVideoMode, smartphone, smartphoneBuildModel } from "../db/schema.js";
import { MAX_VIDEO_FPS, MAX_VIDEO_SIDE, SENSOR_MODEL_MAX } from "../lib/cameraSpec.js";
import { publicUrl, variantUrl } from "../lib/storage.js";
import { cachedFixed, cachedSearch } from "./catalogueCache.js";
import { recentViews } from "./phoneViews.js";

export const CAMERA_TYPES = ["wide", "ultrawide", "tele", "macro", "other"] as const;
export const FACINGS      = ["back", "front", "other"] as const;
export const OIS_TYPES    = ["none", "optical", "sensor_shift"] as const;
export const SORTS        = ["name", "brand", "trending", "new"] as const;
const DATE_RE = /^\d{4}(-\d{2}(-\d{2})?)?$/;

const MAX_BRANDS  = 20;
const MAX_CAMERAS = 10;
const MAX_LIMIT   = 50;
const MAX_PAGE    = 1_000_000;  // OFFSET must fit in an SQLite integer
const MAX_Q       = 100;
const MAX_ID      = 64;         // brand and sensor ids

/** Conditions for ONE camera of a phone (all must be met by the same camera). */
export type CameraFilter = {
  type?: (typeof CAMERA_TYPES)[number];
  facing?: (typeof FACINGS)[number];
  ois?: (typeof OIS_TYPES)[number][];
  eqFocalMin?: number;
  eqFocalMax?: number;
  eqApertureMin?: number;
  eqApertureMax?: number;
  resolutionMin?: number;
  resolutionMax?: number;
  sensorId?: string;
  sensorModel?: string;
  sensorDenominatorMin?: number;
  sensorDenominatorMax?: number;
  variableAperture?: boolean;
  opticalZoom?: boolean;
  /** The camera has a video mode with MAX(width, height) >= videoMinWidth AND fps >= videoMinFps (the same mode). */
  videoMinWidth?: number;
  videoMinFps?: number;
};

/** Video mode condition: longer side >= minWidth and fps >= minFps (in one mode). */
export type VideoReq = { minWidth?: number; minFps?: number };

export type CatalogueQuery = {
  q: string;
  brandIds: string[];
  sort: (typeof SORTS)[number];
  verified?: boolean;
  releaseFrom?: string;
  releaseTo?: string;
  page: number;
  limit: number;
  /** Each item is a separate camera; the phone must have a camera that meets EACH of them (AND). */
  cameras: CameraFilter[];
  /** Every approved rear wide/ultrawide/tele camera has a mode that meets the condition (POST /search). */
  allBackCamerasVideo?: VideoReq;
  /** The phone has at least this many approved front cameras (POST /search). */
  frontCameraCountMin?: number;
};

/** Whether the query has camera filters (costly, so with a separate limit). The content decides, not the URL (GET has them too). */
export const hasCameraFilters = (q: CatalogueQuery): boolean =>
  q.cameras.length > 0 || q.allBackCamerasVideo !== undefined || q.frontCameraCountMin !== undefined;

export type ParseError = { code: string; message: string; field?: string };
type Parsed<T> = { ok: true; value: T } | { ok: false; error: ParseError };

const bad = (code: string, message: string, field?: string): { ok: false; error: ParseError } =>
  ({ ok: false, error: { code, message, field } });

function isOneOf<T extends string>(v: unknown, allowed: readonly T[]): v is T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v);
}

// ── validation of a single camera filter (shared by GET and POST /search) ─────────────────────────
const NUM_KEYS = [
  "eqFocalMin", "eqFocalMax", "eqApertureMin", "eqApertureMax",
  "resolutionMin", "resolutionMax", "sensorDenominatorMin", "sensorDenominatorMax",
] as const;

function parseCameraFilter(raw: Record<string, unknown>, fieldPrefix: string): Parsed<CameraFilter> {
  const f: CameraFilter = {};
  if (raw["type"] !== undefined && raw["type"] !== null && raw["type"] !== "") {
    if (!isOneOf(raw["type"], CAMERA_TYPES)) return bad("INVALID_FILTER", `type must be one of: ${CAMERA_TYPES.join(", ")}`, `${fieldPrefix}type`);
    f.type = raw["type"];
  }
  if (raw["facing"] !== undefined && raw["facing"] !== null && raw["facing"] !== "") {
    if (!isOneOf(raw["facing"], FACINGS)) return bad("INVALID_FILTER", `facing must be one of: ${FACINGS.join(", ")}`, `${fieldPrefix}facing`);
    f.facing = raw["facing"];
  }
  if (raw["ois"] !== undefined && raw["ois"] !== null) {
    const list = Array.isArray(raw["ois"]) ? raw["ois"] : [raw["ois"]];
    if (list.length > 0) {
      if (!list.every((o) => isOneOf(o, OIS_TYPES))) {
        return bad("INVALID_FILTER", `ois must be a list of: ${OIS_TYPES.join(", ")}`, `${fieldPrefix}ois`);
      }
      f.ois = [...new Set(list)] as CameraFilter["ois"];
    }
  }
  for (const [key, max] of [["sensorId", MAX_ID], ["sensorModel", SENSOR_MODEL_MAX]] as const) {
    const v = raw[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string" || v.trim().length > max) {
      return bad("INVALID_FILTER", `${key} must be a string of at most ${max} characters`, `${fieldPrefix}${key}`);
    }
    const value = v.trim();
    if (value) f[key] = value;
  }
  for (const k of NUM_KEYS) {
    const v = raw[k];
    if (v === undefined || v === null || v === "") continue;
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
    if (!Number.isFinite(n)) return bad("INVALID_FILTER", `${k} must be a number`, `${fieldPrefix}${k}`);
    f[k] = n;
  }
  for (const k of ["variableAperture", "opticalZoom"] as const) {
    const v = raw[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== "boolean") return bad("INVALID_FILTER", `${k} must be a boolean`, `${fieldPrefix}${k}`);
    if (v) f[k] = true; // false = no filter
  }
  const video = parseVideoReq(raw["videoMinWidth"], raw["videoMinFps"], `${fieldPrefix}videoMinWidth`, `${fieldPrefix}videoMinFps`);
  if (!video.ok) return video;
  if (video.value.minWidth !== undefined) f.videoMinWidth = video.value.minWidth;
  if (video.value.minFps !== undefined) f.videoMinFps = video.value.minFps;
  return { ok: true, value: f };
}

/** Optional number from a range; null/missing/"" = no condition (undefined). */
function rangeValue(raw: unknown, min: number, max: number, integer: boolean, field: string): Parsed<number | undefined> {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: undefined };
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    return bad("INVALID_FILTER", `${field} must be ${integer ? "an integer" : "a number"} between ${min} and ${max}`, field);
  }
  return { ok: true, value: n };
}

function parseVideoReq(widthRaw: unknown, fpsRaw: unknown, widthField: string, fpsField: string): Parsed<VideoReq> {
  const w = rangeValue(widthRaw, 1, MAX_VIDEO_SIDE, true, widthField);
  if (!w.ok) return w;
  const f = rangeValue(fpsRaw, 1, MAX_VIDEO_FPS, false, fpsField);
  if (!f.ok) return f;
  const req: VideoReq = {};
  if (w.value !== undefined) req.minWidth = w.value;
  if (f.value !== undefined) req.minFps = f.value;
  return { ok: true, value: req };
}

const hasConditions = (f: CameraFilter) => Object.keys(f).length > 0;

function parsePaging(pageRaw: unknown, limitRaw: unknown): { page: number; limit: number } {
  // only a number or text
  const num = (v: unknown) => (typeof v === "number" || typeof v === "string" ? Number(v) : NaN);
  const p = num(pageRaw ?? 1), l = num(limitRaw ?? 20);
  return {
    page:  Number.isFinite(p) ? Math.min(MAX_PAGE, Math.max(1, Math.floor(p))) : 1,
    limit: Number.isFinite(l) ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(l))) : 20,
  };
}

function validateCommon(q: CatalogueQuery): Parsed<CatalogueQuery> {
  if (q.q.length > MAX_Q) return bad("INVALID_FILTER", `q must be at most ${MAX_Q} characters`, "q");
  if (q.brandIds.length > MAX_BRANDS) return bad("INVALID_FILTER", `At most ${MAX_BRANDS} brands`, "brand_id");
  if (q.brandIds.some((id) => id.length > MAX_ID)) return bad("INVALID_FILTER", `A brand id must be at most ${MAX_ID} characters`, "brand_id");
  for (const [name, v] of [["release_from", q.releaseFrom], ["release_to", q.releaseTo]] as const) {
    if (v && !DATE_RE.test(v)) return bad("INVALID_FILTER", `${name} must look like YYYY, YYYY-MM or YYYY-MM-DD`, name);
  }
  return { ok: true, value: q };
}

/** Parameters from the URL of GET /api/smartphones (old names stay, lists comma-separated or repeated). */
export function parseCatalogueQuery(
  query: (name: string) => string | undefined,
  queries: (name: string) => string[] | undefined,
): Parsed<CatalogueQuery> {
  const list = (name: string) =>
    (queries(name) ?? []).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);

  const sortRaw = query("sort");
  const sort = sortRaw === undefined || sortRaw === "" ? "name" : sortRaw;
  if (!isOneOf(sort, SORTS)) return bad("INVALID_SORT", `sort must be one of: ${SORTS.join(", ")}`, "sort");

  const verifiedRaw = query("verified") || undefined;
  if (verifiedRaw !== undefined && verifiedRaw !== "true" && verifiedRaw !== "false") {
    return bad("INVALID_FILTER", "verified must be true or false", "verified");
  }

  const cam = parseCameraFilter({
    type: query("camera_type"),
    facing: query("facing"),
    ois: list("ois"),
    eqFocalMin: query("eq_focal_min"),
    eqFocalMax: query("eq_focal_max"),
    eqApertureMin: query("eq_aperture_min"),
    eqApertureMax: query("eq_aperture_max"),
    resolutionMin: query("resolution_min"),
    resolutionMax: query("resolution_max"),
    sensorId: query("sensor_id"),
    sensorModel: query("sensor_model"),
    sensorDenominatorMin: query("sensor_den_min"),
    sensorDenominatorMax: query("sensor_den_max"),
    variableAperture: query("variable_aperture") === "true" ? true : undefined,
    opticalZoom: query("optical_zoom") === "true" ? true : undefined,
    videoMinWidth: query("video_min_width"),
    videoMinFps: query("video_min_fps"),
  }, "");
  if (!cam.ok) {
    // in the URL, fields have names with underscores
    const map: Record<string, string> = {
      type: "camera_type", eqFocalMin: "eq_focal_min", eqFocalMax: "eq_focal_max",
      eqApertureMin: "eq_aperture_min", eqApertureMax: "eq_aperture_max", resolutionMin: "resolution_min", resolutionMax: "resolution_max",
      sensorId: "sensor_id", sensorModel: "sensor_model",
      sensorDenominatorMin: "sensor_den_min", sensorDenominatorMax: "sensor_den_max",
      videoMinWidth: "video_min_width", videoMinFps: "video_min_fps",
    };
    const field = cam.error.field ?? "";
    return bad(cam.error.code, cam.error.message.replace(field, map[field] ?? field), map[field] ?? field);
  }

  return validateCommon({
    q: (query("q") ?? "").trim(),
    brandIds: [...new Set(list("brand_id"))],
    sort,
    verified: verifiedRaw === undefined ? undefined : verifiedRaw === "true",
    releaseFrom: query("release_from") || undefined,
    releaseTo: query("release_to") || undefined,
    ...parsePaging(query("page"), query("limit")),
    cameras: hasConditions(cam.value) ? [cam.value] : [],
  });
}

/** Body of POST /api/smartphones/search. */
export function parseCatalogueBody(body: unknown): Parsed<CatalogueQuery> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return bad("INVALID_BODY", "Request body must be a JSON object");
  const b = body as Record<string, unknown>;

  const sort = b["sort"] === undefined || b["sort"] === null || b["sort"] === "" ? "name" : b["sort"];
  if (!isOneOf(sort, SORTS)) return bad("INVALID_SORT", `sort must be one of: ${SORTS.join(", ")}`, "sort");

  if (b["q"] !== undefined && b["q"] !== null && typeof b["q"] !== "string") return bad("INVALID_FILTER", "q must be a string", "q");
  if (b["verified"] !== undefined && b["verified"] !== null && typeof b["verified"] !== "boolean") {
    return bad("INVALID_FILTER", "verified must be a boolean", "verified");
  }
  const brandIds = b["brandIds"] ?? [];
  if (!Array.isArray(brandIds) || !brandIds.every((x) => typeof x === "string")) {
    return bad("INVALID_FILTER", "brandIds must be a list of strings", "brandIds");
  }
  const camsRaw = b["cameras"] ?? [];
  if (!Array.isArray(camsRaw)) return bad("INVALID_FILTER", "cameras must be a list", "cameras");
  if (camsRaw.length > MAX_CAMERAS) return bad("INVALID_FILTER", `At most ${MAX_CAMERAS} camera filters`, "cameras");
  const cameras: CameraFilter[] = [];
  for (let i = 0; i < camsRaw.length; i++) {
    const item = camsRaw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) return bad("INVALID_FILTER", "Each camera filter must be an object", `cameras[${i}]`);
    const parsed = parseCameraFilter(item as Record<string, unknown>, `cameras[${i}].`);
    if (!parsed.ok) return parsed;
    if (hasConditions(parsed.value)) cameras.push(parsed.value);
  }
  for (const k of ["releaseFrom", "releaseTo"] as const) {
    if (b[k] !== undefined && b[k] !== null && typeof b[k] !== "string") return bad("INVALID_FILTER", `${k} must be a string`, k);
  }
  let allBackCamerasVideo: VideoReq | undefined;
  const abv = b["allBackCamerasVideo"];
  if (abv !== undefined && abv !== null) {
    if (typeof abv !== "object" || Array.isArray(abv)) {
      return bad("INVALID_FILTER", "allBackCamerasVideo must be an object { minWidth?, minFps? }", "allBackCamerasVideo");
    }
    const o = abv as Record<string, unknown>;
    const v = parseVideoReq(o["minWidth"], o["minFps"], "allBackCamerasVideo.minWidth", "allBackCamerasVideo.minFps");
    if (!v.ok) return v;
    if (Object.keys(v.value).length > 0) allBackCamerasVideo = v.value;
  }
  const fc = rangeValue(b["frontCameraCountMin"], 1, 5, true, "frontCameraCountMin");
  if (!fc.ok) return fc;

  return validateCommon({
    q: typeof b["q"] === "string" ? b["q"].trim() : "",
    brandIds: [...new Set(brandIds as string[])].filter(Boolean),
    sort,
    verified: typeof b["verified"] === "boolean" ? b["verified"] : undefined,
    releaseFrom: (b["releaseFrom"] as string | undefined) || undefined,
    releaseTo: (b["releaseTo"] as string | undefined) || undefined,
    ...parsePaging(b["page"], b["limit"]),
    cameras,
    allBackCamerasVideo,
    frontCameraCountMin: fc.value,
  });
}

// ── building the query ────────────────────────────────────────────────────────────────────────────
// Keep exact focal boundaries: (supplied / physical) * physical can miss an inclusive filter.
const EQ_FOCAL      = cameraEquivalence.focal;
const EQ_FOCAL_MAX  = sql`COALESCE(${camera.focalLengthMaxMm} * ${cameraEquivalence.multiplier}, ${EQ_FOCAL})`;
const EQ_APERTURE   = sql`(${camera.aperture} * ${cameraEquivalence.multiplier})`;
const EQ_APERTURE_N = sql`(COALESCE(${camera.apertureNarrow}, ${camera.aperture}) * ${cameraEquivalence.multiplier})`;
const SENSOR_DEN    = sql`COALESCE(${camera.sensorDenominator}, ${camera.sensorDenominatorApprox})`;

/**
 * A checked number written into the query instead of a parameter. D1 allows 100 parameters, and ten camera filters have
 * more numbers than that. Only for numbers: text from users always goes in as a parameter.
 */
const num = (n: number): SQL => sql.raw(String(Number(n)));

function cameraConds(f: CameraFilter): SQL[] {
  const c: SQL[] = [];
  if (f.type)   c.push(eq(camera.type, f.type));
  if (f.facing) c.push(eq(camera.facing, f.facing));
  if (f.ois)    c.push(inList(camera.ois, f.ois));
  if (f.sensorId)    c.push(sql`${camera.sensorId} = ${f.sensorId} COLLATE NOCASE`);
  if (f.sensorModel) c.push(sql`${camera.sensorModel} = ${f.sensorModel} COLLATE NOCASE`);
  if (f.variableAperture) c.push(sql`${camera.variableAperture} = 1`);
  if (f.opticalZoom)      c.push(sql`${camera.opticalZoom} = 1`);
  // A fixed lens is a single point; a zoom can match anywhere in its range.
  if (f.eqFocalMin !== undefined)    c.push(sql`${EQ_FOCAL_MAX} >= ${num(f.eqFocalMin)}`);
  if (f.eqFocalMax !== undefined)    c.push(sql`${EQ_FOCAL} <= ${num(f.eqFocalMax)}`);
  // the camera's aperture range [widest, narrowest] must overlap [min, max]
  if (f.eqApertureMax !== undefined) c.push(sql`${EQ_APERTURE} <= ${num(f.eqApertureMax)}`);
  if (f.eqApertureMin !== undefined) c.push(sql`${EQ_APERTURE_N} >= ${num(f.eqApertureMin)}`);
  if (f.resolutionMin !== undefined) c.push(gte(camera.resolutionMp, num(f.resolutionMin)));
  if (f.resolutionMax !== undefined) c.push(lte(camera.resolutionMp, num(f.resolutionMax)));
  if (f.sensorDenominatorMin !== undefined) c.push(sql`${SENSOR_DEN} >= ${num(f.sensorDenominatorMin)}`);
  if (f.sensorDenominatorMax !== undefined) c.push(sql`${SENSOR_DEN} <= ${num(f.sensorDenominatorMax)}`);
  if (f.videoMinWidth !== undefined || f.videoMinFps !== undefined) {
    c.push(sql`EXISTS (SELECT 1 FROM ${cameraVideoMode} vm WHERE vm.camera_id = ${camera.id}${videoModeConds({ minWidth: f.videoMinWidth, minFps: f.videoMinFps })})`);
  }
  return c;
}

/** Conditions on a video mode row `vm` (both in the same row); the longer side, because modes are sometimes saved in portrait. */
function videoModeConds(r: VideoReq): SQL {
  const parts: SQL[] = [];
  if (r.minWidth !== undefined) parts.push(sql` AND MAX(vm.width_px, vm.height_px) >= ${num(r.minWidth)}`);
  if (r.minFps !== undefined)   parts.push(sql` AND vm.fps_max >= ${num(r.minFps)}`);
  return sql.join(parts, sql``);
}

const MAIN_BACK_TYPES = sql`('wide', 'ultrawide', 'tele')`;

/**
 * Every approved rear wide/ultrawide/tele camera of the phone has a mode that meets the condition
 * (macro and "other" are skipped), and the phone has at least one such camera.
 */
function allBackCamerasVideoCond(r: VideoReq): SQL {
  const mainBack = sql`c.smartphone_id = ${smartphone.id} AND c.status = 'approved' AND c.facing = 'back' AND c.type IN ${MAIN_BACK_TYPES}`;
  return sql`(EXISTS (SELECT 1 FROM ${camera} c WHERE ${mainBack})
    AND NOT EXISTS (SELECT 1 FROM ${camera} c WHERE ${mainBack}
      AND NOT EXISTS (SELECT 1 FROM ${cameraVideoMode} vm WHERE vm.camera_id = c.id${videoModeConds(r)})))`;
}

/** The column contains the text, ignoring the case of letters A-Z. Not LIKE, because D1 limits the pattern to 50 bytes. */
const contains = (column: SQLWrapper, text: string): SQL => sql`instr(lower(${column}), lower(${text})) > 0`;

function whereOf(q: CatalogueQuery): SQL | undefined {
  const conds: SQL[] = [];
  if (q.verified === true)  conds.push(sql`${smartphone.verifiedBy} IS NOT NULL`);
  if (q.verified === false) conds.push(sql`${smartphone.verifiedBy} IS NULL`);

  // Search: every word must match the model, the brand or a model code ("samsung s24", "SM-S928B")
  for (const token of q.q.split(/\s+/).filter(Boolean).slice(0, 5)) {
    conds.push(or(
      contains(smartphone.modelName, token),
      contains(brand.name, token),
      exists(db.select({ one: sql`1` }).from(smartphoneBuildModel)
        .where(and(eq(smartphoneBuildModel.smartphoneId, smartphone.id), contains(smartphoneBuildModel.buildModel, token)))),
    )!);
  }

  if (q.brandIds.length > 0) conds.push(inList(smartphone.brandId, q.brandIds));
  if (q.releaseFrom) conds.push(gte(smartphone.releaseDate, q.releaseFrom));
  // Dates are text of varying length: "2024" has to include "2024-05-10". "~" sorts after every digit and "-".
  if (q.releaseTo)   conds.push(lte(smartphone.releaseDate, `${q.releaseTo}~`));

  // each camera filter = a separate EXISTS (the phone must have e.g. both a wide and a tele)
  for (const f of q.cameras) {
    const match = db.select({ one: sql`1` }).from(camera);
    if ([f.eqFocalMin, f.eqFocalMax, f.eqApertureMin, f.eqApertureMax].some((v) => v !== undefined)) {
      match.innerJoin(cameraEquivalence, eq(cameraEquivalence.cameraId, camera.id));
    }
    conds.push(exists(match.where(and(eq(camera.smartphoneId, smartphone.id), sql`${camera.status} = 'approved'`, ...cameraConds(f)))));
  }
  if (q.allBackCamerasVideo) conds.push(allBackCamerasVideoCond(q.allBackCamerasVideo));
  if (q.frontCameraCountMin !== undefined) {
    conds.push(sql`(SELECT count(*) FROM ${camera} fc WHERE fc.smartphone_id = ${smartphone.id}
      AND fc.status = 'approved' AND fc.facing = 'front') >= ${num(q.frontCameraCountMin)}`);
  }
  return conds.length > 0 ? and(...conds) : undefined;
}

/** An item of the catalogue list (the shared shape for the list, search and favourites). */
export function listItem<T extends { imageUrl: string | null; verifiedBy?: string | null }>(r: T) {
  const { verifiedBy, ...rest } = r;
  return {
    ...rest,
    verified: verifiedBy !== null && verifiedBy !== undefined,
    imageUrl: publicUrl(r.imageUrl),
    imageThumbUrl: variantUrl(r.imageUrl, "w512", true), imageMediumUrl: variantUrl(r.imageUrl, "w1024", true),
  };
}

/** A page of results; several requests may get the same result for 30 s, so it must not be modified. */
export const searchCatalogue = (q: CatalogueQuery) => cachedSearch(q, () => loadSearch(q));

async function loadSearch(q: CatalogueQuery) {
  const where = whereOf(q);
  // Stable order (second key + id), so that pagination neither loses nor repeats records.
  // The name ignores letter case: "iPhone" and "realme" go to the right place.
  const orderBy =
    q.sort === "trending" ? [sql`recent_view_count DESC`, desc(smartphone.viewCount), desc(smartphone.createdAt), asc(smartphone.id)]
  : q.sort === "new"      ? [desc(smartphone.releaseDate), desc(smartphone.createdAt), asc(smartphone.id)]
  // Names in natural order (sort_key = naturalKey of the name, lib/names.ts): "Galaxy S8, S9, S20", "Pixel 9, 10".
  // "brand": brand, then model ("Xiaomi 12" with the model "12" goes to Xiaomi, not to the top of the list).
  : q.sort === "brand"    ? [asc(brand.sortKey), asc(smartphone.sortKey), asc(smartphone.id)]
  :                         [asc(smartphone.sortKey), asc(smartphone.id)];

  const rows = await db
    .select({
      id:          smartphone.id,
      modelName:   smartphone.modelName,
      imageUrl:    smartphone.imageUrl,
      releaseDate: smartphone.releaseDate,
      viewCount:   smartphone.viewCount,
      recentViewCount: recentViews().as("recent_view_count"),
      brandId:     smartphone.brandId,
      brandName:   brand.name,
      verifiedBy:  smartphone.verifiedBy,
      createdAt:   smartphone.createdAt,
    })
    .from(smartphone)
    .leftJoin(brand, eq(smartphone.brandId, brand.id))
    .where(where)
    .orderBy(...orderBy)
    .limit(q.limit)
    .offset((q.page - 1) * q.limit);

  const totalRows = await db
    .select({ n: sql<number>`count(*)` })
    .from(smartphone)
    .leftJoin(brand, eq(smartphone.brandId, brand.id))
    .where(where);

  return { data: rows.map(listItem), page: q.page, limit: q.limit, total: totalRows[0]?.n ?? 0, sort: q.sort };
}

// ── filter ranges (GET /api/smartphones/facets) ───────────────────────────────────────────────────

const round2 = (v: number | null) => (v === null || v === undefined ? null : Math.round(v * 100) / 100);

export const VIDEO_WIDTH_THRESHOLDS = [854, 1280, 1920, 3840, 7680] as const;

export type TypeFacet = {
  count: number;
  eqFocalMin: number | null; eqFocalMax: number | null;
  eqApertureMin: number | null; eqApertureMax: number | null;
  sensorDenominatorMin: number | null; sensorDenominatorMax: number | null;
  resolutionMpMin: number | null; resolutionMpMax: number | null;
  fpsValues: number[];
  /** Longer side threshold ("854", "1280", "1920", "3840", "7680") -> highest fps of a mode with side >= threshold; null = none. */
  videoMaxFpsByWidth: Record<string, number | null>;
};

type StatRow = {
  type: string; facing: string; count: number;
  eqFocalMin: number | null; eqFocalMax: number | null; eqApertureMin: number | null; eqApertureMax: number | null;
  sensorDenominatorMin: number | null; sensorDenominatorMax: number | null;
  resolutionMpMin: number | null; resolutionMpMax: number | null;
};
type ModeRow = { type: string; facing: string; side: number; fps: number };

const minOf = (xs: (number | null)[]) => { const v = xs.filter((x): x is number => x !== null); return v.length ? Math.min(...v) : null; };
const maxOf = (xs: (number | null)[]) => { const v = xs.filter((x): x is number => x !== null); return v.length ? Math.max(...v) : null; };

/** Combines the statistics of several groups (e.g. front cameras of all types) into one description. */
function facetOf(stats: StatRow[], modes: ModeRow[]): TypeFacet {
  const byWidth: Record<string, number | null> = {};
  for (const t of VIDEO_WIDTH_THRESHOLDS) byWidth[String(t)] = round2(maxOf(modes.filter((m) => m.side >= t).map((m) => m.fps)));
  return {
    count: stats.reduce((n, r) => n + r.count, 0),
    eqFocalMin: round2(minOf(stats.map((r) => r.eqFocalMin))), eqFocalMax: round2(maxOf(stats.map((r) => r.eqFocalMax))),
    eqApertureMin: round2(minOf(stats.map((r) => r.eqApertureMin))), eqApertureMax: round2(maxOf(stats.map((r) => r.eqApertureMax))),
    sensorDenominatorMin: round2(minOf(stats.map((r) => r.sensorDenominatorMin))),
    sensorDenominatorMax: round2(maxOf(stats.map((r) => r.sensorDenominatorMax))),
    resolutionMpMin: round2(minOf(stats.map((r) => r.resolutionMpMin))), resolutionMpMax: round2(maxOf(stats.map((r) => r.resolutionMpMax))),
    fpsValues: [...new Set(modes.map((m) => round2(m.fps)!))].sort((a, b) => a - b),
    videoMaxFpsByWidth: byWidth,
  };
}

/**
 * Values actually present in the catalogue (approved cameras): `types` - rear cameras by type,
 * `front` - all front ones together. Ranges of equivalent focal length and aperture (with optical zoom
 * and variable aperture), sensor, resolution, video mode fps, and the highest fps for resolution thresholds.
 * `verified` as in the catalogue list.
 */
export const catalogueFacets = (verified?: boolean) => cachedFixed(`facets:${verified ?? "all"}`, () => loadFacets(verified));

async function loadFacets(verified?: boolean): Promise<{ types: Record<(typeof CAMERA_TYPES)[number], TypeFacet>; front: TypeFacet }> {
  const conds: SQL[] = [eq(camera.status, "approved"), inArray(camera.facing, ["back", "front"])];
  if (verified === true)  conds.push(sql`${smartphone.verifiedBy} IS NOT NULL`);
  if (verified === false) conds.push(sql`${smartphone.verifiedBy} IS NULL`);
  const where = and(...conds);

  const stats: StatRow[] = await db.select({
    type: camera.type,
    facing: camera.facing,
    count: sql<number>`count(*)`,
    eqFocalMin: sql<number | null>`min(${EQ_FOCAL})`,
    eqFocalMax: sql<number | null>`max(${EQ_FOCAL_MAX})`,
    eqApertureMin: sql<number | null>`min(${EQ_APERTURE})`,
    eqApertureMax: sql<number | null>`max(${EQ_APERTURE_N})`,
    sensorDenominatorMin: sql<number | null>`min(${SENSOR_DEN})`,
    sensorDenominatorMax: sql<number | null>`max(${SENSOR_DEN})`,
    resolutionMpMin: sql<number | null>`min(${camera.resolutionMp})`,
    resolutionMpMax: sql<number | null>`max(${camera.resolutionMp})`,
  }).from(camera).innerJoin(cameraEquivalence, eq(cameraEquivalence.cameraId, camera.id))
    .innerJoin(smartphone, eq(camera.smartphoneId, smartphone.id)).where(where).groupBy(camera.type, camera.facing);

  // Modes: longer side (modes are sometimes saved in portrait) and fps
  const modes: ModeRow[] = await db.selectDistinct({
    type: camera.type,
    facing: camera.facing,
    side: sql<number>`MAX(${cameraVideoMode.widthPx}, ${cameraVideoMode.heightPx})`,
    fps: cameraVideoMode.fpsMax,
  }).from(cameraVideoMode)
    .innerJoin(camera, eq(cameraVideoMode.cameraId, camera.id))
    .innerJoin(smartphone, eq(camera.smartphoneId, smartphone.id))
    .where(where);

  const types = {} as Record<(typeof CAMERA_TYPES)[number], TypeFacet>;
  for (const t of CAMERA_TYPES) {
    types[t] = facetOf(stats.filter((r) => r.facing === "back" && r.type === t), modes.filter((m) => m.facing === "back" && m.type === t));
  }
  return { types, front: facetOf(stats.filter((r) => r.facing === "front"), modes.filter((m) => m.facing === "front")) };
}

/**
 * Names of brands (only those with at least one phone) and models from the whole catalogue, each once, exactly as
 * saved, sorted ascending (by character codes, for a stable body and ETag). For correcting typos in the apps.
 */
export const catalogueNames = () => cachedFixed("names", loadNames);

async function loadNames(): Promise<string[]> {
  const brands = await db.selectDistinct({ name: brand.name }).from(smartphone)
    .innerJoin(brand, eq(smartphone.brandId, brand.id));
  const models = await db.selectDistinct({ name: smartphone.modelName }).from(smartphone);
  return [...new Set([...brands, ...models].map((r) => r.name))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
