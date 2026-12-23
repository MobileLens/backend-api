import { after, test } from "node:test";
import assert from "node:assert/strict";
import { eq, sql } from "drizzle-orm";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());
const { db, schema } = api;
const mod = await api.createUser({ role: "moderator" });
const user = await api.createUser();
const submit = (smartphoneId: string, fields: object) => api.request("POST", "/api/cameras", {
  token: user.token, body: { smartphoneId, type: "wide", facing: "back", focalLengthMm: 6.86, aperture: 1.78, ...fields },
});
const edit = (id: string, body: object) => api.request("PATCH", `/api/cameras/${id}`, { token: mod.token, body });
const approve = (id: string, fields = {}) => edit(`${id}/review`, { status: "approved", ...fields });
const exif = { equivalentFocalLengthMm: 24, equivalentFocalLengthSource: "exif" };
const dimensions = { sensorWidthMm: 9.6, sensorHeightMm: 7.2 };

test("old multiplier fields never become lens facts or override geometry", async () => {
  const phone = await api.createPhone(mod.id);
  const old = { cropFactor: 4, cropFactorReported: 4.5 };
  const r = await submit(phone.id, { type: "other", ...old });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.equivalentFocalLengthSource, "unknown");
  assert.equal(r.body.equivalenceMultiplier, null);
  assert.equal(r.body.cropFactorReported, null);
  const updated = (await approve(r.body.id, { ...dimensions, ...old })).body.camera;
  assert.equal(updated.equivalentFocalLengthSource, "sensor_dimensions");
  assert.equal(updated.equivalenceIsApproximate, true);
  assert.ok(Math.abs(updated.equivalenceMultiplier - Math.hypot(36, 24) / 12) < 1e-12);
  const supplied = (await edit(r.body.id, { ...exif, ...old })).body.camera;
  assert.equal(supplied.equivalentFocalLengthMm, 24);
  const cleared = (await edit(r.body.id, { equivalentFocalLengthMm: null, ...old })).body.camera;
  assert.equal(cleared.equivalentFocalLengthSource, "sensor_dimensions");
});

test("iOS EXIF is a lens specification, not an estimate of sensor size", async () => {
  const phone = await api.createPhone(mod.id);
  const r = await submit(phone.id, exif);
  assert.equal(r.status, 201, r.text);
  const c = r.body;
  assert.equal(c.equivalenceMultiplier, 24 / 6.86);
  assert.equal(c.equivalentAperture, 1.78 * (24 / 6.86));
  assert.equal(c.equivalenceIsApproximate, false);
  assert.equal(c.sensorFormatApprox, null);
  assert.equal(c.cropFactor, c.equivalenceMultiplier);
  const a = await approve(c.id, dimensions);
  assert.equal(a.status, 200, a.text);
  assert.equal(a.body.camera.equivalentFocalLengthMm, 24);
  assert.equal(a.body.camera.equivalentFocalLengthSource, "exif");
  assert.equal(a.body.camera.equivalenceMultiplier, c.equivalenceMultiplier);
  assert.equal(a.body.camera.sensorFormatApprox, "1/1.33");
  const [revision] = await db.select().from(schema.cameraRevision).where(eq(schema.cameraRevision.cameraId, c.id));
  assert.equal(revision!.spec["equivalentFocalLengthMm"], 24);
  const [submission] = await db.select().from(schema.cameraSubmission).where(eq(schema.cameraSubmission.id, c.id));
  assert.equal(submission!.spec["equivalentFocalLengthSource"], "exif");
  const search = await api.request("GET", "/api/smartphones?eq_focal_min=24&eq_focal_max=24&eq_aperture_max=6.23");
  assert.ok(search.body.data.some((p: { id: string }) => p.id === phone.id), search.text);
  const facets = (await api.request("GET", "/api/smartphones/facets")).body.types.wide;
  assert.deepEqual([facets.eqFocalMin, facets.eqFocalMax, facets.eqApertureMax], [24, 24, 6.23]);
  const changed = await edit(c.id, { focalLengthMm: 6, opticalZoom: true, focalLengthMaxMm: 12, variableAperture: true, apertureNarrow: 4 });
  assert.equal(changed.body.camera.equivalenceMultiplier, 4);
  assert.equal(changed.body.camera.equivalentFocalLengthMaxMm, 48);
  assert.equal(changed.body.camera.equivalentApertureNarrow, 16);
  const cleared = (await edit(c.id, { equivalentFocalLengthMm: null })).body.camera;
  assert.equal(cleared.equivalenceIsApproximate, true);
  assert.equal(cleared.equivalentFocalLengthSource, "sensor_dimensions");
  assert.ok(Math.abs(cleared.equivalenceMultiplier - Math.hypot(36, 24) / 12) < 1e-12);
  const [row] = await db.select().from(schema.camera).where(eq(schema.camera.id, c.id));
  assert.equal(row!.cropFactor, null, "no stored geometric crop");
  assert.equal(row!.equivalentFocalLengthMm, null);
});

