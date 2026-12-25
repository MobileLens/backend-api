import { Hono } from "hono";
import { atomically } from "../db/atomically.js";
import { count, insertRows } from "../db/helpers.js";
import { db } from "../db/index.js";
import { camera, cameraSubmission, cameraVideoMode, sensor, smartphone } from "../db/schema.js";
import { eq, and, desc, asc, sql } from "drizzle-orm";
import { requireAuth, requireRole, hasRole } from "../middleware/requireAuth.js";
import { fail } from "../lib/errors.js";
import { notify } from "../lib/notifications.js";
import { limitUser } from "../lib/rateLimit.js";
import { invalidPage, parsePage, parseReason, REASON_ERROR, wantsPage } from "../lib/requests.js";
import { normalizeCameraFields, validateVideoModes, sampleCoverage, sampleCoverageMany, type VideoModeInput } from "../lib/cameraSpec.js";
import { cameraDetails, cameraInput, linkSensor, replacePhotoModes, selectCameras, sensorEdit, type CameraRead, type PhotoMode } from "../services/cameraDetails.js";
import { phoneSummaries, videoModesOf } from "../services/phones.js";
import { deleteCamerasWithMedia } from "../services/cameraDeletion.js";
import { approvedTwin, approvedSameLens, bringsNewData, mergeSubmissionIntoLens, replaceVideoModes, sameFocalLength } from "../services/cameraTwins.js";
import { sensorFormatCandidates } from "../services/sensorApproxService.js";
import { limitDaily } from "../services/dailyUsage.js";
import { currentPhoneId } from "../services/phoneRedirects.js";
import { logStaffAction } from "../services/staffActions.js";
import type { HonoVariables } from "../types/honoTypes.js";
import { randomUUID } from "node:crypto";

const camerasRouter = new Hono<{ Variables: HonoVariables }>();

const SPEC_KEYS = [
  "type", "facing", "focalLengthMm", "aperture", "pixelPitchUm", "resolutionMp",
  "equivalentFocalLengthMm", "equivalentFocalLengthSource",
  "sensorWidthMm", "sensorHeightMm", "photoModes",
  "activeResolutionMp", "photoResolutionsMp", "afZones", "ois", "variableAperture", "apertureNarrow", "opticalZoom", "focalLengthMaxMm",
  "sensorFormat", "sensorModel", "photoWidthPx", "photoHeightPx", "aspectRatio", "note",
] as const;

function specChanges(body: Record<string, unknown>) {
  const fields = normalizeCameraFields(body);
  return Object.fromEntries(SPEC_KEYS.filter((key) => Object.hasOwn(fields, key)).map((key) => [key, fields[key]]));
}

camerasRouter.patch("/sensors/:id", requireRole("moderator"), limitUser("writes"), async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(c, 400, "INVALID_BODY", "Expected a sensor object");
  const id = c.req.param("id") as string;
  const result = await atomically(["catalogue"], async (w) => {
    const [current] = await db.select().from(sensor).where(eq(sensor.id, id));
    if (!current) return fail(c, 404, "NOT_FOUND", "Sensor not found");
    const edit = sensorEdit(current, body);
    if (!edit.ok) return fail(c, 400, "INVALID_FIELD", edit.message, { field: edit.field });
    w.add(db.update(sensor).set(edit.data).where(eq(sensor.id, id)));
    return { sensor: { ...current, ...edit.data } };
  });
  return result instanceof Response ? result : c.json(result);
});

/** List of submissions with sample coverage, video modes and a short phone description, fetched in bulk. */
async function decorateList(rows: CameraRead[]) {
  const samples = await sampleCoverageMany(rows);
  const phones = await phoneSummaries(rows.map((r) => r.smartphoneId));
  const modes = await videoModesOf(rows.map((r) => r.id));
  return (await cameraDetails(rows)).map((r) => ({
    ...r, samples: samples.get(r.id)!, phone: phones.get(r.smartphoneId) ?? null, videoModes: modes.get(r.id) ?? [],
  }));
}

/**
 * `videoModes` from the PATCH body: no field = no change (null), otherwise the full target list ([] removes everything).
 * The same mode (resolution regardless of orientation + fpsMax) twice -> error.
 */
