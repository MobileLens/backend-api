import { randomUUID } from "node:crypto";
import { asc, eq, getTableColumns, sql } from "drizzle-orm";
import type { Writes } from "../db/atomically.js";
import { inList, insertRows } from "../db/helpers.js";
import { db } from "../db/index.js";
import { camera, cameraEquivalence, cameraPhotoMode, sensor } from "../db/schema.js";
import { ASPECT_RATIO_RE, cameraAliases, PHOTO_RES_MAX_COUNT, sensorDenominatorOf, validateCameraSpec, type Invalid } from "../lib/cameraSpec.js";
import { tidyNumber } from "../lib/numbers.js";
import { parseAspectRatio } from "../lib/sensorApprox.js";

type Camera = typeof camera.$inferSelect;
type Sensor = typeof sensor.$inferSelect;
export type PhotoMode = Omit<typeof cameraPhotoMode.$inferSelect, "cameraId" | "position">;

const mpOnly = (resolutionMp: number): PhotoMode =>
  ({ resolutionMp, widthPx: null, heightPx: null, binningFactor: null, isDefault: false });

function parseModes(input: unknown): PhotoMode[] | Invalid {
  const invalid = (message: string): Invalid => ({ ok: false, field: "photoModes", message });
  if (!Array.isArray(input) || input.length > PHOTO_RES_MAX_COUNT) return invalid(`Expected at most ${PHOTO_RES_MAX_COUNT} photo modes`);
  const result: PhotoMode[] = [];
  for (const item of input) {
    if (!item || typeof item !== "object") return invalid("Expected a photo mode object");
    let { widthPx: w = null, heightPx: h = null, resolutionMp: mp } = item;
    const { binningFactor = null, isDefault = false } = item;
    if (w !== null || h !== null) {
      if (![w, h].every((v) => Number.isInteger(v) && v > 0 && v <= 30000)) return invalid("Provide both pixel dimensions (1–30000)");
      if (w < h) [w, h] = [h, w];
      const actual = w * h / 1e6;
      mp ??= actual;
      if (Math.abs(actual - mp) > 0.02 * mp) return invalid("Pixel dimensions do not match resolutionMp");
    }
    if (!Number.isFinite(mp) || mp <= 0) return invalid("Provide resolutionMp or pixel dimensions");
    if (binningFactor !== null && (!Number.isInteger(binningFactor) || binningFactor < 1 || binningFactor > 32)) {
      return invalid("binningFactor must be an integer between 1 and 32");
    }
    if (typeof isDefault !== "boolean" || (isDefault && result.some((m) => m.isDefault))) return invalid("At most one default mode is allowed");
    const resolutionMp = tidyNumber(mp);
    if (result.some((m) => m.resolutionMp === resolutionMp && m.widthPx === w && m.heightPx === h && m.binningFactor === binningFactor)) {
      return invalid("Duplicate photo mode");
    }
    result.push({ widthPx: w, heightPx: h, resolutionMp, binningFactor, isDefault });
  }
  return result.sort((a, b) => b.resolutionMp - a.resolutionMp);
}

/** A partial edit never replaces rich mode details unless the client actually changes the list. */
export function cameraInput(changes: Record<string, unknown>, existing?: Camera, actor: "submitter" | "moderator" | "merge" = "submitter") {
  const input: Record<string, unknown> = { ...existing, ...changes };
  const invalidSource = (): Invalid => ({ ok: false, field: "equivalentFocalLengthSource", message: "Provide a lens equivalent and a valid source" });
  if (actor !== "merge") {
    const source = changes["equivalentFocalLengthSource"];
    if (source === "moderator" && actor !== "moderator") return invalidSource();
    if ("equivalentFocalLengthMm" in changes) {
      if (changes["equivalentFocalLengthMm"] === null) {
        if (source != null) return invalidSource();
        input["equivalentFocalLengthSource"] = null;
      } else if (source == null) {
        if (actor !== "moderator") return invalidSource();
        input["equivalentFocalLengthSource"] = "moderator";
      }
    } else if ("equivalentFocalLengthSource" in changes) {
      return invalidSource();
    }
  }
  if ("activeResolutionMp" in changes && !("photoResolutionsMp" in changes)) delete input["photoResolutionsMp"];
  else delete input["activeResolutionMp"];
  const modes = "photoModes" in changes ? parseModes(changes["photoModes"]) : null;
  if (modes && !Array.isArray(modes)) return modes;
  if (modes) input["photoResolutionsMp"] = modes.map((m) => m.resolutionMp);
  const spec = validateCameraSpec(input);
  if (!spec.ok) return spec;
  const data = spec.data;
  if (data.sensorWidthMm !== null && data.sensorHeightMm !== null && data.sensorWidthMm < data.sensorHeightMm) {
    [data.sensorWidthMm, data.sensorHeightMm] = [data.sensorHeightMm, data.sensorWidthMm];
  }
  const unchanged = existing && JSON.stringify(existing.photoResolutionsMp) === JSON.stringify(data.photoResolutionsMp);
  return { ...spec, modes: modes ?? (unchanged ? null : data.photoResolutionsMp.map(mpOnly)) };
}

