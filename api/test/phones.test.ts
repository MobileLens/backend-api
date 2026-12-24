import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());
const { db, schema } = api;
const { flushViews } = await import("../src/services/phoneViews.js");
const { usageDay } = await import("../src/services/dailyUsage.js");
const { naturalKey } = await import("../src/lib/names.js");

type User = Awaited<ReturnType<typeof api.createUser>>;
const mod = await api.createUser({ role: "moderator" });
const admin = await api.createUser({ role: "admin" });

// Each test starts with no brand limits used, so that the shared daily limit doesn't depend on test order.
beforeEach(async () => { await db.delete(schema.dailyUsage); });

const add = (u: User, body: Record<string, unknown>, query = "") =>
  api.request("POST", `/api/smartphones${query}`, { token: u.token, body });
const get = (id: string) => api.request("GET", `/api/smartphones/${id}`);
const merge = (target: string, source: string) =>
  api.request("POST", `/api/smartphones/${target}/merge`, { token: mod.token, body: { sourceId: source } });
const brandNames = async () => (await db.select({ n: schema.brand.name }).from(schema.brand)).map((r) => r.n).sort();
const phoneCount = async () => (await db.select({ n: sql<number>`count(*)` }).from(schema.smartphone))[0]!.n;
const brandExists = async (id: string) => (await db.select().from(schema.brand).where(eq(schema.brand.id, id))).length > 0;
const row = async (id: string) => (await db.select().from(schema.smartphone).where(eq(schema.smartphone.id, id)))[0]!;
const codesOf = (id: string) => db.select().from(schema.smartphoneBuildModel)
  .where(eq(schema.smartphoneBuildModel.smartphoneId, id));
const setLogo = (id: string) => db.update(schema.brand).set({ logoUrl: "https://example.com/l.png" }).where(eq(schema.brand.id, id));

/** An account that has already added 10 phones today. */
async function atPhoneLimit() {
  const u = await api.createUser();
  for (let i = 0; i < 10; i++) await api.createPhone(u.id, { brandName: "Samsung", verified: false });
  return u;
}

// ── new phones and brands (section 9) ────────────────────────────────────────────────────────────

test("with 10 phones added today a new brand gets 429 and nothing is saved", async () => {
  const u = await atPhoneLimit();
  const before = [await brandNames(), await phoneCount(), (await api.request("GET", "/api/brands")).body];
  for (let i = 0; i < 5; i++) {
    const r = await add(u, { brandName: `Junk ${i}`, modelName: "X" });
    assert.deepEqual([r.status, r.body.code], [429, "PHONE_LIMIT_REACHED"]);
  }
  assert.deepEqual([await brandNames(), await phoneCount(), (await api.request("GET", "/api/brands")).body], before);
  assert.equal((await db.select().from(schema.dailyUsage).where(eq(schema.dailyUsage.userId, u.id))).length, 0);
});

test("the daily limit really stops at 10 phones sent through the API", async () => {
  const u = await api.createUser();
  const brandId = (await api.createPhone(mod.id)).brandId;
  const results = await Promise.all(Array.from({ length: 13 }, (_, i) => add(u, { brandId, modelName: `Bulk ${i}` })));
  assert.equal(results.filter((r) => r.status === 201).length, 10);
  assert.equal(results.filter((r) => r.status === 429).length, 3);
});

test("a phone already in the catalogue is returned with 200 after the limit, by code and by name", async () => {
  const u = await atPhoneLimit();
  const known = await add(mod, { brandName: "Google", modelName: "Pixel 9", buildModels: ["GTEST9"] });
  const byCode = await add(u, { brandName: "Never Seen", modelName: "Whatever", buildModels: ["gtest9"] });
  assert.deepEqual([byCode.status, byCode.body.existing, byCode.body.id], [200, true, known.body.id]);
  const byName = await add(u, { brandName: "GOOGLE", modelName: "pixel 9" });
  assert.deepEqual([byName.status, byName.body.existing, byName.body.id], [200, true, known.body.id]);
  assert.ok(!(await brandNames()).includes("Never Seen"));
});

test("different case, invisible characters, wide letters and spaces all use the existing brand", async () => {
  const first = await add(mod, { brandName: "Łódź\u200b  Mobile", modelName: "One" });
  assert.equal(first.status, 201);
  const before = await brandNames();
  assert.ok(before.includes("Łódź Mobile"));
  const names = ["łódź mobile", "ŁÓDŹ MOBILE", "Łódź Mob\u200bile", "\ufeffŁódź Mobile", "Łódź \u00a0 Ｍobile"];
  for (const [i, brandName] of names.entries()) {
    const r = await add(mod, { brandName, modelName: `Variant ${i}` });
    assert.deepEqual([r.status, r.body.brandId], [201, first.body.brandId], JSON.stringify(brandName));
  }
  assert.deepEqual(await brandNames(), before);
});

test("a brand name that is empty after cleaning gets 400", async () => {
  const r = await add(mod, { brandName: " \u200b\u200e ", modelName: "Ghost" });
  assert.deepEqual([r.status, r.body.code], [400, "MISSING_FIELDS"]);
});

