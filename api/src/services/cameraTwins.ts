import { and, eq, ne } from "drizzle-orm";
import type { Writes } from "../db/atomically.js";
import { insertRows } from "../db/helpers.js";
import { db } from "../db/index.js";
import { camera, cameraSubmission, cameraVideoMode, EQUIVALENT_SOURCES, photo } from "../db/schema.js";
import { cameraInput, photoModesOf, replacePhotoModes, type PhotoMode } from "./cameraDetails.js";
import { randomUUID } from "node:crypto";

// Protection against cloned cameras.
//
// approvedTwin: an approved camera with an identical specification (type, facing, focal length, aperture,
// resolution). Such a submission adds nothing, so it isn't saved (CAMERA_EXISTS).
//
// approvedSameLens: an approved camera that is the same physical lens but with a different
// value in its specification (e.g. a resolution or aperture corrected after an app update).
// We recognise a lens by phone, type, facing and focal length (with tolerance), because two different
// lenses of the same type (e.g. 3x and 5x tele) always differ in focal length by tens of percent,
// while aperture and resolution may differ between readings of the same lens.

type Spec = {
  smartphoneId: string; type: string; facing: string;
  focalLengthMm: number; aperture: number; resolutionMp: number | null;
};

const same = (a: number, b: number) => Math.abs(a - b) < 0.005;

/** Relative difference in focal length at which it is still the same lens (5%). */
export const SAME_LENS_FOCAL_TOLERANCE = 0.05;
export const sameFocalLength = (a: number, b: number) => Math.abs(a - b) <= SAME_LENS_FOCAL_TOLERANCE * Math.max(a, b);

function approvedOfSameKind(spec: Spec, excludeId?: string) {
  return db.select({
    id: camera.id, focalLengthMm: camera.focalLengthMm, aperture: camera.aperture, resolutionMp: camera.resolutionMp,
  }).from(camera).where(and(
    eq(camera.smartphoneId, spec.smartphoneId), eq(camera.type, spec.type as never),
    eq(camera.facing, spec.facing as never), eq(camera.status, "approved"),
    ...(excludeId ? [ne(camera.id, excludeId)] : []),
  ));
}

/** An approved camera with the same specification (except `excludeId`); null when there is none. */
export async function approvedTwin(spec: Spec, excludeId?: string): Promise<string | null> {
  const twin = (await approvedOfSameKind(spec, excludeId)).find((r) => same(r.focalLengthMm, spec.focalLengthMm)
    && same(r.aperture, spec.aperture)
    && (spec.resolutionMp === null || (r.resolutionMp !== null && same(r.resolutionMp, spec.resolutionMp))));
  return twin?.id ?? null;
}

/**
 * An approved camera that is the same lens (same type and facing, focal length different
 * by at most 5%), regardless of the other parameters. With several candidates, the closest focal length.
 */
export async function approvedSameLens(spec: Spec, excludeId?: string): Promise<string | null> {
  let best: { id: string; diff: number } | null = null;
  for (const r of await approvedOfSameKind(spec, excludeId)) {
    if (!(r.focalLengthMm > 0) || !(spec.focalLengthMm > 0)) continue;
    const diff = Math.abs(r.focalLengthMm - spec.focalLengthMm) / Math.max(r.focalLengthMm, spec.focalLengthMm);
    if (diff <= SAME_LENS_FOCAL_TOLERANCE && (!best || diff < best.diff)) best = { id: r.id, diff };
  }
  return best?.id ?? null;
}

type VideoModeIn = { widthPx: number; heightPx: number; fpsMax: number };

const modeKey = (m: VideoModeIn) => `${Math.max(m.widthPx, m.heightPx)}x${Math.min(m.widthPx, m.heightPx)}@${m.fpsMax}`;

/** Fields a submission can fill in or change in an existing lens (without the moderator's note). */
const UPDATABLE_KEYS = [
  "equivalentFocalLengthMm", "equivalentFocalLengthSource", "sensorWidthMm", "sensorHeightMm", "pixelPitchUm", "photoResolutionsMp", "afZones", "ois", "variableAperture", "apertureNarrow",
  "opticalZoom", "focalLengthMaxMm", "sensorFormat", "sensorModel", "photoWidthPx", "photoHeightPx", "aspectRatio",
] as const;

function differs(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) > 0.005 * Math.max(1, Math.abs(b));
  return JSON.stringify(a) !== JSON.stringify(b);
}

/**
 * Whether a submission of a camera with an identical basic specification adds something new to the lens `lensId`:
 * a different list of video modes, or a different (non-empty) value in one of the other fields.
 * If not, it is an ordinary duplicate (CAMERA_EXISTS). If so, the submission goes to a moderator as an update.
 */
