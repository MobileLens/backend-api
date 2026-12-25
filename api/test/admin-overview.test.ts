import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

// The first page of the admin panel: what is waiting, and what the staff decided lately.
const api = await startApi();
after(() => api.close());
const { db, schema, request } = api;
const { runDailyMaintenance } = await import("../src/services/maintenance.js");

const admin = await api.createUser({ role: "admin", name: "Admin" });
const mod = await api.createUser({ role: "moderator", name: "Mod" });
const author = await api.createUser({ name: "Author" });
const phone = await api.createPhone(admin.id, { modelName: "Galaxy S24" });

beforeEach(async () => {
  await api.resetLimits();
  await db.delete(schema.staffAction);
});

type User = { id: string; token: string };
const DAY = 24 * 3600 * 1000;
const daysAgo = (n: number) => new Date(Math.floor(Date.now() / 1000) * 1000 - n * DAY);

async function ok(method: string, path: string, u: User, body?: object) {
  const r = await request(method, path, { token: u.token, body });
  assert.ok(r.status < 300, `${method} ${path}: ${r.status} ${r.text}`);
  return r.body;
}
const actions = async (u: User = admin, query = "") => ok("GET", `/api/admin/actions${query}`, u);
const names = async (u: User = admin) => (await actions(u)).data.map((a: { action: string }) => a.action);

async function insertReview(authorId: string, over: Partial<typeof schema.review.$inferInsert> = {}) {
  const id = randomUUID();
  await db.insert(schema.review).values({ id, authorId, smartphoneId: phone.id, title: "A month later", contentMarkdown: "Text", status: "pending", ...over });
  await db.insert(schema.reviewSmartphone).values({ reviewId: id, smartphoneId: phone.id, position: 0 });
  return id;
}
async function insertPhoto(over: Partial<typeof schema.photo.$inferInsert> = {}) {
  const cameraId = over.cameraId ?? await api.createCamera(phone.id, admin.id);
  const id = randomUUID(), file = `photos/${cameraId}/${id}.jpg`;
  await api.media.put(file, "x");
  await db.insert(schema.photo).values({ id, uploaderId: author.id, cameraId, storageUrl: `storage://${file}`, widthPx: 4, heightPx: 3, ...over });
  return id;
}
async function insertReport(over: Partial<typeof schema.report.$inferInsert> = {}) {
  const id = randomUUID();
  await db.insert(schema.report).values({ id, reporterId: author.id, targetType: "phone", targetId: id, reason: "spam", ...over });
  return id;
}
async function insertBug(over: Partial<typeof schema.bugReport.$inferInsert> = {}) {
  const id = randomUUID();
  await db.insert(schema.bugReport).values({ id, kind: "bug", source: "web", description: "It broke", createdAt: new Date(), ...over });
  return id;
}

test("both lists are for moderators and administrators", async () => {
  const reviewer = await api.createUser({ role: "reviewer" });
  for (const path of ["/api/admin/queues", "/api/admin/actions"]) {
    assert.equal((await request("GET", path)).status, 401, path);
    for (const u of [author, reviewer]) assert.equal((await request("GET", path, { token: u.token })).status, 403, path);
    for (const u of [mod, admin]) assert.equal((await request("GET", path, { token: u.token })).status, 200, path);
  }
});