test("simultaneous requests with the same new brand create it once", async () => {
  const users = await Promise.all(Array.from({ length: 4 }, () => api.createUser()));
  const rs = await Promise.all(users.map((u, i) => add(u, { brandName: i % 2 ? "Fairphone" : "FAIRPHONE", modelName: `F${i}` })));
  assert.deepEqual(rs.map((r) => r.status), [201, 201, 201, 201]);
  assert.equal(new Set(rs.map((r) => r.body.brandId)).size, 1);
  assert.equal((await brandNames()).filter((n) => n.toLowerCase() === "fairphone").length, 1);
  // the same phone sent twice at once is also created once
  const same = await Promise.all(users.map((u) => add(u, { brandName: "Fairphone", modelName: "Same", buildModels: ["FP-SAME"] })));
  assert.deepEqual(same.map((r) => r.status).sort(), [200, 200, 200, 201]);
  assert.equal(new Set(same.map((r) => r.body.id)).size, 1);
});

test("two new brands a day per user; a refused one saves nothing, existing brands still work", async () => {
  const u = await api.createUser();
  assert.equal((await add(u, { brandName: "Mine 1", modelName: "A" })).status, 201);
  assert.equal((await add(u, { brandName: "Mine 2", modelName: "A" })).status, 201);
  const phones = await phoneCount();
  const third = await add(u, { brandName: "Mine 3", modelName: "A" });
  assert.deepEqual([third.status, third.body.code], [429, "PHONE_LIMIT_REACHED"]);
  assert.equal(await phoneCount(), phones);
  assert.ok(!(await brandNames()).includes("Mine 3"));
  assert.equal((await add(u, { brandName: "mine 1", modelName: "B" })).status, 201);
  const b = (await db.select().from(schema.brand).where(eq(schema.brand.name, "Mine 1")))[0]!;
  assert.equal(b.addedBy, u.id);
  assert.ok(b.createdAt);
});

test("twenty new brands a day for all regular users together; staff neither count nor are limited", async () => {
  for (let i = 0; i < 3; i++) assert.equal((await add(mod, { brandName: `Staff ${i}`, modelName: "A" })).status, 201);
  const users = await Promise.all(Array.from({ length: 11 }, () => api.createUser()));
  const rs = await Promise.all(users.slice(0, 10).flatMap((u, i) => [0, 1].map((j) => add(u, { brandName: `Total ${i}-${j}`, modelName: "A" }))));
  assert.ok(rs.every((r) => r.status === 201));
  const last = await add(users[10]!, { brandName: "Total 21", modelName: "A" });
  assert.deepEqual([last.status, last.body.code], [429, "PHONE_LIMIT_REACHED"]);
  assert.ok(!(await brandNames()).includes("Total 21"));
  assert.equal((await add(users[10]!, { brandName: "Total 0-0", modelName: "B" })).status, 201);
  assert.equal((await add(mod, { brandName: "Staff 9", modelName: "A" })).status, 201);
  // yesterday's brands don't count
  await db.update(schema.dailyUsage).set({ day: usageDay(new Date(Date.now() - 24 * 3600 * 1000)) });
  assert.equal((await add(users[10]!, { brandName: "Total 21", modelName: "A" })).status, 201);
});

test("adding by brandId (iOS) and by brandName (Android) works; unknown brandId gets 404", async () => {
  const u = await api.createUser();
  const android = await add(u, { brandName: "samsung", modelName: "Galaxy A1", buildModels: ["SM-A1", "SM-A1/DS"], releaseDate: null }, "?include=cameras");
  assert.equal(android.status, 201);
  assert.deepEqual(android.body.buildModels, ["SM-A1", "SM-A1/DS"]);
  assert.deepEqual([android.body.brandName, android.body.verified, android.body.cameras], ["Samsung", false, []]);
  const ios = await add(u, { brandId: android.body.brandId, modelName: "Galaxy A2", buildModels: ["SM-A2"] });
  assert.deepEqual([ios.status, ios.body.existing, ios.body.verified, ios.body.addedBy], [201, false, false, u.id]);
  assert.equal((await add(u, { brandId: "nope", modelName: "X" })).body.code, "BRAND_NOT_FOUND");
});

test("the sort key is set on create and rename and never returned", async () => {
  const created = await add(mod, { brandName: "Sorty", modelName: "Sorty 10" });
  assert.equal((await row(created.body.id)).sortKey, naturalKey("Sorty 10"));
  await api.request("PATCH", `/api/smartphones/${created.body.id}`, { token: mod.token, body: { modelName: " Sorty 9 " } });
  assert.deepEqual([(await row(created.body.id)).modelName, (await row(created.body.id)).sortKey], ["Sorty 9", naturalKey("Sorty 9")]);
  await add(mod, { brandName: "Sorty", modelName: "Sorty 20" });
  const list = await api.request("GET", "/api/smartphones?q=sorty");
  assert.deepEqual(list.body.data.map((p: { modelName: string }) => p.modelName), ["Sorty 9", "Sorty 20"]);
  const again = await add(mod, { brandName: "Sorty", modelName: "Sorty 9" });
  for (const body of [created.body, again.body, (await get(created.body.id)).body, list.body.data[0]]) assert.ok(!("sortKey" in body));
});

