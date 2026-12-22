import { Hono, type Context } from "hono";
import { db } from "../db/index.js";
import { camera, cameraVideoMode, smartphone } from "../db/schema.js";
import { eq, and, desc, asc, sql } from "drizzle-orm";
import { requireAuth, requireRole, hasRole } from "../middleware/requireAuth.js";
import { fail } from "../lib/errors.js";
import { notify } from "../lib/notifications.js";
import { limitUser } from "../lib/rateLimit.js";
import { parsePage, parseReason, REASON_ERROR, wantsPage } from "../lib/requests.js";
import { validateCameraSpec, validateVideoModes, sampleCoverage, sampleCoverageMany } from "../lib/cameraSpec.js";
import { phoneSummaries, videoModesOf } from "../services/phones.js";
import { deleteCamerasWithMedia } from "../services/cameraDeletion.js";
import { approvedTwin, approvedSameLens, bringsNewData, mergeSubmissionIntoLens } from "../services/cameraTwins.js";
import { sensorFormatCandidates } from "../services/sensorApproxService.js";
import { catalogueChanged } from "../services/catalogueCache.js";
import { limitDaily } from "../services/dailyUsage.js";
import { currentPhoneId } from "../services/phoneRedirects.js";
import type { HonoVariables } from "../types/honoTypes.js";
import { randomUUID } from "node:crypto";

const camerasRouter = new Hono<{ Variables: HonoVariables }>();

const SPEC_KEYS = [
  "type", "facing", "focalLengthMm", "aperture", "cropFactor", "pixelPitchUm", "resolutionMp",
  "activeResolutionMp", "photoResolutionsMp", "afZones", "ois", "variableAperture", "apertureNarrow", "opticalZoom", "focalLengthMaxMm",
  "sensorFormat", "sensorModel", "photoWidthPx", "photoHeightPx", "aspectRatio", "note",
] as const;

/**
 * Zapisany aparat + zmiany z PATCH. Stare `activeResolutionMp` bez `photoResolutionsMp` zastępuje listę
 * (X -> [X]); inaczej obecna lista zostaje, gdy pole nie przyszło.
 */
function mergeSpec(existing: Record<string, unknown>, changes: Record<string, unknown>) {
  const merged: Record<string, unknown> = { ...existing, ...changes };
  if ("activeResolutionMp" in changes && !("photoResolutionsMp" in changes)) delete merged["photoResolutionsMp"];
  else delete merged["activeResolutionMp"]; // wyliczane, nie wejście
  return merged;
}

async function withSamples<T extends { id: string; variableAperture: boolean; opticalZoom: boolean }>(row: T) {
  return { ...row, samples: await sampleCoverage(row.id, row) };
}