test("rejected provenance and a lower-priority submission cannot replace a correction", async () => {
  const phone = await api.createPhone(mod.id);
  for (const data of [
    { ...exif, equivalentFocalLengthSource: "moderator" }, { ...exif, equivalentFocalLengthSource: "legacy" },
    { ...exif, equivalentFocalLengthSource: "sensor_dimensions" }, { equivalentFocalLengthSource: "exif" },
    { equivalentFocalLengthMm: 24 }, { ...exif, equivalentFocalLengthMm: 0 }, { ...exif, equivalentFocalLengthMm: "24" },
  ]) assert.equal((await submit(phone.id, data)).status, 400, JSON.stringify(data));
  const { id } = (await submit(phone.id, exif)).body;
  await approve(id);
  const manufacturer = await submit(phone.id, { equivalentFocalLengthMm: 25, equivalentFocalLengthSource: "manufacturer" });
  assert.equal(manufacturer.status, 201, manufacturer.text);
  assert.equal((await approve(manufacturer.body.id)).body.camera.equivalentFocalLengthMm, 25);
  const corrected = (await edit(id, { equivalentFocalLengthMm: 26 })).body.camera;
  assert.equal(corrected.equivalentFocalLengthSource, "moderator");
  const update = await submit(phone.id, { ...exif, ...dimensions, aperture: 1.8 });
  const merged = await approve(update.body.id);
  assert.equal(merged.body.mergedInto, id);
  assert.equal(merged.body.camera.equivalentFocalLengthMm, 26);
  assert.equal(merged.body.camera.equivalentFocalLengthSource, "moderator");
  assert.equal(merged.body.camera.sensorWidthMm, 9.6);
});

test("native pitch fallback matches D1, independently of the output aspect", async () => {
  const phone = await api.createPhone(mod.id);
  const { id } = (await submit(phone.id, { pixelPitchUm: 1, resolutionMp: 54, aspectRatio: "3:2", photoWidthPx: 4000, photoHeightPx: 2250 })).body;
  const c = (await approve(id)).body.camera;
  assert.equal(c.equivalentFocalLengthSource, "sensor_estimate");
  assert.equal(c.equivalenceIsApproximate, true);
  assert.ok(Math.abs(c.equivalenceMultiplier - Math.hypot(36, 24) / Math.hypot(9, 6)) < 1e-12);
  const [row] = await db.all<{ multiplier: number }>(sql`SELECT equivalence_multiplier AS multiplier FROM camera_catalogue WHERE id = ${id}`);
  assert.ok(Math.abs(row!.multiplier - c.equivalenceMultiplier) < 1e-10);
  const missing = (await edit(id, { pixelPitchUm: null })).body.camera;
  assert.equal(missing.equivalenceMultiplier, null);
  assert.equal(missing.equivalentFocalLengthMm, null);
  assert.equal(missing.equivalentAperture, null);
});