export function replacePhotoModes(w: Writes, cameraId: string, modes: PhotoMode[]) {
  w.add(db.delete(cameraPhotoMode).where(eq(cameraPhotoMode.cameraId, cameraId)),
    ...insertRows(cameraPhotoMode, modes.map((m, position) => ({ cameraId, position, ...m }))));
}

export async function photoModesOf(cameras: Pick<Camera, "id" | "photoResolutionsMp">[]) {
  const map = new Map<string, PhotoMode[]>();
  if (!cameras.length) return map;
  const modes = await db.select().from(cameraPhotoMode).where(inList(cameraPhotoMode.cameraId, cameras.map((c) => c.id)))
    .orderBy(asc(cameraPhotoMode.position));
  for (const { cameraId, position: _position, ...mode } of modes) {
    const list = map.get(cameraId) ?? [];
    list.push(mode);
    map.set(cameraId, list);
  }
  // An older Worker may have written just the MP projection between migration and deployment.
  for (const c of cameras) {
    const saved = [...new Set(map.get(c.id)?.map((m) => m.resolutionMp))];
    if (JSON.stringify(saved) !== JSON.stringify(c.photoResolutionsMp)) map.set(c.id, c.photoResolutionsMp.map(mpOnly));
  }
  return map;
}

/** Resolve in the guarded catalogue batch. Never promote one phone's measurements to shared facts. */
export async function linkSensor(w: Writes, model: string | null) {
  if (!model) return null;
  const [found] = await db.select({ id: sensor.id }).from(sensor).where(sql`${sensor.model} = ${model} COLLATE NOCASE`);
  if (found) return found.id;
  const id = randomUUID();
  w.add(db.insert(sensor).values({ id, model }));
  return id;
}

export function sensorEdit(current: Sensor, changes: Record<string, unknown>): Invalid | { ok: true; data: Omit<Sensor, "id" | "model"> } {
  const invalid = (field: string): Invalid => ({ ok: false, field, message: `Invalid sensor ${field}` });
  const { id: _id, model: _model, ...data } = current;
  for (const key of Object.keys(data) as (keyof typeof data)[]) {
    if (!Object.hasOwn(changes, key)) continue;
    const v = changes[key];
    if (key === "manufacturer" || key === "nativeAspectRatio" || key === "opticalFormat") {
      if (v !== null && (typeof v !== "string" || !v.trim() || v.length > (key === "manufacturer" ? 64 : 16))) return invalid(key);
      data[key] = v?.trim() ?? null;
    } else {
      if (v !== null && (typeof v !== "number" || !Number.isFinite(v) || v <= 0 ||
        (key.endsWith("Px") ? !Number.isInteger(v) || v > 100000 : v > 100))) return invalid(key);
      data[key] = v;
    }
  }
  if (data.opticalFormat && !sensorDenominatorOf(data.opticalFormat)) return invalid("opticalFormat");
  if (data.nativeAspectRatio && (!ASPECT_RATIO_RE.test(data.nativeAspectRatio) || !parseAspectRatio(data.nativeAspectRatio))) return invalid("nativeAspectRatio");
  for (const [w, h] of [["nativeWidthPx", "nativeHeightPx"], ["widthMm", "heightMm"]] as const) {
    const width = data[w], height = data[h];
    if ((width === null) !== (height === null) || (width !== null && height !== null && width < height)) return invalid(w);
  }
  return { ok: true, data };
}

// Keep write paths on the raw camera table. Only read paths receive fallbacks and compatibility aliases.
export function selectCameras() {
  return db.select({
    ...getTableColumns(camera),
    equivalenceMultiplier: cameraEquivalence.multiplier,
    effectiveMm: cameraEquivalence.focal,
    effectiveSource: cameraEquivalence.source,
  }).from(camera).innerJoin(cameraEquivalence, eq(camera.id, cameraEquivalence.cameraId));
}

export type CameraRead = Awaited<ReturnType<typeof selectCameras>>[number];

export async function cameraDetails(rows: CameraRead[]) {
  const ids = [...new Set(rows.flatMap((c) => c.sensorId ? [c.sensorId] : []))];
  const [modes, sensors] = await Promise.all([photoModesOf(rows),
    ids.length ? db.select().from(sensor).where(inList(sensor.id, ids)) : []]);
  const byId = new Map(sensors.map((s) => [s.id, s]));
  return rows.map(({ effectiveMm, effectiveSource, ...c }) => {
    const multiplier = c.equivalenceMultiplier;
    const equivalent = (value: number | null) => multiplier === null || value === null ? null : value * multiplier;
    const approximate = effectiveSource === "sensor_dimensions" || effectiveSource === "sensor_estimate";
    return {
      ...c, ...cameraAliases(c), sensor: c.sensorId ? byId.get(c.sensorId) ?? null : null,
      photoModes: modes.get(c.id) ?? [],
      equivalentFocalLengthMm: effectiveMm,
      equivalentFocalLengthSource: effectiveSource,
      equivalentFocalLengthMaxMm: equivalent(c.focalLengthMaxMm),
      equivalentAperture: equivalent(c.aperture),
      equivalentApertureNarrow: equivalent(c.apertureNarrow),
      equivalenceIsApproximate: approximate,
      cropFactor: multiplier,
      cropFactorSource: approximate ? "estimated" : effectiveSource === "unknown" ? "unknown" : "reported",
    };
  });
}
