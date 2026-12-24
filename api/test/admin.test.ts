import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());
const { db, schema } = api;

const admin = await api.createUser({ role: "admin" });
const mod = await api.createUser({ role: "moderator" });
const mod2 = await api.createUser({ role: "moderator" });

const setRole = (id: string, role: string, token: string) =>
  api.request("PATCH", `/api/admin/users/${id}/role`, { token, body: { role } });
const roleOf = async (id: string) => (await db.select({ role: schema.user.role }).from(schema.user).where(eq(schema.user.id, id)))[0]!.role;
const ban = (id: string, token: string, body: object = { reason: "spam" }) =>
  api.request("POST", `/api/admin/users/${id}/ban`, { token, body });
const signIn = (u: { email: string; password: string }) =>
  api.request("POST", "/api/auth/sign-in/email", { body: { email: u.email, password: u.password } });
const offersOf = (id: string) => db.select().from(schema.promotionOffer).where(eq(schema.promotionOffer.userId, id));

test("the admin API is closed to users and reviewers, and admin-only parts to moderators", async () => {
  const u = await api.createUser(), reviewer = await api.createUser({ role: "reviewer" });
  const paths = ["/users", "/promotions", "/stats", "/dashboard", "/media/pending"];
  for (const p of paths) {
    assert.equal((await api.request("GET", `/api/admin${p}`)).status, 401, p);
    assert.equal((await api.request("GET", `/api/admin${p}`, { token: u.token })).status, 403, p);
    assert.equal((await api.request("GET", `/api/admin${p}`, { token: reviewer.token })).status, 403, p);
    assert.equal((await api.request("GET", `/api/admin${p}`, { token: mod.token })).status, 200, p);
  }
  for (const p of ["/bans", "/role-log"]) {
    assert.equal((await api.request("GET", `/api/admin${p}`, { token: mod.token })).status, 403, p);
    assert.equal((await api.request("GET", `/api/admin${p}`, { token: admin.token })).status, 200, p);
  }
  assert.equal((await api.request("DELETE", `/api/admin/users/${u.id}`, { token: mod.token })).status, 403);
});

test("roles: a moderator can only offer the reviewer role, an administrator changes the rest at once", async () => {
  const u = await api.createUser(), reviewer = await api.createUser({ role: "reviewer" });
  assert.equal((await setRole(u.id, "moderator", u.token)).status, 403);
  for (const [id, role] of [[u.id, "moderator"], [u.id, "admin"], [reviewer.id, "user"], [mod2.id, "user"], [admin.id, "user"]] as const) {
    assert.equal((await setRole(id, role, mod.token)).body.code, "FORBIDDEN_ROLE_CHANGE", role);
  }
  assert.equal((await setRole(u.id, "king", admin.token)).body.code, "INVALID_ROLE");
  assert.equal((await setRole("missing", "moderator", admin.token)).status, 404);

  const r = await setRole(u.id, "moderator", admin.token);
  assert.deepEqual(r.body, { ok: true, previousRole: "user", newRole: "moderator" });
  // works at once, in the current session
  assert.equal((await api.request("GET", "/api/admin/stats", { token: u.token })).status, 200);
  assert.equal((await setRole(u.id, "user", admin.token)).status, 200);
  assert.equal((await api.request("GET", "/api/admin/stats", { token: u.token })).status, 403);

  const log = (await api.request("GET", "/api/admin/role-log", { token: admin.token })).body.filter((l: any) => l.targetId === u.id);
  assert.deepEqual(log.map((l: any) => [l.previousRole, l.newRole, l.changedBy]).sort(), [["moderator", "user", admin.id], ["user", "moderator", admin.id]]);
  const n = (await api.request("GET", "/api/notifications", { token: u.token })).body.data;
  assert.deepEqual(n.map((x: any) => x.type), ["role_changed", "role_changed"]);
});

