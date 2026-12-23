import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());

const user = await api.createUser();
const mod = await api.createUser({ role: "moderator" });
const admin = await api.createUser({ role: "admin" });

const brands = async () => (await api.request("GET", "/api/brands")).body as { id: string; name: string; phoneCount: number; verifiedPhoneCount: number }[];
const addBrand = (name: unknown, logoUrl?: unknown) => api.request("POST", "/api/brands", { token: mod.token, body: { name, logoUrl } });

test("list and single brand: only public fields, with phone counts", async () => {
  const p = await api.createPhone(mod.id, { brandName: "Counted", verified: true });
  await api.createPhone(mod.id, { brandName: "Counted", verified: false });
  await addBrand("Empty One");

  const list = await brands();
  const counted = list.find((b) => b.name === "Counted")!;
  assert.deepEqual(counted, { id: p.brandId, name: "Counted", logoUrl: null, phoneCount: 2, verifiedPhoneCount: 1 });
  assert.deepEqual((await api.request("GET", `/api/brands/${p.brandId}`)).body, counted);
  const empty = list.find((b) => b.name === "Empty One")!;
  assert.deepEqual([empty.phoneCount, empty.verifiedPhoneCount], [0, 0]);
  for (const b of list) assert.deepEqual(Object.keys(b).sort(), ["id", "logoUrl", "name", "phoneCount", "verifiedPhoneCount"]);
});

test("phone counts follow changes made through the API", async () => {
  const { brandId } = await api.createPhone(mod.id, { brandName: "Follow" });
  assert.equal((await brands()).find((b) => b.id === brandId)!.phoneCount, 1);
  const r = await api.request("POST", "/api/smartphones", { token: user.token, body: { brandId, modelName: "Second" } });
  assert.equal(r.status, 201);
  const b = (await brands()).find((x) => x.id === brandId)!;
  assert.deepEqual([b.phoneCount, b.verifiedPhoneCount], [2, 1]);
  await api.request("PATCH", `/api/smartphones/${r.body.id}`, { token: mod.token, body: {} });
  assert.equal((await brands()).find((x) => x.id === brandId)!.verifiedPhoneCount, 2);
});

test("only moderators change brands, only administrators delete them", async () => {
  const { brandId } = await api.createPhone(mod.id, { brandName: "Guarded" });
  assert.equal((await api.request("POST", "/api/brands", { body: { name: "X" } })).status, 401);
  assert.equal((await api.request("POST", "/api/brands", { token: user.token, body: { name: "X" } })).status, 403);
  assert.equal((await api.request("PATCH", `/api/brands/${brandId}`, { token: user.token, body: { name: "X" } })).status, 403);
  assert.equal((await api.request("DELETE", `/api/brands/${brandId}`, { token: mod.token })).status, 403);
});

test("POST: a taken name gets 409 in any case, spacing or with invisible characters; the name is saved cleaned", async () => {
  const created = await addBrand("  Łódź\u200b   Phones ", "https://example.com/logo.png");
  assert.equal(created.status, 201);
  assert.deepEqual(created.body, { id: created.body.id, name: "Łódź Phones", logoUrl: "https://example.com/logo.png", phoneCount: 0, verifiedPhoneCount: 0 });
  const row = (await api.db.select().from(api.schema.brand).where(eq(api.schema.brand.id, created.body.id)))[0]!;
  assert.equal(row.addedBy, mod.id);
  assert.ok(row.createdAt instanceof Date);

  const before = await brands();
  for (const name of ["Łódź Phones", "łódź phones", "ŁÓDŹ PHONES", "Łó\u200bdź Phones", "Łódź\u00a0Phones", "Łódź Ｐhones"]) {
    const r = await addBrand(name);
    assert.equal(r.status, 409, name);
    assert.equal(r.body.code, "BRAND_EXISTS");
  }
  assert.deepEqual(await brands(), before);
});

test("POST: bad input", async () => {
  const cases: [unknown, string][] = [
    [{}, "NAME_REQUIRED"], [{ name: " \u200b " }, "NAME_REQUIRED"], [{ name: 5 }, "INVALID_FIELD"],
    [{ name: "x".repeat(129) }, "INVALID_FIELD"], [{ name: "Ok", logoUrl: 5 }, "INVALID_FIELD"], ["{not json", "INVALID_BODY"],
  ];
  for (const [body, code] of cases) {
    const r = await api.request("POST", "/api/brands", { token: mod.token, body });
    assert.deepEqual([r.status, r.body.code], [400, code], JSON.stringify(body));
  }
});