function parseVideoModesPatch(body: Record<string, unknown>):
  { ok: true; data: VideoModeInput[] | null } | { ok: false; field: string; message: string } {
  if (!("videoModes" in body)) return { ok: true, data: null };
  if (!Array.isArray(body["videoModes"])) {
    return { ok: false, field: "videoModes", message: "videoModes must be an array (use [] to remove all modes)" };
  }
  return validateVideoModes(body["videoModes"]);
}

/** The camera after the change, with video modes (the PATCH answer). */
async function cameraWithModes(id: string) {
  const row = (await selectCameras().where(eq(camera.id, id)))[0];
  if (!row) return null;
  return { ...(await cameraDetails([row]))[0]!, videoModes: (await videoModesOf([id])).get(id) ?? [] };
}

camerasRouter.get("/", async (c) => {
  const smartphoneId = c.req.query("smartphone_id");
  if (!smartphoneId) return fail(c, 400, "SMARTPHONE_ID_REQUIRED", "smartphone_id is required");

  const rows = await selectCameras()
    .where(and(eq(camera.smartphoneId, await currentPhoneId(smartphoneId)), eq(camera.status, "approved")));

  const modes = await videoModesOf(rows.map((r) => r.id));
  // the reason for a decision is only for the submitter (/mine) and moderators
  return c.json((await cameraDetails(rows)).map(({ reviewReason: _r, ...cam }) => ({ ...cam, videoModes: modes.get(cam.id) ?? [] })));
});

// The signed-in user's submissions with their review status (BPMN 2.4).
camerasRouter.get("/mine", requireAuth, async (c) => {
  const user = c.get("user");
  const rows = await selectCameras()
    .where(eq(camera.submitterId, user.id)).orderBy(desc(camera.submittedAt), desc(camera.id));
  return c.json(await decorateList(rows));
});

/**
 * Cleaning up sensorFormat: approved cameras whose sensorFormat looks computed by an app
 * (it matches one of the old formulas after rounding) rather than given by a person, and hasn't been
 * checked by a moderator yet. Next to it, the backend's approximation. Nothing is cleared automatically.
 */
camerasRouter.get("/sensor-format-review", requireRole("moderator"), async (c) => {
  const rows = await sensorFormatCandidates();
  const phones = await phoneSummaries(rows.map((r) => r.smartphoneId));
  return c.json({ data: rows.map((r) => ({ ...r, phone: phones.get(r.smartphoneId) ?? null })), total: rows.length });
});