test("promotion: one open offer, the user decides, the proposer hears about it", async () => {
  const u = await api.createUser(), other = await api.createUser();
  const answers = await Promise.all([setRole(u.id, "reviewer", mod.token), setRole(u.id, "reviewer", mod2.token)]);
  assert.deepEqual(answers.map((r) => r.status).sort(), [202, 409]);
  assert.equal((await offersOf(u.id)).length, 1);
  assert.equal(await roleOf(u.id), "user");

  const id = (await offersOf(u.id))[0]!.id;
  const accept = (token: string) => api.request("POST", `/api/account/promotion/${id}/accept`, { token });
  assert.equal((await accept(other.token)).status, 404);
  assert.equal((await accept(u.token)).status, 200);
  assert.equal(await roleOf(u.id), "reviewer");
  assert.equal((await accept(u.token)).body.code, "OFFER_ALREADY_ANSWERED");
  const proposer = answers[0]!.status === 202 ? mod : mod2;
  const n = (await api.request("GET", "/api/notifications", { token: proposer.token })).body.data;
  assert.deepEqual([n[0].type, n[0].payload.decision, n[0].payload.userId], ["promotion_decision", "accepted", u.id]);
});

test("an offer can be withdrawn by its author or an administrator, only while it is open", async () => {
  const u = await api.createUser();
  const offer = async () => (await setRole(u.id, "reviewer", mod.token)).body.offerId as string;
  const withdraw = (id: string, token: string) => api.request("DELETE", `/api/admin/promotions/${id}`, { token });
  const first = await offer();
  assert.equal((await withdraw(first, mod2.token)).status, 403);
  assert.equal((await withdraw(first, mod.token)).status, 200);
  assert.equal((await withdraw(first, mod.token)).body.code, "OFFER_ALREADY_ANSWERED");
  assert.equal((await api.request("POST", `/api/account/promotion/${first}/accept`, { token: u.token })).status, 409);
  assert.equal(await roleOf(u.id), "user");
  assert.equal((await withdraw(await offer(), admin.token)).status, 200);
});

test("bans: administrators only, never themselves, other administrators or deleted accounts", async () => {
  const u = await api.createUser(), admin2 = await api.createUser({ role: "admin" }), gone = await api.createUser();
  assert.equal((await ban(u.id, mod.token)).status, 403);
  for (const id of [admin.id, admin2.id]) assert.equal((await ban(id, admin.token)).body.code, "CANNOT_BAN");
  assert.equal((await api.request("DELETE", `/api/admin/users/${gone.id}`, { token: admin.token })).status, 200);
  assert.equal((await ban(gone.id, admin.token)).body.code, "CANNOT_BAN");
  assert.equal((await ban("missing", admin.token)).status, 404);
  const bad: [object, string][] = [
    [{}, "reason"], [{ reason: "  " }, "reason"], [{ reason: "x".repeat(501) }, "reason"],
    [{ reason: "a", expiresAt: "2020-01-01" }, "expiresAt"], [{ reason: "a", expiresAt: "soon" }, "expiresAt"],
  ];
  for (const [body, field] of bad) assert.equal((await ban(u.id, admin.token, body)).body.field, field, JSON.stringify(body));
  const m = await api.createUser({ role: "moderator" });
  assert.equal((await ban(m.id, admin.token)).status, 201);
  assert.equal((await api.request("GET", "/api/admin/stats", { token: m.token })).status, 401);
});