/** Lista zgłoszeń z pokryciem próbkami, trybami wideo i krótkim opisem telefonu - zbiorczo. */
async function decorateList<T extends { id: string; smartphoneId: string; variableAperture: boolean; opticalZoom: boolean }>(rows: T[]) {
  const samples = await sampleCoverageMany(rows);
  const phones = await phoneSummaries(rows.map((r) => r.smartphoneId));
  const modes = await videoModesOf(rows.map((r) => r.id));
  return rows.map((r) => ({
    ...r, samples: samples.get(r.id)!, phone: phones.get(r.smartphoneId) ?? null, videoModes: modes.get(r.id) ?? [],
  }));
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type VideoModeRow = { widthPx: number; heightPx: number; fpsMax: number; note: string | null };

/**
 * `videoModes` z treści PATCH: brak pola = bez zmian (null), inaczej pełna docelowa lista ([] usuwa wszystko).
 * Ten sam tryb (rozdzielczość bez względu na orientację + fpsMax) dwa razy -> błąd.
 */
function parseVideoModesPatch(body: Record<string, unknown>):
  { ok: true; data: VideoModeRow[] | null } | { ok: false; field: string; message: string } {
  if (!("videoModes" in body)) return { ok: true, data: null };
  if (!Array.isArray(body["videoModes"])) {
    return { ok: false, field: "videoModes", message: "videoModes must be an array (use [] to remove all modes)" };
  }
  const v = validateVideoModes(body["videoModes"]);
  if (!v.ok) return v;
  const seen = new Set<string>();
  for (const m of v.data) {
    const key = `${Math.max(m.widthPx, m.heightPx)}x${Math.min(m.widthPx, m.heightPx)}@${m.fpsMax}`;
    if (seen.has(key)) {
      return { ok: false, field: "videoModes", message: `Duplicate video mode ${m.widthPx}x${m.heightPx} ${m.fpsMax} fps` };
    }
    seen.add(key);
  }
  return { ok: true, data: v.data };
}

/** Zastępuje tryby wideo aparatu (w transakcji wywołującego). */
function replaceVideoModes(tx: Tx, cameraId: string, modes: VideoModeRow[]): void {
  tx.delete(cameraVideoMode).where(eq(cameraVideoMode.cameraId, cameraId)).run();
  if (modes.length) {
    tx.insert(cameraVideoMode).values(modes.map((m) => ({ id: randomUUID(), cameraId, ...m }))).run();
  }
}

/** Aparat po zmianie, z trybami wideo (odpowiedź PATCH). */
async function cameraWithModes(id: string) {
  const row = (await db.select().from(camera).where(eq(camera.id, id)))[0];
  if (!row) return null;
  return { ...row, videoModes: (await videoModesOf([id])).get(id) ?? [] };
}

camerasRouter.get("/", async (c) => {
  const smartphoneId = c.req.query("smartphone_id");
  if (!smartphoneId) return fail(c, 400, "SMARTPHONE_ID_REQUIRED", "smartphone_id is required");

  const rows = await db.select().from(camera)
    .where(and(eq(camera.smartphoneId, currentPhoneId(smartphoneId)), eq(camera.status, "approved")));

  const modes = await videoModesOf(rows.map((r) => r.id));
  // powód decyzji jest tylko dla zgłaszającego (/mine) i moderatorów
  return c.json(rows.map(({ reviewReason: _r, ...cam }) => ({ ...cam, videoModes: modes.get(cam.id) ?? [] })));
});

// Zgłoszenia zalogowanego użytkownika wraz ze statusem rozpatrzenia (BPMN 2.4).
camerasRouter.get("/mine", requireAuth, async (c) => {
  const user = c.get("user");
  const rows = await db.select().from(camera)
    .where(eq(camera.submitterId, user.id)).orderBy(desc(camera.submittedAt), desc(camera.id));
  return c.json(await decorateList(rows));
});

/**
 * Porządki w sensorFormat: zatwierdzone aparaty, których sensorFormat wygląda na wyliczony przez aplikację
 * (zgadza się z jednym z dawnych wzorów po zaokrągleniu), a nie podany przez człowieka, i nie był jeszcze
 * sprawdzony przez moderatora. Obok przybliżenie liczone przez backend. Nic nie jest czyszczone automatycznie.
 */
camerasRouter.get("/sensor-format-review", requireRole("moderator"), async (c) => {
  const rows = sensorFormatCandidates();
  const phones = await phoneSummaries(rows.map((r) => r.smartphoneId));
  return c.json({ data: rows.map((r) => ({ ...r, phone: phones.get(r.smartphoneId) ?? null })), total: rows.length });
});

/**
 * Decyzja moderatora: {action:"confirm"} - sensorFormat zostaje jako podany fakt (oznaczony jako sprawdzony),
 * {action:"clear"} - sensorFormat = null (aplikacje pokażą wtedy "≈" + przybliżenie).
 */
camerasRouter.post("/:id/sensor-format-review", requireRole("moderator"), limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  const body = await c.req.json<{ action?: unknown }>().catch(() => null);
  const action = body?.action;
  if (action !== "confirm" && action !== "clear") {
    return fail(c, 400, "INVALID_FIELD", 'action must be "confirm" or "clear"', { field: "action" });
  }
  const existing = (await db.select({ id: camera.id }).from(camera).where(eq(camera.id, id)))[0];
  if (!existing) return fail(c, 404, "CAMERA_NOT_FOUND", "Camera not found");
  await db.update(camera).set(action === "clear"
    ? { sensorFormat: null, sensorDenominator: null, sensorFormatReviewedAt: new Date() }
    : { sensorFormatReviewedAt: new Date() }).where(eq(camera.id, id));
  catalogueChanged();
  return c.json({ ok: true, camera: await cameraWithModes(id) });
});

