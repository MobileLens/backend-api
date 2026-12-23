import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { db } from "../db/index.js";
import { camera } from "../db/schema.js";
import { sensorApprox, sensorDiagonalMm } from "../lib/sensorApprox.js";
import { sensorDenominatorOf } from "../lib/cameraSpec.js";

type CameraRow = typeof camera.$inferSelect;

// ── clean-up: sensorFormat once computed by an app rather than given by a person ────────────────────────

/**
 * Formulas an app (and the old backend) may have used to compute the sensor size. The old Android app's formula
 * is not known here from its code, so the list covers variants met in practice; a match only means
 * "suspicious", and a moderator always makes the decision.
 */
const OLD_FORMULAS: { name: string; denominator: (r: CameraRow) => number | null }[] = [
  { name: "backend-approx (18/16 mm per inch)", denominator: (r) => sensorApprox(r)?.denominator ?? null },
  { name: "cropFactor / 2.7", denominator: (r) => (r.cropFactor ? r.cropFactor / 2.7 : null) },
  { name: "16 mm per inch (pixels x pitch)", denominator: (r) => perInch(sensorDiagonalMm({ ...r, cropFactor: null }), 16) },
  { name: "18 mm per inch (pixels x pitch)", denominator: (r) => perInch(sensorDiagonalMm({ ...r, cropFactor: null }), 18) },
  { name: "16 mm per inch (43.27 / crop)", denominator: (r) => perInch(r.cropFactor ? 43.27 / r.cropFactor : null, 16) },
  { name: "18 mm per inch (43.27 / crop)", denominator: (r) => perInch(r.cropFactor ? 43.27 / r.cropFactor : null, 18) },
];

function perInch(diagonalMm: number | null, mmPerInch: number): number | null {
  return diagonalMm && diagonalMm > 0 ? mmPerInch / diagonalMm : null;
}

/** Number of decimal places in the saved format ("1/2.55" -> 2, "1/3.6" -> 1, "1" -> 0). */
function decimalsOf(format: string): number {
  const num = format.startsWith("1/") ? format.slice(2) : format;
  const dot = num.indexOf(".");
  return dot < 0 ? 0 : num.length - dot - 1;
}

/** Whether the saved sensorFormat looks computed with the given formula (equal after rounding to the same precision). */
export function matchedFormula(r: CameraRow): string | null {
  if (!r.sensorFormat) return null;
  const stored = sensorDenominatorOf(r.sensorFormat);
  if (stored === null) return null;
  const isFraction = r.sensorFormat.startsWith("1/");
  const dec = decimalsOf(r.sensorFormat);
  for (const f of OLD_FORMULAS) {
    const d = f.denominator(r);
    if (d === null || !(d > 0)) continue;
    // compared in the same form in which the value was saved: denominator ("1/x") or inches ("x")
    const same = isFraction
      ? Number(d.toFixed(dec)) === Number(r.sensorFormat.slice(2))
      : Number((1 / d).toFixed(dec)) === Number(r.sensorFormat);
    if (same) return f.name;
  }
  return null;
}

export type SensorFormatCandidate = {
  id: string; smartphoneId: string; type: string; facing: string;
  sensorFormat: string; sensorFormatApprox: string | null;
  sensorDenominator: number | null; sensorDenominatorApprox: number | null;
  cropFactor: number | null; pixelPitchUm: number | null; resolutionMp: number | null;
  photoWidthPx: number | null; photoHeightPx: number | null; aspectRatio: string | null;
  matchedFormula: string;
};

/** Approved cameras whose sensorFormat looks computed and hasn't been checked by a moderator. */
export async function sensorFormatCandidates(): Promise<SensorFormatCandidate[]> {
  const rows = await db.select().from(camera)
    .where(and(eq(camera.status, "approved"), isNotNull(camera.sensorFormat), isNull(camera.sensorFormatReviewedAt)));
  const out: SensorFormatCandidate[] = [];
  for (const r of rows) {
    const m = matchedFormula(r);
    if (!m) continue;
    out.push({
      id: r.id, smartphoneId: r.smartphoneId, type: r.type, facing: r.facing,
      sensorFormat: r.sensorFormat!, sensorFormatApprox: r.sensorFormatApprox,
      sensorDenominator: r.sensorDenominator, sensorDenominatorApprox: r.sensorDenominatorApprox,
      cropFactor: r.cropFactor, pixelPitchUm: r.pixelPitchUm, resolutionMp: r.resolutionMp,
      photoWidthPx: r.photoWidthPx, photoHeightPx: r.photoHeightPx, aspectRatio: r.aspectRatio,
      matchedFormula: m,
    });
  }
  return out;
}