test("a banned user is signed out, cannot sign in until the ban is lifted, and loses the open offer", async () => {
  const u = await api.createUser();
  await setRole(u.id, "reviewer", mod.token);
  assert.equal((await ban(u.id, admin.token, { reason: " spam " })).body.reason, "spam");
  assert.equal((await ban(u.id, admin.token)).body.code, "ALREADY_BANNED");
  assert.equal((await api.request("GET", "/api/favorites", { token: u.token })).status, 401);
  assert.equal((await signIn(u)).status, 403);
  assert.equal((await offersOf(u.id))[0]!.status, "cancelled");
  assert.equal((await setRole(u.id, "reviewer", mod.token)).body.code, "NOT_ELIGIBLE");

  const listed = (await api.request("GET", "/api/admin/bans?limit=100", { token: admin.token })).body.find((b: any) => b.userId === u.id);
  assert.deepEqual([listed.active, listed.bannedBy, listed.expiresAt], [true, admin.id, null]);
  assert.equal((await api.request("DELETE", `/api/admin/users/${u.id}/ban`, { token: mod.token })).status, 403);
  assert.equal((await api.request("DELETE", `/api/admin/users/${u.id}/ban`, { token: admin.token })).status, 200);
  assert.equal((await api.request("DELETE", `/api/admin/users/${u.id}/ban`, { token: admin.token })).body.code, "BAN_NOT_FOUND");
  assert.equal((await signIn(u)).status, 200);
});

test("a session that survived the ban is refused with the reason; an expired ban lets the user in", async () => {
  const u = await api.createUser();
  const expiresAt = new Date(Date.now() + 3600_000);
  await db.insert(schema.userBan).values({ id: randomUUID(), userId: u.id, reason: "spam", expiresAt });
  const r = await api.request("GET", "/api/favorites", { token: u.token });
  assert.deepEqual([r.status, r.body.code, r.body.reason], [403, "USER_BANNED", "spam"]);
  assert.ok(Math.abs(Date.parse(r.body.expiresAt) - expiresAt.getTime()) < 1000);
  await db.update(schema.userBan).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.userBan.userId, u.id));
  assert.equal((await api.request("GET", "/api/favorites", { token: u.token })).status, 200);
});

test("users: the old array without parameters, pages and search with them", async () => {
  const people = [
    await api.createUser({ name: "Łukasz Żak", email: "lz@example.com" }),
    await api.createUser({ name: "100% Real_Name", email: "percent@example.com" }),
    await api.createUser({ name: "Anna", email: "anna.UNIQUE@example.com" }),
  ];
  await db.update(schema.user).set({ username: "Anna_K" }).where(eq(schema.user.id, people[2]!.id));
  const get = async (query: string) => (await api.request("GET", `/api/admin/users${query}`, { token: mod.token })).body;

  const all = await get("");
  assert.ok(Array.isArray(all));
  assert.deepEqual(Object.keys(all[0]).sort(), ["createdAt", "email", "id", "isDeleted", "name", "role", "username"]);

  const seen: string[] = [];
  for (let page = 1; seen.length < all.length; page++) {
    const r = await get(`?page=${page}&limit=4`);
    assert.deepEqual([r.page, r.limit, r.total], [page, 4, all.length]);
    assert.ok(r.data.length > 0);
    seen.push(...r.data.map((u: any) => u.id));
  }
  assert.deepEqual([...seen].sort(), all.map((u: any) => u.id).sort());

  const find = async (q: string) => (await get(`?q=${encodeURIComponent(q)}`)).data.map((u: any) => u.name);
  for (const q of ["łukasz", "ŁUKASZ", "Łukasz ż", "łukasz żak", "LZ@EXAMPLE"]) assert.deepEqual(await find(q), ["Łukasz Żak"], q);
  for (const q of ["anna_k", "ANNA.unique", " anna "]) assert.deepEqual(await find(q), ["Anna"], q);
  for (const q of ["100%", "l_n", "%"]) assert.deepEqual(await find(q), ["100% Real_Name"], q);
  assert.deepEqual(await find("\\"), []);
  const empty = await get("?q=nobody-like-this");
  assert.deepEqual([empty.data, empty.total], [[], 0]);
  assert.equal((await get(`?q=${"x".repeat(101)}`)).field, "q");
  for (const q of ["?page=0", "?limit=0", "?limit=101", "?q=a&page=-1"]) assert.equal((await get(q)).code, "INVALID_PAGE", q);
});

