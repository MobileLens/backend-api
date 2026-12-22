import { and, eq, ne } from "drizzle-orm";
import type { Writes } from "../db/atomically.js";
import { insertRows } from "../db/helpers.js";
import { db } from "../db/index.js";
import { camera, cameraVideoMode, photo } from "../db/schema.js";
import { sensorApproxFields } from "../lib/sensorApprox.js";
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

type Spec = {
  smartphoneId: string; type: string; facing: string;
  focalLengthMm: number; aperture: number; resolutionMp: number;
};

const same = (a: number, b: number) => Math.abs(a - b) < 0.005;

/** Względna różnica ogniskowych, przy której to nadal ten sam obiektyw (5%). */
export const SAME_LENS_FOCAL_TOLERANCE = 0.05;

function approvedOfSameKind(spec: Spec, excludeId?: string) {
  return db.select({
    id: camera.id, focalLengthMm: camera.focalLengthMm, aperture: camera.aperture, resolutionMp: camera.resolutionMp,
  }).from(camera).where(and(
    eq(camera.smartphoneId, spec.smartphoneId), eq(camera.type, spec.type as never),
    eq(camera.facing, spec.facing as never), eq(camera.status, "approved"),
    ...(excludeId ? [ne(camera.id, excludeId)] : []),
  ));
}

/** Zatwierdzony aparat o tej samej specyfikacji (bez `excludeId`); null, gdy nie ma. */
export async function approvedTwin(spec: Spec, excludeId?: string): Promise<string | null> {
  const twin = (await approvedOfSameKind(spec, excludeId)).find((r) => same(r.focalLengthMm, spec.focalLengthMm)
    && same(r.aperture, spec.aperture) && same(r.resolutionMp, spec.resolutionMp));
  return twin?.id ?? null;
}

/**
 * Zatwierdzony aparat, który jest tym samym obiektywem (ten sam typ i kierunek, ogniskowa różna
 * o najwyżej 5%), niezależnie od pozostałych parametrów. Przy kilku kandydatach - najbliższa ogniskowa.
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
export async function bringsNewData(
  lensId: string, submission: Record<string, unknown>, modes: VideoModeIn[],
): Promise<boolean> {
  const lens = (await db.select().from(camera).where(eq(camera.id, lensId)))[0] as Record<string, unknown> | undefined;
  if (!lens) return true;
  for (const k of UPDATABLE_KEYS) {
    const v = submission[k];
    if (v === null || v === undefined || (Array.isArray(v) && v.length === 0)) continue;
    if (differs(v, lens[k])) return true;
  }
  if (modes.length) {
    const have = await db.select().from(cameraVideoMode).where(eq(cameraVideoMode.cameraId, lensId));
    const a = new Set(have.map(modeKey)), b = new Set(modes.map(modeKey));
    if (a.size !== b.size || [...b].some((k) => !a.has(k))) return true;
  }
  return false;
}

type CameraUpdate = Partial<typeof camera.$inferInsert>;
type VideoModeRow = Omit<typeof cameraVideoMode.$inferInsert, "id" | "cameraId">;

/**
 * Zatwierdzenie zgłoszenia, które aktualizuje istniejący obiektyw (wewnątrz atomically z grupą catalogue):
 * - dane obiektywu `lensId` dostają specyfikację ze zgłoszenia (identyfikator, status i autor
 *   pierwotnego wpisu zostają, a pola puste w zgłoszeniu nie nadpisują istniejących),
 * - tryby wideo: podane przez moderatora, a gdy ich nie ma - ze zgłoszenia, o ile jakieś miało,
 * - zdjęcia przesłane do zgłoszenia przechodzą do obiektywu,
 * - wiersz zgłoszenia jest usuwany, więc w katalogu zostaje jeden obiektyw.
 */
export async function mergeSubmissionIntoLens(
  w: Writes, submissionId: string, lensId: string, spec: CameraUpdate, modes: VideoModeRow[] | null,
): Promise<void> {
  // powód decyzji też zostaje przy zgłoszeniu: w obiektywie widziałby go autor pierwotnego wpisu
  const { id: _id, smartphoneId: _p, submitterId: _s, status: _st, submittedAt: _sa, reviewReason: _r,
    reviewedBy, reviewedAt, ...specOnly } = spec;
  // Brak wartości w zgłoszeniu (null) nie kasuje tego, co obiektyw już ma (np. notatki moderatora
  // albo rozmiaru matrycy ze specyfikacji producenta).
  const known = Object.fromEntries(Object.entries(specOnly).filter(([, v]) => v !== null && v !== undefined));
  const lens = (await db.select().from(camera).where(eq(camera.id, lensId)))[0]!;
  w.add(db.update(camera).set({ ...known, reviewedBy, reviewedAt, ...sensorApproxFields({ ...lens, ...known }) }).where(eq(camera.id, lensId)));

  const submissionModes = await db.select().from(cameraVideoMode).where(eq(cameraVideoMode.cameraId, submissionId));
  const newModes = modes ?? (submissionModes.length
    ? submissionModes.map(({ id: _m, cameraId: _c, ...m }) => m)
    : null);
  if (newModes) replaceVideoModes(w, lensId, newModes);

  w.add(
    db.update(photo).set({ cameraId: lensId }).where(eq(photo.cameraId, submissionId)),
    db.delete(camera).where(eq(camera.id, submissionId)), // tryby wideo zgłoszenia znikają kaskadowo
  );
}

/** Zastępuje tryby wideo aparatu. */
export function replaceVideoModes(w: Writes, cameraId: string, modes: VideoModeRow[]): void {
  w.add(
    db.delete(cameraVideoMode).where(eq(cameraVideoMode.cameraId, cameraId)),
    ...insertRows(cameraVideoMode, modes.map((m) => ({ id: randomUUID(), cameraId, ...m }))),
  );
}
