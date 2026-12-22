import { after, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());
const { db, schema } = api;

const mod = await api.createUser({ role: "moderator" });
const SPEC = { type: "wide", facing: "back", focalLengthMm: 6.9, aperture: 1.7, cropFactor: 3.5, pixelPitchUm: 1.2, resolutionMp: 50 };
const MODES = [{ widthPx: 3840, heightPx: 2160, fpsMax: 60, note: null }, { widthPx: 1920, heightPx: 1080, fpsMax: 240, note: "slow motion" }];

const submit = (token: string, smartphoneId: string, over: object = {}) =>
  api.request("POST", "/api/cameras", { token, body: { smartphoneId, ...SPEC, ...over } });
const decide = (id: string, body: object, token = mod.token) =>
  api.request("PATCH", `/api/cameras/${id}/review`, { token, body });
const publicCameras = async (phoneId: string) => (await api.request("GET", `/api/cameras?smartphone_id=${phoneId}`)).body as any[];
const notificationsOf = async (userId: string) => (await db.select().from(schema.notification).where(eq(schema.notification.userId, userId)))
  .map((n) => ({ type: n.type, payload: JSON.parse(n.payload) }));
const modesOf = (list: any[]) => list.map((m) => `${m.widthPx}x${m.heightPx}@${m.fpsMax}`);

test("a submission is validated and nothing is saved when it is wrong", async () => {
  const u = await api.createUser();
  const phone = await api.createPhone(mod.id);
  assert.equal((await api.request("POST", "/api/cameras", { body: { smartphoneId: phone.id, ...SPEC } })).status, 401);
  const cases: [object, number, string, string?][] = [
    [{ type: undefined }, 400, "MISSING_FIELDS"],
    [{ type: "zoom" }, 400, "INVALID_FIELD", "type"],
    [{ aperture: 0 }, 400, "INVALID_FIELD", "aperture"],
    [{ focalLengthMm: "6.9" }, 400, "INVALID_FIELD", "focalLengthMm"],
    [{ photoResolutionsMp: [108] }, 400, "INVALID_FIELD", "photoResolutionsMp"],
    [{ videoModes: [{ widthPx: 3840, heightPx: 2160, fpsMax: 9000 }] }, 400, "INVALID_FIELD", "videoModes.fpsMax"],
    [{ smartphoneId: "missing" }, 404, "SMARTPHONE_NOT_FOUND"],
  ];
  for (const [over, status, code, field] of cases) {
    const r = await submit(u.token, phone.id, over);
    assert.deepEqual([r.status, r.body.code, r.body.field], [status, code, field], JSON.stringify(over));
  }
  assert.deepEqual((await api.request("GET", "/api/cameras/mine", { token: u.token })).body, []);
});

test("double submission and an identical approved camera are refused, new video modes are not", async () => {
  const u = await api.createUser(), other = await api.createUser();
  const phone = await api.createPhone(mod.id);
  const answers = await Promise.all([submit(u.token, phone.id), submit(u.token, phone.id)]);
  assert.deepEqual(answers.map((r) => r.status).sort(), [201, 409]);
  const created = answers.find((r) => r.status === 201)!.body;
  const refused = answers.find((r) => r.status === 409)!.body;
  assert.deepEqual([refused.code, refused.cameraId], ["DUPLICATE_SUBMISSION", created.id]);

  assert.equal((await decide(created.id, { status: "approved" })).status, 200);
  const same = await submit(other.token, phone.id);
  assert.deepEqual([same.status, same.body.code, same.body.cameraId], [409, "CAMERA_EXISTS", created.id]);
  assert.equal((await submit(other.token, phone.id, { videoModes: MODES })).status, 201);
});

test("review: only moderators, and only one decision", async () => {
  const u = await api.createUser();
  const phone = await api.createPhone(mod.id);
  const id = (await submit(u.token, phone.id)).body.id;
  assert.deepEqual(await publicCameras(phone.id), []);
  assert.equal((await decide(id, { status: "approved" }, u.token)).status, 403);
  assert.equal((await decide(id, { status: "pending" })).body.code, "INVALID_STATUS");
  assert.equal((await decide("missing", { status: "approved" })).status, 404);

  const answers = await Promise.all([decide(id, { status: "approved", aperture: 1.8 }), decide(id, { status: "rejected" })]);
  assert.deepEqual(answers.map((r) => r.status).sort(), [200, 409]);
  assert.equal(answers.find((r) => r.status === 409)!.body.code, "ALREADY_REVIEWED");
  assert.equal((await notificationsOf(u.id)).length, 1);
});

