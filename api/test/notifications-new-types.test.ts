import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startApi } from "./helpers.js";

// A separate file, because NEW_NOTIFICATION_TYPES turns on photo_reviewed and review_comment.
const api = await startApi({ NEW_NOTIFICATION_TYPES: "true" });
after(() => api.close());
const { db, schema } = api;
const mod = await api.createUser({ role: "moderator" });

function photos(uploaderId: string, cameraId: string, n: number) {
  return Promise.all(Array.from({ length: n }, async () => {
    const id = randomUUID();
    await db.insert(schema.photo).values({ id, uploaderId, cameraId, storageUrl: `https://example.com/${id}.jpg`, widthPx: 1, heightPx: 1 });
    return id;
  }));
}
async function decide(ids: string[], body: object) {
  for (const id of ids) {
    assert.equal((await api.request("PATCH", `/api/admin/media/photos/${id}`, { token: mod.token, body })).status, 200);
  }
}
const list = async (token: string) => (await api.request("GET", "/api/notifications", { token })).body.data as any[];

test("30 approvals give one notification with count 30; deleted ones are separate", async () => {
  const u = await api.createUser();
  const phone = await api.createPhone(mod.id, { modelName: "Grouped" });
  const camera = await api.createCamera(phone.id, u.id);
  const ids = await photos(u.id, camera, 32);
  await decide(ids.slice(0, 30), { status: "verified" });
  await decide(ids.slice(30), { status: "deleted", reason: "  Blurry " });
  const all = await list(u.token);
  assert.equal(all.length, 2);
  const verified = all.find((n) => n.payload.status === "verified");
  assert.deepEqual(verified.payload, { smartphoneId: phone.id, status: "verified", count: 30 });
  assert.equal(verified.type, "photo_reviewed");
  assert.equal(verified.phone.modelName, "Grouped");
  assert.equal(verified.review, null);
  assert.deepEqual(all.find((n) => n.payload.status === "deleted").payload, {
    smartphoneId: phone.id, status: "deleted", reason: "Blurry", count: 2,
  });
});

test("every reason reaches the user, and photos without one are counted apart", async () => {
  const u = await api.createUser();
  const camera = await api.createCamera((await api.createPhone(mod.id)).id, u.id);
  const ids = await photos(u.id, camera, 5);
  await decide(ids.slice(0, 2), { status: "deleted", reason: "Blurry" });
  await decide(ids.slice(2, 3), { status: "deleted", reason: "Wrong phone" });
  await decide(ids.slice(3), { status: "deleted" });
  assert.deepEqual((await list(u.token)).map((n) => [n.payload.reason ?? null, n.payload.count]).sort(),
    [[null, 2], ["Blurry", 2], ["Wrong phone", 1]].sort());
});

test("each phone and each user has a separate notification", async () => {
  const a = await api.createUser(), b = await api.createUser();
  const c1 = await api.createCamera((await api.createPhone(mod.id)).id, a.id), c2 = await api.createCamera((await api.createPhone(mod.id)).id, a.id);
  await decide([...await photos(a.id, c1, 2), ...await photos(a.id, c2, 1), ...await photos(b.id, c1, 1)], { status: "verified" });
  assert.deepEqual((await list(a.token)).map((n) => n.payload.count).sort(), [1, 2]);
  assert.deepEqual((await list(b.token)).map((n) => n.payload.count), [1]);
});

test("a read notification is left alone and a new one starts from 1", async () => {
  const u = await api.createUser();
  const camera = await api.createCamera((await api.createPhone(mod.id)).id, u.id);
  const ids = await photos(u.id, camera, 3);
  await decide(ids.slice(0, 2), { status: "verified" });
  await api.request("POST", "/api/notifications/read-all", { token: u.token });
  await decide(ids.slice(2), { status: "verified" });
  assert.deepEqual((await list(u.token)).map((n) => [n.read, n.payload.count]).sort(), [[false, 1], [true, 2]]);
});

test("nothing for one's own photo and for a decision that changes nothing", async () => {
  const u = await api.createUser();
  const camera = await api.createCamera((await api.createPhone(mod.id)).id, u.id);
  await decide(await photos(mod.id, camera, 1), { status: "verified" });
  assert.deepEqual(await list(mod.token), []);
  const [id] = await photos(u.id, camera, 1);
  await decide([id!, id!], { status: "verified" });
  assert.deepEqual((await list(u.token)).map((n) => n.payload.count), [1]);
});

test("two moderators at the same moment: one notification for each decision that took effect", async () => {
  const other = await api.createUser({ role: "moderator" });
  for (let i = 0; i < 10; i++) {
    const u = await api.createUser();
    const [id] = await photos(u.id, await api.createCamera((await api.createPhone(mod.id)).id, u.id), 1);
    const send = (token: string, status: string) => api.request("PATCH", `/api/admin/media/photos/${id}`, { token, body: { status } });
    const r = await Promise.all([send(mod.token, i % 2 ? "deleted" : "verified"), send(other.token, "verified")]);
    const all = await list(u.token);
    const saved = (await db.select().from(schema.photo)).find((p) => p.id === id)!.status;
    // two only when the approval managed to finish before the deletion: those are two real decisions
    const inTurn = saved === "deleted" && all.length === 2 && r.every((x) => x.status === 200);
    assert.deepEqual(all.map((n) => [n.payload.status, n.payload.count]).sort(), inTurn ? [["deleted", 1], ["verified", 1]] : [[saved, 1]]);
    assert.ok(r.some((x) => x.status === 200));
  }
});
