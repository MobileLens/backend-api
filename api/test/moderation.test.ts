import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { and, eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

const api = await startApi({ NEW_NOTIFICATION_TYPES: "true" });
after(() => api.close());
const { db, schema, request } = api;
const { atomically } = await import("../src/db/atomically.js");
const { redirectPhone } = await import("../src/services/phoneRedirects.js");
beforeEach(() => api.resetLimits());

const moderator = await api.createUser({ role: "moderator", name: "Mod" });
const admin = await api.createUser({ role: "admin", name: "Admin" });
const phone = await api.createPhone(admin.id);

type User = Awaited<ReturnType<typeof api.createUser>>;
type Item = { id: string };
const ids = (list: Item[]) => list.map((x) => x.id);
const get = (path: string, token?: string) => request("GET", path, { token });

async function insertReview(authorId: string, over: Partial<typeof schema.review.$inferInsert> = {}) {
  const id = randomUUID();
  const smartphoneId = over.smartphoneId ?? phone.id;
  await db.insert(schema.review).values({ id, authorId, smartphoneId, title: "Title", contentMarkdown: "Text", status: "published", ...over });
  await db.insert(schema.reviewSmartphone).values({ reviewId: id, smartphoneId, position: 0 });
  return id;
}
async function comment(u: User, reviewId: string, content = "Hello") {
  const r = await request("POST", `/api/reviews/${reviewId}/comments`, { token: u.token, body: { content } });
  assert.equal(r.status, 201, r.text);
  return r.body.id as string;
}
const block = (u: User, id: string) => request("POST", `/api/account/blocks/${id}`, { token: u.token });
const unblock = (u: User, id: string) => request("DELETE", `/api/account/blocks/${id}`, { token: u.token });
const send = (u: User, targetType: string, targetId: string, over: object = {}) =>
  request("POST", "/api/reports", { token: u.token, body: { targetType, targetId, reason: "spam", ...over } });
const comments = async (u: User) => (await get("/api/notifications", u.token)).body.data.filter((n: { type: string }) => n.type === "review_comment");
async function insertPhoto(uploaderId: string, status: "pending" | "verified" | "deleted") {
  const cameraId = await api.createCamera(phone.id, admin.id);
  const id = randomUUID();
  await db.insert(schema.photo).values({ id, uploaderId, cameraId, storageUrl: `storage://photos/${cameraId}/${id}.jpg`, widthPx: 4, heightPx: 3, status });
  return id;
}

// ── Blocks ───────────────────────────────────────────────────────────────────

test("blocking: idempotent, listed, not yourself, not an unknown user", async () => {
  const [a, b] = [await api.createUser(), await api.createUser({ name: "Bee" })];
  await insertReview(b.id);
  assert.equal((await request("POST", `/api/account/blocks/${b.id}`)).status, 401);
  for (let i = 0; i < 2; i++) assert.equal((await block(a, b.id)).status, 200);
  const list = (await get("/api/account/blocks", a.token)).body;
  assert.equal(list.length, 1);
  assert.deepEqual(Object.keys(list[0]).sort(), ["createdAt", "name", "userId"]);
  assert.equal(list[0].userId, b.id);
  assert.equal(list[0].name, "Bee");
  assert.deepEqual((await get("/api/account/blocks", b.token)).body, []);

  const self = await block(a, a.id);
  assert.equal(self.status, 400);
  assert.equal(self.body.code, "CANNOT_BLOCK");
  const unknown = await block(a, "nobody");
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, "USER_NOT_FOUND");

  for (let i = 0; i < 2; i++) assert.equal((await unblock(a, b.id)).status, 200);
  assert.deepEqual((await get("/api/account/blocks", a.token)).body, []);
});