test("reason: checked, stored, sent to the submitter, and hidden from everyone else", async () => {
  const u = await api.createUser(), stranger = await api.createUser();
  const phone = await api.createPhone(mod.id);
  const rejected = (await submit(u.token, phone.id)).body.id;
  for (const reason of ["x".repeat(501), 5, ["a"]]) {
    const r = await decide(rejected, { status: "rejected", reason });
    assert.deepEqual([r.status, r.body.code, r.body.field], [400, "INVALID_FIELD", "reason"]);
  }
  assert.equal((await decide(rejected, { status: "rejected", reason: `  ${"x".repeat(500)}  ` })).status, 200);
  assert.deepEqual(await notificationsOf(u.id), [{
    type: "camera_reviewed", payload: { cameraId: rejected, smartphoneId: phone.id, status: "rejected", reason: "x".repeat(500) },
  }]);
  const mine = (await api.request("GET", "/api/cameras/mine", { token: u.token })).body;
  assert.equal(mine[0].reviewReason, "x".repeat(500));

  const approved = (await submit(u.token, phone.id)).body;
  assert.ok(!("reviewReason" in approved));
  assert.equal((await decide(approved.id, { status: "approved", reason: "SECRET-REASON" })).status, 200);
  for (const token of [undefined, stranger.token]) {
    const list = await api.request("GET", `/api/cameras?smartphone_id=${phone.id}`, { token });
    assert.equal(list.body[0].id, approved.id);
    assert.ok(!("reviewReason" in list.body[0]));
    const detail = await api.request("GET", `/api/smartphones/${phone.id}`, { token });
    assert.equal(detail.body.cameras.length, 1);
    assert.ok(!detail.text.includes("reviewReason"), "phone detail must not contain reviewReason");
  }
});

test("without a reason the payload has no reason field and null is stored", async () => {
  const u = await api.createUser();
  const phone = await api.createPhone(mod.id);
  const id = (await submit(u.token, phone.id)).body.id;
  await decide(id, { status: "rejected", reason: "   " });
  assert.deepEqual(Object.keys((await notificationsOf(u.id))[0]!.payload), ["cameraId", "smartphoneId", "status"]);
  assert.equal((await api.request("GET", "/api/cameras/mine", { token: u.token })).body[0].reviewReason, null);
});

test("a submission merged into an existing lens leaves its reason out of the lens", async () => {
  const owner = await api.createUser(), u = await api.createUser();
  const phone = await api.createPhone(mod.id);
  const lens = (await submit(owner.token, phone.id)).body.id;
  await decide(lens, { status: "approved", reason: "for the owner" });
  const update = (await submit(u.token, phone.id, { aperture: 1.6 })).body.id;
  const r = await decide(update, { status: "approved", reason: "for the second user" });
  assert.equal(r.body.mergedInto, lens);
  assert.equal(r.body.camera.aperture, 1.6);
  assert.equal((await notificationsOf(u.id))[0]!.payload.reason, "for the second user");
  assert.equal((await notificationsOf(u.id))[0]!.payload.cameraId, lens);
  const mine = (await api.request("GET", "/api/cameras/mine", { token: owner.token })).body;
  assert.equal(mine[0].reviewReason, "for the owner");
  assert.deepEqual((await publicCameras(phone.id)).map((c) => c.id), [lens]);
});

test("video modes: submitted, replaced as a whole, removed with [], and untouched by other edits", async () => {
  const u = await api.createUser();
  const phone = await api.createPhone(mod.id);
  const id = (await submit(u.token, phone.id, { videoModes: MODES })).body.id;
  await decide(id, { status: "approved" });
  assert.deepEqual(modesOf((await publicCameras(phone.id))[0].videoModes), ["1920x1080@240", "3840x2160@60"]);

  const patch = (body: object) => api.request("PATCH", `/api/cameras/${id}`, { token: mod.token, body });
  assert.deepEqual(modesOf((await patch({ aperture: 1.9 })).body.camera.videoModes), ["1920x1080@240", "3840x2160@60"]);
  const one = await patch({ videoModes: [{ widthPx: 7680, heightPx: 4320, fpsMax: 30 }] });
  assert.deepEqual(modesOf(one.body.camera.videoModes), ["7680x4320@30"]);
  const twice = await patch({ videoModes: [{ widthPx: 3840, heightPx: 2160, fpsMax: 60 }, { widthPx: 2160, heightPx: 3840, fpsMax: 60 }] });
  assert.deepEqual([twice.status, twice.body.field], [400, "videoModes"]);
  assert.deepEqual(modesOf((await publicCameras(phone.id))[0].videoModes), ["7680x4320@30"]);
  assert.deepEqual((await patch({ videoModes: [] })).body.camera.videoModes, []);
});

test("facets, which are kept in memory, follow every change of a camera", async () => {
  const u = await api.createUser();
  const phone = await api.createPhone(mod.id);
  const hasOddMode = async () => JSON.stringify((await api.request("GET", "/api/smartphones/facets")).body).includes("1234");
  assert.equal(await hasOddMode(), false);
  const id = (await submit(u.token, phone.id, { videoModes: [{ widthPx: 1280, heightPx: 720, fpsMax: 1234 }] })).body.id;
  assert.equal(await hasOddMode(), false);
  await decide(id, { status: "approved" });
  assert.equal(await hasOddMode(), true);
  await api.request("PATCH", `/api/cameras/${id}`, { token: mod.token, body: { videoModes: [] } });
  assert.equal(await hasOddMode(), false);
  await api.request("PATCH", `/api/cameras/${id}`, { token: mod.token, body: { videoModes: [{ widthPx: 1280, heightPx: 720, fpsMax: 1234 }] } });
  assert.equal(await hasOddMode(), true);
  await api.request("DELETE", `/api/cameras/${id}`, { token: mod.token });
  assert.equal(await hasOddMode(), false);
});