/**
 * The moderator's decision: {action:"confirm"} - sensorFormat stays as a given fact (marked as checked),
 * {action:"clear"} - sensorFormat = null (apps then show "≈" + the approximation).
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
  return c.json({ ok: true, camera: await cameraWithModes(id) });
});

// Without parameters the whole queue as an array; with ?page= or ?limit= a page {data, page, limit, total}.
camerasRouter.get("/pending", requireRole("moderator"), async (c) => {
  const pending = eq(camera.status, "pending");
  const query = selectCameras().where(pending).orderBy(asc(camera.submittedAt), asc(camera.id));
  if (!wantsPage(c)) return c.json(await decorateList(await query));

  const p = parsePage(c);
  if (!p) return invalidPage(c);
  const rows = await query.limit(p.limit).offset(p.offset);
  const total = await count(camera, pending);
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

  // Data validation (BPMN 2.4: "Data validation"): an invalid submission does not reach the database.
  const spec = cameraInput(specChanges(body), undefined, hasRole(user.role, "moderator") ? "moderator" : "submitter");
  if (!spec.ok) return fail(c, 400, "INVALID_FIELD", spec.message, { field: spec.field });
  // Only a moderator sets the note under the specification; from an ordinary user it is ignored.
  if (!hasRole(user.role, "moderator")) spec.data.note = null;
  const modes = validateVideoModes(body["videoModes"]);
  if (!modes.ok) return fail(c, 400, "INVALID_FIELD", modes.message, { field: modes.field });

  const smartphoneId = await currentPhoneId(requestedPhone); // a device may remember a phone id from before a merge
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
    // sensorFormat from a moderator (from the manufacturer's specification) counts as checked at once
    sensorFormatReviewedAt: spec.data.sensorFormat !== null && hasRole(user.role, "moderator") ? new Date() : null,
  };

  // One pending submission per physical lens: sending it twice
  // (e.g. a double click, or a retry after a lost connection) doesn't create a duplicate.
  // Checked together with the write, so two parallel requests don't get through either.
  // A camera with the same specification that is already approved is not saved again either,
  // unless the submission changes something other than focal length, aperture and resolution (e.g. video modes).
  const conflict = await atomically(["catalogue"], async (w) => {
    const dup = (await db.select({ id: camera.id, focal: camera.focalLengthMm }).from(camera).where(and(
      eq(camera.submitterId, user.id), eq(camera.smartphoneId, smartphoneId),
      eq(camera.type, newCamera.type), eq(camera.facing, newCamera.facing), eq(camera.status, "pending"),
    ))).find((r) => sameFocalLength(r.focal, newCamera.focalLengthMm));
    if (dup) return { code: "DUPLICATE_SUBMISSION" as const, id: dup.id };
    // An identical lens is already approved. We refuse the submission only when it adds nothing;
    // new video modes or a different list of photo resolutions, for example, go to the moderator as an update.
    const twin = await approvedTwin(newCamera);
    if (twin && !(await bringsNewData(twin, newCamera, modes.data, spec.modes ?? []))) return { code: "CAMERA_EXISTS" as const, id: twin };
    const sensorId = await linkSensor(w, spec.data.sensorModel);
    w.add(
      db.insert(camera).values({ ...newCamera, sensorId }),
      ...insertRows(cameraVideoMode, modes.data.map((m) => ({ id: randomUUID(), cameraId: newCamera.id, ...m }))),
    );
    if (spec.modes?.length) replacePhotoModes(w, newCamera.id, spec.modes);
    if (spec.modes?.length || modes.data.length) {
      w.add(db.update(cameraSubmission).set({
        spec: sql`(SELECT spec FROM camera_history_spec WHERE camera_id = ${newCamera.id})`,
      }).where(eq(cameraSubmission.id, newCamera.id)));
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

  const { reviewReason: _reason, ...saved } = await cameraWithModes(newCamera.id) ?? { ...newCamera, reviewReason: null };
  return c.json({ ...saved, samples: await sampleCoverage(newCamera.id, newCamera) }, 201);
});

/**
 * A moderator corrects camera data (the "Edit" button at the specification table)
 * without changing the submission's status. All fields are optional; the result is validated as a whole.
 * `videoModes` - the full new list of video modes (e.g. adding 4K 60 fps that the phone didn't report).
 */
camerasRouter.patch("/:id", requireRole("moderator"), limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== "object") return fail(c, 400, "INVALID_BODY", "Request body must be valid JSON");

  const changes = specChanges(body);
  if (Object.keys(changes).length === 0 && !("videoModes" in body)) {
    return fail(c, 400, "NOTHING_TO_UPDATE", "Provide at least one field to update");
  }

  const modes = parseVideoModesPatch(body);
  // the moderator gave / changed / cleared sensorFormat -> the value is checked by a moderator
  const sensorFormatTouched = "sensorFormat" in changes ? { sensorFormatReviewedAt: new Date() } : {};

  // Read, merge with the changes and write together: two simultaneous edits of different fields don't overwrite each other.
  const denied = await atomically(["catalogue"], async (w) => {
    const existing = (await db.select().from(camera).where(eq(camera.id, id)))[0];
    if (!existing) return fail(c, 404, "NOT_FOUND", "Not found");
    const spec = cameraInput(changes, existing, "moderator");
    if (!spec.ok) return fail(c, 400, "INVALID_FIELD", spec.message, { field: spec.field });
    if (!modes.ok) return fail(c, 400, "INVALID_FIELD", modes.message, { field: modes.field });
    const sensorId = await linkSensor(w, spec.data.sensorModel);
    if (spec.modes) replacePhotoModes(w, id, spec.modes);
    if (modes.data) replaceVideoModes(w, id, modes.data);
    w.add(db.update(camera).set({ ...spec.data, sensorId, ...sensorFormatTouched }).where(eq(camera.id, id)));
    return null;
  });
  if (denied) return denied;
  return c.json({ ok: true, camera: await cameraWithModes(id) });
});