test("users: pages can be limited to one role and leave out deleted accounts", async () => {
  const tag = `Filter${randomUUID().slice(0, 8)}`;
  const reviewer = await api.createUser({ name: `${tag} reviewer`, role: "reviewer" });
  const plain = await api.createUser({ name: `${tag} user` });
  const gone = await api.createUser();
  assert.equal((await api.request("DELETE", `/api/admin/users/${gone.id}`, { token: admin.token })).status, 200);
  const get = async (query: string) => (await api.request("GET", `/api/admin/users${query}`, { token: mod.token })).body;

  const reviewers = await get(`?role=reviewer&q=${tag}`);
  assert.deepEqual([reviewers.data.map((u: any) => u.id), reviewers.total], [[reviewer.id], 1]);
  assert.equal((await get(`?q=${tag}`)).total, 2);
  assert.ok((await get("?role=reviewer")).data.every((u: any) => u.role === "reviewer")); // enough for a page on its own

  const all = await get("?limit=100"), active = await get("?limit=100&deleted=0");
  assert.ok(all.data.some((u: any) => u.id === gone.id));
  assert.ok(!active.data.some((u: any) => u.id === gone.id || u.isDeleted));
  assert.ok(active.data.some((u: any) => u.id === plain.id));
  assert.equal(active.total, all.data.filter((u: any) => !u.isDeleted).length);

  assert.deepEqual([(await get("?role=king")).code, (await get("?role=king")).field], ["INVALID_FILTER", "role"]);
  assert.equal((await get("?deleted=maybe")).field, "deleted");
});

test("offers, bans and role changes say who, without the whole list of users", async () => {
  const u = await api.createUser({ name: "Named" });
  await db.update(schema.user).set({ username: "named_1" }).where(eq(schema.user.id, u.id));
  const target = { id: u.id, name: "Named", username: "named_1" };
  await setRole(u.id, "reviewer", mod.token);
  const offers = (await api.request("GET", "/api/admin/promotions", { token: mod.token })).body;
  assert.deepEqual(offers.find((o: any) => o.userId === u.id).offeredByUser, { id: mod.id, name: mod.name, username: null });

  await setRole(u.id, "moderator", admin.token);
  const change = (await api.request("GET", "/api/admin/role-log", { token: admin.token })).body.find((l: any) => l.targetId === u.id);
  assert.deepEqual([change.targetUser, change.changedByUser], [target, { id: admin.id, name: admin.name, username: null }]);

  await ban(u.id, admin.token);
  const banned = (await api.request("GET", "/api/admin/bans", { token: admin.token })).body.find((b: any) => b.userId === u.id);
  assert.deepEqual(banned.bannedByUser, { id: admin.id, name: admin.name, username: null });
});

// ── photos ───────────────────────────────────────────────────────────────────

const uploader = await api.createUser();
const cameraId = await api.createCamera((await api.createPhone(mod.id)).id, uploader.id);
const jpeg = await api.jpeg();
async function upload(): Promise<{ id: string; key: string }> {
  const r = await api.request("POST", "/api/upload/photo/upload", {
    token: uploader.token, body: api.form(jpeg, { cameraId, widthPx: 64, heightPx: 48 }),
  });
  assert.equal(r.status, 201);
  return { id: r.body.id, key: r.body.objectKey.replace(/\.\w+$/, "") };
}
const decide = (id: string, body: object, token = mod.token) =>
  api.request("PATCH", `/api/admin/media/photos/${id}`, { token, body });
const photoRow = async (id: string) => (await db.select().from(schema.photo).where(eq(schema.photo.id, id)))[0]!;
/** Files in use; deleted ones stay in trash/ for another 28 days. */
const filesOf = async (key: string) => (await api.storedFiles()).filter((f) => f.includes(key) && !f.startsWith("trash/"));
const publicStatus = async (id: string) => (await api.request("GET", (await photoRow(id)).storageUrl.replace("storage://", "/media/"))).status;

