import { and, eq, ne } from "drizzle-orm";
import { inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import { EQUIVALENT_SOURCES, photo } from "../db/schema.js";
import { tidyNumber } from "./numbers.js";
import { FULL_FRAME_DIAGONAL_MM, sensorApproxFields, sensorDiagonalMm } from "./sensorApprox.js";

export const CAMERA_TYPES = ["wide", "ultrawide", "tele", "macro", "other"] as const;
export const FACINGS      = ["back", "front", "other"] as const;
export const OIS_TYPES    = ["none", "optical", "sensor_shift"] as const;

export type CameraSpec = {
  type: (typeof CAMERA_TYPES)[number];
  facing: (typeof FACINGS)[number];
  focalLengthMm: number;
  equivalentFocalLengthMm: number | null;
  equivalentFocalLengthSource: (typeof EQUIVALENT_SOURCES)[number] | null;
  aperture: number;
  cropFactor: null;
  cropFactorReported: null;
  cropFactorSource: "unknown";
  sensorWidthMm: number | null;
  sensorHeightMm: number | null;
  pixelPitchUm: number | null;
  resolutionMp: number | null;
  activeResolutionMp: number | null; // computed: max(photoResolutionsMp) or resolutionMp
  photoResolutionsMp: number[];     // descending, no repeats; [] = unknown
  afZones: number | null;
  ois: (typeof OIS_TYPES)[number] | null;
  variableAperture: boolean;
  apertureNarrow: number | null;
  opticalZoom: boolean;
  focalLengthMaxMm: number | null;
  sensorFormat: string | null;
  sensorModel: string | null;
  sensorDenominator: number | null;
  sensorDenominatorApprox: number | null;
  sensorFormatApprox: string | null;
  photoWidthPx: number | null;
  photoHeightPx: number | null;
  aspectRatio: string | null;
  note: string | null;
};

const CAMERA_ALIASES = {
  sensorResolutionMp: "resolutionMp",
  maxPhotoResolutionMp: "activeResolutionMp",
  apertureMinFNumber: "aperture",
  apertureMaxFNumber: "apertureNarrow",
  focalLengthMinMm: "focalLengthMm",
  sensorAspectRatio: "aspectRatio",
  nativePixelPitchUm: "pixelPitchUm",
  opticalFormat: "sensorFormat",
} as const satisfies Record<string, keyof CameraSpec>;

/** Normalize a request before merging it with a saved row. Explicit fields win, including null. */
export function normalizeCameraFields(input: Record<string, unknown>): Record<string, unknown> {
  const fields = { ...input };
  for (const [alias, key] of Object.entries(CAMERA_ALIASES)) {
    if (Object.hasOwn(fields, alias)) {
      fields[key] = fields[alias];
      delete fields[alias];
    }
  }
  // Response aliases are not evidence for a lens equivalent.
  delete fields["cropFactor"];
  delete fields["cropFactorReported"];
  delete fields["cropFactorSource"];
  return fields;
}

type AliasMap = typeof CAMERA_ALIASES;

/** Extra response fields only; cropFactor is the effective value, not an alias for the report. */
export function cameraAliases(c: Pick<CameraSpec, AliasMap[keyof AliasMap]>) {
  return Object.fromEntries(Object.entries(CAMERA_ALIASES).map(([alias, key]) => [alias, c[key]])) as {
    [K in keyof AliasMap]: CameraSpec[AliasMap[K]];
  };
}

// Sensor size without the inch sign: "1/1.28", "1/2.55", "1" or "1.5".
const SENSOR_FORMAT_RE = /^(1\/\d+(\.\d+)?|\d+(\.\d+)?)$/;
// Sensor aspect ratio: "4:3", "3:2", "1:1", "16:9" (decimals are allowed too, e.g. "1.91:1").
export const ASPECT_RATIO_RE = /^\d+(\.\d+)?:\d+(\.\d+)?$/;
const NOTE_MAX = 500;
const PHOTO_PX_MAX = 30000;

/**
 * Sensor size denominator for numeric comparison: "1/1.28" -> 1.28, "1" -> 1, "1.5" -> 0.6667.
 * A larger value = a smaller sensor. null when the format is empty or invalid.
 */
export function sensorDenominatorOf(format: string | null | undefined): number | null {
  if (!format || !SENSOR_FORMAT_RE.test(format)) return null;
  const v = format.startsWith("1/") ? Number(format.slice(2)) : 1 / Number(format);
  return Number.isFinite(v) && v > 0 ? Math.round(v * 10000) / 10000 : null;
}

/** Optional text field: missing / null / "" => null; otherwise the string after trim(). */
function optText(v: unknown): { ok: true; value: string | null } | { ok: false } {
  if (v === undefined || v === null) return { ok: true, value: null };
  if (typeof v !== "string") return { ok: false };
  const t = v.trim();
  return { ok: true, value: t === "" ? null : t };
}

export const MAX_VIDEO_FPS = 2000;
export const SENSOR_MODEL_MAX = 64;
export const MAX_VIDEO_SIDE = 16384;

export type VideoModeInput = { widthPx: number; heightPx: number; fpsMax: number; note: string | null };

export type Invalid = { ok: false; field: string; message: string };

const RANGES = {
  focalLengthMm:      [0.5, 100],
  aperture:           [0.5, 32],
  pixelPitchUm:       [0.1, 10],
  resolutionMp:       [0.1, 500],
} as const;

export const PHOTO_RES_MAX_COUNT = 8;
const PHOTO_RES_RANGE = [0.1, 500] as const;
// Some camera apps upscale (an 8 MP telephoto saving 12 MP photos). Below 4, so that the MP of a sensor and of its
// 2x2-binned photos entered the wrong way round (12.5 and 50) are still refused.
const PHOTO_RES_MAX_UPSCALE = 3;

/** Resolution in answers, for backward compatibility: the largest in the list, or the sensor resolution. */
export function activeResolutionOf(list: number[], resolutionMp: number | null): number | null {
  return list.length ? Math.max(...list) : resolutionMp;
}

/**
 * List of photo resolutions. `photoResolutionsMp` (the full list) takes precedence; without it the old
 * `activeResolutionMp` X -> [X]. Neither (or null / []) -> [] = unknown.
 */
function parsePhotoResolutions(input: Record<string, unknown>, resolutionMp: number | null): { ok: true; value: number[] } | Invalid {
  const max = resolutionMp === null ? PHOTO_RES_RANGE[1] : tidyNumber(resolutionMp * PHOTO_RES_MAX_UPSCALE);
  const raw = input["photoResolutionsMp"];
  if (raw !== undefined && raw !== null) {
    const F = "photoResolutionsMp";
    if (!Array.isArray(raw)) return bad(F, "photoResolutionsMp must be an array of numbers (use [] for unknown)");
    if (raw.length > 100) return bad(F, `photoResolutionsMp can have at most ${PHOTO_RES_MAX_COUNT} values`); // repeats are allowed
    const vals: number[] = [];
    for (const v of raw) {
      const n = num(v);
      if (n === null || n < PHOTO_RES_RANGE[0] || n > PHOTO_RES_RANGE[1]) {
        return bad(F, `photoResolutionsMp values must be numbers between ${PHOTO_RES_RANGE[0]} and ${PHOTO_RES_RANGE[1]}`);
      }
      if (n > max) return bad(F, `photoResolutionsMp values cannot be more than ${PHOTO_RES_MAX_UPSCALE} times resolutionMp (${resolutionMp})`);
      vals.push(n);
    }
    const list = [...new Set(vals)].sort((a, b) => b - a);
    if (list.length > PHOTO_RES_MAX_COUNT) return bad(F, `photoResolutionsMp can have at most ${PHOTO_RES_MAX_COUNT} values`);
    return { ok: true, value: list };
  }
  const legacy = input["activeResolutionMp"];
  if (legacy === undefined || legacy === null) return { ok: true, value: [] };
  const n = num(legacy);
  if (n === null || n < PHOTO_RES_RANGE[0] || n > PHOTO_RES_RANGE[1]) {
    return bad("activeResolutionMp", `activeResolutionMp must be a number between ${PHOTO_RES_RANGE[0]} and ${PHOTO_RES_RANGE[1]}`);
  }
  if (n > max) return bad("activeResolutionMp", `activeResolutionMp cannot be more than ${PHOTO_RES_MAX_UPSCALE} times resolutionMp (${resolutionMp})`);
  return { ok: true, value: [n] };
}

const bad = (field: string, message: string): Invalid => ({ ok: false, field, message });

// Numbers from clients without float32 noise (2.4000000953674316 -> 2.4), see lib/numbers.ts.
function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? tidyNumber(v) : null;
}

