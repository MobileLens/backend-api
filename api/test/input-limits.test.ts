import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

// Unusual field values: the answer should be fast and never a 500.
const api = await startApi();
after(() => api.close());
const { db, schema } = api;
const { normalizeIp } = await import("../src/lib/clientIp.js");
beforeEach(() => api.resetLimits());

const admin = await api.createUser({ role: "admin" });
const mod = await api.createUser({ role: "moderator" });
const user = await api.createUser();
const phone = (await api.createPhone(admin.id)).id;

/** An answer in a time far from the threshold: usually it takes milliseconds. */
async function quick(...args: Parameters<typeof api.request>) {
  const start = performance.now();
  const r = await api.request(...args);
  const ms = performance.now() - start;
  assert.ok(ms < 2000, `${args[0]} ${args[1]}: ${Math.round(ms)} ms`);
  assert.notEqual(r.status, 500, `${args[0]} ${args[1]}: ${r.text.slice(0, 200)}`);
  return r;
}
const review = async (authorId: string, status: "draft" | "published" | "hidden", contentMarkdown = "Text") => {
  const id = randomUUID();
  await db.insert(schema.review).values({ id, authorId, smartphoneId: phone, title: "T", contentMarkdown, status, createdAt: new Date(), updatedAt: new Date() });
  await db.insert(schema.reviewSmartphone).values({ reviewId: id, smartphoneId: phone, position: 0 });
  return id;
};

test("long names are refused before they are processed", async () => {
  const name = "a" + "\u0300\u0316".repeat(100_000);
  for (const [path, token, body] of [
    ["/api/smartphones", user.token, { modelName: "x", brandName: name }],
    ["/api/brands", mod.token, { name }],
  ] as const) {
    const r = await quick("POST", path, { token, body });
    assert.deepEqual([r.status, r.body.code], [400, "INVALID_FIELD"]);
  }
  const camera = { smartphoneId: phone, type: "wide", facing: "back", focalLengthMm: 5, aperture: 1.8, resolutionMp: 50, cropFactor: 4, pixelPitchUm: 1, photoResolutionsMp: Array(200_000).fill(50) };
  const r = await quick("POST", "/api/cameras", { token: user.token, body: camera });
  assert.deepEqual([r.status, r.body.field], [400, "photoResolutionsMp"]);
  assert.equal((await quick("POST", "/api/cameras", { token: user.token, body: { ...camera, photoResolutionsMp: [50, 50, 12] } })).status, 201);
});

test("review excerpts are quick for any text and unchanged for ordinary text", async () => {
  for (const s of ["<", "![", "[", "`", "```"]) await review(user.id, "published", s.repeat(Math.floor(200_000 / s.length)));
  await review(user.id, "published", `![](https://x/a.jpg)\n# Title\n**Bold** and [link](https://x) ${"word ".repeat(10_000)}`);
  const r = await quick("GET", `/api/reviews?smartphone_id=${phone}&summary=1`);
  assert.equal(r.status, 200);
  const texts: string[] = r.body.map((x: { excerpt: string }) => x.excerpt);
  assert.ok(texts.some((t) => t.startsWith("Title Bold and link word word") && t.endsWith("…") && t.length <= 201), texts.join("|").slice(0, 300));
});

test("account fields have a type and a maximum length", async () => {
  const signUp = (over: object) => quick("POST", "/api/auth/sign-up/email", { body: { email: `${randomUUID()}@example.com`, password: "Password1!", name: "Jan", ...over } });
  const update = (body: object) => quick("POST", "/api/auth/update-user", { token: user.token, body });
  for (const over of [{ name: "x".repeat(201) }, { username: "x".repeat(201) }, { image: "x".repeat(513) }]) {
    for (const r of [await signUp(over), await update(over)]) assert.deepEqual([r.status, r.body.code], [400, "INVALID_FIELD"], JSON.stringify(over).slice(0, 40));
  }
  for (const body of [{ name: null }, { name: 5 }, { name: ["a"] }, { username: {} }, { image: [] }]) assert.equal((await update(body)).status, 400);
  for (const password of [{ toString: 1 }, [[["a"]]], 5, true]) assert.equal((await signUp({ password })).body.code, "PASSWORD_REQUIRED");
  assert.equal((await signUp({ name: "x".repeat(200) })).status, 200);
  assert.equal((await update({ name: "Zażółć 👩‍👩‍👧‍👦" })).status, 200);
  const pl = await api.request("POST", "/api/auth/update-user?lang=pl", { token: user.token, body: { name: 5 } });
  assert.equal(pl.body.message, "Nieprawidłowa wartość pola name");
});

