import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

// Who uploaded a gallery photo is not public (the privacy policy doesn't list it). The API says only "this one is yours",
// and lets someone hide an uploader's photos without telling them, in any answer, whose photos they are.
const api = await startApi();
after(() => api.close());
const { db, schema, request } = api;
beforeEach(() => api.resetLimits());

type User = Awaited<ReturnType<typeof api.createUser>>;
const admin = await api.createUser({ role: "admin" });
const phone = await api.createPhone(admin.id);
const cameraId = await api.createCamera(phone.id, admin.id);

async function insertPhoto(uploader: User, over: Partial<typeof schema.photo.$inferInsert> = {}) {
  const id = randomUUID();
  await db.insert(schema.photo).values({
    id, uploaderId: uploader.id, cameraId, storageUrl: `storage://photos/${cameraId}/${id}.jpg`, widthPx: 4, heightPx: 3, status: "verified", ...over,
  });
  return id;
}
const gallery = (u?: User, query = "", phoneId = phone.id) => request("GET", `/api/smartphones/${phoneId}/photos?limit=50${query}`, { token: u?.token });
const shown = async (u?: User) => (await gallery(u)).body.data.map((p: { id: string }) => p.id) as string[];
const block = (u: User, photoId: unknown) => request("POST", "/api/account/photo-blocks", { token: u.token, body: { photoId } });
const list = (u: User) => request("GET", "/api/account/photo-blocks", { token: u.token });
const unblock = (u: User, id: string) => request("DELETE", `/api/account/photo-blocks/${id}`, { token: u.token });

test("isMine marks the viewer's own photos, and nobody learns who uploaded the others", async () => {
  const [me, other] = [await api.createUser(), await api.createUser()];
  const [mine, theirs] = [await insertPhoto(me), await insertPhoto(other)];
  const flags = async (u?: User) => {
    const r = await gallery(u);
    assert.ok(![me, other].some((x) => r.text.includes(x.id) || r.text.includes(x.name + '"')) && !/uploader/i.test(r.text));
    return Object.fromEntries(r.body.data.map((p: any) => [p.id, p.isMine]));
  };
  const [asMe, asOther, signedOut] = [await flags(me), await flags(other), await flags()];
  assert.deepEqual([asMe[mine], asMe[theirs]], [true, false]);
  assert.deepEqual([asOther[mine], asOther[theirs]], [false, true]);
  assert.deepEqual([signedOut[mine], signedOut[theirs]], [false, false]);
});

test("a signed-in user's gallery is not kept in shared caches; the public one still is", async () => {
  const u = await api.createUser();
  const [open, own] = [await gallery(), await gallery(u)];
  assert.match(open.headers.get("Cache-Control")!, /^public, max-age=30/);
  assert.match(own.headers.get("Cache-Control")!, /private/);
  assert.match(own.headers.get("Cache-Control")!, /no-cache/);
  for (const r of [open, own]) assert.match(r.headers.get("Vary")!, /Authorization/);
});

test("blocking through a photo hides all of its uploader's photos, for this viewer only", async () => {
  const [viewer, bad, good] = [await api.createUser(), await api.createUser(), await api.createUser()];
  const p = await api.createPhone(admin.id), cam = await api.createCamera(p.id, admin.id);
  const day = (n: number) => new Date(Date.UTC(2026, 0, n));
  const [old, first, second] = [
    await insertPhoto(good, { cameraId: cam, uploadDate: day(1) }),
    await insertPhoto(bad, { cameraId: cam, uploadDate: day(2) }),
    await insertPhoto(bad, { cameraId: cam, uploadDate: day(3) }),
  ];
  assert.equal((await block(viewer, first)).status, 200);

  const page = (await gallery(viewer, "&page=1", p.id)).body;
  assert.deepEqual([page.total, page.data.map((x: any) => x.id)], [1, [old]]);
  // the page is filled with the next visible photo
  assert.deepEqual((await request("GET", `/api/smartphones/${p.id}/photos?limit=1`, { token: viewer.token })).body.data.map((x: any) => x.id), [old]);
  for (const u of [undefined, good, bad]) assert.deepEqual((await gallery(u, "", p.id)).body.data.map((x: any) => x.id), [second, first, old]);
});

test("the list says which photo a block came from, but not whose it is; it can be undone from there", async () => {
  const [viewer, bad] = [await api.createUser(), await api.createUser({ name: "Secret Uploader" })];
  const [a, b] = [await insertPhoto(bad), await insertPhoto(bad)];
  const [one, again] = [await block(viewer, a), await block(viewer, b)];
  assert.deepEqual([one.status, again.status], [200, 200]);
  assert.equal(one.body.id, again.body.id); // the same person: still one block

  const r = await list(viewer);
  assert.equal(r.body.length, 1);
  assert.deepEqual(Object.keys(r.body[0]).sort(), ["createdAt", "id", "photo"]);
  assert.deepEqual([r.body[0].id, r.body[0].photo.id], [one.body.id, a]);
  assert.deepEqual(Object.keys(r.body[0].photo).sort(), ["id", "mediumUrl", "thumbUrl", "url"]);
  const exported = await request("GET", "/api/account/export", { token: viewer.token });
  assert.equal(exported.body.photoBlocks.length, 1);
  for (const { text } of [one, r, exported, await request("GET", "/api/account/blocks", { token: viewer.token })]) {
    assert.ok(!text.includes(bad.id) && !text.includes("Secret Uploader"));
  }

  const stranger = await api.createUser();
  assert.equal((await unblock(stranger, one.body.id)).status, 200);
  assert.equal((await list(viewer)).body.length, 1); // someone else's block isn't touched
  for (let i = 0; i < 2; i++) assert.equal((await unblock(viewer, one.body.id)).status, 200);
  assert.deepEqual((await list(viewer)).body, []);
  assert.ok((await shown(viewer)).includes(a));
});

