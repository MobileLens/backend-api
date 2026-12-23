import { after, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

// Agreement of several people approves a camera only while no moderator has dealt with that lens.

const api = await startApi();
after(() => api.close());
const { runAggregationPipeline } = await import("../src/services/cameraAggregation.js"); // needs the resources from startApi
const { db, schema } = api;
const mod = await api.createUser({ role: "moderator" });

const submit = async (smartphoneId: string, fields: object = {}, token?: string): Promise<string> => {
  const r = await api.request("POST", "/api/cameras", {
    token: token ?? (await api.createUser()).token,
    body: { smartphoneId, type: "wide", facing: "back", focalLengthMm: 6.9, aperture: 1.7, pixelPitchUm: 1.2, resolutionMp: 50, ...fields },
  });
  assert.equal(r.status, 201, r.text);
  return r.body.id;
};
const submitThree = async (phoneId: string, fields: object = {}) => {
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) ids.push(await submit(phoneId, fields));
  return ids;
};
const ok = async (method: string, path: string, body?: object, token = mod.token) => {
  const r = await api.request(method, `/api/cameras/${path}`, { token, ...(body && { body }) });
  assert.equal(r.status, 200, r.text);
  return r.body;
};
const statuses = async (ids: string[]) => {
  const rows = await db.select().from(schema.camera);
  return ids.map((id) => rows.find((r) => r.id === id)?.status);
};
const PENDING = ["pending", "pending", "pending"];
const newPhone = async () => (await api.createPhone(mod.id)).id;

test("three people who agree approve a lens no moderator has dealt with", async () => {
  const ids = await submitThree(await newPhone(), { videoModes: [{ widthPx: 1920, heightPx: 1080, fpsMax: 60 }], sensorModel: "Sony IMX989" });
  await runAggregationPipeline();
  assert.deepEqual((await statuses(ids)).sort(), ["approved", "rejected", "rejected"]);
});

test("a pending submission corrected by a moderator waits for a moderator, with the others", async () => {
  for (const change of [{ aperture: 1.8 }, { note: "Checked" }, { videoModes: [{ widthPx: 1920, heightPx: 1080, fpsMax: 30 }] }]) {
    const ids = await submitThree(await newPhone());
    await ok("PATCH", ids[0]!, change);
    await runAggregationPipeline();
    assert.deepEqual(await statuses(ids), PENDING, JSON.stringify(change));
  }
});

test("a correction that makes it a different lens still covers the lens as it was submitted", async () => {
  for (const change of [{ focalLengthMm: 9 }, { type: "tele" }, { facing: "front" }]) {
    const phone = await newPhone();
    const corrected = await submit(phone);
    await ok("PATCH", corrected, change);
    const ids = await submitThree(phone);
    await runAggregationPipeline();
    assert.deepEqual(await statuses([corrected, ...ids]), ["pending", ...PENDING], JSON.stringify(change));
  }
});

test("a submission by a moderator or an administrator is not outvoted", async () => {
  for (const role of ["moderator", "admin"] as const) {
    const phone = await newPhone();
    const own = await submit(phone, { aperture: 1.9 }, (await api.createUser({ role })).token);
    const ids = await submitThree(phone);
    await runAggregationPipeline();
    assert.deepEqual(await statuses([own, ...ids]), ["pending", ...PENDING], role);
  }
});

test("a lens rejected by a moderator is not approved by agreement", async () => {
  const phone = await newPhone();
  await ok("PATCH", `${await submit(phone)}/review`, { status: "rejected" });
  const ids = await submitThree(phone);
  const other = await submitThree(phone, { type: "tele", focalLengthMm: 18 });
  await runAggregationPipeline();
  assert.deepEqual(await statuses(ids), PENDING);
  assert.equal((await statuses(other)).filter((s) => s === "approved").length, 1, "another lens of the phone is not affected");
});

test("a lens deleted by a moderator does not come back by agreement, also after its phone is merged", async () => {
  const phone = await newPhone();
  const id = await submit(phone);
  await ok("PATCH", `${id}/review`, { status: "approved" });
  await ok("DELETE", id);
  const ids = await submitThree(phone);
  await runAggregationPipeline();
  assert.deepEqual(await statuses(ids), PENDING);

  const target = await newPhone();
  await db.insert(schema.smartphoneRedirect).values({ oldId: phone, smartphoneId: target });
  const later = await submitThree(target);
  await runAggregationPipeline();
  assert.deepEqual(await statuses(later), PENDING);
});

test("a moderator can correct a lens approved by agreement, and the old values do not come back", async () => {
  const phone = await newPhone();
  const first = await submitThree(phone);
  await runAggregationPipeline();
  const id = first[(await statuses(first)).indexOf("approved")]!;
  await ok("PATCH", id, { focalLengthMm: 9, aperture: 2 });
  const ids = await submitThree(phone);
  await runAggregationPipeline();
  assert.deepEqual(await statuses(ids), PENDING);
  const [lens] = await db.select().from(schema.camera).where(eq(schema.camera.id, id));
  assert.deepEqual([lens!.status, lens!.focalLengthMm, lens!.aperture], ["approved", 9, 2]);
  // the moderator still decides about them
  await ok("PATCH", `${ids[0]}/review`, { status: "approved" });
});

test("a correction made while the job is deciding wins", async () => {
  await db.update(schema.camera).set({ status: "rejected" }).where(eq(schema.camera.status, "pending")); // one group for the job
  const ids = await submitThree(await newPhone());
  const batch = db.batch;
  let corrected = false;
  db.batch = (async (...args: Parameters<typeof batch>) => {
    db.batch = batch; // only the job's first write
    await ok("PATCH", ids[0]!, { aperture: 1.8 });
    corrected = true;
    return batch.apply(db, args);
  }) as unknown as typeof batch;
  try { await runAggregationPipeline(); } finally { db.batch = batch; }
  assert.ok(corrected, "the correction came between the job's read and its write");
  assert.deepEqual(await statuses(ids), PENDING);
});

const cameraNotifications = async (token: string) => {
  const r = await api.request("GET", "/api/notifications", { token });
  assert.equal(r.status, 200, r.text);
  return r.body.data.filter((n: any) => n.type === "camera_reviewed").map((n: any) => n.payload);
};

test("everyone is told once: those who agreed about the approved camera, an outlier about the rejection", async () => {
  const phone = await newPhone();
  const agreeing = await Promise.all([1, 2, 3].map(() => api.createUser()));
  const outlier = await api.createUser();
  const ids: string[] = [];
  for (const u of agreeing) ids.push(await submit(phone, {}, u.token));
  const wrong = await submit(phone, { aperture: 4 }, outlier.token);
  await runAggregationPipeline();
  await runAggregationPipeline(); // nothing is left to decide
  const approved = ids[(await statuses(ids)).indexOf("approved")]!;
  for (const u of agreeing) {
    assert.deepEqual(await cameraNotifications(u.token), [{ cameraId: approved, smartphoneId: phone, status: "approved" }]);
  }
  assert.deepEqual(await cameraNotifications(outlier.token), [{ cameraId: wrong, smartphoneId: phone, status: "rejected" }]);
});

test("nobody is told anything while the submissions wait for a moderator", async () => {
  const phone = await newPhone();
  const users = await Promise.all([1, 2, 3].map(() => api.createUser()));
  const ids: string[] = [];
  for (const u of users) ids.push(await submit(phone, {}, u.token));
  await ok("PATCH", ids[0]!, { aperture: 1.8 });
  await runAggregationPipeline();
  for (const u of users) assert.deepEqual(await cameraNotifications(u.token), []);
});