test("a taken username is a conflict, keeping your own is not", async () => {
  const other = await api.createUser();
  assert.equal((await quick("POST", "/api/auth/update-user", { token: user.token, body: { username: "taken" } })).status, 200);
  assert.equal((await quick("POST", "/api/auth/update-user", { token: user.token, body: { username: "taken" } })).status, 200);
  const r = await quick("POST", "/api/auth/update-user", { token: other.token, body: { username: "taken" } });
  assert.deepEqual([r.status, r.body.code], [409, "USERNAME_TAKEN"]);
});

test("a huge page number gives an empty page or 400 in every list", async () => {
  const id = await review(user.id, "published");
  for (const [path, token] of [
    ["/api/admin/reports", mod.token], ["/api/admin/build-models", mod.token], ["/api/admin/users", admin.token],
    ["/api/admin/media/pending", mod.token], ["/api/cameras/pending", mod.token],
    [`/api/smartphones/${phone}/photos`, undefined], ["/api/smartphones", undefined], [`/api/reviews/${id}/comments`, undefined],
    [`/api/reviews?smartphone_id=${phone}`, undefined], ["/api/reviews/mine", user.token], ["/api/notifications", user.token], ["/api/upload/photos/mine", user.token],
  ] as const) {
    for (const page of ["99999999999999999999", "9007199254740991", "-1", "abc"]) {
      const r = await quick("GET", `${path}${path.includes("?") ? "&" : "?"}page=${page}`, token ? { token } : {});
      assert.ok(r.status === 200 || (r.status === 400 && r.body.code === "INVALID_PAGE"), `${path} ${page}: ${r.status} ${r.text.slice(0, 100)}`);
    }
  }
});

test("wrong types in admin requests give 400", async () => {
  const cameraId = await api.createCamera(phone, user.id);
  const photoId = randomUUID();
  await db.insert(schema.photo).values({ id: photoId, uploaderId: user.id, cameraId, storageUrl: "storage://photos/x/y.jpg", widthPx: 1, heightPx: 1 });
  for (const value of [[], {}, true, 5]) {
    assert.equal((await quick("PATCH", `/api/admin/media/photos/${photoId}/metadata`, { token: mod.token, body: { cameraId: value } })).status, 400);
  }
  for (const expiresAt of [{ toString: 1 }, [[[]]], true]) {
    assert.equal((await quick("POST", `/api/admin/users/${user.id}/ban`, { token: admin.token, body: { reason: "x", expiresAt } })).status, 400);
  }
});

test("a moderator's request without a decision doesn't return or change the review", async () => {
  for (const status of ["draft", "hidden"] as const) {
    const id = await review(admin.id, status, "Secret");
    const before = (await db.select().from(schema.review).where(eq(schema.review.id, id)))[0]!.updatedAt;
    for (const body of [{}, { reason: "x" }, { status: "published" }, { status: "draft" }]) {
      const r = await quick("PATCH", `/api/reviews/${id}`, { token: mod.token, body });
      assert.ok(r.status >= 400, JSON.stringify(body));
      assert.ok(!r.text.includes("Secret"));
    }
    assert.deepEqual((await db.select().from(schema.review).where(eq(schema.review.id, id)))[0]!.updatedAt, before);
  }
});

test("only authors of published content can be blocked", async () => {
  const quiet = await api.createUser({ name: "Quiet Person" });
  const blocks = (id: string) => quick("POST", `/api/account/blocks/${id}`, { token: user.token });
  await review(quiet.id, "draft");
  assert.deepEqual([(await blocks(quiet.id)).status, (await blocks(randomUUID())).status], [404, 404]);
  const comment = (reviewId: string) => db.insert(schema.reviewComment).values({ id: randomUUID(), reviewId, authorId: quiet.id, content: "Hi", createdAt: new Date() });
  await comment(await review(admin.id, "hidden"));
  assert.equal((await blocks(quiet.id)).status, 404);
  await comment(await review(admin.id, "published"));
  assert.equal((await blocks(quiet.id)).status, 200);
});

test("the loopback address is internal in both notations", async () => {
  const { clientIp } = await import("../src/lib/clientIp.js");
  const of = (ip: string) => clientIp({ req: { header: () => ip } } as never);
  assert.equal(normalizeIp("::1"), "0:0:0:0::/64");
  assert.deepEqual(["::1", "127.0.0.1", "::ffff:127.0.0.1", "fe80::1"].map(of), [null, null, null, null]);
  assert.equal(of("2a01:4f8::1"), "2a01:4f8:0:0::/64");
});