test("private fields do not reach the public answers", async () => {
  const u = await api.createUser();
  const p = await api.createPhone(u.id, { brandName: "Samsung" });
  await api.createCamera(p.id, u.id, { reviewReason: "private words" });
  await db.insert(schema.smartphoneBuildModel).values({ buildModelKey: "priv-1", buildModel: "PRIV-1", smartphoneId: p.id, addedBy: u.id });
  const q = await api.createPhone(u.id);
  for (const path of [`/${p.id}`, `/compare?ids=${p.id},${q.id}`, "/by-model?model=priv-1&brand=SAMSUNG", "?limit=50", `/${p.id}/photos`]) {
    const r = await api.request("GET", `/api/smartphones${path}`);
    assert.equal(r.status, 200, path);
    assert.doesNotMatch(r.text, /sortKey|nameKey|reviewReason|private words|email/, path);
  }
  assert.deepEqual((await get(p.id)).body.buildModels, ["PRIV-1"]);
});

test("by-model finds the brand by its key", async () => {
  await add(mod, { brandName: "Żabka Phone", modelName: "Z1", buildModels: ["ZB-1"] });
  const find = (brand: string) => api.request("GET", `/api/smartphones/by-model?model=zb-1&brand=${encodeURIComponent(brand)}`);
  assert.equal((await find("ŻABKA phone")).status, 200);
  assert.equal((await find("Samsung")).status, 404);
});

// ── model codes (section 3) ──────────────────────────────────────────────────────────────────────

test("a regular user attaches at most 5 new codes a day to existing phones, the rest is skipped", async () => {
  const u = await api.createUser();
  const p = await add(u, { brandName: "Coded", modelName: "C1", buildModels: ["C-0a", "C-0b", "C-0c", "C-0d", "C-0e", "C-0f"] });
  assert.equal((await codesOf(p.body.id)).length, 6); // a new phone: codes without a limit
  assert.ok((await codesOf(p.body.id)).every((r) => r.addedBy === u.id));

  const send = (buildModels: string[]) => add(u, { brandName: "Coded", modelName: "C1", buildModels });
  assert.deepEqual([(await send(["C-1", "C-2", "C-3"])).status, (await codesOf(p.body.id)).length], [200, 9]);
  // codes already taken don't use the limit
  for (let i = 0; i < 5; i++) await send(["C-1", "C-2", "C-3"]);
  const over = await send(["C-1", "C-4", "C-5", "C-6", "C-7"]);
  assert.equal(over.status, 200);
  assert.equal(over.body.existing, true);
  assert.ok(over.body.buildModels.includes("C-5") && !over.body.buildModels.includes("C-6"));
  assert.equal((await codesOf(p.body.id)).length, 11);

  const staff = await add(mod, { brandName: "Coded", modelName: "C1", buildModels: ["S-1", "S-2", "S-3", "S-4", "S-5", "S-6", "S-7"] });
  assert.equal(staff.status, 200);
  assert.equal((await codesOf(p.body.id)).length, 18);
});

test("replacing the codes keeps who added the remaining ones and when", async () => {
  const u = await api.createUser();
  const p = await add(u, { brandName: "Coded", modelName: "C2", buildModels: ["K-1", "K-2"] });
  const old = new Date("2026-01-02T03:04:05Z");
  await db.update(schema.smartphoneBuildModel).set({ createdAt: old }).where(eq(schema.smartphoneBuildModel.smartphoneId, p.body.id));
  const patch = (buildModels: unknown) => api.request("PATCH", `/api/smartphones/${p.body.id}`, { token: mod.token, body: { buildModels } });

  assert.equal((await patch(["k-1", "K-3"])).status, 200);
  const byKey = new Map((await codesOf(p.body.id)).map((r) => [r.buildModelKey, r]));
  assert.deepEqual([...byKey.keys()].sort(), ["k-1", "k-3"]);
  assert.deepEqual([byKey.get("k-1")!.addedBy, byKey.get("k-1")!.createdAt, byKey.get("k-1")!.buildModel], [u.id, old, "k-1"]);
  assert.equal(byKey.get("k-3")!.addedBy, mod.id);

  await add(mod, { brandName: "Coded", modelName: "C3", buildModels: ["TAKEN"] });
  const conflict = await api.request("PATCH", `/api/smartphones/${p.body.id}`, { token: mod.token, body: { modelName: "Renamed", buildModels: ["taken"] } });
  assert.deepEqual([conflict.status, conflict.body.code], [409, "BUILD_MODEL_TAKEN"]);
  assert.equal((await row(p.body.id)).modelName, "C2");
  assert.equal((await patch([])).status, 200);
  assert.equal((await codesOf(p.body.id)).length, 0);
});