test("a blocked author's reviews and comments leave the viewer's lists, with matching totals and pages", async () => {
  const [viewer, bad, good] = [await api.createUser(), await api.createUser(), await api.createUser()];
  const p = await api.createPhone(admin.id);
  const day = (n: number) => new Date(Date.UTC(2026, 0, n));
  // the newest: a blocked author, so the first page has to be filled with the next review
  const oldGood = await insertReview(good.id, { smartphoneId: p.id, updatedAt: day(1) });
  const newGood = await insertReview(good.id, { smartphoneId: p.id, updatedAt: day(2) });
  const badReview = await insertReview(bad.id, { smartphoneId: p.id, updatedAt: day(3) });
  const badComment = await comment(bad, newGood);
  const goodComment = await comment(good, newGood);
  await block(viewer, bad.id);

  const list = `/api/reviews?smartphone_id=${p.id}`;
  assert.deepEqual(ids((await get(list, viewer.token)).body), [newGood, oldGood]);
  const page1 = (await get(`${list}&summary=1&page=1&limit=1`, viewer.token)).body;
  const page2 = (await get(`${list}&summary=1&page=2&limit=1`, viewer.token)).body;
  assert.deepEqual([page1.total, ids(page1.data), ids(page2.data)], [2, [newGood], [oldGood]]);
  assert.equal(page1.data[0].commentCount, 1);

  const detail = (await get(`/api/reviews/${newGood}?include=comments`, viewer.token)).body;
  assert.equal(detail.commentCount, 1);
  assert.deepEqual([detail.comments.total, ids(detail.comments.data)], [1, [goodComment]]);
  const separate = (await get(`/api/reviews/${newGood}/comments?limit=1`, viewer.token)).body;
  assert.deepEqual([separate.total, ids(separate.data)], [1, [goodComment]]);

  // the others see everything
  for (const token of [undefined, good.token, bad.token]) {
    const all = (await get(`${list}&page=1`, token)).body;
    assert.deepEqual([all.total, ids(all.data)], [3, [badReview, newGood, oldGood]]);
    assert.equal(all.data[1].commentCount, 2);
    assert.deepEqual(ids((await get(`/api/reviews/${newGood}/comments`, token)).body.data).sort(), [badComment, goodComment].sort());
  }
  await unblock(viewer, bad.id);
  assert.equal((await get(list, viewer.token)).body.length, 3);
});

test("one user's filtered list is never reused for another", async () => {
  const [viewer, bad, author] = [await api.createUser(), await api.createUser(), await api.createUser()];
  const id = await insertReview(author.id);
  await comment(bad, id);
  await block(viewer, bad.id);
  for (const path of [`/api/reviews/${id}/comments`, `/api/reviews/${id}?include=comments`]) {
    const mine = await get(path, viewer.token);
    assert.match(mine.headers.get("Cache-Control")!, /private/);
    assert.match(mine.headers.get("Cache-Control")!, /no-cache/);
    assert.match(mine.headers.get("Vary")!, /Authorization/);
    const etag = mine.headers.get("ETag")!;
    assert.equal((await request("GET", path, { token: viewer.token, headers: { "If-None-Match": etag } })).status, 304);
    const theirs = await request("GET", path, { token: author.token, headers: { "If-None-Match": etag } });
    assert.equal(theirs.status, 200);
  }
});

test("a moderator's own blocks do not hide anything from the queues", async () => {
  const bad = await api.createUser();
  const pending = await insertReview(bad.id, { status: "pending" });
  const hidden = await insertReview(bad.id, { status: "hidden" });
  await block(moderator, bad.id);
  await block(admin, bad.id);
  assert.ok(ids((await get("/api/reviews/pending", moderator.token)).body).includes(pending));
  assert.ok(ids((await get("/api/reviews/hidden", admin.token)).body).includes(hidden));
  await unblock(moderator, bad.id);
  await unblock(admin, bad.id);
});

// ── Comments ─────────────────────────────────────────────────────────────────

test("a comment is deleted by its author or a moderator, not by the review's author", async () => {
  const [author, commenter, reviewer] = [await api.createUser(), await api.createUser(), await api.createUser({ role: "reviewer" })];
  const id = await insertReview(author.id);
  const del = (commentId: string, u: User) => request("DELETE", `/api/reviews/comments/${commentId}`, { token: u.token });
  const c1 = await comment(commenter, id);
  assert.equal((await del(c1, author)).status, 403);
  assert.equal((await del(c1, reviewer)).status, 403);
  assert.equal((await del(c1, moderator)).status, 200);
  assert.equal((await del(c1, moderator)).body.code, "COMMENT_NOT_FOUND");
  assert.equal((await del(await comment(commenter, id), commenter)).status, 200);
  assert.equal((await del(await comment(commenter, id), admin)).status, 200);
  assert.equal((await get(`/api/reviews/${id}/comments`)).body.total, 0);
});