/** Validates a COMPLETE camera specification (when editing: existing values merged with the changes). */
export function validateCameraSpec(raw: Record<string, unknown>): { ok: true; data: CameraSpec } | Invalid {
  const input = normalizeCameraFields(raw);
  const type = input["type"];
  if (typeof type !== "string" || !(CAMERA_TYPES as readonly string[]).includes(type)) {
    return bad("type", `type must be one of: ${CAMERA_TYPES.join(", ")}`);
  }
  const facing = input["facing"];
  if (typeof facing !== "string" || !(FACINGS as readonly string[]).includes(facing)) {
    return bad("facing", `facing must be one of: ${FACINGS.join(", ")}`);
  }

  const out: Record<string, number> = {};
  for (const [key, [min, max]] of Object.entries(RANGES)) {
    if ((key === "pixelPitchUm" || key === "resolutionMp") && input[key] == null) continue;
    const n = num(input[key]);
    if (n === null || n < min || n > max) return bad(key, `${key} must be a number between ${min} and ${max}`);
    out[key] = n;
  }
  const resolutionMp = out["resolutionMp"] ?? null;
  const pixelPitchUm = out["pixelPitchUm"] ?? null;
  const pr = parsePhotoResolutions(input, resolutionMp);
  if (!pr.ok) return pr;

  // afZones and ois: missing or null = unknown (0 / "none" mean "definitely none").
  const afRaw = input["afZones"] ?? null;
  const afZones = afRaw === null ? null : num(afRaw);
  if (afRaw !== null && (afZones === null || !Number.isInteger(afZones) || afZones < 0 || afZones > 100000)) {
    return bad("afZones", "afZones must be null or an integer between 0 and 100000");
  }

  const ois = input["ois"] ?? null;
  if (ois !== null && (typeof ois !== "string" || !(OIS_TYPES as readonly string[]).includes(ois))) {
    return bad("ois", `ois must be null or one of: ${OIS_TYPES.join(", ")}`);
  }

  const variableAperture = input["variableAperture"] ?? false;
  const opticalZoom = input["opticalZoom"] ?? false;
  if (typeof variableAperture !== "boolean") return bad("variableAperture", "variableAperture must be a boolean");
  if (typeof opticalZoom !== "boolean") return bad("opticalZoom", "opticalZoom must be a boolean");

  let apertureNarrow: number | null = null;
  if (variableAperture) {
    apertureNarrow = num(input["apertureNarrow"]);
    if (apertureNarrow === null || apertureNarrow <= out["aperture"]! || apertureNarrow > 64) {
      return bad("apertureNarrow", "apertureNarrow must be a number greater than aperture (max 64)");
    }
  }
  let focalLengthMaxMm: number | null = null;
  if (opticalZoom) {
    focalLengthMaxMm = num(input["focalLengthMaxMm"]);
    if (focalLengthMaxMm === null || focalLengthMaxMm <= out["focalLengthMm"]! || focalLengthMaxMm > 1000) {
      return bad("focalLengthMaxMm", "focalLengthMaxMm must be a number greater than focalLengthMm (max 1000)");
    }
  }

  // ── additional fields (optional) ──
  const sf = optText(input["sensorFormat"]);
  if (!sf.ok || (sf.value !== null && (sf.value.length > 16 || !SENSOR_FORMAT_RE.test(sf.value)))) {
    return bad("sensorFormat", 'sensorFormat must look like "1/1.28" or "1" (no inch sign)');
  }
  if (sf.value !== null && Number(sf.value.split("/").pop()) <= 0) {
    return bad("sensorFormat", "sensorFormat must be greater than 0");
  }

  const px = (key: "photoWidthPx" | "photoHeightPx"): number | null | Invalid => {
    const v = input[key];
    if (v === undefined || v === null) return null;
    const n = num(v);
    if (n === null || !Number.isInteger(n) || n < 1 || n > PHOTO_PX_MAX) {
      return bad(key, `${key} must be an integer between 1 and ${PHOTO_PX_MAX}`);
    }
    return n;
  };
  let photoWidthPx = px("photoWidthPx");
  if (photoWidthPx !== null && typeof photoWidthPx === "object") return photoWidthPx;
  let photoHeightPx = px("photoHeightPx");
  if (photoHeightPx !== null && typeof photoHeightPx === "object") return photoHeightPx;
  // The longer side is always the width: a portrait photo (e.g. 3000x4000) becomes 4000x3000.
  if (photoWidthPx !== null && photoHeightPx !== null && photoHeightPx > photoWidthPx) {
    [photoWidthPx, photoHeightPx] = [photoHeightPx, photoWidthPx];
  }

  const ar = optText(input["aspectRatio"]);
  if (!ar.ok || (ar.value !== null && (ar.value.length > 16 || !ASPECT_RATIO_RE.test(ar.value)))) {
    return bad("aspectRatio", 'aspectRatio must look like "4:3", "3:2" or "1:1"');
  }
  if (ar.value !== null && ar.value.split(":").some((p) => Number(p) <= 0)) {
    return bad("aspectRatio", "aspectRatio parts must be greater than 0");
  }

  const sensorWidthMm = num(input["sensorWidthMm"]);
  const sensorHeightMm = num(input["sensorHeightMm"]);
  if (input["sensorWidthMm"] != null && (sensorWidthMm === null || sensorWidthMm <= 0)) {
    return bad("sensorWidthMm", "sensorWidthMm must be a positive number or null");
  }
  if (input["sensorHeightMm"] != null && (sensorHeightMm === null || sensorHeightMm <= 0)) {
    return bad("sensorHeightMm", "sensorHeightMm must be a positive number or null");
  }
  if ((sensorWidthMm === null) !== (sensorHeightMm === null)) {
    return bad(sensorWidthMm === null ? "sensorWidthMm" : "sensorHeightMm", "Provide both active sensor dimensions or neither");
  }
  // Store the lens measurement, never a derived sensor crop. The D1 view resolves fallbacks on read.
  const focal = out["focalLengthMm"]!;
  const equivalentFocalLengthMm = input["equivalentFocalLengthMm"] ?? null;
  const source = input["equivalentFocalLengthSource"] ?? null;
  if (equivalentFocalLengthMm !== null && (typeof equivalentFocalLengthMm !== "number" || !Number.isFinite(equivalentFocalLengthMm) ||
    equivalentFocalLengthMm < focal || equivalentFocalLengthMm > 20 * focal)) {
    return bad("equivalentFocalLengthMm", "The equivalent must be between 1 and 20 times the physical focal length");
  }
  if ((equivalentFocalLengthMm === null) !== (source === null) ||
    (source !== null && !(EQUIVALENT_SOURCES as readonly unknown[]).includes(source))) {
    return bad("equivalentFocalLengthSource", "Supply the equivalent and its source together");
  }

  const sensor = {
    sensorWidthMm, sensorHeightMm, aspectRatio: ar.value,
    pixelPitchUm, resolutionMp,
  };
  if (sensorWidthMm !== null || (equivalentFocalLengthMm === null && pixelPitchUm !== null && resolutionMp !== null)) {
    const diagonal = sensorDiagonalMm(sensor);
    if (!diagonal || diagonal > FULL_FRAME_DIAGONAL_MM || diagonal < FULL_FRAME_DIAGONAL_MM / 20) {
      return bad("sensorWidthMm", "Sensor dimensions are outside the supported range");
    }
  }

  // Sensor model (e.g. "Sony IMX989", "Samsung ISOCELL HP2"): any text, whitespace collapsed.
  const sm = optText(input["sensorModel"]);
  if (!sm.ok || (sm.value !== null && sm.value.length > SENSOR_MODEL_MAX)) {
    return bad("sensorModel", `sensorModel must be a string of at most ${SENSOR_MODEL_MAX} characters`);
  }
  const sensorModel = sm.value === null ? null : sm.value.replace(/\s+/g, " ");

  const nt = optText(input["note"]);
  if (!nt.ok || (nt.value !== null && nt.value.length > NOTE_MAX)) {
    return bad("note", `note must be a string of at most ${NOTE_MAX} characters`);
  }

  return {
    ok: true,
    data: {
      type: type as CameraSpec["type"],
      facing: facing as CameraSpec["facing"],
      focalLengthMm: out["focalLengthMm"]!,
      aperture: out["aperture"]!,
      equivalentFocalLengthMm,
      equivalentFocalLengthSource: source as CameraSpec["equivalentFocalLengthSource"],
      cropFactor: null,
      cropFactorReported: null,
      cropFactorSource: "unknown",
      sensorWidthMm,
      sensorHeightMm,
      pixelPitchUm,
      resolutionMp,
      activeResolutionMp: activeResolutionOf(pr.value, resolutionMp),
      photoResolutionsMp: pr.value,
      afZones,
      ois: ois as CameraSpec["ois"],
      variableAperture,
      apertureNarrow,
      opticalZoom,
      focalLengthMaxMm,
      sensorFormat: sf.value,
      sensorModel,
      sensorDenominator: sensorDenominatorOf(sf.value),
      // the approximation always comes from the camera data (also when sensorFormat is given, as a hint)
      ...sensorApproxFields({ ...sensor, photoWidthPx, photoHeightPx }),
      photoWidthPx,
      photoHeightPx,
      aspectRatio: ar.value,
      note: nt.value,
    },
  };
}