test("moderators list recent codes and remove them, also ones with a slash, comma or percent", async () => {
  const u = await api.createUser({ name: "Code Author" });
  const p = await add(u, { brandName: "Coded", modelName: "C4", buildModels: ["ZZ/1,A 100%"] });
  await db.update(schema.smartphoneBuildModel).set({ createdAt: new Date(Date.now() + 5000) })
    .where(eq(schema.smartphoneBuildModel.smartphoneId, p.body.id));
  const path = "/api/admin/build-models";
  assert.equal((await api.request("GET", path)).status, 401);
  assert.equal((await api.request("GET", path, { token: u.token })).status, 403);

  const list = await api.request("GET", `${path}?limit=1`, { token: mod.token });
  assert.equal(list.status, 200);
  assert.equal(list.body.data.length, 1);
  assert.ok(list.body.total > 1);
  const item = list.body.data[0];
  assert.deepEqual([item.buildModel, item.addedBy, item.phone.id, item.phone.brandName],
    ["ZZ/1,A 100%", { id: u.id, name: "Code Author" }, p.body.id, "Coded"]);
  assert.notEqual((await api.request("GET", `${path}?limit=1&page=2`, { token: mod.token })).body.data[0].key, item.key);

  const url = `${path}/${encodeURIComponent(item.key)}`;
  assert.equal((await api.request("DELETE", url, { token: u.token })).status, 403);
  assert.equal((await api.request("DELETE", url, { token: mod.token })).status, 200);
  assert.deepEqual((await get(p.body.id)).body.buildModels, []);
  const gone = await api.request("DELETE", url, { token: mod.token });
  assert.deepEqual([gone.status, gone.body.code], [404, "BUILD_MODEL_NOT_FOUND"]);
});

// ── a brand without phones disappears ────────────────────────────────────────────────────────────

test("a brand without a logo goes away with its last phone: deleted, merged or moved", async () => {
  const target = await api.createPhone(mod.id, { brandName: "Samsung" });

  const deleted = await api.createPhone(mod.id, { brandName: "Gone 1" });
  const deleted2 = await api.createPhone(mod.id, { brandName: "Gone 1" });
  await api.request("DELETE", `/api/smartphones/${deleted.id}`, { token: admin.token });
  assert.equal(await brandExists(deleted.brandId), true, "still has a phone");
  await api.request("DELETE", `/api/smartphones/${deleted2.id}`, { token: admin.token });
  assert.equal(await brandExists(deleted.brandId), false);

  const merged = await api.createPhone(mod.id, { brandName: "Gone 2" });
  assert.equal((await merge(target.id, merged.id)).status, 200);
  assert.equal(await brandExists(merged.brandId), false);

  const moved = await api.createPhone(mod.id, { brandName: "Gone 3" });
  assert.equal((await api.request("PATCH", `/api/smartphones/${moved.id}`, { token: mod.token, body: { brandId: target.brandId } })).status, 200);
  assert.equal(await brandExists(moved.brandId), false);
  assert.equal(await brandExists(target.brandId), true);
});

test("a brand with a logo stays", async () => {
  const p = await api.createPhone(mod.id, { brandName: "Kept" });
  await setLogo(p.brandId);
  await api.request("DELETE", `/api/smartphones/${p.id}`, { token: admin.token });
  assert.equal(await brandExists(p.brandId), true);
});

// ── merging (sections 4 and 8) ───────────────────────────────────────────────────────────────────

test("merge moves views not counted yet, codes, favourites and the picture with its source", async () => {
  const u = await api.createUser();
  const target = await api.createPhone(mod.id, { modelName: "Merge T" });
  const source = await api.createPhone(mod.id, { modelName: "Merge S", brandName: "Google" });
  await db.update(schema.smartphone).set({ viewCount: 5 }).where(eq(schema.smartphone.id, target.id));
  await db.update(schema.smartphone).set({ viewCount: 7, imageUrl: "https://example.com/s.jpg", imageSourceUrl: "https://example.com", imageAuthor: "Ann", imageLicence: "CC BY" })
    .where(eq(schema.smartphone.id, source.id));
  await api.createCamera(source.id, u.id);
  await api.request("POST", `/api/favorites/${source.id}`, { token: u.token });
  assert.equal((await api.request("POST", `/api/smartphones/${source.id}/view`, { ip: "203.0.113.50" })).body.counted, true);
  assert.equal((await row(source.id)).viewCount, 7, "not written yet");

  const r = await merge(target.id, source.id);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.moved, { cameras: 1, reviews: 0, favorites: 1, buildModels: 0 });
  assert.equal(r.body.smartphone.viewCount, 12);
  await flushViews();
  assert.equal((await row(target.id)).viewCount, 13);
  const s = r.body.smartphone;
  assert.deepEqual([s.imageUrl, s.imageSourceUrl, s.imageAuthor, s.imageLicence], ["https://example.com/s.jpg", "https://example.com", "Ann", "CC BY"]);
  assert.deepEqual(s.buildModels, ["Merge S"]);
  assert.equal((await codesOf(target.id))[0]!.addedBy, mod.id);
  assert.deepEqual((await api.request("GET", "/api/favorites", { token: u.token })).body.map((f: { smartphoneId: string }) => f.smartphoneId), [target.id]);
});

test("merge keeps the target's own picture and its source", async () => {
  const target = await api.createPhone(mod.id), source = await api.createPhone(mod.id);
  await db.update(schema.smartphone).set({ imageUrl: "https://example.com/t.jpg" }).where(eq(schema.smartphone.id, target.id));
  await db.update(schema.smartphone).set({ imageUrl: "https://example.com/s.jpg", imageAuthor: "Someone else" }).where(eq(schema.smartphone.id, source.id));
  const s = (await merge(target.id, source.id)).body.smartphone;
  assert.deepEqual([s.imageUrl, s.imageAuthor], ["https://example.com/t.jpg", null]);
});