test("review_comment: grouped, not for own comments, not from a blocked person, not to a deleted account", async () => {
  const [author, one, two] = [await api.createUser(), await api.createUser({ name: "One" }), await api.createUser({ name: "Two" })];
  const id = await insertReview(author.id);
  await comment(author, id);
  assert.deepEqual(await comments(author), []);
  await comment(one, id);
  const last = await comment(two, id);
  const list = await comments(author);
  assert.equal(list.length, 1);
  assert.deepEqual(list[0].payload, { reviewId: id, commentId: last, authorId: two.id, authorName: "Two", count: 2 });

  await comment(one, await insertReview(author.id));
  assert.equal((await comments(author)).length, 2);

  await block(author, one.id);
  await comment(one, await insertReview(author.id));
  assert.equal((await comments(author)).length, 2);

  await request("DELETE", "/api/account", { token: author.token });
  await comment(two, await insertReview(author.id));
  assert.equal((await db.select().from(schema.notification).where(eq(schema.notification.userId, author.id))).length, 0);
});

test("comments: 5 a minute and 100 a day", async () => {
  const [author, u] = [await api.createUser(), await api.createUser()];
  const id = await insertReview(author.id);
  const path = `/api/reviews/${id}/comments`;
  const post = () => request("POST", path, { token: u.token, body: { content: "x" } });
  for (let i = 0; i < 5; i++) assert.equal((await post()).status, 201);
  assert.equal((await post()).status, 429);
  for (let i = 5; i < 100; i++) {
    if (i % 5 === 0) await api.resetLimits();
    assert.equal((await post()).status, 201);
  }
  await api.resetLimits();
  const refused = await post();
  assert.equal(refused.status, 429);
  assert.equal(refused.body.code, "RATE_LIMITED");
  assert.ok(Number(refused.headers.get("Retry-After")) > 0);

  assert.equal((await request("POST", path, { token: author.token, body: { content: "x" } })).status, 201); // someone else still can
});

// ── Reports ──────────────────────────────────────────────────────────────────

test("reporting: every kind of target, once per person while open", async () => {
  const [u, v, author] = [await api.createUser(), await api.createUser(), await api.createUser()];
  const reviewId = await insertReview(author.id);
  const targets: [string, string][] = [
    ["review", reviewId], ["comment", await comment(author, reviewId)], ["photo", await insertPhoto(author.id, "verified")], ["phone", phone.id],
  ];
  assert.equal((await request("POST", "/api/reports", { body: {} })).status, 401);
  for (const [type, id] of targets) {
    const r = await send(u, type, id, { details: "  Because  " });
    assert.equal(r.status, 201, `${type}: ${r.text}`);
    assert.deepEqual(Object.keys(r.body).sort(), ["id", "status"]);
    assert.equal(r.body.status, "open");
    assert.equal((await db.select().from(schema.report).where(eq(schema.report.id, r.body.id)))[0]!.details, "Because");
    const again = await send(u, type, id, { reason: "other" });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "ALREADY_REPORTED");
    assert.equal((await send(v, type, id)).status, 201);
  }
  const both = await Promise.all([1, 2, 3].map(() => send(author, "phone", phone.id)));
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409, 409]);
});

