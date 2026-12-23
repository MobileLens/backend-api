import { after, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());
const { db, schema } = api;
const mod = await api.createUser({ role: "moderator" });
const user = await api.createUser();
const base = { type: "tele", facing: "back", focalLengthMinMm: 10, apertureMinFNumber: 2,
  nativePixelPitchUm: 1.2, sensorResolutionMp: 50, sensorModel: "Sony IMX989" };
const submit = (smartphoneId: string, data: object, token = user.token) =>
  api.request("POST", "/api/cameras", { token, body: { smartphoneId, ...base, ...data } });
const edit = (id: string, body: object) => api.request("PATCH", `/api/cameras/${id}`, { token: mod.token, body });
const approve = (id: string, data = {}) => edit(`${id}/review`, { status: "approved", ...data });
const mode = { widthPx: 4000, heightPx: 3000, resolutionMp: 12, binningFactor: 2, isDefault: true };

test("geometry, sensor identity, rich photo modes and compatibility fields survive approval and merge", async () => {
  const phone = await api.createPhone(mod.id);
  const r = await submit(phone.id, { sensorWidthMm: 9.6, sensorHeightMm: 7.2, photoModes: [mode],
    equivalentFocalLengthMm: 47, equivalentFocalLengthSource: "manufacturer" });
  assert.equal(r.status, 201, r.text);
  const { id, sensorId } = r.body;
  assert.ok(sensorId);
  const approved = await approve(id);
  assert.equal(approved.status, 200, approved.text);
  const other = await submit((await api.createPhone(mod.id)).id, { sensorModel: "sony imx989" });
  assert.equal(other.body.sensorId, sensorId);
  const sensorUrl = `/api/cameras/sensors/${sensorId}`;
  const native = { manufacturer: "Sony", nativeWidthPx: 8192, nativeHeightPx: 6144, nativePixelPitchUm: 1.6 };
  assert.equal((await api.request("PATCH", sensorUrl, { token: user.token, body: native })).status, 403);
  assert.equal((await api.request("PATCH", sensorUrl, { token: mod.token, body: native })).status, 200);
  const update = await submit(phone.id, { apertureMinFNumber: 2.2 });
  const merged = await approve(update.body.id);
  assert.equal(merged.body.mergedInto, id);
  const [original] = await db.select().from(schema.cameraSubmission).where(eq(schema.cameraSubmission.id, update.body.id));
  assert.equal(original?.cameraId, id);
  assert.equal(original?.status, "merged");
  const cam = (await api.request("GET", `/api/smartphones/${phone.id}`)).body.cameras[0];
  assert.equal(cam.equivalentFocalLengthSource, "manufacturer");
  assert.equal(cam.cropFactorReported, null);
  assert.equal(cam.cropFactor, 4.7);
  assert.equal(cam.equivalentFocalLengthMm, 47);
  assert.equal(cam.apertureMinFNumber, 2.2);
  assert.equal(cam.sensor.nativeWidthPx, 8192);
  assert.equal(cam.nativePixelPitchUm, 1.2);
  assert.deepEqual(cam.photoModes, [mode]);
  assert.deepEqual(cam.photoResolutionsMp, [12]);
  assert.equal(cam.maxPhotoResolutionMp, 12);
  assert.deepEqual((await edit(id, { photoResolutionsMp: [50, 12] })).body.camera.photoModes.map((m: any) => m.resolutionMp), [50, 12]);
  assert.deepEqual((await edit(id, { photoModes: [] })).body.camera.photoResolutionsMp, []);
});

test("invalid modes and geometry never create partial submissions", async () => {
  const phone = await api.createPhone(mod.id);
  for (const invalid of [{ sensorWidthMm: 4 }, { photoModes: [mode, mode] }, { photoModes: [{ ...mode, heightPx: null }] },
    { photoModes: [{ ...mode, resolutionMp: 99 }] }, { photoModes: [mode, { resolutionMp: 50, isDefault: true }] }]) {
    assert.equal((await submit(phone.id, invalid)).status, 400);
  }
  assert.deepEqual(await db.select().from(schema.camera).where(eq(schema.camera.smartphoneId, phone.id)), []);
});

test("unknown native measurements stay null through approval and partial edits", async () => {
  const phone = await api.createPhone(mod.id);
  const result = await submit(phone.id, { nativePixelPitchUm: null, sensorResolutionMp: null, cropFactor: null });
  assert.equal(result.status, 201, result.text);
  const { id } = result.body;
  assert.equal((await approve(id)).status, 200);
  const edited = await edit(id, { photoModes: [mode] });
  assert.equal(edited.status, 200, edited.text);
  const { cropFactor, nativePixelPitchUm, sensorResolutionMp, maxPhotoResolutionMp } = edited.body.camera;
  assert.deepEqual([cropFactor, nativePixelPitchUm, sensorResolutionMp, maxPhotoResolutionMp], [null, null, null, 12]);
});

test("two telephotos on the same phone have independent votes", async () => {
  const phone = await api.createPhone(mod.id);
  for (let i = 0; i < 3; i++) {
    const u = await api.createUser();
    for (const f of [10, 18]) assert.equal((await submit(phone.id, { focalLengthMinMm: f }, u.token)).status, 201);
  }
  await (await import("../src/services/cameraAggregation.js")).runAggregationPipeline();
  const list = await api.request("GET", `/api/cameras?smartphone_id=${phone.id}`);
  assert.deepEqual(list.body.map((c: any) => c.focalLengthMinMm).sort(), [10, 18]);
});