test("old ids lead to the merged phone everywhere, also through a chain A -> B -> C", async () => {
  const u = await api.createUser();
  const [a, b, c] = [await api.createPhone(mod.id), await api.createPhone(mod.id), await api.createPhone(mod.id)];
  const other = await api.createPhone(mod.id);
  const cam = await api.createCamera(a.id, u.id);
  await db.insert(schema.photo).values({ id: "ph-1", uploaderId: u.id, cameraId: cam, storageUrl: "storage://photos/x/1.jpg", widthPx: 4, heightPx: 3, status: "verified" });
  assert.equal((await merge(b.id, a.id)).status, 200);
  assert.equal((await get(a.id)).body.id, b.id);
  assert.equal((await merge(c.id, b.id)).status, 200);

  for (const old of [a.id, b.id]) {
    const r = await get(old);
    assert.deepEqual([r.status, r.body.id], [200, c.id]);
    assert.equal((await api.request("GET", `/api/smartphones/${old}/photos`)).body.total, 1);
  }
  const ids = async (list: string[]) => (await api.request("GET", `/api/smartphones/compare?ids=${list.join(",")}`)).body.map((p: { id: string }) => p.id);
  assert.deepEqual(await ids([other.id, a.id]), [other.id, c.id]);
  assert.deepEqual(await ids([a.id, other.id, b.id, c.id]), [c.id, other.id]);

  // a view counts on the new phone, and for the counter the old and new ids are the same phone
  const view = (id: string) => api.request("POST", `/api/smartphones/${id}/view`, { ip: "203.0.113.60" });
  assert.equal((await view(a.id)).body.counted, true);
  assert.equal((await view(c.id)).body.counted, false);
  await flushViews();
  assert.equal((await row(c.id)).viewCount, 1);

  const fav = (method: string, path: string, body?: unknown) => api.request(method, `/api/favorites${path}`, { token: u.token, body });
  assert.equal((await fav("POST", `/${a.id}`)).status, 201);
  const bulk = await fav("POST", "/bulk", { smartphoneIds: [a.id, b.id, other.id, "ghost"] });
  assert.deepEqual(bulk.body, { added: 1, alreadyFavorite: 2, missing: ["ghost"] });
  const favIds = async () => (await fav("GET", "")).body.map((f: { smartphoneId: string }) => f.smartphoneId).sort();
  assert.deepEqual(await favIds(), [c.id, other.id].sort());
  await fav("DELETE", `/${b.id}`);
  assert.deepEqual(await favIds(), [other.id]);
});

test("old ids of a deleted target get 404", async () => {
  const [a, b] = [await api.createPhone(mod.id), await api.createPhone(mod.id)];
  await merge(b.id, a.id);
  assert.equal((await api.request("DELETE", `/api/smartphones/${b.id}`, { token: admin.token })).status, 200);
  assert.equal((await get(a.id)).status, 404);
  assert.equal((await api.request("POST", `/api/smartphones/${a.id}/view`)).status, 404);
});

test("merge points old notifications at the target and leaves the others alone", async () => {
  const u = await api.createUser();
  const [target, source, other] = [await api.createPhone(mod.id), await api.createPhone(mod.id), await api.createPhone(mod.id)];
  const put = async (type: string, payload: unknown) => {
    const id = randomUUID();
    await db.insert(schema.notification).values({ id, userId: u.id, type, payload: JSON.stringify(payload) });
    return async () => JSON.parse((await db.select().from(schema.notification).where(eq(schema.notification.id, id)))[0]!.payload);
  };
  const cam = await put("camera_reviewed", { cameraId: "c1", smartphoneId: source.id, status: "approved" });
  const photo = await put("photo_reviewed", { smartphoneId: source.id, status: "verified", count: 3 });
  const foreign = await put("camera_reviewed", { cameraId: "c2", smartphoneId: other.id, status: "rejected" });
  const role = await put("role_changed", { previousRole: "user", newRole: "reviewer" });
  await merge(target.id, source.id);
  assert.deepEqual(await cam(), { cameraId: "c1", smartphoneId: target.id, status: "approved" });
  assert.deepEqual(await photo(), { smartphoneId: target.id, status: "verified", count: 3 });
  assert.equal((await foreign()).smartphoneId, other.id);
  assert.deepEqual(await role(), { previousRole: "user", newRole: "reviewer" });
});

test("merge moves reports; one person's open reports on both phones become one", async () => {
  const [u1, u2] = [await api.createUser(), await api.createUser()];
  const [target, source] = [await api.createPhone(mod.id), await api.createPhone(mod.id)];
  const put = (reporterId: string, targetId: string, status: "open" | "resolved" = "open", targetType: "phone" | "review" = "phone") =>
    db.insert(schema.report).values({ id: randomUUID(), reporterId, targetType, targetId, reason: "wrong_data", status });
  await put(u1.id, target.id); await put(u1.id, source.id); await put(u1.id, source.id, "resolved"); await put(u2.id, source.id);
  await put(u2.id, source.id, "open", "review"); // the same id, but not a phone
  assert.equal((await merge(target.id, source.id)).status, 200);
  const on = (id: string) => db.select().from(schema.report).where(and(eq(schema.report.targetId, id), eq(schema.report.targetType, "phone")));
  assert.equal((await on(source.id)).length, 0);
  assert.deepEqual((await on(target.id)).map((r) => `${r.reporterId === u1.id ? "u1" : "u2"} ${r.status}`).sort(), ["u1 open", "u1 resolved", "u2 open"]);
  assert.equal((await db.select().from(schema.report).where(eq(schema.report.targetId, source.id))).length, 1);
});

