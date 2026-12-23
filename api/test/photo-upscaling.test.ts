import { after, test } from "node:test";
import assert from "node:assert/strict";
import { startApi } from "./helpers.js";

// Some camera apps upscale: the Galaxy S20 FE has an 8 MP telephoto and saves its photos at 12 MP.
const api = await startApi();
after(() => api.close());
const mod = await api.createUser({ role: "moderator" });
const user = await api.createUser();

const TELE = { type: "tele", facing: "back", focalLengthMm: 6.3, aperture: 2, pixelPitchUm: 1, resolutionMp: 8 };
const UPSCALED = { widthPx: 4000, heightPx: 3000, resolutionMp: 12, binningFactor: null, isDefault: true };
const SIZES = { photoResolutionsMp: [12, 8], photoModes: [UPSCALED], activeResolutionMp: 12 };

const newPhone = async () => (await api.createPhone(mod.id)).id;
const submit = (smartphoneId: string, over: object = {}) =>
  api.request("POST", "/api/cameras", { token: user.token, body: { smartphoneId, ...TELE, ...over } });
const edit = (id: string, body: object) => api.request("PATCH", `/api/cameras/${id}`, { token: mod.token, body });
const approve = (id: string, over: object = {}) => edit(`${id}/review`, { status: "approved", ...over });
const publicCameras = async (phoneId: string) => (await api.request("GET", `/api/cameras?smartphone_id=${phoneId}`)).body as any[];
const measurements = (c: any) => ({
  resolutionMp: c.resolutionMp, sensorResolutionMp: c.sensorResolutionMp, pixelPitchUm: c.pixelPitchUm, cropFactor: c.cropFactor,
  sensorFormatApprox: c.sensorFormatApprox, sensorDenominatorApprox: c.sensorDenominatorApprox,
});

/** An approved 8 MP lens without photo sizes. */
async function approvedLens(over: object = {}) {
  const phoneId = await newPhone();
  const created = await submit(phoneId, over);
  assert.equal(created.status, 201, created.text);
  assert.equal((await approve(created.body.id)).status, 200);
  return { phoneId, id: created.body.id as string };
}

for (const [field, value] of Object.entries(SIZES)) {
  const expected = Array.isArray(value) && typeof value[0] === "number" ? value : [12];

  test(`${field}: photos larger than the sensor are accepted when submitting, editing and approving`, async () => {
    const plain = (await submit(await newPhone())).body;
    const submitted = await submit(await newPhone(), { [field]: value });
    assert.equal(submitted.status, 201, submitted.text);

    const edited = await edit((await approvedLens()).id, { [field]: value });
    assert.equal(edited.status, 200, edited.text);

    const pending = (await submit(await newPhone())).body.id;
    const reviewed = await approve(pending, { [field]: value });
    assert.equal(reviewed.status, 200, reviewed.text);

    for (const cam of [submitted.body, edited.body.camera, reviewed.body.camera]) {
      assert.deepEqual(cam.photoResolutionsMp, expected);
      assert.equal(cam.maxPhotoResolutionMp, 12);
      if (field === "photoModes") assert.deepEqual(cam.photoModes, [UPSCALED]);
      assert.deepEqual(measurements(cam), measurements(plain)); // the sensor stays an 8 MP one
    }
  });
}

test("a submission without sensor MP but with upscaled photos merges into the 8 MP lens", async () => {
  const cases: [string, object, object][] = [
    ["mode with dimensions", { photoModes: [UPSCALED] }, {}],
    ["only megapixels", { photoResolutionsMp: [12] }, {}],
    ["sizes given by the moderator", {}, { photoModes: [UPSCALED] }],
  ];
  for (const [name, submission, review] of cases) {
    const lens = await approvedLens();
    const [before] = await publicCameras(lens.phoneId);
    const update = await submit(lens.phoneId, { aperture: 2.1, resolutionMp: null, pixelPitchUm: null, ...submission });
    assert.equal(update.status, 201, `${name}: ${update.text}`);
    const merged = await approve(update.body.id, review);
    assert.equal(merged.status, 200, `${name}: ${merged.text}`);
    assert.equal(merged.body.mergedInto, lens.id, name);
    const cameras = await publicCameras(lens.phoneId);
    assert.equal(cameras.length, 1, name);
    assert.deepEqual(cameras[0].photoResolutionsMp, [12], name);
    assert.deepEqual(measurements(cameras[0]), measurements(before), name);
  }
});

test("resolution filters and facets use the sensor, not the upscaled photos", async () => {
  const { phoneId, id } = await approvedLens();
  const facets = async () => (await api.request("GET", "/api/smartphones/facets")).body;
  const before = await facets();
  assert.equal((await edit(id, { photoResolutionsMp: [12] })).status, 200);
  const found = async (query: string) => {
    const r = await api.request("GET", `/api/smartphones?limit=100&${query}`);
    assert.equal(r.status, 200, r.text);
    return (r.body.data as any[]).some((p) => p.id === phoneId);
  };
  assert.deepEqual([await found("resolution_min=10"), await found("resolution_max=8"), await found("resolution_min=8")], [false, true, true]);
  assert.deepEqual(await facets(), before);
});

test("sizes far above the sensor are still refused, with the same code and field", async () => {
  const phoneId = await newPhone();
  const refused: [object, string][] = [
    [{ photoResolutionsMp: [24.1] }, "photoResolutionsMp"],
    [{ photoResolutionsMp: [12, 108] }, "photoResolutionsMp"],
    [{ photoModes: [{ resolutionMp: 24.1 }] }, "photoResolutionsMp"],
    [{ activeResolutionMp: 24.1 }, "activeResolutionMp"],
    [{ resolutionMp: 12.5, photoResolutionsMp: [50] }, "photoResolutionsMp"], // sensor and binned photo swapped
    [{ resolutionMp: 12, activeResolutionMp: 48 }, "activeResolutionMp"],
    [{ resolutionMp: 400, photoResolutionsMp: [501] }, "photoResolutionsMp"], // the absolute limit stays
    [{ resolutionMp: null, photoResolutionsMp: [501] }, "photoResolutionsMp"],
    [{ photoResolutionsMp: [1, 2, 3, 4, 5, 6, 7, 8, 12] }, "photoResolutionsMp"],
  ];
  for (const [over, field] of refused) {
    const r = await submit(phoneId, over);
    assert.deepEqual([r.status, r.body.code, r.body.field], [400, "INVALID_FIELD", field], JSON.stringify(over));
  }
  assert.equal((await submit(phoneId, { photoResolutionsMp: [24] })).status, 201); // exactly at the limit
});

test("an edit or a merge can't bring the sensor and the photo sizes too far apart", async () => {
  const lens = await approvedLens({ photoResolutionsMp: [8] });
  assert.equal((await edit(lens.id, { photoResolutionsMp: [12] })).status, 200);
  const lowered = await edit(lens.id, { resolutionMp: 3.9 });
  assert.deepEqual([lowered.status, lowered.body.code, lowered.body.field], [400, "INVALID_FIELD", "photoResolutionsMp"]);

  const update = await submit(lens.phoneId, { resolutionMp: null, pixelPitchUm: null, photoResolutionsMp: [50] });
  assert.equal(update.status, 201, update.text);
  const merged = await approve(update.body.id);
  assert.deepEqual([merged.status, merged.body.code, merged.body.field], [400, "INVALID_FIELD", "photoResolutionsMp"]);
  assert.deepEqual((await publicCameras(lens.phoneId))[0].photoResolutionsMp, [12]);
});
