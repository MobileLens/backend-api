import { db } from "../db/index.js";
import { camera } from "../db/schema.js";
import { and, eq } from "drizzle-orm";
import { approvedTwin, approvedSameLens } from "./cameraTwins.js";
import { refreshSensorApprox } from "./sensorApproxService.js";
import { catalogueChanged } from "./catalogueCache.js";
import { activeResolutionOf } from "../lib/cameraSpec.js";

const MIN_SUBMISSIONS = 3;
const OUTLIER_THRESHOLD = 0.20;
const MIN_AGREEMENT = 0.66;

type CameraRow = typeof camera.$inferSelect;
type NumericKey = "focalLengthMm" | "aperture" | "cropFactor" | "pixelPitchUm" | "resolutionMp";
type DiscreteKey = "afZones" | "ois";

const NUMERIC_KEYS: NumericKey[] = [
  "focalLengthMm", "aperture", "cropFactor",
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

// Najczęstsza znana wartość; null (= nieznane) nie głosuje. Same null -> null.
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

function findOutliers(rows: CameraRow[]): Set<string> {
  const outlierIds = new Set<string>();
  for (const key of NUMERIC_KEYS) {
    const values = rows.map(r => r[key] as number);
    const med = median(values);
    if (med === 0) continue;
    for (const row of rows) {
      const val = row[key] as number;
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

async function aggregateGroup(rows: CameraRow[]) {
  if (rows.length < MIN_SUBMISSIONS) return;

  const outlierIds = findOutliers(rows);
  const cleanRows = rows.filter(r => !outlierIds.has(r.id));

  // better-sqlite3: transakcja musi być synchroniczna (bez async/await), stąd .run()
  db.transaction((tx) => {
    // tylko nadal oczekujące: moderator mógł rozpatrzyć zgłoszenie po odczycie listy
    for (const id of outlierIds) {
      tx.update(camera)
        .set({ status: "rejected", reviewedAt: new Date(), reviewedBy: null })
        .where(and(eq(camera.id, id), eq(camera.status, "pending"))).run();
    }

    if (cleanRows.length < MIN_SUBMISSIONS) return;

    const agreement = agreementScore(cleanRows);
    if (agreement < MIN_AGREEMENT) return;

    const consensusNumeric: Partial<Record<NumericKey, number>> = {};
    for (const key of NUMERIC_KEYS) {
      const values = cleanRows.map(r => r[key] as number);
      consensusNumeric[key] = Math.round(median(values) * 100) / 100;
    }

    const consensusDiscrete: { afZones: number | null; ois: CameraRow["ois"] } = {
      afZones: mode(cleanRows.map(r => r.afZones)),
      ois:     mode(cleanRows.map(r => r.ois)),
    };

    const sorted = [...cleanRows].sort(
      (a, b) => a.submittedAt.getTime() - b.submittedAt.getTime()
    );
    const winner = sorted[0]!;
    // Lista rozdzielczości zdjęć z najwcześniejszego zgłoszenia, przycięta do rozdzielczości z konsensusu.
    const res = consensusNumeric.resolutionMp!;
    const photoResolutionsMp = winner.photoResolutionsMp.filter((v) => v <= res * 1.02);
    const activeResolutionMp = activeResolutionOf(photoResolutionsMp, res);

    // Taki aparat jest już zatwierdzony (np. moderator zrobił to ręcznie) - zgłoszenia są zbędne.
    const candidate = { ...winner, ...consensusNumeric } as Parameters<typeof approvedTwin>[1];
    const twin = approvedTwin(tx, candidate);
    // Ten sam obiektyw jest zatwierdzony, ale z inną wartością: to zmiana istniejących danych,
    // więc decyduje moderator (zgłoszenia zostają w kolejce), a nie automatyczne zatwierdzanie.
    if (!twin && approvedSameLens(tx, candidate)) return;
    const changed = twin ? 0 : tx.update(camera)
      .set({
        status: "approved", reviewedAt: new Date(), reviewedBy: null,
        ...consensusNumeric, ...consensusDiscrete, photoResolutionsMp, activeResolutionMp,
      })
      .where(and(eq(camera.id, winner.id), eq(camera.status, "pending"))).run().changes;

    if (changed) refreshSensorApprox(tx, winner.id); // dane po konsensusie -> nowe przybliżenie matrycy
    const losers = changed ? sorted.filter(r => r.id !== winner.id) : sorted;
    for (const row of losers) {
      tx.update(camera)
        .set({ status: "rejected", reviewedAt: new Date(), reviewedBy: null })
        .where(and(eq(camera.id, row.id), eq(camera.status, "pending"))).run();
    }
  });
  catalogueChanged();
}

export async function runAggregationPipeline() {
  const pendingRows = await db.select().from(camera).where(eq(camera.status, "pending"));
  if (pendingRows.length === 0) return;

  const groups = new Map<string, CameraRow[]>();
  for (const row of pendingRows) {
    const key = `${row.smartphoneId}::${row.type}::${row.facing}`;
    const existing = groups.get(key) ?? [];
    existing.push(row);
    groups.set(key, existing);
  }

  for (const [, rows] of groups) {
    try { await aggregateGroup(rows); }
    catch (err) { console.error("[aggregation] group error:", err); }
  }

  console.log(`[aggregation] processed ${groups.size} groups from ${pendingRows.length} pending rows`);
}

export function startAggregationScheduler(intervalMs = 10 * 60 * 1000) {
  console.log("[aggregation] scheduler started, interval:", intervalMs / 1000, "s");

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = async () => {
    try { await runAggregationPipeline(); }
    catch (err) { console.error("[aggregation] pipeline error:", err); }
    finally { if (!stopped) timer = setTimeout(tick, intervalMs); }
  };

  void tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