test("queues: how many things wait and since when; handled ones don't count", async () => {
  const empty = { count: 0, oldestAt: null };
  assert.deepEqual(await ok("GET", "/api/admin/queues", mod),
    { reports: empty, bugReports: empty, reviews: empty, cameras: empty, photos: empty, phones: empty });

  await insertReport({ createdAt: daysAgo(6) });
  await insertReport({ createdAt: daysAgo(2) });
  await insertReport({ createdAt: daysAgo(9), status: "resolved" });
  await insertBug({ createdAt: daysAgo(5) });
  await insertBug({ createdAt: daysAgo(8), status: "dismissed" });
  const reviewId = await insertReview(author.id, { updatedAt: daysAgo(4), createdAt: daysAgo(30) }); // waits since it was sent
  await insertReview(author.id, { updatedAt: daysAgo(7), status: "draft" });
  const cameraId = await api.createCamera(phone.id, author.id, { status: "pending", submittedAt: daysAgo(3) });
  await api.createCamera(phone.id, author.id, { status: "rejected", submittedAt: daysAgo(8) });
  const photoId = await insertPhoto({ uploadDate: daysAgo(2) });
  await insertPhoto({ uploadDate: daysAgo(8), status: "verified" });
  const unverified = await api.createPhone(author.id, { verified: false });
  await db.update(schema.smartphone).set({ createdAt: daysAgo(1) }).where(eq(schema.smartphone.id, unverified.id));

  const q = await ok("GET", "/api/admin/queues", mod);
  assert.deepEqual(Object.keys(q), ["reports", "bugReports", "reviews", "cameras", "photos", "phones"]);
  for (const [name, count, days] of [["reports", 2, 6], ["bugReports", 1, 5], ["reviews", 1, 4], ["cameras", 1, 3], ["photos", 1, 2], ["phones", 1, 1]] as const) {
    assert.equal(q[name].count, count, name);
    assert.ok(Math.abs(Date.parse(q[name].oldestAt) - daysAgo(days).getTime()) <= 5000, `${name}: ${q[name].oldestAt}`);
  }
  await db.delete(schema.report);
  await db.delete(schema.bugReport);
  await db.delete(schema.review).where(eq(schema.review.id, reviewId));
  await db.delete(schema.photo).where(eq(schema.photo.id, photoId));
  await db.delete(schema.camera).where(eq(schema.camera.id, cameraId));
  await db.delete(schema.smartphone).where(eq(schema.smartphone.id, unverified.id));
});

test("closing reports is recorded with what they were about; a refused repeat is not", async () => {
  const report = await insertReport({ targetType: "comment" }), bug = await insertBug({ kind: "wrong_specs" });
  await ok("PATCH", `/api/admin/reports/${report}`, mod, { status: "dismissed" });
  assert.equal((await request("PATCH", `/api/admin/reports/${report}`, { token: admin.token, body: { status: "resolved" } })).status, 409);
  await ok("PATCH", `/api/admin/bug-reports/${bug}`, admin, { status: "resolved" });
  assert.equal((await request("PATCH", `/api/admin/bug-reports/${bug}`, { token: mod.token, body: { status: "resolved" } })).status, 409);

  const { data, page, total } = await actions(mod);
  assert.deepEqual([page, total], [1, 2]);
  assert.deepEqual(data.map(({ id: _, createdAt, ...a }: { id: number; createdAt: string }) => {
    assert.ok(Math.abs(Date.parse(createdAt) - Date.now()) < 60_000);
    return a;
  }), [
    { action: "bug_resolved", actor: { id: admin.id, name: "Admin" }, target: { type: "bug", id: bug, about: "wrong_specs", label: null } },
    { action: "report_dismissed", actor: { id: mod.id, name: "Mod" }, target: { type: "report", id: report, about: "comment", label: null } },
  ]);
});

test("reviews: publishing, returning, hiding and deleting", async () => {
  const [a, b] = [await insertReview(author.id), await insertReview(author.id)];
  await ok("PATCH", `/api/reviews/${a}`, mod, { status: "published" });
  assert.equal((await request("PATCH", `/api/reviews/${a}`, { token: mod.token, body: { status: "published" } })).status, 409);
  await ok("PATCH", `/api/reviews/${a}`, admin, { status: "published" }); // it already is
  await ok("PATCH", `/api/reviews/${b}`, mod, { status: "draft", reason: "Too short" });
  await ok("PATCH", `/api/reviews/${a}`, admin, { status: "hidden" });
  await ok("DELETE", `/api/reviews/${b}`, admin);

  const { data } = await actions();
  assert.deepEqual(data.map((x: any) => [x.action, x.target?.label ?? null]), [
    ["review_deleted", null], ["review_hidden", "A month later"], ["review_returned", null], ["review_published", "A month later"],
  ]);
  assert.deepEqual(data[1].target, { type: "review", id: a, label: "A month later", reviewId: a });
  assert.ok(!JSON.stringify(data).includes("Too short"));
});

