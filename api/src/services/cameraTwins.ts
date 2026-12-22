import { and, eq, ne } from "drizzle-orm";
import { db } from "../db/index.js";
import { camera, cameraVideoMode, photo, video } from "../db/schema.js";
import { refreshSensorApprox } from "./sensorApproxService.js";
import { randomUUID } from "node:crypto";

// Ochrona przed klonami aparatów.
//
// approvedTwin: zatwierdzony aparat o identycznej specyfikacji (typ, kierunek, ogniskowa, przysłona,
// rozdzielczość). Takie zgłoszenie nic nie wnosi, więc nie jest zapisywane (CAMERA_EXISTS).
//
// approvedSameLens: zatwierdzony aparat, który jest tym samym fizycznym obiektywem, ale z inną
// wartością w specyfikacji (np. poprawiona rozdzielczość albo przysłona po aktualizacji aplikacji).
// Obiektyw rozpoznajemy po telefonie, typie, kierunku i ogniskowej (z tolerancją), bo dwa różne
// obiektywy tego samego typu (np. tele 3x i 5x) zawsze różnią się ogniskową o kilkadziesiąt procent,
// a przysłona i rozdzielczość mogą się różnić między odczytami tego samego obiektywu.

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Spec = {
  smartphoneId: string; type: string; facing: string;
  focalLengthMm: number; aperture: number; resolutionMp: number;
};

const same = (a: number, b: number) => Math.abs(a - b) < 0.005;

/** Względna różnica ogniskowych, przy której to nadal ten sam obiektyw (5%). */
export const SAME_LENS_FOCAL_TOLERANCE = 0.05;

function approvedOfSameKind(tx: Tx | typeof db, spec: Spec, excludeId?: string) {
  return tx.select({
    id: camera.id, focalLengthMm: camera.focalLengthMm, aperture: camera.aperture, resolutionMp: camera.resolutionMp,
  }).from(camera).where(and(
    eq(camera.smartphoneId, spec.smartphoneId), eq(camera.type, spec.type as never),
    eq(camera.facing, spec.facing as never), eq(camera.status, "approved"),
    ...(excludeId ? [ne(camera.id, excludeId)] : []),
  )).all();
}

/** Zatwierdzony aparat o tej samej specyfikacji (bez `excludeId`); null, gdy nie ma. */
export function approvedTwin(tx: Tx | typeof db, spec: Spec, excludeId?: string): string | null {
  const twin = approvedOfSameKind(tx, spec, excludeId).find((r) => same(r.focalLengthMm, spec.focalLengthMm)
    && same(r.aperture, spec.aperture) && same(r.resolutionMp, spec.resolutionMp));
  return twin?.id ?? null;
}

/**
 * Zatwierdzony aparat, który jest tym samym obiektywem (ten sam typ i kierunek, ogniskowa różna
 * o najwyżej 5%), niezależnie od pozostałych parametrów. Przy kilku kandydatach - najbliższa ogniskowa.
 */
export function approvedSameLens(tx: Tx | typeof db, spec: Spec, excludeId?: string): string | null {
  let best: { id: string; diff: number } | null = null;
  for (const r of approvedOfSameKind(tx, spec, excludeId)) {
    if (!(r.focalLengthMm > 0) || !(spec.focalLengthMm > 0)) continue;
    const diff = Math.abs(r.focalLengthMm - spec.focalLengthMm) / Math.max(r.focalLengthMm, spec.focalLengthMm);
    if (diff <= SAME_LENS_FOCAL_TOLERANCE && (!best || diff < best.diff)) best = { id: r.id, diff };
  }
  return best?.id ?? null;
}

type VideoModeIn = { widthPx: number; heightPx: number; fpsMax: number };

const modeKey = (m: VideoModeIn) => `${Math.max(m.widthPx, m.heightPx)}x${Math.min(m.widthPx, m.heightPx)}@${m.fpsMax}`;

/** Pola, które zgłoszenie może uzupełnić albo zmienić w istniejącym obiektywie (bez notatki moderatora). */
const UPDATABLE_KEYS = [
  "cropFactor", "pixelPitchUm", "photoResolutionsMp", "afZones", "ois", "variableAperture", "apertureNarrow",
  "opticalZoom", "focalLengthMaxMm", "sensorFormat", "sensorModel", "photoWidthPx", "photoHeightPx", "aspectRatio",
] as const;