test("reporting: what is missing or not public answers 404 like something that does not exist", async () => {
  const [u, author] = [await api.createUser(), await api.createUser()];
  const cases: [string, string, string][] = [["review", "nope", "REVIEW_NOT_FOUND"], ["comment", "nope", "COMMENT_NOT_FOUND"],
    ["photo", "nope", "NOT_FOUND"], ["phone", "nope", "SMARTPHONE_NOT_FOUND"]];
  for (const status of ["draft", "pending", "hidden"] as const) {
    const id = await insertReview(author.id);
    cases.push(["comment", await comment(author, id), "COMMENT_NOT_FOUND"], ["review", id, "REVIEW_NOT_FOUND"]);
    await db.update(schema.review).set({ status }).where(eq(schema.review.id, id));
  }
  cases.push(["photo", await insertPhoto(author.id, "pending"), "NOT_FOUND"], ["photo", await insertPhoto(author.id, "deleted"), "NOT_FOUND"]);
  for (const [type, id, code] of cases) {
    const r = await send(u, type, id);
    assert.equal(r.status, 404, `${type} ${id}`);
    assert.equal(r.body.code, code);
  }
  for (const [field, over] of [["targetType", { targetType: "brand" }], ["targetId", { targetId: 7 }], ["reason", { reason: "boring" }],
    ["details", { details: "d".repeat(1001) }], ["details", { details: 5 }]] as const) {
    const r = await send(u, "phone", phone.id, over);
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "INVALID_FIELD");
    assert.equal(r.body.field, field);
  }
  assert.equal((await send(u, "phone", phone.id, { details: "d".repeat(1000) })).status, 201);
});

