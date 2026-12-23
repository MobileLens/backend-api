/**
 * Approximate sensor size ("type" in inches), computed ONLY by the backend, with one formula.
 * camera.sensorFormat is always a value given by a person (a moderator from the specification, or a submitter
 * who knows it), never computed. The approximation is stored separately (sensorFormatApprox).
 *
 * Diagonal (mm):
 *  a) active sensor dimensions, when known;
 *  b) pixelPitchUm: dimensions in pixels x pixel size. photoWidthPx x photoHeightPx only when their
 *     product is within 5% of resolutionMp (the photo is not binned); otherwise dimensions from resolutionMp
 *     and the sensor's aspect ratio (photoWidthPx/photoHeightPx, then aspectRatio, 4:3 by default).
 *  c) otherwise cropFactor: full-frame diagonal / cropFactor.
 *  d) otherwise no approximation.
 * Denominator = (diagonal < 8 ? 18 : 16) / diagonal (the conventional optical "inch"), rounded to 2 places.
 * Format: denominator >= 1.05 -> "1/2.55"; otherwise 1/denominator with 1 decimal place -> "1", "1.1".
 */

export type SensorApproxInput = {
  sensorWidthMm?: number | null;
  sensorHeightMm?: number | null;
  pixelPitchUm?: number | null;
  resolutionMp?: number | null;
  photoWidthPx?: number | null;
  photoHeightPx?: number | null;
  aspectRatio?: string | null;
  cropFactor?: number | null;
};

export type SensorApprox = { diagonalMm: number; denominator: number; format: string };

export const FULL_FRAME_DIAGONAL_MM = Math.hypot(36, 24);

const pos = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/** "4:3" -> 1.333, "1.48:1" -> 1.48, "1.5" -> 1.5; invalid -> null. */
export function parseAspectRatio(s: string | null | undefined): number | null {
  if (!s) return null;
  const parts = s.split(":").map(Number);
  const r = parts.length === 2 ? parts[0]! / parts[1]! : parts.length === 1 ? parts[0]! : NaN;
  return Number.isFinite(r) && r > 0 ? r : null;
}

/** Sensor diagonal in mm; null when it can't be computed. */
export function sensorDiagonalMm(c: SensorApproxInput): number | null {
  if (pos(c.sensorWidthMm) && pos(c.sensorHeightMm)) return Math.hypot(c.sensorWidthMm, c.sensorHeightMm);
  if (pos(c.pixelPitchUm)) {
    const hasPhoto = pos(c.photoWidthPx) && pos(c.photoHeightPx);
    let w: number | null = null, h: number | null = null;
    if (hasPhoto && pos(c.resolutionMp)) {
      const photoPx = c.photoWidthPx! * c.photoHeightPx!;
      const sensorPx = c.resolutionMp * 1e6;
      if (Math.abs(photoPx - sensorPx) <= 0.05 * sensorPx) { w = c.photoWidthPx!; h = c.photoHeightPx!; }
    }
    if (w === null && pos(c.resolutionMp)) {
      const ratio = hasPhoto ? c.photoWidthPx! / c.photoHeightPx! : parseAspectRatio(c.aspectRatio) ?? 4 / 3;
      w = Math.sqrt(c.resolutionMp * 1e6 * ratio);
      h = w / ratio;
    }
    if (w === null && hasPhoto) { w = c.photoWidthPx!; h = c.photoHeightPx!; } // no MP: this is all we have
    if (w !== null && h !== null) return (Math.hypot(w, h) * c.pixelPitchUm) / 1000;
  }
  if (pos(c.cropFactor)) return FULL_FRAME_DIAGONAL_MM / c.cropFactor;
  return null;
}

/** The denominator without unnecessary zeros: 3.60 -> "3.6", 2.55 -> "2.55", 1 -> "1". */
const trim = (n: number, decimals: number) => String(Number(n.toFixed(decimals)));

export function sensorApprox(c: SensorApproxInput): SensorApprox | null {
  const diagonalMm = sensorDiagonalMm(c);
  if (diagonalMm === null || !(diagonalMm > 0)) return null;
  const denominator = Math.round(((diagonalMm < 8 ? 18 : 16) / diagonalMm) * 100) / 100;
  if (!(denominator > 0)) return null;
  const format = denominator >= 1.05 ? `1/${trim(denominator, 2)}` : trim(1 / denominator, 1);
  return { diagonalMm, denominator, format };
}

/** Fields to save in the camera (insert/update/backfill). */
export function sensorApproxFields(c: SensorApproxInput): { sensorDenominatorApprox: number | null; sensorFormatApprox: string | null } {
  const a = sensorApprox(c);
  return { sensorDenominatorApprox: a?.denominator ?? null, sensorFormatApprox: a?.format ?? null };
}
