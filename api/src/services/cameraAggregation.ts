import { atomically } from "../db/atomically.js";
import { db } from "../db/index.js";
import { camera, EQUIVALENT_SOURCES } from "../db/schema.js";
import { selectCameras, type CameraRead } from "./cameraDetails.js";
import { and, asc, eq } from "drizzle-orm";
import { inList } from "../db/helpers.js";
import { approvedSameLens, sameFocalLength } from "./cameraTwins.js";

const MIN_SUBMISSIONS = 3;
const OUTLIER_THRESHOLD = 0.20;
const MIN_AGREEMENT = 0.66;

type CameraRow = typeof camera.$inferSelect;
type NumericKey = "focalLengthMm" | "aperture" | "equivalenceMultiplier" | "pixelPitchUm" | "resolutionMp";
type DiscreteKey = "afZones" | "ois";

const NUMERIC_KEYS: NumericKey[] = [
  "focalLengthMm", "aperture", "equivalenceMultiplier",
  "pixelPitchUm", "resolutionMp",
];
const DISCRETE_KEYS: DiscreteKey[] = ["afZones", "ois"];

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[mid - 1]! + sorted[mid]!) / 2)
    : sorted[mid]!;
}

// The most frequent known value; null (= unknown) doesn't vote. All null -> null.
function mode<T extends string | number>(all: (T | null)[]): T | null {
  const values = all.filter((v): v is T => v !== null);
  const freq = new Map<T, number>();
  for (const v of values) freq.set(v, (freq.get(v) ?? 0) + 1);
  let best: T | null = values[0] ?? null;
  let bestCount = 0;
  for (const [v, count] of freq) {
    if (count > bestCount) { best = v; bestCount = count; }
  }
  return best;
}

type Complete = CameraRead & Record<NumericKey, number>;
const complete = (row: CameraRead): row is Complete => NUMERIC_KEYS.every((k) => row[k] !== null);

function findOutliers(rows: Complete[]): Set<string> {
  const outlierIds = new Set<string>();
  for (const key of NUMERIC_KEYS) {
    const values = rows.map(r => r[key]);
    const med = median(values);
    if (med === 0) continue;
    for (const row of rows) {
      const val = row[key];
      if (Math.abs(val - med) / med > OUTLIER_THRESHOLD) outlierIds.add(row.id);
    }
  }
  return outlierIds;
}

function agreementScore(rows: CameraRow[]): number {
  if (rows.length === 0) return 0;
  let totalChecks = 0;
  let matching = 0;
  for (const key of DISCRETE_KEYS) {
    const values = rows.map(r => r[key]).filter((v) => v !== null);
    const modeVal = mode(values);
    for (const v of values) {
      totalChecks++;
      if (v === modeVal) matching++;
    }
  }
  return totalChecks === 0 ? 1 : matching / totalChecks;
}

async function aggregateGroup(group: CameraRow[]) {
  if (group.length < MIN_SUBMISSIONS) return;
  await atomically(["catalogue"], async (w) => {
    // A retry must not vote using a row that has since been corrected or reviewed.
    const rows = await selectCameras().where(and(eq(camera.status, "pending"), inList(camera.id, group.map((r) => r.id))))
      .orderBy(asc(camera.submittedAt), asc(camera.id));
    if (rows.length < MIN_SUBMISSIONS || !rows.every((r) => sameGroup(group[0]!, r))) return;
    if (!rows.every(complete)) return; // leave incomplete sensor data for a moderator
    if (new Set(rows.map((r) => r.submitterId)).size !== rows.length) return;
    const outliers = findOutliers(rows);
    const clean = rows.filter((r) => !outliers.has(r.id));
    if (clean.length < MIN_SUBMISSIONS || agreementScore(clean) < MIN_AGREEMENT) return;
    // Pick a real configuration closest to consensus. Independent medians can produce a crop,
    // pitch and resolution that don't belong together, or invalidate the lens's zoom endpoints.
    const targets = NUMERIC_KEYS.map((key) => ({ key, value: median(clean.map((r) => r[key])) }));
    const distance = (r: Complete) => targets.reduce((n, { key, value }) => n + Math.abs(r[key] - value) / value, 0);
    const priority = (r: Complete) => r.equivalentFocalLengthSource === null ? -1 : EQUIVALENT_SOURCES.indexOf(r.equivalentFocalLengthSource);
    const winner = clean.sort((a, b) => priority(b) - priority(a) || distance(a) - distance(b))[0]!;
    if (rows.some((r) => priority(r) > priority(winner))) return; // conflicting stronger source: manual review
    if (await approvedSameLens(winner)) return; // only moderators can change an existing lens
    const review = { reviewedAt: new Date(), reviewedBy: null };
    w.add(
      db.update(camera).set({ ...review, status: "approved" }).where(eq(camera.id, winner.id)),
      db.update(camera).set({ ...review, status: "rejected" }).where(inList(camera.id, rows.filter((r) => r.id !== winner.id).map((r) => r.id))),
    );
  });
}

function sameGroup(a: CameraRow, b: CameraRow) {
  return a.smartphoneId === b.smartphoneId && a.type === b.type && a.facing === b.facing &&
    a.sensorId === b.sensorId && sameFocalLength(a.focalLengthMm, b.focalLengthMm);
}

export async function runAggregationPipeline() {
  const pendingRows = await db.select().from(camera).where(eq(camera.status, "pending"))
    .orderBy(asc(camera.smartphoneId), asc(camera.type), asc(camera.facing), asc(camera.sensorId), asc(camera.focalLengthMm));
  if (pendingRows.length === 0) return;

  const groups: CameraRow[][] = [];
  for (const row of pendingRows) {
    const last = groups.at(-1);
    if (last && sameGroup(last[0]!, row)) last.push(row);
    else groups.push([row]);
  }

  for (const rows of groups) {
    try { await aggregateGroup(rows); }
    catch (err) { console.error("[aggregation] group error:", err); }
  }

  console.log(`[aggregation] processed ${groups.length} groups from ${pendingRows.length} pending rows`);
}