export async function bringsNewData(
  lensId: string, submission: Record<string, unknown>, modes: VideoModeIn[], photoModes: PhotoMode[],
): Promise<boolean> {
  const [lens] = await db.select().from(camera).where(eq(camera.id, lensId));
  if (!lens) return true;
  for (const k of UPDATABLE_KEYS) {
    const v = submission[k];
    if (v === null || v === undefined || (Array.isArray(v) && v.length === 0)) continue;
    if (differs(v, lens[k])) return true;
  }
  if (photoModes.some((m) => m.widthPx !== null || m.binningFactor !== null || m.isDefault)) {
    const saved = (await photoModesOf([lens])).get(lensId) ?? [];
    if (differs(saved, photoModes)) return true;
  }
  if (modes.length) {
    const have = await db.select().from(cameraVideoMode).where(eq(cameraVideoMode.cameraId, lensId));
    const a = new Set(have.map(modeKey)), b = new Set(modes.map(modeKey));
    if (a.size !== b.size || [...b].some((k) => !a.has(k))) return true;
  }
  return false;
}

type VideoModeRow = Omit<typeof cameraVideoMode.$inferInsert, "id" | "cameraId">;

/**
 * Approving a submission that updates an existing lens (inside atomically with the catalogue group):
 * - the lens `lensId` gets the specification from the submission (the id, status and author
 *   of the original entry stay, and fields empty in the submission don't overwrite existing ones),
 * - video modes: those given by the moderator, or else from the submission, if it had any,
 * - photos sent for the submission move to the lens,
 * - the submission's row is deleted, so one lens remains in the catalogue.
 */
export async function mergeSubmissionIntoLens(
  w: Writes, submissionId: string, lensId: string, spec: typeof camera.$inferSelect, modes: VideoModeRow[] | null,
  photoModes: PhotoMode[] | null,
) {
  // the reason for the decision stays with the submission too: in the lens, the original entry's author would see it
  const { id: _id, smartphoneId: _p, submitterId: _s, status: _st, submittedAt: _sa, reviewReason: _r,
    reviewedBy, reviewedAt, ...specOnly } = spec;
  // A missing value in the submission (null) doesn't clear what the lens already has (e.g. the moderator's note
  // or a sensor size from the manufacturer's specification).
  const known = Object.fromEntries(Object.entries(specOnly).filter(([, v]) => v !== null && v !== undefined));
  const lens = (await db.select().from(camera).where(eq(camera.id, lensId)))[0]!;
  // A sparse or lower-priority submission must not overwrite a corrected base field of view.
  const rank = (s: typeof lens.equivalentFocalLengthSource) => s === null ? -1 : EQUIVALENT_SOURCES.indexOf(s);
  if (rank(spec.equivalentFocalLengthSource) < rank(lens.equivalentFocalLengthSource)) {
    delete known["equivalentFocalLengthMm"];
    delete known["equivalentFocalLengthSource"];
  }
  // A sparse update must not replace rich modes with [].
  const submitted = photoModes ?? (await photoModesOf([spec])).get(submissionId) ?? [];
  const rich = submitted.some((m) => m.widthPx !== null || m.binningFactor !== null || m.isDefault);
  if (!photoModes && !submitted.length) {
    delete known["photoResolutionsMp"];
    delete known["activeResolutionMp"];
  }
  const validated = cameraInput(photoModes || rich ? { ...known, photoModes: submitted } : known, lens, "merge");
  if (!validated.ok) return validated;
  if (validated.modes) replacePhotoModes(w, lensId, validated.modes);

  const submissionModes = await db.select().from(cameraVideoMode).where(eq(cameraVideoMode.cameraId, submissionId));
  const newModes = modes ?? (submissionModes.length
    ? submissionModes.map(({ id: _m, cameraId: _c, ...m }) => m)
    : null);
  if (newModes) replaceVideoModes(w, lensId, newModes);

  w.add(
    db.update(camera).set({ ...known, ...validated.data, reviewedBy, reviewedAt }).where(eq(camera.id, lensId)),
    db.update(cameraSubmission).set({ cameraId: lensId, status: "merged" }).where(eq(cameraSubmission.id, submissionId)),
    db.update(photo).set({ cameraId: lensId }).where(eq(photo.cameraId, submissionId)),
    db.delete(camera).where(eq(camera.id, submissionId)), // the submission's video modes are deleted by cascade
  );
  return null;
}

/** Replaces the camera's video modes. */
export function replaceVideoModes(w: Writes, cameraId: string, modes: VideoModeRow[]): void {
  w.add(
    db.delete(cameraVideoMode).where(eq(cameraVideoMode.cameraId, cameraId)),
    ...insertRows(cameraVideoMode, modes.map((m) => ({ id: randomUUID(), cameraId, ...m }))),
  );
}