test("merge keeps one person's open reports about different lenses", async () => {
  const u = await api.createUser();
  const [target, source] = [await api.createPhone(mod.id), await api.createPhone(mod.id)];
  const [onTarget, onSource] = [await api.createCamera(target.id, mod.id), await api.createCamera(source.id, mod.id, { type: "tele", focalLengthMm: 18 })];
  for (const [targetId, cameraId] of [[target.id, onTarget], [target.id, null], [source.id, onSource], [source.id, null]] as const) {
    await db.insert(schema.report).values({ id: randomUUID(), reporterId: u.id, targetType: "phone", targetId, cameraId, reason: "wrong_data" });
  }
  assert.equal((await merge(target.id, source.id)).status, 200);
  const left = await db.select().from(schema.report).where(eq(schema.report.reporterId, u.id));
  assert.ok(left.every((r) => r.targetId === target.id));
  assert.deepEqual(left.map((r) => r.cameraId).sort(), [null, onTarget, onSource].sort());
});

test("merge: roles, unknown phones, and two opposite merges at once", async () => {
  const u = await api.createUser();
  const [a, b] = [await api.createPhone(mod.id), await api.createPhone(mod.id)];
  assert.equal((await api.request("POST", `/api/smartphones/${a.id}/merge`, { token: u.token, body: { sourceId: b.id } })).status, 403);
  assert.equal((await merge(a.id, a.id)).body.code, "MERGE_SAME_PHONE");
  assert.equal((await merge("nope", b.id)).body.code, "SMARTPHONE_NOT_FOUND");
  assert.equal((await merge(a.id, "nope")).body.field, "sourceId");
  const rs = await Promise.all([merge(a.id, b.id), merge(b.id, a.id)]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 404]);
  const left = rs[0]!.status === 200 ? a : b;
  assert.equal((await get(a.id)).body.id, left.id);
  assert.equal((await get(b.id)).body.id, left.id);
});

// ── views, limits, videos ────────────────────────────────────────────────────────────────────────

test("a view is counted once per address and written later, so the ETag stays the same", async () => {
  const p = await api.createPhone(mod.id);
  const etag = (await get(p.id)).headers.get("etag")!;
  const view = (ip: string, forwarded: string) =>
    api.request("POST", `/api/smartphones/${p.id}/view`, { ip, headers: { "X-Forwarded-For": forwarded } });
  assert.deepEqual((await view("203.0.113.70", "1.1.1.1")).body, { counted: true });
  assert.deepEqual((await view("203.0.113.70", "2.2.2.2")).body, { counted: false });
  assert.deepEqual((await view("203.0.113.71", "1.1.1.1")).body, { counted: true });
  const cached = await api.request("GET", `/api/smartphones/${p.id}`, { headers: { "If-None-Match": etag } });
  assert.equal(cached.status, 304);
  await flushViews();
  assert.equal((await get(p.id)).body.viewCount, 2);
  assert.equal((await api.request("POST", "/api/smartphones/nope/view")).status, 404);
});

test("searches with camera filters have their own limit per address, whichever path is used", async () => {
  const ip = "203.0.113.80";
  const search = (body: unknown) => api.request("POST", "/api/smartphones/search", { ip, body });
  for (let i = 0; i < 30; i++) {
    assert.equal((await search({ cameras: [{ type: "tele" }] })).status, 200);
    assert.equal((await api.request("GET", "/api/smartphones?camera_type=wide", { ip })).status, 200);
  }
  const over = await search({ cameras: [{ type: "tele" }] });
  assert.deepEqual([over.status, over.body.code], [429, "RATE_LIMITED"]);
  assert.ok(Number(over.headers.get("Retry-After")) > 0);
  const overGet = await api.request("GET", "/api/smartphones?camera_type=wide", { ip });
  assert.equal(overGet.status, 429);
  assert.doesNotMatch(overGet.headers.get("Cache-Control") ?? "", /public/);
  assert.equal((await search({ q: "galaxy", page: 2 })).status, 200);
  assert.equal((await api.request("GET", "/api/smartphones", { ip })).status, 200);
});

test("favourites changes are limited to 300 a minute", async () => {
  const u = await api.createUser();
  const p = await api.createPhone(mod.id);
  for (let i = 0; i < 300; i++) {
    assert.ok((await api.request(i % 2 ? "DELETE" : "POST", `/api/favorites/${p.id}`, { token: u.token })).status < 300);
  }
  assert.equal((await api.request("POST", `/api/favorites/${p.id}`, { token: u.token })).status, 429);
  assert.equal((await api.request("GET", "/api/favorites", { token: u.token })).status, 200);
});

test("the video gallery is gone", async () => {
  const p = await api.createPhone(mod.id);
  assert.equal((await api.request("GET", `/api/smartphones/${p.id}/videos`)).status, 404);
});

// ── picture source (section 6) ───────────────────────────────────────────────────────────────────