// Bez parametrów cała kolejka jako tablica; z ?page= albo ?limit= strona {data, page, limit, total}.
camerasRouter.get("/pending", requireRole("moderator"), async (c) => {
  const pending = eq(camera.status, "pending");
  const query = db.select().from(camera).where(pending).orderBy(asc(camera.submittedAt), asc(camera.id));
  if (!wantsPage(c)) return c.json(await decorateList(await query));

  const p = parsePage(c);
  if (!p) return fail(c, 400, "INVALID_PAGE", "page must be >= 1 and limit between 1 and 100");
  const rows = await query.limit(p.limit).offset(p.offset);
  const total = (await db.select({ n: sql<number>`count(*)` }).from(camera).where(pending))[0]?.n ?? 0;
  return c.json({ data: await decorateList(rows), page: p.page, limit: p.limit, total });
});

camerasRouter.post("/", requireAuth, limitDaily("camera"), async (c) => {
  const user = c.get("user");

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== "object") return fail(c, 400, "INVALID_BODY", "Request body must be valid JSON");

  const requestedPhone = body["smartphoneId"];
  if (typeof requestedPhone !== "string" || !requestedPhone || !body["type"] || !body["facing"]) {
    return fail(c, 400, "MISSING_FIELDS", "smartphoneId, type and facing are required");
  }

  // Walidacja danych (BPMN 2.4: "Data validation"): niepoprawne zgłoszenie nie trafia do bazy.
  const spec = validateCameraSpec(body);
  if (!spec.ok) return fail(c, 400, "INVALID_FIELD", spec.message, { field: spec.field });
  // Notatkę pod specyfikacją ustawia tylko moderator; od zwykłego użytkownika jest pomijana.
  if (!hasRole(user.role, "moderator")) spec.data.note = null;
  const modes = validateVideoModes(body["videoModes"]);
  if (!modes.ok) return fail(c, 400, "INVALID_FIELD", modes.message, { field: modes.field });

  const smartphoneId = currentPhoneId(requestedPhone); // urządzenie może pamiętać id telefonu sprzed scalenia
  const phone = await db.select({ id: smartphone.id }).from(smartphone).where(eq(smartphone.id, smartphoneId));
  if (!phone[0]) return fail(c, 404, "SMARTPHONE_NOT_FOUND", "Smartphone not found");

  const newCamera = {
    id:           randomUUID(),
    smartphoneId,
    submitterId:  user.id,
    reviewedBy:   null as string | null,
    status:       "pending" as const,
    submittedAt:  new Date(),
    reviewedAt:   null as Date | null,
    ...spec.data,
    // sensorFormat od moderatora (ze specyfikacji producenta) liczy się od razu jako sprawdzony
    sensorFormatReviewedAt: spec.data.sensorFormat !== null && hasRole(user.role, "moderator") ? new Date() : null,
  };

  // Jedno oczekujące zgłoszenie na (użytkownik, telefon, typ, kierunek): podwójne wysłanie
  // (np. dwa kliknięcia albo ponowienie po zerwanym połączeniu) nie tworzy duplikatu.
  // Sprawdzenie w tej samej transakcji co zapis, więc dwa równoległe żądania też nie przejdą.
  // Aparat o tej samej specyfikacji, który jest już zatwierdzony, też nie jest zapisywany ponownie,
  // chyba że zgłoszenie zmienia coś poza ogniskową, przysłoną i rozdzielczością (np. tryby wideo).
  const conflict = db.transaction((tx) => {
    const dup = tx.select({ id: camera.id }).from(camera).where(and(
      eq(camera.submitterId, user.id), eq(camera.smartphoneId, smartphoneId),
      eq(camera.type, newCamera.type), eq(camera.facing, newCamera.facing), eq(camera.status, "pending"),
    )).limit(1).all()[0];
    if (dup) return { code: "DUPLICATE_SUBMISSION" as const, id: dup.id };
    // Identyczny obiektyw jest już zatwierdzony. Zgłoszenie odrzucamy tylko wtedy, gdy nic nie wnosi;
    // np. nowe tryby wideo albo inna lista rozdzielczości zdjęć trafiają do moderatora jako aktualizacja.
    const twin = approvedTwin(tx, newCamera);
    if (twin && !bringsNewData(tx, twin, newCamera, modes.data)) return { code: "CAMERA_EXISTS" as const, id: twin };
    tx.insert(camera).values(newCamera).run();
    if (modes.data.length) {
      tx.insert(cameraVideoMode).values(
        modes.data.map(m => ({ id: randomUUID(), cameraId: newCamera.id, ...m })),
      ).run();
    }
    return null;
  });
  if (conflict?.code === "DUPLICATE_SUBMISSION") {
    return fail(c, 409, "DUPLICATE_SUBMISSION",
      "You already have a pending submission for this camera on this smartphone", { cameraId: conflict.id });
  }
  if (conflict?.code === "CAMERA_EXISTS") {
    return fail(c, 409, "CAMERA_EXISTS", "This camera is already in the catalogue", { cameraId: conflict.id });
  }
  catalogueChanged();

  return c.json(await withSamples(newCamera), 201);
});