test("photo decisions: published or deleted with the file, reason stored", async () => {
  const a = await upload(), b = await upload();
  assert.equal((await decide(a.id, { status: "verified" }, uploader.token)).status, 403);
  assert.equal((await decide(a.id, { status: "pending" })).body.code, "INVALID_STATUS");
  assert.equal((await decide(a.id, { status: "deleted", reason: "x".repeat(501) })).body.field, "reason");
  assert.equal((await decide(randomUUID(), { status: "deleted" })).status, 404);
  assert.equal((await photoRow(a.id)).status, "pending");
  assert.equal(await publicStatus(a.id), 404);

  assert.equal((await decide(a.id, { status: "verified" })).status, 200);
  assert.equal((await filesOf(a.key)).length, 3);
  assert.equal(await publicStatus(a.id), 200);
  assert.equal((await decide(b.id, { status: "deleted", reason: " blurry " })).status, 200);
  assert.deepEqual([(await photoRow(b.id)).status, (await photoRow(b.id)).reviewReason, await filesOf(b.key)], ["deleted", "blurry", []]);
  assert.equal((await decide(b.id, { status: "verified" })).body.code, "MEDIA_ALREADY_DELETED");

  // approving again changes nothing, and a verified photo can still be deleted later
  assert.equal((await decide(a.id, { status: "verified", reason: "again" })).status, 200);
  assert.equal((await photoRow(a.id)).reviewReason, null);
  const publicPhotos = await api.request("GET", `/api/smartphones/${(await db.select().from(schema.camera)).find((c) => c.id === cameraId)!.smartphoneId}/photos`);
  assert.deepEqual(publicPhotos.body.data.map((p: any) => p.id), [a.id]);
  assert.ok(!publicPhotos.text.includes("reviewReason"));
  assert.equal((await decide(a.id, { status: "deleted" })).status, 200);
  assert.deepEqual(await filesOf(a.key), []);
});

test("a missing file is an error and the photo stays pending", async () => {
  const id = randomUUID();
  await db.insert(schema.photo).values({ id, uploaderId: uploader.id, cameraId, storageUrl: "storage://photos/none/none.jpg", widthPx: 1, heightPx: 1 });
  const r = await decide(id, { status: "verified", reason: "x" });
  assert.deepEqual([r.status, r.body.code], [502, "STORAGE_ERROR"]);
  assert.deepEqual([(await photoRow(id)).status, (await photoRow(id)).reviewReason], ["pending", null]);
  assert.equal((await decide(id, { status: "deleted" })).status, 200);
});

test("two moderators at once: one decision, and a deleted photo never leaves a file behind", async () => {
  for (let i = 0; i < 24; i++) {
    const p = await upload();
    const [first, second] = [["verified", "deleted"], ["verified", "verified"], ["deleted", "deleted"], ["deleted", "verified"]][i % 4]!;
    const answers = await Promise.all([
      decide(p.id, { status: first, reason: "first" }),
      sleep(Math.floor(i / 4)).then(() => decide(p.id, { status: second, reason: "second" }, mod2.token)),
    ]);
    const label = `${first}+${second} ${answers.map((r) => r.status)}`;
    assert.ok(answers.every((r) => r.status === 200 || r.status === 409), label);
    const row = await photoRow(p.id);
    assert.ok(answers.some((r, n) => r.status === 200 && [first, second][n] === row.status), label);
    if (row.status === "deleted") assert.deepEqual(await filesOf(p.key), [], label);
    else assert.deepEqual([(await filesOf(p.key)).length, await publicStatus(p.id)], [3, 200], label);
    if (first === "deleted" && second === "deleted") assert.deepEqual(answers.map((r) => r.status).sort(), [200, 409]);
  }
});

test("deleting the camera while its photo is being approved leaves no public file", async () => {
  for (let i = 0; i < 6; i++) {
    const camera = await api.createCamera((await api.createPhone(mod.id)).id, uploader.id);
    const up = await api.request("POST", "/api/upload/photo/upload", {
      token: uploader.token, body: api.form(jpeg, { cameraId: camera, widthPx: 64, heightPx: 48 }),
    });
    await Promise.all([
      decide(up.body.id, { status: "verified" }),
      sleep(i % 3).then(() => api.request("DELETE", `/api/cameras/${camera}`, { token: mod2.token })),
    ]);
    assert.deepEqual(await filesOf(camera), []);
  }
});