export function validateVideoModes(input: unknown): { ok: true; data: VideoModeInput[] } | Invalid {
  if (input === undefined || input === null) return { ok: true, data: [] };
  if (!Array.isArray(input) || input.length > 30) return bad("videoModes", "videoModes must be an array of at most 30 items");
  const data: VideoModeInput[] = [];
  const seen = new Set<string>();
  for (const m of input) {
    const o = (m ?? {}) as Record<string, unknown>;
    const w = num(o["widthPx"]), h = num(o["heightPx"]), f = num(o["fpsMax"]);
    if (w === null || !Number.isInteger(w) || w < 1 || w > MAX_VIDEO_SIDE) return bad("videoModes.widthPx", `widthPx must be an integer between 1 and ${MAX_VIDEO_SIDE}`);
    if (h === null || !Number.isInteger(h) || h < 1 || h > MAX_VIDEO_SIDE) return bad("videoModes.heightPx", `heightPx must be an integer between 1 and ${MAX_VIDEO_SIDE}`);
    // 2000: the fastest physical modes are about 1920 fps. Interpolated values (e.g. 7680 fps) are not
    // modes; a moderator writes them in the `note` of the 1920 fps mode.
    if (f === null || f < 1 || f > MAX_VIDEO_FPS) return bad("videoModes.fpsMax", `fpsMax must be a number between 1 and ${MAX_VIDEO_FPS}`);
    const key = `${Math.max(w, h)}x${Math.min(w, h)}@${f}`;
    if (seen.has(key)) return bad("videoModes", `Duplicate video mode ${w}x${h} ${f} fps`);
    seen.add(key);
    const note = o["note"];
    if (note !== undefined && note !== null && (typeof note !== "string" || note.length > 128)) {
      return bad("videoModes.note", "note must be a string of at most 128 characters");
    }
    data.push({ widthPx: w, heightPx: h, fpsMax: f, note: (note as string | null | undefined) ?? null });
  }
  return { ok: true, data };
}

