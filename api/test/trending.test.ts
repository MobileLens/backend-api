import { after, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

// Trending = most views in the last 30 days (UTC, today included).
const api = await startApi();
after(() => api.close());
const { db, schema } = api;
const { flushViews } = await import("../src/services/phoneViews.js");
const { runDailyMaintenance } = await import("../src/services/maintenance.js");

const mod = await api.createUser({ role: "moderator" });
const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 24 * 3600 * 1000).toISOString().slice(0, 10);
const viewed = (smartphoneId: string, daysAgo: number, n: number) =>
  db.insert(schema.phoneViewDay).values({ smartphoneId, day: day(daysAgo), n });
const total = (id: string, viewCount: number) =>
  db.update(schema.smartphone).set({ viewCount }).where(eq(schema.smartphone.id, id));
const daysOf = async (id: string) => (await db.select({ day: schema.phoneViewDay.day, n: schema.phoneViewDay.n })
  .from(schema.phoneViewDay).where(eq(schema.phoneViewDay.smartphoneId, id))).sort((a, b) => (a.day < b.day ? -1 : 1));
const trending = async (brandId: string, more = "") =>
  (await api.request("GET", `/api/smartphones?sort=trending&brand_id=${brandId}${more}`)).body;
const names = (r: { data: { modelName: string }[] }) => r.data.map((p) => p.modelName);
let ip = 0;
const view = (id: string) => api.request("POST", `/api/smartphones/${id}/view`, { ip: `203.0.113.${++ip}` });

test("recent views decide, not the all-time number", async () => {
  const old = await api.createPhone(mod.id, { brandName: "Window", modelName: "Old hit" });
  const rising = await api.createPhone(mod.id, { brandName: "Window", modelName: "Rising" });
  const edge = await api.createPhone(mod.id, { brandName: "Window", modelName: "Edge" });
  await total(old.id, 9000);
  await viewed(old.id, 30, 500);   // the 31st day back: outside
  await viewed(old.id, 1, 1);
  await viewed(rising.id, 0, 2);
  await viewed(rising.id, 10, 2);  // days add up
  await viewed(edge.id, 29, 3);    // the first of the 30 days: inside

  const r = await trending(old.brandId);
  assert.deepEqual(names(r), ["Rising", "Edge", "Old hit"]);
  assert.deepEqual(r.data.map((p: any) => p.recentViewCount), [4, 3, 1]);
  assert.equal(r.data[2].viewCount, 9000, "the all-time number stays");
  assert.deepEqual([r.total, r.sort], [3, "trending"]);
});

test("equal recent views: the all-time number, then the newer entry; also before any day was counted", async () => {
  const phones = [];
  for (const [modelName, views, createdAt] of [["A", 5, 1000], ["B", 90, 2000], ["C", 5, 3000]] as const) {
    const p = await api.createPhone(mod.id, { brandName: "Ties", modelName });
    await db.update(schema.smartphone).set({ viewCount: views, createdAt: new Date(createdAt) }).where(eq(schema.smartphone.id, p.id));
    phones.push(p);
  }
  const r = await trending(phones[0]!.brandId);
  assert.deepEqual(names(r), ["B", "C", "A"]);
  assert.deepEqual(r.data.map((p: any) => p.recentViewCount), [0, 0, 0]);
});

test("pages neither lose nor repeat phones, and the search endpoint sorts the same way", async () => {
  let brandId = "";
  for (let i = 0; i < 5; i++) {
    const p = await api.createPhone(mod.id, { brandName: "Pages", modelName: `P${i}` });
    brandId = p.brandId;
    await viewed(p.id, i, i === 4 ? 1 : i + 1);
  }
  const pages = [];
  for (const page of [1, 2, 3]) pages.push(...names(await trending(brandId, `&limit=2&page=${page}`)));
  assert.equal(new Set(pages).size, 5);
  assert.deepEqual(pages.slice(0, 3), ["P3", "P2", "P1"]);
  const search = await api.request("POST", "/api/smartphones/search", { body: { brandIds: [brandId], sort: "trending" } });
  assert.deepEqual(names(search.body), pages);
});

test("a counted view reaches the day it was saved on, next to the all-time number", async () => {
  const p = await api.createPhone(mod.id, { brandName: "Flush", modelName: "F" });
  await view(p.id);
  await view(p.id);
  assert.deepEqual(await daysOf(p.id), [], "not written yet");
  await flushViews(new Date("2026-12-24T23:59:00Z"));
  await view(p.id);
  await flushViews(new Date("2026-12-24T23:59:59Z"));
  await view(p.id);
  await flushViews(new Date("2026-12-25T00:00:00Z"));
  await flushViews(new Date("2026-12-25T00:05:00Z")); // nothing waiting
  assert.deepEqual(await daysOf(p.id), [{ day: "2026-12-24", n: 3 }, { day: "2026-12-25", n: 1 }]);
  assert.equal((await api.request("GET", `/api/smartphones/${p.id}`)).body.viewCount, 4);
});

test("merging adds the days of both phones, and deleting a phone removes its days", async () => {
  const target = await api.createPhone(mod.id, { brandName: "Merge", modelName: "Target" });
  const source = await api.createPhone(mod.id, { brandName: "Merge", modelName: "Source" });
  await viewed(target.id, 1, 2);
  await viewed(source.id, 1, 3);
  await viewed(source.id, 2, 4);
  await view(source.id);
  const r = await api.request("POST", `/api/smartphones/${target.id}/merge`, { token: mod.token, body: { sourceId: source.id } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(await daysOf(target.id), [{ day: day(2), n: 4 }, { day: day(1), n: 5 }]);
  assert.deepEqual(await daysOf(source.id), []);
  await flushViews();
  assert.equal((await trending(target.brandId)).data[0].recentViewCount, 10);

  const admin = await api.createUser({ role: "admin" });
  assert.equal((await api.request("DELETE", `/api/smartphones/${target.id}`, { token: admin.token })).status, 200);
  assert.deepEqual(await daysOf(target.id), []);
});

test("days older than 90 days are removed, the rest stays", async () => {
  await db.delete(schema.phoneViewDay);
  const p = await api.createPhone(mod.id);
  for (const ago of [0, 30, 89, 91, 400]) await viewed(p.id, ago, 1);
  assert.equal((await runDailyMaintenance())["phoneViews"], 2);
  assert.deepEqual((await daysOf(p.id)).map((d) => d.day), [day(89), day(30), day(0)]);
});