test("media queue: only photos, with paging", async () => {
  await db.delete(schema.photo);
  const sameTime = new Date(1_700_000_000_000);
  const ids = Array.from({ length: 5 }, () => randomUUID()).sort();
  for (const id of [...ids].reverse()) {
    await db.insert(schema.photo).values({ id, uploaderId: uploader.id, cameraId, storageUrl: `storage://photos/x/${id}.jpg`, widthPx: 1, heightPx: 1, uploadDate: sameTime });
  }
  const get = async (query = "") => (await api.request("GET", `/api/admin/media/pending${query}`, { token: mod.token })).body;
  const all = await get();
  assert.deepEqual(Object.keys(all), ["photos"]);
  assert.deepEqual(all.photos.map((p: any) => p.id), ids);
  assert.match(all.photos[0].url, /\/api\/media\/private\/photos\/.*sig=/);
  const page2 = await get("?page=2&limit=2");
  assert.deepEqual({ ...page2, photos: page2.photos.map((p: any) => p.id) }, { photos: ids.slice(2, 4), page: 2, limit: 2, total: 5 });
  assert.equal((await get("?limit=0")).code, "INVALID_PAGE");
});

test("the video routes are gone, the photo metadata route still works", async () => {
  for (const path of ["/media/videos/x", "/media/videos/x/metadata"]) {
    const r = await api.request("PATCH", `/api/admin${path}`, { token: mod.token, body: { status: "verified", fps: 30 } });
    assert.deepEqual([r.status, r.body.code], [404, "NOT_FOUND"]);
  }
  const id = (await db.select().from(schema.photo))[0]!.id;
  const edit = (body: unknown) => api.request("PATCH", `/api/admin/media/photos/${id}/metadata`, { token: mod.token, body });
  assert.equal((await edit({ exifIso: 200, exifDigitalZoom: 2 })).status, 200);
  assert.deepEqual([(await photoRow(id)).exifIso, (await photoRow(id)).exifDigitalZoom], [200, 2]);
  assert.equal((await edit({ exifDigitalZoom: 0.5 })).body.field, "exifDigitalZoom");
  assert.equal((await edit('"text"')).status, 400);
});

test("a moderator can set and clear only a positive 35mm focal length independently of the actual focal length", async () => {
  const { id } = await upload();
  const edit = (body: object) => api.request("PATCH", `/api/admin/media/photos/${id}/metadata`, { token: mod.token, body });
  assert.equal((await edit({ exifFocalLength: 6, exifFocalLength35mm: 25.5 })).status, 200);
  for (const exifFocalLength35mm of [0, -5, "35"]) {
    const r = await edit({ exifFocalLength35mm });
    assert.deepEqual([r.status, r.body.code, r.body.field], [400, "INVALID_FIELD", "exifFocalLength35mm"]);
  }
  assert.equal((await photoRow(id)).exifFocalLength35mm, 25.5);
  assert.equal((await edit({ exifFocalLength35mm: null })).status, 200);
  const row = await photoRow(id);
  assert.deepEqual([row.exifFocalLength, row.exifFocalLength35mm], [6, null]);
});

test("edits of one moderator are limited to 600 a minute, counted per person", async () => {
  const busy = await api.createUser({ role: "moderator" });
  for (let i = 0; i < 600; i++) assert.equal((await decide("missing", { status: "deleted" }, busy.token)).status, 404);
  const r = await decide("missing", { status: "deleted" }, busy.token);
  assert.deepEqual([r.status, r.body.code], [429, "RATE_LIMITED"]);
  assert.equal((await decide("missing", { status: "deleted" })).status, 404);
});