/**
 * Moderator poprawia dane aparatu (przycisk "Edit" przy tabeli specyfikacji),
 * bez zmiany statusu zgłoszenia. Wszystkie pola opcjonalne; wynik jest walidowany w całości.
 * `videoModes` - pełna nowa lista trybów wideo (np. dopisanie 4K 60 fps, którego telefon nie zgłosił).
 */
camerasRouter.patch("/:id", requireRole("moderator"), limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== "object") return fail(c, 400, "INVALID_BODY", "Request body must be valid JSON");

  const changes: Record<string, unknown> = {};
  for (const k of SPEC_KEYS) if (k in body) changes[k] = body[k];
  if (Object.keys(changes).length === 0 && !("videoModes" in body)) {
    return fail(c, 400, "NOTHING_TO_UPDATE", "Provide at least one field to update");
  }

  const modes = parseVideoModesPatch(body);
  // moderator podał / zmienił / wyczyścił sensorFormat -> wartość sprawdzona przez moderatora
  const sensorFormatTouched = "sensorFormat" in body ? { sensorFormatReviewedAt: new Date() } : {};

  // Odczyt, scalenie ze zmianami i zapis razem: dwie równoczesne edycje różnych pól nie nadpisują się nawzajem.
  const denied = db.transaction((tx) => {
    const existing = tx.select().from(camera).where(eq(camera.id, id)).all()[0];
    if (!existing) return fail(c, 404, "NOT_FOUND", "Not found");
    const spec = validateCameraSpec(mergeSpec(existing, changes));
    if (!spec.ok) return fail(c, 400, "INVALID_FIELD", spec.message, { field: spec.field });
    if (!modes.ok) return fail(c, 400, "INVALID_FIELD", modes.message, { field: modes.field });
    tx.update(camera).set({ ...spec.data, ...sensorFormatTouched }).where(eq(camera.id, id)).run();
    if (modes.data) replaceVideoModes(tx, id, modes.data);
    return null;
  }, { behavior: "immediate" });
  if (denied) return denied;
  catalogueChanged();
  return c.json({ ok: true, camera: await cameraWithModes(id) });
});

/**
 * Rozpatrzenie zgłoszenia przez moderatora (BPMN 2.4): zatwierdzenie (z opcjonalnymi poprawkami)
 * albo odrzucenie, z opcjonalnym powodem (`reason`). Zgłaszający dostaje powiadomienie (chyba że sam jest
 * tym moderatorem). Zdjęcia próbne nie są wymagane.
 */