test("the reports list: moderators only, most reported first, with what is needed to judge", async () => {
  await db.delete(schema.report);
  const people = [await api.createUser({ name: "First" }), await api.createUser(), await api.createUser()];
  const [first, second, third] = people as [User, User, User];
  const author = await api.createUser({ name: "Writer" });
  const reviewId = await insertReview(author.id, { title: "Bad review" });
  const commentId = await comment(author, reviewId, "Rude words");
  const photoId = await insertPhoto(author.id, "verified");
  const oldPhone = randomUUID();
  await atomically(["catalogue"], async (w) => redirectPhone(w, oldPhone, phone.id));

  const single = (await send(first, "review", reviewId)).body.id;
  await send(first, "comment", commentId);
  await send(second, "comment", commentId);
  await send(third, "comment", commentId);
  await send(second, "photo", photoId);
  await send(third, "photo", photoId);
  assert.equal((await send(first, "phone", oldPhone)).status, 201);
  // of those reported once, the review reported earliest
  await db.update(schema.report).set({ createdAt: new Date(0) }).where(eq(schema.report.id, single));

  for (const [token, status] of [[undefined, 401], [first.token, 403], [moderator.token, 200], [admin.token, 200]] as const) {
    assert.equal((await get("/api/admin/reports", token)).status, status);
  }
  const list = (await get("/api/admin/reports?status=open", moderator.token)).body;
  assert.equal(list.total, 7);
  assert.deepEqual(list.data.map((r: any) => [r.targetType, r.reportCount]),
    [["comment", 3], ["comment", 3], ["comment", 3], ["photo", 2], ["photo", 2], ["review", 1], ["phone", 1]]);
  const [byComment, , , byPhoto, , byReview, byPhone] = list.data;
  const writer = { id: author.id, name: "Writer" };
  assert.equal(byComment.target.content, "Rude words");
  assert.equal(byComment.target.reviewId, reviewId);
  assert.deepEqual(byComment.target.author, writer);
  assert.equal(byReview.target.title, "Bad review");
  assert.deepEqual(byReview.target.author, writer);
  assert.deepEqual(byReview.reporter, { id: first.id, name: "First" });
  assert.equal(byPhoto.target.smartphoneId, phone.id);
  assert.match(byPhoto.target.url, /^http:\/\/localhost\/media\/photos\//);
  assert.deepEqual(byPhoto.target.uploader, writer);
  assert.equal(byPhone.target.id, phone.id);
  assert.equal(byPhone.target.modelName, phone.modelName);

  const page2 = (await get("/api/admin/reports?page=2&limit=5", moderator.token)).body;
  assert.deepEqual([page2.page, page2.limit, page2.total, page2.data.length], [2, 5, 7, 2]);
  assert.equal((await get("/api/admin/reports?status=new", moderator.token)).body.code, "INVALID_STATUS");

  // deleted content: the report stays, without a description
  await request("DELETE", `/api/reviews/${reviewId}`, { token: admin.token });
  const after = (await get("/api/admin/reports?limit=100", moderator.token)).body.data;
  assert.equal(after.length, 7);
  for (const r of after) assert.equal(r.target === null, ["review", "comment"].includes(r.targetType), r.targetType);
});

test("a phone merged after it was reported: the report shows the phone it became", async () => {
  const [u, source] = [await api.createUser(), await api.createPhone(admin.id)];
  const { id } = (await send(u, "phone", source.id)).body;
  await atomically(["catalogue"], async (w) => redirectPhone(w, source.id, phone.id));
  await db.delete(schema.smartphone).where(eq(schema.smartphone.id, source.id));
  const item = (await get("/api/admin/reports?limit=100", moderator.token)).body.data.find((r: Item) => r.id === id);
  assert.equal(item.target.id, phone.id);
});

test("reporting a phone's lens: once per lens, and only an approved lens of that phone", async () => {
  await db.delete(schema.report);
  const [u, p, other] = [await api.createUser(), await api.createPhone(admin.id), await api.createPhone(admin.id)];
  const wide = await api.createCamera(p.id, admin.id);
  const tele = await api.createCamera(p.id, admin.id, { type: "tele", focalLengthMm: 18.6, equivalentFocalLengthMm: 120, equivalentFocalLengthSource: "manufacturer", aperture: 2.8, resolutionMp: 12, activeResolutionMp: 12 });
  const foreign = await api.createCamera(other.id, admin.id);
  const pending = await api.createCamera(p.id, admin.id, { status: "pending" });

  for (const over of [{ cameraId: wide }, { cameraId: tele }, {}]) {
    assert.equal((await send(u, "phone", p.id, over)).status, 201);
    assert.equal((await send(u, "phone", p.id, over)).body.code, "ALREADY_REPORTED");
  }
  assert.equal((await send(u, "phone", p.id, { cameraId: null })).body.code, "ALREADY_REPORTED"); // null = no lens
  const v = await api.createUser();
  const both = await Promise.all([1, 2, 3].map(() => send(v, "phone", p.id, { cameraId: wide })));
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409, 409]);

  for (const cameraId of [foreign, pending, "nope"]) {
    const r = await send(u, "phone", p.id, { cameraId });
    assert.equal(r.status, 404);
    assert.equal(r.body.code, "CAMERA_NOT_FOUND");
  }
  const reviewId = await insertReview(admin.id);
  for (const r of [await send(u, "phone", p.id, { cameraId: 5 }), await send(u, "phone", p.id, { cameraId: "" }),
    await send(u, "phone", p.id, { cameraId: "x".repeat(65) }), await send(u, "review", reviewId, { cameraId: wide })]) {
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "INVALID_FIELD");
    assert.equal(r.body.field, "cameraId");
  }

  const list = async () => (await get("/api/admin/reports", moderator.token)).body.data;
  const before = await list();
  assert.deepEqual(before.map((x: any) => x.reportCount), [4, 4, 4, 4]); // counted per phone
  assert.deepEqual(before.find((x: any) => x.cameraId === tele).camera,
    { id: tele, type: "tele", facing: "back", focalLengthMm: 18.6, equivalentFocalLengthMm: 120, aperture: 2.8, resolutionMp: 12 });
  assert.equal(before.find((x: any) => x.cameraId === null).camera, null);

  const exported = (await get("/api/account/export", u.token)).body.reports;
  assert.deepEqual(exported.map((x: any) => x.cameraId).sort(), [null, tele, wide].sort());

  // a deleted lens: the report stays, without its description
  await db.delete(schema.camera).where(eq(schema.camera.id, tele));
  const gone = (await list()).find((x: any) => x.cameraId === tele);
  assert.equal(gone.camera, null);
  assert.equal(gone.target.id, p.id);
});

