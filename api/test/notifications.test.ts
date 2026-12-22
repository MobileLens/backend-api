import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());
const { db, schema } = api;
const { notify } = await import("../src/lib/notifications.js");
const mod = await api.createUser({ role: "moderator" });

async function createReview(authorId: string, smartphoneId: string, title: string, status: "draft" | "pending" | "published" | "hidden") {
  const id = randomUUID();
  await db.insert(schema.review).values({ id, authorId, smartphoneId, title, contentMarkdown: "text", status });
  return id;
}
async function list(token: string, query = "") {
  const r = await api.request("GET", `/api/notifications${query}`, { token });
  assert.equal(r.status, 200);
  return r.body.data as any[];
}

test("a moderator is not notified about their own camera, the submitter of another one is", async () => {
  const u = await api.createUser();
  const phone = await api.createPhone(mod.id);
  const own = await api.createCamera(phone.id, mod.id, { status: "pending", type: "tele" });
  const other = await api.createCamera(phone.id, u.id, { status: "pending" });
  for (const id of [own, other]) {
    assert.equal((await api.request("PATCH", `/api/cameras/${id}/review`, { token: mod.token, body: { status: "approved" } })).status, 200);
  }
  assert.deepEqual(await list(mod.token), []);
  assert.equal((await list(u.token)).length, 1);
});

test("phone and review say what a notification is about, with current names", async () => {
  const u = await api.createUser(), stranger = await api.createUser();
  const phone = await api.createPhone(mod.id, { modelName: "Old name", brandName: "Google" });
  const own = await createReview(u.id, phone.id, "My hidden review", "hidden");
  const foreign = await createReview(stranger.id, phone.id, "Somebody's draft", "draft");
  await notify(u.id, "camera_reviewed", { cameraId: "c", smartphoneId: phone.id, status: "approved" });
  await notify(u.id, "review_status", { reviewId: own, status: "hidden" });
  await notify(u.id, "review_status", { reviewId: foreign, status: "published" });
  await notify(u.id, "role_changed", { previousRole: "user", newRole: "reviewer" });
  await db.update(schema.smartphone).set({ modelName: "New name" }).where(eq(schema.smartphone.id, phone.id));

  const all = await list(u.token);
  const find = (f: (n: any) => boolean) => all.find(f)!;
  const camera = find((n) => n.type === "camera_reviewed");
  assert.deepEqual([camera.phone.id, camera.phone.modelName, camera.phone.brandName], [phone.id, "New name", "Google"]);
  assert.equal(camera.review, null);
  assert.deepEqual(camera.payload, { cameraId: "c", smartphoneId: phone.id, status: "approved" });
  const review = find((n) => n.payload.reviewId === own);
  assert.deepEqual([review.review, review.phone], [{ id: own, title: "My hidden review" }, null]);
  assert.equal(find((n) => n.payload.reviewId === foreign).review, null);
  const role = find((n) => n.type === "role_changed");
  assert.deepEqual([role.phone, role.review], [null, null]);
});

test("phone and review are null once they are gone, and a damaged payload does not break the list", async () => {
  const u = await api.createUser();
  const phone = await api.createPhone(mod.id);
  const review = await createReview(u.id, phone.id, "Title", "published");
  await notify(u.id, "camera_reviewed", { cameraId: "c", smartphoneId: phone.id, status: "approved" });
  await notify(u.id, "review_status", { reviewId: review, status: "published" });
  await db.delete(schema.smartphone).where(eq(schema.smartphone.id, phone.id));
  for (const payload of ["not json", "null", '{"smartphoneId":5}']) {
    await db.insert(schema.notification).values({ id: randomUUID(), userId: u.id, type: "camera_reviewed", payload });
  }
  const all = await list(u.token);
  assert.equal(all.length, 5);
  for (const n of all) assert.deepEqual([n.phone, n.review], [null, null]);
});

test("a payload with the id of a merged phone shows the phone it was merged into", async () => {
  const u = await api.createUser();
  const target = await api.createPhone(mod.id, { modelName: "Target" });
  await db.insert(schema.smartphoneRedirect).values({ oldId: "old-id", smartphoneId: target.id });
  await notify(u.id, "camera_reviewed", { cameraId: "c", smartphoneId: "old-id", status: "approved" });
  const [n] = await list(u.token);
  assert.deepEqual([n.phone.id, n.phone.modelName], [target.id, "Target"]);
});

test("everyone sees and marks only their own notifications", async () => {
  const a = await api.createUser(), b = await api.createUser();
  assert.equal((await api.request("GET", "/api/notifications")).status, 401);
  for (let i = 0; i < 3; i++) await notify(a.id, "role_changed", { previousRole: "user", newRole: "reviewer" });
  await notify(b.id, "role_changed", { previousRole: "user", newRole: "reviewer" });
  const [first] = await list(a.token);
  assert.equal((await list(b.token)).length, 1);

  const unread = async (token: string) => (await api.request("GET", "/api/notifications/unread-count", { token })).body.unread;
  assert.equal((await api.request("PATCH", `/api/notifications/${first.id}/read`, { token: b.token })).status, 404);
  assert.equal(await unread(a.token), 3);
  assert.equal((await api.request("PATCH", `/api/notifications/${first.id}/read`, { token: a.token })).status, 200);
  assert.equal(await unread(a.token), 2);
  assert.equal((await list(a.token, "?unread=1")).length, 2);
  await api.request("POST", "/api/notifications/read-all", { token: a.token });
  assert.deepEqual([await unread(a.token), await unread(b.token)], [0, 1]);
  assert.equal((await list(a.token, "?page=2&limit=2")).length, 1);
});

test("the new types are off by default: approving a photo saves nothing the apps don't know", async () => {
  const u = await api.createUser();
  const camera = await api.createCamera((await api.createPhone(mod.id)).id, u.id);
  const id = randomUUID();
  await db.insert(schema.photo).values({ id, uploaderId: u.id, cameraId: camera, storageUrl: "https://example.com/a.jpg", widthPx: 1, heightPx: 1 });
  const r = await api.request("PATCH", `/api/admin/media/photos/${id}`, { token: mod.token, body: { status: "verified" } });
  assert.equal(r.status, 200);
  assert.deepEqual(await list(u.token), []);
});