test("PATCH: 409 for another brand's name, but a brand may change its own spelling", async () => {
  const a = (await addBrand("Alpha")).body, b = (await addBrand("Beta")).body;
  const patch = (id: string, body: unknown) => api.request("PATCH", `/api/brands/${id}`, { token: mod.token, body });

  const taken = await patch(b.id, { name: "ALPHA\u200b" });
  assert.deepEqual([taken.status, taken.body.code], [409, "BRAND_EXISTS"]);
  assert.equal((await api.request("GET", `/api/brands/${b.id}`)).body.name, "Beta");

  assert.equal((await patch(a.id, { name: "ALPHA" })).status, 200);
  assert.equal((await api.request("GET", `/api/brands/${a.id}`)).body.name, "ALPHA");
  // the key changes with the name: the old name is free, the new one taken
  assert.equal((await patch(a.id, { name: "Gamma" })).status, 200);
  assert.equal((await addBrand("alpha")).status, 201);
  assert.equal((await addBrand("gamma")).status, 409);

  assert.equal((await patch(b.id, { logoUrl: "https://example.com/b.png" })).status, 200);
  assert.equal((await patch(b.id, { logoUrl: null })).status, 200);
  assert.equal((await api.request("GET", `/api/brands/${b.id}`)).body.logoUrl, null);
  assert.equal((await patch(b.id, {})).body.code, "NOTHING_TO_UPDATE");
  assert.deepEqual([(await patch(b.id, "{oops")).status, (await patch(b.id, "{oops")).body.code], [400, "INVALID_BODY"]);
  assert.equal((await patch("nope", { name: "Whatever" })).status, 404);
});

test("DELETE: 409 while the brand has phones, then it works", async () => {
  const p = await api.createPhone(mod.id, { brandName: "In Use" });
  const del = () => api.request("DELETE", `/api/brands/${p.brandId}`, { token: admin.token });
  const r = await del();
  assert.deepEqual([r.status, r.body.code], [409, "BRAND_IN_USE"]);
  assert.equal((await api.request("GET", `/api/brands/${p.brandId}`)).status, 200);
  await api.request("PATCH", `/api/brands/${p.brandId}`, { token: mod.token, body: { logoUrl: "https://example.com/l.png" } });
  await api.request("DELETE", `/api/smartphones/${p.id}`, { token: admin.token });
  assert.equal((await del()).status, 200);
  assert.equal((await api.request("GET", `/api/brands/${p.brandId}`)).status, 404);
});

const setLogo = async (id: string, logoUrl: string | null) =>
  assert.equal((await api.request("PATCH", `/api/brands/${id}`, { token: mod.token, body: { logoUrl } })).status, 200);
const deleteBrand = (id: string) => api.request("DELETE", `/api/brands/${id}`, { token: admin.token });

test("a logo stops being public once it is replaced, removed or deleted with the brand", async () => {
  const [a, b, c, d] = [await api.picture(), await api.picture(), await api.picture(), await api.picture()];
  const { id } = (await addBrand("Logo Files", a.url)).body;
  assert.deepEqual(await a.seen(), [200, 200]);
  await setLogo(id, b.url);
  assert.deepEqual([await a.seen(), await a.inTrash(), await b.seen()], [[404, 404], true, [200, 200]]);
  await setLogo(id, null);
  assert.deepEqual([await b.seen(), await b.inTrash()], [[404, 404], true]);
  await setLogo(id, c.publicUrl); // a brand may also hold the public address of the file
  await setLogo(id, d.url);
  assert.deepEqual(await c.seen(), [404, 404]);
  assert.equal((await deleteBrand(id)).status, 200);
  assert.deepEqual([await d.seen(), await d.inTrash()], [[404, 404], true]);
});

test("a logo file stays when it is still the same logo, the change is refused or something else uses it", async () => {
  const a = await api.picture(), other = await api.picture();
  const { id } = (await addBrand("Logo Kept", a.url)).body;
  const patch = (body: object) => api.request("PATCH", `/api/brands/${id}`, { token: mod.token, body });
  for (const logoUrl of [a.url, a.publicUrl, a.url]) await setLogo(id, logoUrl);
  assert.equal((await patch({ name: "Logo Kept 2" })).status, 200);
  await addBrand("Logo Taken Name");
  assert.equal((await patch({ name: "Logo Taken Name", logoUrl: other.url })).status, 409);
  const phone = await api.createPhone(mod.id, { brandName: "Logo Kept 2" });
  assert.equal(phone.brandId, id);
  assert.equal((await deleteBrand(id)).status, 409);
  assert.deepEqual(await a.seen(), [200, 200]);

  // the phone's picture and another brand's logo are the same file
  const second = (await addBrand("Logo Shared", a.publicUrl)).body.id;
  await api.db.update(api.schema.smartphone).set({ imageUrl: a.url }).where(eq(api.schema.smartphone.id, phone.id));
  await setLogo(id, null);
  assert.deepEqual(await a.seen(), [200, 200]);
  assert.equal((await api.request("PATCH", `/api/smartphones/${phone.id}`, { token: mod.token, body: { imageUrl: null } })).status, 200);
  assert.deepEqual(await a.seen(), [200, 200]);
  assert.equal((await deleteBrand(second)).status, 200); // the last one using it
  assert.deepEqual(await a.seen(), [404, 404]);

  // files that aren't catalogue pictures belong to someone else
  const photo = await api.picture("photos");
  await setLogo(id, photo.url);
  await setLogo(id, null);
  assert.ok(await photo.inStorage());
});

test("brand edits count towards the per-minute limit", async () => {
  const m = await api.createUser({ role: "moderator" });
  let status = 0;
  for (let i = 0; i < 601; i++) status = (await api.request("PATCH", "/api/brands/nope", { token: m.token, body: {} })).status;
  assert.equal(status, 429);
});