test("reporting a user: only someone whose name is public, not yourself, not a deleted account", async () => {
  await db.delete(schema.report);
  const [u, author, commenter, quiet, uploader, hidden, leaving] = await Promise.all(
    ["U", "Author", "Commenter", "Quiet", "Uploader", "Hidden", "Leaving"].map((name) => api.createUser({ name })));
  const reviewId = await insertReview(author!.id);
  await comment(commenter!, reviewId);
  await insertPhoto(uploader!.id, "verified"); // who uploaded a photo is not public, so the answer must not confirm it
  await insertReview(hidden!.id, { status: "hidden" });
  await insertReview(leaving!.id);
  assert.equal((await request("DELETE", "/api/account", { token: leaving!.token })).status, 200);

  for (const target of [author!, commenter!]) {
    assert.equal((await send(u!, "user", target.id, { reason: "offensive" })).status, 201);
    assert.equal((await send(u!, "user", target.id)).body.code, "ALREADY_REPORTED");
  }
  for (const id of [quiet!.id, uploader!.id, hidden!.id, leaving!.id, "nope"]) {
    const r = await send(u!, "user", id);
    assert.equal(r.status, 404);
    assert.equal(r.body.code, "USER_NOT_FOUND");
  }
  const self = await send(author!, "user", author!.id);
  assert.equal(self.status, 400);
  assert.equal(self.body.code, "INVALID_FIELD");
  assert.equal(self.body.field, "targetId");

  const target = async () => (await get("/api/admin/reports", moderator.token)).body.data.find((r: any) => r.targetId === author!.id).target;
  assert.deepEqual(await target(), { id: author!.id, name: "Author", role: "user", banned: false });
  const ban = await request("POST", `/api/admin/users/${author!.id}/ban`, { token: admin.token, body: { reason: "Insults" } });
  assert.ok(ban.status < 300, ban.text);
  assert.equal((await target()).banned, true);
  // the account is deleted: the report stays, without a description
  assert.equal((await request("DELETE", `/api/admin/users/${author!.id}`, { token: admin.token })).status, 200);
  assert.equal(await target(), null);
});