const SOURCE = { imageSourceUrl: "https://example.com/press", imageAuthor: "Ann", imageLicence: "CC BY 4.0" };
const sourceOf = (b: Record<string, unknown>) => [b["imageSourceUrl"], b["imageAuthor"], b["imageLicence"]];

test("picture source: saved with the picture, cleared with it, checked", async () => {
  const p = await add(mod, { brandName: "Pictured", modelName: "P1", imageUrl: "https://example.com/1.jpg", ...SOURCE });
  assert.deepEqual([p.status, ...sourceOf(p.body)], [201, ...Object.values(SOURCE)]);
  const patch = (body: unknown) => api.request("PATCH", `/api/smartphones/${p.body.id}`, { token: mod.token, body });
  const now = async () => sourceOf((await get(p.body.id)).body);
  assert.deepEqual(await now(), Object.values(SOURCE));

  assert.equal((await patch({ modelName: "P1b", imageUrl: "https://example.com/1.jpg" })).status, 200);
  assert.deepEqual(await now(), Object.values(SOURCE), "same picture");
  assert.equal((await patch({ imageAuthor: "Bob" })).status, 200);
  assert.deepEqual(await now(), [SOURCE.imageSourceUrl, "Bob", SOURCE.imageLicence]);
  assert.equal((await patch({ imageUrl: "https://example.com/2.jpg" })).status, 200);
  assert.deepEqual(await now(), [null, null, null], "changed picture");
  assert.equal((await patch({ imageUrl: "https://example.com/3.jpg", ...SOURCE })).status, 200);
  assert.deepEqual(await now(), Object.values(SOURCE));
  assert.equal((await patch({ imageUrl: null })).status, 200);
  assert.deepEqual(await now(), [null, null, null], "removed picture");

  for (const bad of [{ imageSourceUrl: "javascript:alert(1)" }, { imageSourceUrl: "example.com" }, { imageSourceUrl: `https://e.com/${"x".repeat(512)}` },
    { imageAuthor: "x".repeat(257) }, { imageLicence: "x".repeat(129) }, { imageLicence: 5 }]) {
    const r = await patch(bad);
    assert.deepEqual([r.status, r.body.code, r.body.field], [400, "INVALID_FIELD", Object.keys(bad)[0]]);
  }
});

test("a picture address has at most 512 characters", async () => {
  const url = (length: number) => "https://example.com/".padEnd(length, "x");
  const refused = [400, "INVALID_FIELD", "imageUrl"];
  const long = await add(mod, { brandName: "Never pictured", modelName: "L1", imageUrl: url(513), ...SOURCE });
  assert.deepEqual([long.status, long.body.code, long.body.field], refused);
  assert.ok(!(await brandNames()).includes("Never pictured"));

  const p = await add(mod, { brandName: "Pictured", modelName: "L2", imageUrl: url(512), ...SOURCE });
  assert.deepEqual([p.status, (await row(p.body.id)).imageUrl], [201, url(512)]);
  const patch = (body: unknown) => api.request("PATCH", `/api/smartphones/${p.body.id}`, { token: mod.token, body });
  const r = await patch({ modelName: "Changed", imageUrl: url(513), ...SOURCE });
  assert.deepEqual([r.status, r.body.code, r.body.field], refused);
  assert.deepEqual([(await row(p.body.id)).modelName, (await row(p.body.id)).imageUrl], ["L2", url(512)], "nothing saved");

  // an address saved before the limit doesn't block other changes
  await db.update(schema.smartphone).set({ imageUrl: url(600) }).where(eq(schema.smartphone.id, p.body.id));
  assert.equal((await patch({ modelName: "L3", imageUrl: url(600) })).status, 200);

  const u = await api.createUser();
  const byUser = await add(u, { brandName: "Samsung", modelName: "Long by user", imageUrl: url(513) });
  assert.deepEqual([byUser.status, byUser.body.imageUrl], [201, null], "a regular user's picture is ignored");
});

test("picture source of a regular user is ignored together with the picture", async () => {
  const u = await api.createUser();
  const p = await add(u, { brandName: "Samsung", modelName: "By user", imageUrl: "https://example.com/1.jpg", ...SOURCE });
  assert.deepEqual([p.status, p.body.imageUrl, ...sourceOf(p.body)], [201, null, null, null, null]);
});

test("REQUIRE_IMAGE_SOURCE=true: a new picture needs all three fields", async () => {
  const p = await add(mod, { brandName: "Pictured", modelName: "P2", imageUrl: "https://example.com/1.jpg" });
  assert.equal(p.status, 201, "not required by default");
  process.env["REQUIRE_IMAGE_SOURCE"] = "true";
  try {
    const patch = (body: unknown) => api.request("PATCH", `/api/smartphones/${p.body.id}`, { token: mod.token, body });
    const r = await patch({ modelName: "Changed", imageUrl: "https://example.com/2.jpg", imageSourceUrl: "https://example.com", imageAuthor: "Ann" });
    assert.deepEqual([r.status, r.body.code, r.body.field], [400, "MISSING_FIELDS", "imageLicence"]);
    assert.equal((await row(p.body.id)).modelName, "P2");
    assert.equal((await add(mod, { brandName: "Never", modelName: "P3", imageUrl: "https://example.com/1.jpg" })).body.field, "imageSourceUrl");
    assert.ok(!(await brandNames()).includes("Never"));
    assert.equal((await patch({ imageUrl: "https://example.com/1.jpg", modelName: "P2b" })).status, 200, "same picture");
    assert.equal((await patch({ imageUrl: "https://example.com/2.jpg", ...SOURCE })).status, 200);
    assert.equal((await patch({ imageUrl: null })).status, 200);
    assert.equal((await add(mod, { brandName: "Pictured", modelName: "P4" })).status, 201);
  } finally {
    delete process.env["REQUIRE_IMAGE_SOURCE"];
  }
});