/**
 * A moderator reviews a submission (BPMN 2.4): approval (with optional corrections)
 * or rejection, with an optional reason (`reason`). The submitter gets a notification (unless they are
 * that moderator). Sample photos are not required.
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

  // Read, check and write together: when two moderators click at once, the second gets a 409
  // instead of overwriting the first one's decision, and a simultaneous data correction (PATCH /:id) isn't lost.
  const outcome = await atomically(["catalogue"], async (w) => {
    const existing = (await db.select().from(camera).where(eq(camera.id, id)))[0];
    if (!existing) return fail(c, 404, "NOT_FOUND", "Not found");
    if (existing.status !== "pending") {
      return fail(c, 409, "ALREADY_REVIEWED", "This submission has already been reviewed", { status: existing.status });
    }
    const updates: Partial<typeof camera.$inferInsert> = { status, reviewedBy: user.id, reviewedAt: new Date() };
    // Video modes corrected during approval; on rejection the field is ignored.
    let newModes: VideoModeInput[] | null = null;
    let photoModes: PhotoMode[] | null = null;
    if (status === "approved") {
      const changes = specChanges(body);
      const spec = cameraInput(changes, existing, "moderator");
      if (!spec.ok) return fail(c, 400, "INVALID_FIELD", spec.message, { field: spec.field });
      Object.assign(updates, spec.data);
      if ("sensorFormat" in changes) updates.sensorFormatReviewedAt = new Date();
      photoModes = spec.modes;
      updates.sensorId = await linkSensor(w, spec.data.sensorModel);
      const m = parseVideoModesPatch(body);
      if (!m.ok) return fail(c, 400, "INVALID_FIELD", m.message, { field: m.field });
      newModes = m.data;
      // Sample coverage (samples) is only information for the moderator; manual approval
      // doesn't need photos (e.g. data from the manufacturer's official specification).

      // A submission of a lens that is already approved (same type, facing and focal length)
      // doesn't create a second entry but updates the existing one, also when one value differs
      // (e.g. resolution or aperture). The submission then disappears and its photos move to the lens.
      const merged = { ...existing, ...updates };
      const lensId = await approvedSameLens(merged, id);
      if (lensId) {
        const invalid = await mergeSubmissionIntoLens(w, id, lensId, merged, newModes, photoModes);
        if (invalid) return fail(c, 400, "INVALID_FIELD", invalid.message, { field: invalid.field });
        return { existing, mergedInto: lensId };
      }
    }
    // The reason is saved only here: in a merge it would concern someone else's entry, so then it is only in the notification.
    if (photoModes) replacePhotoModes(w, id, photoModes);
    if (newModes) replaceVideoModes(w, id, newModes);
    w.add(db.update(camera).set({ ...updates, reviewReason: reason }).where(eq(camera.id, id)));
    return { existing, mergedInto: null };
  });
  if (outcome instanceof Response) return outcome;
  const { existing, mergedInto } = outcome;
  const resultId = mergedInto ?? id;
  await logStaffAction(user.id, `camera_${status}`, "camera", resultId);
  if (existing.submitterId !== user.id) {
    await notify(existing.submitterId, "camera_reviewed", {
      cameraId: resultId, smartphoneId: existing.smartphoneId, status, ...(reason !== null && { reason }),
    });
  }
  return c.json({ ok: true, camera: await cameraWithModes(resultId), mergedInto });
});

/**
 * A moderator deletes a camera (lens), e.g. a wrong or duplicated entry.
 * Its video modes and photos (database rows and stored files) go with it.
 */
camerasRouter.delete("/:id", requireRole("moderator"), limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  const existing = (await db.select({ smartphoneId: camera.smartphoneId }).from(camera).where(eq(camera.id, id)))[0];
  if (!existing) return fail(c, 404, "CAMERA_NOT_FOUND", "Camera not found");

  const removed = await deleteCamerasWithMedia([id]);
  // the camera is gone, so its phone says more
  if (removed.cameras > 0) await logStaffAction(c.get("user").id, "camera_deleted", "phone", existing.smartphoneId);
  return c.json({ ok: true, deletedPhotos: removed.photos });
});

export { camerasRouter };