test("photo blocks and blocks of authors are separate, so neither reveals whose photos they are", async () => {
  const [viewer, both] = [await api.createUser(), await api.createUser()];
  const photoId = await insertPhoto(both);
  const reviewId = randomUUID();
  await db.insert(schema.review).values({ id: reviewId, authorId: both.id, smartphoneId: phone.id, title: "T", contentMarkdown: "x", status: "published" });
  await db.insert(schema.reviewSmartphone).values({ reviewId, smartphoneId: phone.id, position: 0 });
  const reviews = async () => (await request("GET", `/api/reviews?smartphone_id=${phone.id}`, { token: viewer.token })).body.map((r: any) => r.id);

  const { status, body: { id } } = await block(viewer, photoId);
  assert.equal(status, 200);
  assert.ok(!(await shown(viewer)).includes(photoId));
  assert.ok((await reviews()).includes(reviewId));
  await unblock(viewer, id);
  assert.equal((await request("POST", `/api/account/blocks/${both.id}`, { token: viewer.token })).status, 200);
  assert.ok(!(await reviews()).includes(reviewId));
  assert.ok((await shown(viewer)).includes(photoId));
});

test("only someone else's photo that is in the gallery can be used to block", async () => {
  const [u, other] = [await api.createUser(), await api.createUser()];
  assert.equal((await request("POST", "/api/account/photo-blocks", { body: { photoId: "x" } })).status, 401);
  assert.equal((await request("GET", "/api/account/photo-blocks")).status, 401);
  const own = await block(u, await insertPhoto(u));
  assert.deepEqual([own.status, own.body.code], [400, "CANNOT_BLOCK"]);
  const hiddenCamera = await api.createCamera(phone.id, admin.id, { status: "pending" });
  const unseen = [randomUUID(), await insertPhoto(other, { status: "pending" }), await insertPhoto(other, { status: "deleted" }),
    await insertPhoto(other, { cameraId: hiddenCamera }), await insertPhoto(u, { status: "pending" })];
  for (const id of unseen) {
    const r = await block(u, id);
    assert.deepEqual([r.status, r.body.code], [404, "NOT_FOUND"]);
  }
  for (const bad of [undefined, null, 5, "", {}]) {
    const r = await block(u, bad);
    assert.deepEqual([r.status, r.body.code, r.body.field], [400, "INVALID_FIELD", "photoId"]);
  }
  assert.deepEqual((await list(u)).body, []);
});

test("the same block sent twice at once is saved once", async () => {
  const [u, other] = [await api.createUser(), await api.createUser()];
  const photos = [await insertPhoto(other), await insertPhoto(other)];
  const r = await Promise.all([...photos, ...photos].map((id) => block(u, id)));
  assert.deepEqual(r.map((x) => x.status), [200, 200, 200, 200]);
  assert.equal(new Set(r.map((x) => x.body.id)).size, 1);
  assert.equal((await list(u)).body.length, 1);
});

test("a block outlives its photo, which is then missing from the list", async () => {
  const [u, other] = [await api.createUser(), await api.createUser()];
  const [removed, erased, stays] = [await insertPhoto(other), await insertPhoto(other), await insertPhoto(other)];
  await block(u, removed);
  await db.update(schema.photo).set({ status: "deleted" }).where(eq(schema.photo.id, removed));
  assert.equal((await list(u)).body[0].photo, null);
  await unblock(u, (await list(u)).body[0].id);
  await block(u, erased);
  await db.delete(schema.photo).where(eq(schema.photo.id, erased));
  assert.equal((await list(u)).body[0].photo, null);
  assert.ok(!(await shown(u)).includes(stays));
});

for (const mode of ["self", "admin"] as const) {
  test(`account deletion (${mode}): own photo blocks go, the uploader's photos stay hidden`, async () => {
    const [viewer, leaving, other] = [await api.createUser(), await api.createUser(), await api.createUser()];
    const photoId = await insertPhoto(leaving);
    await block(viewer, photoId);
    await block(leaving, await insertPhoto(other));
    const r = mode === "self"
      ? await request("DELETE", "/api/account", { token: leaving.token })
      : await request("DELETE", `/api/admin/users/${leaving.id}`, { token: admin.token });
    assert.equal(r.status, 200);
    assert.equal((await db.select().from(schema.photoBlock).where(eq(schema.photoBlock.blockerId, leaving.id))).length, 0);
    assert.ok((await shown()).includes(photoId)); // gallery photos stay in both modes
    assert.ok(!(await shown(viewer)).includes(photoId));
  });
}