camerasRouter.patch("/:id/review", requireRole("moderator"), limitUser("writes"), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id") as string;

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== "object") return fail(c, 400, "INVALID_BODY", "Request body must be valid JSON");

  const status = body["status"];
  if (status !== "approved" && status !== "rejected") {
    return fail(c, 400, "INVALID_STATUS", "status must be approved or rejected");
  }
  const reason = parseReason(body["reason"]);
  if (reason === undefined) return fail(c, 400, "INVALID_FIELD", REASON_ERROR, { field: "reason" });

  // Odczyt, sprawdzenie i zapis w jednej transakcji: gdy dwóch moderatorów kliknie jednocześnie, drugi dostaje 409
  // zamiast nadpisać decyzję pierwszego, a równoczesna poprawka danych (PATCH /:id) nie ginie.
  const outcome = db.transaction((tx) => {
    const existing = tx.select().from(camera).where(eq(camera.id, id)).all()[0];
    if (!existing) return fail(c, 404, "NOT_FOUND", "Not found");
    if (existing.status !== "pending") {
      return fail(c, 409, "ALREADY_REVIEWED", "This submission has already been reviewed", { status: existing.status });
    }
    const updates: Partial<typeof camera.$inferInsert> = { status, reviewedBy: user.id, reviewedAt: new Date() };
    // Tryby wideo poprawiane przy zatwierdzeniu; przy odrzuceniu pole jest ignorowane.
    let newModes: VideoModeRow[] | null = null;
    if (status === "approved") {
      const changes: Record<string, unknown> = {};
      for (const k of SPEC_KEYS) if (k in body) changes[k] = body[k];
      const spec = validateCameraSpec(mergeSpec(existing, changes));
      if (!spec.ok) return fail(c, 400, "INVALID_FIELD", spec.message, { field: spec.field });
      Object.assign(updates, spec.data);
      if ("sensorFormat" in body) updates.sensorFormatReviewedAt = new Date();
      const m = parseVideoModesPatch(body);
      if (!m.ok) return fail(c, 400, "INVALID_FIELD", m.message, { field: m.field });
      newModes = m.data;
      // Pokrycie próbkami (samples) jest tylko informacją dla moderatora - ręczne zatwierdzenie
      // nie wymaga zdjęć (np. dane z oficjalnej specyfikacji producenta).

      // Zgłoszenie tego samego obiektywu, który jest już zatwierdzony (ten sam typ, kierunek i ogniskowa),
      // nie tworzy drugiego wpisu, tylko aktualizuje istniejący - także gdy różni się jedna wartość
      // (np. rozdzielczość albo przysłona). Wtedy zgłoszenie znika, a jego zdjęcia przechodzą do obiektywu.
      const merged = { ...existing, ...updates };
      const lensId = approvedSameLens(tx, merged as Parameters<typeof approvedTwin>[1], id);
      if (lensId) {
        mergeSubmissionIntoLens(tx, id, lensId, merged, newModes);
        return { existing, mergedInto: lensId };
      }
    }
    // Powód zapisujemy dopiero tutaj: przy scaleniu dotyczyłby cudzego wpisu, więc jest wtedy tylko w powiadomieniu.
    tx.update(camera).set({ ...updates, reviewReason: reason }).where(eq(camera.id, id)).run();
    if (newModes) replaceVideoModes(tx, id, newModes);
    return { existing, mergedInto: null };
  }, { behavior: "immediate" });
  if (outcome instanceof Response) return outcome;
  const { existing, mergedInto } = outcome;
  catalogueChanged();
  const resultId = mergedInto ?? id;
  if (existing.submitterId !== user.id) {
    await notify(existing.submitterId, "camera_reviewed", {
      cameraId: resultId, smartphoneId: existing.smartphoneId, status, ...(reason !== null && { reason }),
    });
  }
  return c.json({ ok: true, camera: await cameraWithModes(resultId), mergedInto });
});

/**
 * Usunięcie aparatu (obiektywu) przez moderatora, np. błędnego albo zdublowanego wpisu.
 * Razem z aparatem znikają jego tryby wideo, zdjęcia i filmy (wiersze w bazie i pliki z dysku).
 */
camerasRouter.delete("/:id", requireRole("moderator"), limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  const existing = (await db.select({ id: camera.id }).from(camera).where(eq(camera.id, id)))[0];
  if (!existing) return fail(c, 404, "CAMERA_NOT_FOUND", "Camera not found");

  const removed = await deleteCamerasWithMedia([id]);
  catalogueChanged();
  return c.json({ ok: true, deletedPhotos: removed.photos, deletedVideos: removed.videos });
});

export { camerasRouter };