test("closing a report: once, and the same thing can be reported again afterwards", async () => {
  const u = await api.createUser();
  const p = await api.createPhone(admin.id);
  const { id } = (await send(u, "phone", p.id)).body;
  const close = (token: string, status: unknown, reportId = id) => request("PATCH", `/api/admin/reports/${reportId}`, { token, body: { status } });
  assert.equal((await close(u.token, "resolved")).status, 403);
  assert.equal((await close(moderator.token, "open")).body.code, "INVALID_STATUS");
  assert.equal((await close(moderator.token, "resolved", "nope")).body.code, "REPORT_NOT_FOUND");
  const both = await Promise.all([close(moderator.token, "resolved"), close(admin.token, "dismissed")]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal(both.find((r) => r.status === 409)!.body.code, "REPORT_ALREADY_CLOSED");

  const winner = both[0]!.status === 200 ? { status: "resolved", by: moderator } : { status: "dismissed", by: admin };
  const item = (await get(`/api/admin/reports?status=${winner.status}&limit=100`, moderator.token)).body.data.find((r: Item) => r.id === id);
  assert.deepEqual(item.resolvedBy, { id: winner.by.id, name: winner.by.name });
  assert.ok(item.resolvedAt);
  assert.equal((await send(u, "phone", p.id)).status, 201);
});

// ── Export and account deletion ──────────────────────────────────────────────

test("the export has the user's own reports and blocks, without who handled them or who blocked the user", async () => {
  const [u, blocked, stranger] = [await api.createUser(), await api.createUser({ name: "Blocked" }), await api.createUser()];
  const p = await api.createPhone(admin.id);
  const { id } = (await send(u, "phone", p.id, { details: "Wrong name" })).body;
  await send(stranger, "phone", p.id);
  await request("PATCH", `/api/admin/reports/${id}`, { token: moderator.token, body: { status: "resolved" } });
  for (const x of [u, blocked]) await comment(x, await insertReview(admin.id));
  await block(u, blocked.id);
  await block(stranger, u.id);

  const r = await get("/api/account/export", u.token);
  assert.equal(r.body.reports.length, 1);
  assert.equal(r.body.reports[0].details, "Wrong name");
  assert.equal(r.body.reports[0].status, "resolved");
  assert.deepEqual(r.body.blocks.map((b: { userId: string; name: string }) => [b.userId, b.name]), [[blocked.id, "Blocked"]]);
  assert.ok(!/resolvedBy/.test(r.text) && !r.text.includes(moderator.id) && !r.text.includes(stranger.id));
});

for (const mode of ["self", "admin"] as const) {
  test(`account deletion (${mode}): blocks, reports and the name in other people's notifications`, async () => {
    const [u, viewer, author] = [await api.createUser({ name: `Leaving ${mode}` }), await api.createUser(), await api.createUser()];
    const reviewId = await insertReview(author.id);
    await comment(u, reviewId);
    await block(u, author.id);
    await block(viewer, u.id);
    const reportId = (await send(u, "review", reviewId)).body.id;

    const r = mode === "self"
      ? await request("DELETE", "/api/account", { token: u.token })
      : await request("DELETE", `/api/admin/users/${u.id}`, { token: admin.token });
    assert.equal(r.status, 200);

    const b = schema.userBlock;
    assert.equal((await db.select().from(b).where(eq(b.blockerId, u.id))).length, 0);
    // "self": the comments stay, so they must stay hidden from someone who blocked their author
    assert.equal((await db.select().from(b).where(and(eq(b.blockerId, viewer.id), eq(b.blockedId, u.id)))).length, mode === "self" ? 1 : 0);
    assert.equal((await get(`/api/reviews/${reviewId}/comments`, viewer.token)).body.total, 0);
    assert.equal((await get(`/api/reviews/${reviewId}/comments`)).body.total, mode === "self" ? 1 : 0);

    const item = (await get("/api/admin/reports?limit=100", moderator.token)).body.data.find((x: Item) => x.id === reportId);
    if (mode === "self") assert.deepEqual(item.reporter, { id: u.id, name: "Deleted Account" });
    else assert.equal(item, undefined);

    const n = (await comments(author))[0];
    assert.equal(n.payload.authorName, "Deleted Account");
    assert.equal(n.payload.reviewId, reviewId);
  });
}

test("authorDeleted tells a deleted account from someone who only uses its name", async () => {
  const [gone, namesake] = [await api.createUser(), await api.createUser({ name: "Deleted Account" })];
  const [byGone, byNamesake] = [await insertReview(gone.id), await insertReview(namesake.id)];
  for (const u of [gone, namesake]) await comment(u, byNamesake);
  const flags = (rows: any[], key: string) => Object.fromEntries(rows.map((r) => [r[key], [r.authorName, r.authorDeleted]]));

  assert.equal((await get(`/api/reviews/${byGone}`)).body.authorDeleted, false);
  assert.equal((await request("DELETE", "/api/account", { token: gone.token })).status, 200);

  for (const [id, deleted] of [[byGone, true], [byNamesake, false]] as const) {
    const r = (await get(`/api/reviews/${id}?include=comments`)).body;
    assert.deepEqual([r.authorName, r.authorDeleted], ["Deleted Account", deleted]);
  }
  const phoneId = (await get(`/api/reviews/${byGone}`)).body.smartphoneId;
  for (const query of ["", "&summary=1", "&summary=1&page=1"]) {
    const { body } = await get(`/api/reviews?smartphone_id=${phoneId}${query}`);
    assert.deepEqual(flags(body.data ?? body, "id")[byGone], ["Deleted Account", true], query);
  }
  const expected = { [gone.id]: ["Deleted Account", true], [namesake.id]: ["Deleted Account", false] };
  assert.deepEqual(flags((await get(`/api/reviews/${byNamesake}/comments`)).body.data, "authorId"), expected);
  assert.deepEqual(flags((await get(`/api/reviews/${byNamesake}?include=comments`)).body.comments.data, "authorId"), expected);

  const added = await request("POST", `/api/reviews/${byNamesake}/comments`, { token: namesake.token, body: { content: "again" } });
  assert.deepEqual([added.status, added.body.authorDeleted], [201, false]);
});