const MIN_SAMPLE_VALUES = 2;

type SampleRow = { a: number | null; f: number | null };

function coverageOf(rows: SampleRow[], flags: { variableAperture: boolean; opticalZoom: boolean }) {
  const apertureValues = new Set(rows.filter(r => r.a !== null).map(r => Math.round(r.a! * 100)));
  const focalLengthValues = new Set(rows.filter(r => r.f !== null).map(r => Math.round(r.f! * 10)));
  const satisfied =
    (!flags.variableAperture || apertureValues.size >= MIN_SAMPLE_VALUES) &&
    (!flags.opticalZoom || focalLengthValues.size >= MIN_SAMPLE_VALUES);
  return {
    required: MIN_SAMPLE_VALUES,
    needsApertureSamples: flags.variableAperture,
    needsZoomSamples: flags.opticalZoom,
    apertureValues: apertureValues.size,
    focalLengthValues: focalLengthValues.size,
    satisfied,
  };
}

/** Sample coverage for many cameras in one query (the /mine and /pending lists). */
export async function sampleCoverageMany<T extends { id: string; variableAperture: boolean; opticalZoom: boolean }>(cams: T[]) {
  const byCam = new Map<string, SampleRow[]>();
  if (cams.length > 0) {
    const rows = await db.select({ cameraId: photo.cameraId, a: photo.exifAperture, f: photo.exifFocalLength })
      .from(photo).where(and(inList(photo.cameraId, cams.map((c) => c.id)), ne(photo.status, "deleted")));
    for (const r of rows) byCam.set(r.cameraId, [...(byCam.get(r.cameraId) ?? []), r]);
  }
  return new Map(cams.map((c) => [c.id, coverageOf(byCam.get(c.id) ?? [], c)]));
}

/**
 * A camera with variable aperture / optical zoom needs photos taken at at least two different
 * values (aperture and/or focal length from EXIF). Photos that aren't deleted count.
 */
export async function sampleCoverage(
  cameraId: string, flags: { variableAperture: boolean; opticalZoom: boolean },
) {
  const rows = await db.select({ a: photo.exifAperture, f: photo.exifFocalLength })
    .from(photo).where(and(eq(photo.cameraId, cameraId), ne(photo.status, "deleted")));
  return coverageOf(rows, flags);
}