test("a deleted comment is recorded with its review", async () => {
  const id = await insertReview(author.id, { status: "published" });
  const comment = async (u: User) => (await ok("POST", `/api/reviews/${id}/comments`, u, { content: "Buy cheap phones" })).id as string;
  await ok("DELETE", `/api/reviews/comments/${await comment(author)}`, mod);
  const { data } = await actions();
  assert.deepEqual(data.map((x: any) => [x.action, x.target.reviewId, x.target.label]), [["comment_deleted", id, "A month later"]]);
  assert.ok(!JSON.stringify(data).includes("cheap"));
});

test("what people do with their own content is not recorded, staff included", async () => {
  const reviews = [await insertReview(author.id), await insertReview(mod.id), await insertReview(admin.id)];
  for (const [i, u] of [author, mod, admin].entries()) {
    await db.update(schema.review).set({ status: "published" }).where(eq(schema.review.id, reviews[i]!));
    const comment = await ok("POST", `/api/reviews/${reviews[i]}/comments`, u, { content: "Mine" });
    await ok("DELETE", `/api/reviews/comments/${comment.id}`, u);
    await ok("PATCH", `/api/reviews/${reviews[i]}`, u, { status: "draft" });
    await ok("DELETE", `/api/reviews/${reviews[i]}`, u);
  }
  assert.deepEqual(await names(), []);
});

test("photos: one entry per decision, with the phone and without the uploader", async () => {
  const [a, b] = [await insertPhoto(), await insertPhoto()];
  const decide = (id: string, status: string) => request("PATCH", `/api/admin/media/photos/${id}`, { token: mod.token, body: { status } });
  assert.equal((await decide(a, "verified")).status, 200);
  assert.equal((await decide(a, "verified")).status, 200); // nothing changes
  assert.equal((await decide(b, "deleted")).status, 200);
  assert.equal((await decide(b, "deleted")).status, 409);

  const { data } = await actions(mod);
  assert.deepEqual(data.map((x: any) => [x.action, x.target]), [
    ["photo_deleted", { type: "photo", id: b, label: "Samsung Galaxy S24", smartphoneId: phone.id }],
    ["photo_verified", { type: "photo", id: a, label: "Samsung Galaxy S24", smartphoneId: phone.id }],
  ]);
  assert.ok(!JSON.stringify(data).includes(author.id));
});

test("cameras: approved, merged into a lens, rejected and deleted", async () => {
  const p = await api.createPhone(admin.id, { modelName: "Pixel 10", brandName: "Google" });
  const pending = (over = {}) => api.createCamera(p.id, author.id, { status: "pending", ...over });
  const [a, twin, c] = [await pending(), await pending(), await pending({ type: "tele", focalLengthMm: 18 })];
  await ok("PATCH", `/api/cameras/${a}/review`, mod, { status: "approved" });
  const { mergedInto } = await ok("PATCH", `/api/cameras/${twin}/review`, mod, { status: "approved" });
  assert.equal(mergedInto, a);
  await ok("PATCH", `/api/cameras/${c}/review`, mod, { status: "rejected" });
  assert.equal((await request("PATCH", `/api/cameras/${c}/review`, { token: mod.token, body: { status: "approved" } })).status, 409);
  await ok("DELETE", `/api/cameras/${c}`, mod);

  assert.deepEqual((await actions()).data.map((x: any) => [x.action, x.target && [x.target.id, x.target.label, x.target.smartphoneId]]), [
    ["camera_deleted", [p.id, "Google Pixel 10", p.id]],
    ["camera_rejected", null], // deleted afterwards
    ["camera_approved", [a, "Google Pixel 10", p.id]],
    ["camera_approved", [a, "Google Pixel 10", p.id]],
  ]);
});