test("PATCH: only moderators, bad input saves nothing, the catalogue shows the change at once", async () => {
  const u = await api.createUser();
  const p = await api.createPhone(u.id, { modelName: "Before", verified: false });
  const patch = (body: unknown, token = mod.token) => api.request("PATCH", `/api/smartphones/${p.id}`, { token, body });
  assert.equal((await patch({ modelName: "Hacked" }, u.token)).status, 403);
  assert.equal((await patch("{bad")).body.code, "INVALID_BODY");
  assert.equal((await patch({ modelName: 5 })).body.code, "INVALID_FIELD");
  assert.equal((await patch({ brandId: "nope" })).body.code, "BRAND_NOT_FOUND");
  assert.equal((await api.request("PATCH", "/api/smartphones/nope", { token: mod.token, body: {} })).status, 404);
  assert.deepEqual([(await row(p.id)).modelName, (await row(p.id)).verifiedBy], ["Before", null]);
  const names = async () => (await api.request("GET", "/api/smartphones/names")).body.names as string[];
  assert.ok((await names()).includes("Before"));
  assert.equal((await patch({ modelName: "After" })).status, 200);
  assert.ok((await names()).includes("After") && !(await names()).includes("Before"));
  assert.equal((await get(p.id)).body.verified, true);
});

// ── picture files ────────────────────────────────────────────────────────────────────────────────

const { picture } = api;
const withPicture = async (imageUrl: string) => {
  const p = await api.createPhone(mod.id);
  await db.update(schema.smartphone).set({ imageUrl }).where(eq(schema.smartphone.id, p.id));
  return p.id;
};
const setPicture = async (id: string, imageUrl: string | null) =>
  assert.equal((await api.request("PATCH", `/api/smartphones/${id}`, { token: mod.token, body: { imageUrl } })).status, 200);
const deletePhone = async (id: string) =>
  assert.equal((await api.request("DELETE", `/api/smartphones/${id}`, { token: admin.token })).status, 200);

test("a phone's picture stops being public once it is removed, replaced or deleted with the phone", async () => {
  const [a, b, c] = [await picture(), await picture(), await picture()];
  const id = await withPicture(a.url);
  assert.deepEqual(await a.seen(), [200, 200]);
  await setPicture(id, b.url);
  assert.deepEqual([await a.seen(), await a.inTrash(), await b.seen()], [[404, 404], true, [200, 200]]);
  await setPicture(id, null);
  assert.deepEqual([await b.seen(), await b.inTrash()], [[404, 404], true]);
  await setPicture(id, c.url);
  await deletePhone(id);
  assert.deepEqual([await c.seen(), await c.inTrash()], [[404, 404], true]);

  // a phone may also hold the public address of the file
  const d = await picture();
  await setPicture(await withPicture(d.publicUrl), null);
  assert.deepEqual(await d.seen(), [404, 404]);
});

test("a phone's picture file stays when it is still the same picture or something else uses it", async () => {
  const a = await picture();
  const id = await withPicture(a.url);
  for (const same of [a.url, a.publicUrl]) await setPicture(id, same);
  assert.equal((await api.request("PATCH", `/api/smartphones/${id}`, { token: mod.token, body: { modelName: "Renamed" } })).status, 200);
  assert.deepEqual(await a.seen(), [200, 200]);
  const viaPublic = await withPicture(a.publicUrl);
  await setPicture(viaPublic, a.url); // the same file under its other address
  assert.deepEqual(await a.seen(), [200, 200]);

  await deletePhone(id); // viaPublic still has it
  assert.deepEqual(await a.seen(), [200, 200]);
  const { brandId } = await api.createPhone(mod.id, { brandName: "Logo Owner" });
  await db.update(schema.brand).set({ logoUrl: a.url }).where(eq(schema.brand.id, brandId));
  await setPicture(viaPublic, null); // now only the brand's logo
  assert.deepEqual(await a.seen(), [200, 200]);

  // files that aren't catalogue pictures belong to someone else
  const photo = await picture("photos");
  await setPicture(await withPicture(photo.url), null);
  assert.ok(await photo.inStorage());
});

test("merge deletes the duplicate's picture only when no other phone uses it", async () => {
  const [kept, shared, own] = [await picture(), await picture(), await picture()];
  const target = await withPicture(kept.url);
  const third = await withPicture(shared.url);
  assert.equal((await merge(target, await withPicture(shared.url))).status, 200);
  assert.equal((await merge(target, await withPicture(own.url))).status, 200);
  assert.deepEqual([await kept.seen(), await shared.seen(), await own.seen()], [[200, 200], [200, 200], [404, 404]]);
  assert.equal((await row(third)).imageUrl, shared.url);
});