test("the aggregation job refreshes the facets too", async () => {
  const { runAggregationPipeline } = await import("../src/services/cameraAggregation.js");
  const phone = await api.createPhone(mod.id);
  const facets = async () => (await api.request("GET", "/api/smartphones/facets")).text;
  assert.ok(!(await facets()).includes("1111"));
  for (let i = 0; i < 3; i++) {
    const u = await api.createUser();
    await submit(u.token, phone.id, { type: "ultrawide", videoModes: [{ widthPx: 1280, heightPx: 720, fpsMax: 1111 }] });
  }
  assert.ok(!(await facets()).includes("1111")); // zapamiętane przed zadaniem
  await runAggregationPipeline();
  assert.equal((await publicCameras(phone.id)).length, 1);
  assert.ok((await facets()).includes("1111"));
});

test("pending queue: the old array without parameters, pages with them", async () => {
  await db.update(schema.camera).set({ status: "rejected" }).where(eq(schema.camera.status, "pending"));
  const u = await api.createUser();
  const phone = await api.createPhone(mod.id);
  const sameTime = new Date(1_700_000_000_000); // ta sama sekunda: o kolejności rozstrzyga id
  const ids = (await Promise.all(Array.from({ length: 5 }, () => api.createCamera(phone.id, u.id, { status: "pending", submittedAt: sameTime })))).sort();
  assert.equal((await api.request("GET", "/api/cameras/pending", { token: u.token })).status, 403);

  const all = await api.request("GET", "/api/cameras/pending", { token: mod.token });
  assert.deepEqual(all.body.map((c: any) => c.id), ids);
  const seen: string[] = [];
  for (const page of [1, 2, 3]) {
    const r = await api.request("GET", `/api/cameras/pending?page=${page}&limit=2`, { token: mod.token });
    assert.deepEqual([r.body.page, r.body.limit, r.body.total], [page, 2, 5]);
    assert.equal(r.body.data[0].phone.id, phone.id);
    seen.push(...r.body.data.map((c: any) => c.id));
  }
  assert.deepEqual(seen, ids);
  for (const q of ["page=0", "limit=101", "limit=x", "page=1.5"]) {
    assert.equal((await api.request("GET", `/api/cameras/pending?${q}`, { token: mod.token })).body.code, "INVALID_PAGE", q);
  }
});

test("deleting a camera removes its photos from the database and the disk", async () => {
  const u = await api.createUser();
  const phone = await api.createPhone(mod.id);
  const id = await api.createCamera(phone.id, u.id);
  const up = await api.request("POST", "/api/upload/photo/upload", {
    token: u.token, body: api.form(await api.jpeg(), { cameraId: id, widthPx: 64, heightPx: 48 }),
  });
  assert.equal(up.status, 201);
  assert.ok((await api.storedFiles()).some((f) => f.includes(up.body.objectKey)));
  assert.equal((await api.request("DELETE", `/api/cameras/${id}`, { token: u.token })).status, 403);
  const r = await api.request("DELETE", `/api/cameras/${id}`, { token: mod.token });
  assert.deepEqual(r.body, { ok: true, deletedPhotos: 1, deletedVideos: 0 });
  assert.deepEqual((await api.storedFiles()).filter((f) => f.includes(id)), [`trash/photos/${up.body.objectKey}`]);
  assert.equal((await api.request("DELETE", `/api/cameras/${id}`, { token: mod.token })).body.code, "CAMERA_NOT_FOUND");
});

test("30 submissions a day; refused ones do not count", async () => {
  const u = await api.createUser();
  for (let i = 0; i < 3; i++) assert.equal((await submit(u.token, "missing")).status, 404);
  for (let i = 0; i < 30; i++) assert.equal((await submit(u.token, (await api.createPhone(mod.id)).id)).status, 201, `submission ${i + 1}`);
  const phone = await api.createPhone(mod.id);
  const r = await submit(u.token, phone.id);
  assert.deepEqual([r.status, r.body.code], [429, "RATE_LIMITED"]);
  assert.ok(Number(r.headers.get("Retry-After")) > 0);
  assert.equal((await submit((await api.createUser()).token, phone.id)).status, 201);
});

test("the id of a merged phone still works when listing and submitting cameras", async () => {
  const u = await api.createUser();
  const target = await api.createPhone(mod.id), source = await api.createPhone(mod.id);
  const merged = await api.request("POST", `/api/smartphones/${target.id}/merge`, { token: mod.token, body: { sourceId: source.id } });
  assert.equal(merged.status, 200);
  const lens = await api.createCamera(target.id, u.id);
  assert.deepEqual((await publicCameras(source.id)).map((x) => x.id), [lens]);
  const r = await submit(u.token, source.id, { type: "tele", focalLengthMm: 18 });
  assert.equal(r.status, 201);
  assert.equal(r.body.smartphoneId, target.id);
});