test("phones: the first check is recorded, later corrections are not; merged and deleted phones", async () => {
  const p = await api.createPhone(author.id, { modelName: "X100", verified: false });
  await ok("PATCH", `/api/smartphones/${p.id}`, mod, { modelName: "X100 Pro" });
  await ok("PATCH", `/api/smartphones/${p.id}`, mod, { modelName: "X100 Ultra" });
  assert.deepEqual((await actions()).data.map((x: any) => [x.action, x.target.label]), [["phone_verified", "Samsung X100 Ultra"]]);

  await ok("POST", `/api/smartphones/${phone.id}/merge`, mod, { sourceId: p.id });
  assert.equal((await actions()).data[0].target.smartphoneId, phone.id);

  const other = await api.createPhone(admin.id);
  await ok("DELETE", `/api/smartphones/${other.id}`, admin);
  assert.deepEqual((await actions()).data.map((x: any) => [x.action, x.target?.label ?? null]), [["phone_deleted", null], ["phone_verified", "Samsung Galaxy S24"]]);
});

test("bans, roles and deleted accounts are shown only to administrators", async () => {
  const u = await api.createUser({ name: "Troll" });
  await ok("PATCH", `/api/admin/users/${u.id}/role`, admin, { role: "moderator" });
  await ok("PATCH", `/api/admin/users/${u.id}/role`, admin, { role: "moderator" }); // no change
  await ok("POST", `/api/admin/users/${u.id}/ban`, admin, { reason: "Threats" });
  assert.equal((await request("POST", `/api/admin/users/${u.id}/ban`, { token: admin.token, body: { reason: "Again" } })).status, 409);
  await ok("DELETE", `/api/admin/users/${u.id}/ban`, admin);
  const { data } = await actions();
  assert.deepEqual(data.map((x: any) => x.action), ["user_unbanned", "user_banned", "role_changed"]);
  assert.deepEqual(data[0].target, { type: "user", id: u.id, label: "Troll" });
  assert.ok(!JSON.stringify(data).includes("Threats"));

  await ok("DELETE", `/api/admin/users/${u.id}`, admin);
  await ok("DELETE", `/api/admin/users/${u.id}`, admin); // already deleted
  assert.deepEqual((await actions()).data.map((x: any) => [x.action, x.target]),
    [["account_deleted", null], ["user_unbanned", null], ["user_banned", null], ["role_changed", null]]);

  const report = await insertReport();
  await ok("PATCH", `/api/admin/reports/${report}`, mod, { status: "resolved" });
  const seen = await actions(mod);
  assert.deepEqual([seen.data.map((x: any) => x.action), seen.total], [["report_resolved"], 1]);
});

test("pages, newest first, also within one second", async () => {
  await db.insert(schema.staffAction).values(Array.from({ length: 5 }, (_, i) => ({
    actorId: mod.id, action: "phone_deleted" as const, targetType: "phone" as const, targetId: `p${i}`, createdAt: daysAgo(1),
  })));
  const all = (await actions()).data.map((a: { id: number }) => a.id);
  assert.deepEqual(all, [...all].sort((x, y) => y - x));
  const second = await actions(admin, "?page=2&limit=2");
  assert.deepEqual([second.page, second.limit, second.total], [2, 2, 5]);
  assert.deepEqual(second.data.map((a: { id: number }) => a.id), all.slice(2, 4));
});

test("a decision goes through also when it can't be recorded", async () => {
  await api.d1.prepare("ALTER TABLE staff_action RENAME TO staff_action_away").run();
  try {
    const report = await insertReport();
    await ok("PATCH", `/api/admin/reports/${report}`, mod, { status: "resolved" });
    assert.equal((await db.select().from(schema.report).where(eq(schema.report.id, report)))[0]!.status, "resolved");
  } finally {
    await api.d1.prepare("ALTER TABLE staff_action_away RENAME TO staff_action").run();
  }
});

test("entries are deleted after 90 days", async () => {
  const add = (createdAt: Date) => db.insert(schema.staffAction).values({ actorId: mod.id, action: "phone_deleted", targetType: "phone", targetId: "x", createdAt });
  await add(daysAgo(91));
  await add(daysAgo(89));
  assert.equal((await runDailyMaintenance())["staffActions"], 1);
  assert.equal((await db.select().from(schema.staffAction)).length, 1);
});