function differs(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) > 0.005 * Math.max(1, Math.abs(b));
  return JSON.stringify(a) !== JSON.stringify(b);
}

/**
 * Czy zgłoszenie aparatu o identycznej podstawowej specyfikacji wnosi coś nowego do obiektywu `lensId`:
 * inną listę trybów wideo albo inną (niepustą) wartość któregoś z pozostałych pól.
 * Jeśli nie - to zwykły duplikat (CAMERA_EXISTS). Jeśli tak - zgłoszenie trafia do moderatora jako aktualizacja.
 */
export function bringsNewData(
  tx: Tx | typeof db, lensId: string, submission: Record<string, unknown>, modes: VideoModeIn[],
): boolean {
  const lens = tx.select().from(camera).where(eq(camera.id, lensId)).all()[0] as Record<string, unknown> | undefined;
  if (!lens) return true;
  for (const k of UPDATABLE_KEYS) {
    const v = submission[k];
    if (v === null || v === undefined || (Array.isArray(v) && v.length === 0)) continue;
    if (differs(v, lens[k])) return true;
  }
  if (modes.length) {
    const have = tx.select().from(cameraVideoMode).where(eq(cameraVideoMode.cameraId, lensId)).all();
    const a = new Set(have.map(modeKey)), b = new Set(modes.map(modeKey));
    if (a.size !== b.size || [...b].some((k) => !a.has(k))) return true;
  }
  return false;
}

type CameraUpdate = Partial<typeof camera.$inferInsert>;
type VideoModeRow = Omit<typeof cameraVideoMode.$inferInsert, "id" | "cameraId">;

/**
 * Zatwierdzenie zgłoszenia, które aktualizuje istniejący obiektyw (w transakcji wywołującego):
 * - dane obiektywu `lensId` dostają specyfikację ze zgłoszenia (identyfikator, status i autor
 *   pierwotnego wpisu zostają, a pola puste w zgłoszeniu nie nadpisują istniejących),
 * - tryby wideo: podane przez moderatora, a gdy ich nie ma - ze zgłoszenia, o ile jakieś miało,
 * - zdjęcia i filmy przesłane do zgłoszenia przechodzą do obiektywu,
 * - wiersz zgłoszenia jest usuwany, więc w katalogu zostaje jeden obiektyw.
 */
export function mergeSubmissionIntoLens(
  tx: Tx, submissionId: string, lensId: string, spec: CameraUpdate, modes: VideoModeRow[] | null,
): void {
  // powód decyzji też zostaje przy zgłoszeniu: w obiektywie widziałby go autor pierwotnego wpisu
  const { id: _id, smartphoneId: _p, submitterId: _s, status: _st, submittedAt: _sa, reviewReason: _r,
    reviewedBy, reviewedAt, ...specOnly } = spec;
  // Brak wartości w zgłoszeniu (null) nie kasuje tego, co obiektyw już ma (np. notatki moderatora
  // albo rozmiaru matrycy ze specyfikacji producenta).
  const known = Object.fromEntries(Object.entries(specOnly).filter(([, v]) => v !== null && v !== undefined));
  tx.update(camera).set({ ...known, reviewedBy, reviewedAt }).where(eq(camera.id, lensId)).run();

  const submissionModes = tx.select().from(cameraVideoMode).where(eq(cameraVideoMode.cameraId, submissionId)).all();
  const newModes = modes ?? (submissionModes.length
    ? submissionModes.map(({ id: _m, cameraId: _c, ...m }) => m)
    : null);
  if (newModes) {
    tx.delete(cameraVideoMode).where(eq(cameraVideoMode.cameraId, lensId)).run();
    if (newModes.length) {
      tx.insert(cameraVideoMode).values(newModes.map((m) => ({ id: randomUUID(), cameraId: lensId, ...m }))).run();
    }
  }

  tx.update(photo).set({ cameraId: lensId }).where(eq(photo.cameraId, submissionId)).run();
  tx.update(video).set({ cameraId: lensId }).where(eq(video.cameraId, submissionId)).run();
  tx.delete(cameraVideoMode).where(eq(cameraVideoMode.cameraId, submissionId)).run();
  tx.delete(camera).where(eq(camera.id, submissionId)).run();

  refreshSensorApprox(tx, lensId);
}
