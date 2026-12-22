import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());
const { catalogueChanged } = await import("../src/services/catalogueCache.js");
beforeEach(() => catalogueChanged()); // telefony z createPhone trafiają do bazy z pominięciem API

const user = await api.createUser();
const mod = await api.createUser({ role: "moderator" });
const admin = await api.createUser({ role: "admin" });

const brands = async () => (await api.request("GET", "/api/brands")).body as { id: string; name: string; phoneCount: number; verifiedPhoneCount: number }[];
const addBrand = (name: unknown, logoUrl?: unknown) => api.request("POST", "/api/brands", { token: mod.token, body: { name, logoUrl } });

test("list and single brand: only public fields, with phone counts", async () => {
  const p = api.createPhone(mod.id, { brandName: "Counted", verified: true });
  api.createPhone(mod.id, { brandName: "Counted", verified: false });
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
  const { brandId } = api.createPhone(mod.id, { brandName: "Follow" });
  assert.equal((await brands()).find((b) => b.id === brandId)!.phoneCount, 1);
  const r = await api.request("POST", "/api/smartphones", { token: user.token, body: { brandId, modelName: "Second" } });
  assert.equal(r.status, 201);
  const b = (await brands()).find((x) => x.id === brandId)!;
  assert.deepEqual([b.phoneCount, b.verifiedPhoneCount], [2, 1]);
  await api.request("PATCH", `/api/smartphones/${r.body.id}`, { token: mod.token, body: {} });
  assert.equal((await brands()).find((x) => x.id === brandId)!.verifiedPhoneCount, 2);
});

test("only moderators change brands, only administrators delete them", async () => {
  const { brandId } = api.createPhone(mod.id, { brandName: "Guarded" });
  assert.equal((await api.request("POST", "/api/brands", { body: { name: "X" } })).status, 401);
  assert.equal((await api.request("POST", "/api/brands", { token: user.token, body: { name: "X" } })).status, 403);
  assert.equal((await api.request("PATCH", `/api/brands/${brandId}`, { token: user.token, body: { name: "X" } })).status, 403);
  assert.equal((await api.request("DELETE", `/api/brands/${brandId}`, { token: mod.token })).status, 403);
});

test("POST: a taken name gets 409 in any case, spacing or with invisible characters; the name is saved cleaned", async () => {
  const created = await addBrand("  Łódź\u200b   Phones ", "https://example.com/logo.png");
  assert.equal(created.status, 201);
  assert.deepEqual(created.body, { id: created.body.id, name: "Łódź Phones", logoUrl: "https://example.com/logo.png", phoneCount: 0, verifiedPhoneCount: 0 });
  const row = api.db.select().from(api.schema.brand).where(eq(api.schema.brand.id, created.body.id)).all()[0]!;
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
  // klucz zmienia się razem z nazwą: stara nazwa jest wolna, nowa zajęta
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
  const p = api.createPhone(mod.id, { brandName: "In Use" });
  const del = () => api.request("DELETE", `/api/brands/${p.brandId}`, { token: admin.token });
  const r = await del();
  assert.deepEqual([r.status, r.body.code], [409, "BRAND_IN_USE"]);
  assert.equal((await api.request("GET", `/api/brands/${p.brandId}`)).status, 200);
  await api.request("PATCH", `/api/brands/${p.brandId}`, { token: mod.token, body: { logoUrl: "https://example.com/l.png" } });
  await api.request("DELETE", `/api/smartphones/${p.id}`, { token: admin.token });
  assert.equal((await del()).status, 200);
  assert.equal((await api.request("GET", `/api/brands/${p.brandId}`)).status, 404);
});

test("brand edits count towards the per-minute limit", async () => {
  const m = await api.createUser({ role: "moderator" });
  let status = 0;
  for (let i = 0; i < 601; i++) status = (await api.request("PATCH", "/api/brands/nope", { token: m.token, body: {} })).status;
  assert.equal(status, 429);
});
