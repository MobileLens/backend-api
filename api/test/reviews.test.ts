import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());
const { atomically } = await import("../src/db/atomically.js");
const { redirectPhone } = await import("../src/services/phoneRedirects.js");
beforeEach(() => api.resetLimits());

const author = await api.createUser({ name: "Author" });
const other = await api.createUser();
const reviewer = await api.createUser({ role: "reviewer" });
const moderator = await api.createUser({ role: "moderator" });
const admin = await api.createUser({ role: "admin" });
const phone = await api.createPhone(admin.id);

type Status = "draft" | "pending" | "published" | "hidden";
/** A review inserted directly into the database, in any state. */
async function insertReview(authorId: string, status: Status, over: Partial<typeof api.schema.review.$inferInsert> = {}) {
  const id = randomUUID();
  await api.db.insert(api.schema.review).values({ id, authorId, smartphoneId: phone.id, title: "T", contentMarkdown: "Text", status, ...over });
  await api.db.insert(api.schema.reviewSmartphone).values({ reviewId: id, smartphoneId: phone.id, position: 0 });
  return id;
}
const row = async (id: string) => (await api.db.select().from(api.schema.review).where(eq(api.schema.review.id, id)))[0];
const patch = (id: string, token: string, body: unknown) => api.request("PATCH", `/api/reviews/${id}`, { token, body });
const post = (token: string, body: object) =>
  api.request("POST", "/api/reviews", { token, body: { smartphoneId: phone.id, title: "Title", contentMarkdown: "Text", ...body } });
const get = (path: string, token?: string) => api.request("GET", path, { token });

test("who sees a review in each status", async () => {
  const seen: Record<Status, string[]> = {
    draft: ["author", "admin"], pending: ["author", "moderator", "admin"], hidden: ["author", "admin"],
    published: ["anonymous", "author", "other", "reviewer", "moderator", "admin"],
  };
  const viewers = { anonymous: undefined, author: author.token, other: other.token, reviewer: reviewer.token, moderator: moderator.token, admin: admin.token };
  for (const [status, allowed] of Object.entries(seen)) {
    const id = await insertReview(author.id, status as Status);
    for (const [who, token] of Object.entries(viewers)) {
      const r = await get(`/api/reviews/${id}`, token);
      assert.equal(r.status, allowed.includes(who) ? 200 : 404, `${who} reading a ${status} review`);
    }
    const listed = (await get(`/api/reviews?smartphone_id=${phone.id}`)).body.some((x: { id: string }) => x.id === id);
    assert.equal(listed, status === "published", `${status} in the public list`);
  }
  assert.equal((await get("/api/reviews/pending", reviewer.token)).status, 403);
  assert.equal((await get("/api/reviews/pending", moderator.token)).status, 200);
  assert.equal((await get("/api/reviews/hidden", moderator.token)).status, 403);
  assert.equal((await get("/api/reviews/hidden", admin.token)).status, 200);
});

test("who may change which status", async () => {
  const cases: [who: { id: string; token: string }, own: boolean, from: Status, to: Status, status: number, code?: string][] = [
    [author, true, "pending", "draft", 200],
    [author, true, "draft", "pending", 200],
    [author, true, "hidden", "pending", 200],
    [author, true, "pending", "published", 403, "STATUS_NOT_ALLOWED"],
    [author, true, "hidden", "draft", 403, "STATUS_NOT_ALLOWED"],
    [author, true, "published", "hidden", 403, "STATUS_NOT_ALLOWED"],
    [reviewer, true, "draft", "published", 200],
    [reviewer, true, "hidden", "published", 403, "STATUS_NOT_ALLOWED"],
    [other, false, "pending", "published", 403, "FORBIDDEN"],
    [reviewer, false, "pending", "published", 403, "FORBIDDEN"],
    [moderator, false, "pending", "published", 200],
    [moderator, false, "pending", "draft", 200],
    [moderator, false, "published", "draft", 409, "ALREADY_REVIEWED"],
    [moderator, false, "draft", "published", 409, "ALREADY_REVIEWED"],
    [moderator, false, "published", "hidden", 403, "STATUS_NOT_ALLOWED"],
    [moderator, false, "hidden", "published", 403, "STATUS_NOT_ALLOWED"],
    [admin, false, "published", "hidden", 200],
    [admin, false, "hidden", "published", 200],
  ];
  for (const [who, own, from, to, status, code] of cases) {
    const id = await insertReview(own ? who.id : author.id, from);
    const r = await patch(id, who.token, { status: to });
    const label = `${own ? "own" : "someone's"} ${from} -> ${to}`;
    assert.equal(r.status, status, label);
    if (code) assert.equal(r.body.code, code, label);
    assert.equal((await row(id))!.status, status === 200 ? to : from, label);
  }
});

test("a review hidden by the administrator can be published again only by moderation", async () => {
  const hide = async () => {
    const id = (await post(reviewer.token, {})).body.id as string;
    assert.equal((await patch(id, admin.token, { status: "hidden" })).status, 200);
    return id;
  };
  const refused = async (id: string) => {
    const r = await patch(id, reviewer.token, { status: "published" });
    assert.deepEqual([r.status, r.body.code], [403, "STATUS_NOT_ALLOWED"]);
    assert.equal((await get(`/api/reviews/${id}`)).status, 404);
  };
  for (const steps of [["pending"], ["pending", "draft"], ["pending", "draft", "pending"]]) {
    const id = await hide();
    for (const status of steps) assert.equal((await patch(id, reviewer.token, { status })).status, 200, status);
    await refused(id);
  }

  // editing the text or a moderator returning it to the author don't lift it either
  const id = await hide();
  assert.equal((await patch(id, reviewer.token, { status: "pending", contentMarkdown: "Corrected" })).body.status, "pending");
  assert.equal((await patch(id, moderator.token, { status: "draft" })).status, 200);
  await refused(id);

  // a moderator's approval does: from then on it is an ordinary review again
  assert.equal((await patch(id, reviewer.token, { status: "pending" })).status, 200);
  assert.equal((await patch(id, moderator.token, { status: "published" })).status, 200);
  assert.equal((await patch(id, reviewer.token, { status: "draft" })).status, 200);
  assert.equal((await patch(id, reviewer.token, { status: "published" })).status, 200);
});

test("the same holds for a review hidden before approval_required existed, and for one written by a moderator", async () => {
  for (const who of [reviewer, moderator]) {
    const id = await insertReview(who.id, "hidden", { approvalRequired: false });
    assert.equal((await get(`/api/reviews/${id}`, who.token)).body.approvalRequired, true);
    assert.equal((await patch(id, who.token, { status: "pending" })).status, 200);
    assert.equal((await patch(id, who.token, { status: "published" })).body.code, "STATUS_NOT_ALLOWED");
  }
  // a review that was never hidden is still the reviewer's to publish
  const id = await insertReview(reviewer.id, "pending");
  assert.equal((await patch(id, reviewer.token, { status: "published" })).status, 200);
});

test("approvalRequired tells the author and moderators, and nobody else, that moderation has to publish the review", async () => {
  const created = await post(reviewer.token, {});
  const id = created.body.id as string;
  assert.equal(created.body.approvalRequired, false);
  assert.ok(!("approvalRequired" in (await get(`/api/reviews/${id}`)).body));
  assert.ok(!("approvalRequired" in (await get(`/api/reviews/${id}`, other.token)).body));
  assert.equal((await get(`/api/reviews/${id}`, reviewer.token)).body.approvalRequired, false);
  assert.equal((await patch(id, admin.token, { status: "hidden" })).body.review.approvalRequired, true);
  assert.equal((await patch(id, reviewer.token, { status: "pending" })).body.review.approvalRequired, true);
  assert.equal((await get(`/api/reviews/${id}`, moderator.token)).body.approvalRequired, true);
  assert.equal((await patch(id, admin.token, { status: "published" })).body.review.approvalRequired, false);
});

test("content belongs to the author; a regular user's edit of a published review goes back to moderation", async () => {
  const id = await insertReview(author.id, "published");
  assert.equal((await patch(id, admin.token, { title: "Changed" })).status, 403);
  const r = await patch(id, author.token, { title: "  Changed  " });
  assert.equal(r.body.status, "pending");
  assert.equal(r.body.review.title, "Changed");
  // a title of only spaces doesn't clear the previous one
  await patch(id, author.token, { title: "   " });
  assert.equal((await row(id))!.title, "Changed");
});

test("new review: pending for a regular user, published for a reviewer", async () => {
  const a = await post(author.token, {});
  assert.equal(a.status, 201);
  assert.equal(a.body.status, "pending");
  assert.equal(a.body.statusReason, null);
  assert.equal((await post(reviewer.token, {})).body.status, "published");
  assert.equal((await api.request("POST", "/api/reviews", { body: {} })).status, 401);
});

test("title up to 256 and text up to 200,000 characters, in POST and PATCH", async () => {
  const fits = { title: ` ${"t".repeat(256)} `, contentMarkdown: "c".repeat(200_000) };
  const created = await post(author.token, fits);
  assert.equal(created.status, 201);
  assert.equal((await patch(created.body.id, author.token, fits)).status, 200);
  for (const [field, value] of [["title", "t".repeat(257)], ["contentMarkdown", "c".repeat(200_001)]] as const) {
    for (const r of [await post(author.token, { [field]: value }), await patch(created.body.id, author.token, { [field]: value })]) {
      assert.equal(r.status, 400);
      assert.equal(r.body.code, "INVALID_FIELD");
      assert.equal(r.body.field, field);
    }
  }
  assert.equal((await row(created.body.id))!.title.length, 256);
});

test("the 11th review of a day gets 429; a refused one does not count", async () => {
  const u = await api.createUser();
  assert.equal((await post(u.token, { title: "" })).status, 400);
  for (let i = 0; i < 10; i++) assert.equal((await post(u.token, {})).status, 201);
  await api.resetLimits();
  const r = await post(u.token, {});
  assert.equal(r.status, 429);
  assert.equal(r.body.code, "RATE_LIMITED");
  assert.ok(Number(r.headers.get("Retry-After")) > 0);
});

test("likes and edits together: 60 a minute, ten times as many for moderators", async () => {
  const id = await insertReview(author.id, "published");
  const u = await api.createUser();
  for (let i = 0; i < 30; i++) {
    assert.equal((await api.request("POST", `/api/reviews/${id}/like`, { token: u.token })).status, 200);
    assert.equal((await api.request("DELETE", `/api/reviews/${id}/like`, { token: u.token })).status, 200);
  }
  assert.equal((await api.request("POST", `/api/reviews/${id}/like`, { token: u.token })).status, 429);
  assert.equal((await patch(id, u.token, {})).status, 429);
  assert.equal((await api.request("DELETE", `/api/reviews/${id}`, { token: u.token })).status, 429);
  for (let i = 0; i < 61; i++) assert.equal((await api.request("POST", `/api/reviews/${id}/like`, { token: moderator.token })).status, 200);
});

test("review media: only photos, whatever the type and extension say", async () => {
  const id = await insertReview(author.id, "draft");
  const bad = [
    { objectKey: await api.waitingImage(), type: "video" },
    ...["a.mp4", "b.MOV", "c.webm"].flatMap((objectKey) => [{ objectKey }, { objectKey, type: "photo" }]),
    { objectKey: await api.waitingImage(), type: "gif" },
    { objectKey: "../secret.jpg" },
  ];
  for (const item of bad) {
    for (const r of [await post(author.token, { mediaItems: [item] }), await patch(id, author.token, { mediaItems: [item] })]) {
      assert.equal(r.status, 400, JSON.stringify(item));
      assert.equal(r.body.code, "INVALID_MEDIA");
    }
  }
  const missing = await patch(id, author.token, { mediaItems: [{ objectKey: "missing.jpg" }] });
  assert.equal(missing.status, 409);
  assert.equal(missing.body.code, "UPLOAD_NOT_FOUND");

  const objectKey = await api.waitingImage();
  const ok = await patch(id, author.token, { mediaItems: [{ objectKey }] });
  assert.equal(ok.body.review.media[0].type, "photo");
  const taken = await post(author.token, { mediaItems: [{ objectKey }] });
  assert.equal(taken.status, 409);
});

test("an uploaded photo is private until the review is published, and again after it is hidden", async () => {
  const up = await api.request("POST", "/api/upload/review-media/upload", { token: author.token, body: api.form(await api.jpeg(600, 400)) });
  assert.equal(up.status, 201, up.text);
  assert.equal(up.body.type, "photo");
  const key = up.body.objectKey as string;
  const created = await post(author.token, { mediaItems: [{ objectKey: key, type: "photo" }] });
  assert.equal(created.status, 201);
  const id = created.body.id as string;
  const media = async (token?: string) => (await get(`/api/reviews/${id}`, token)).body.media[0];

  const pending = await media(moderator.token);
  const link = new URL(pending.url);
  assert.match(link.pathname, /^\/api\/media\/private\/review-media\//);
  assert.equal((await get(link.pathname + link.search)).status, 200);
  assert.equal((await get(link.pathname)).status, 403);
  assert.equal((await get(`${link.pathname}?exp=${link.searchParams.get("exp")}&sig=${"0".repeat(64)}`)).status, 403);
  const publicly = async (name = key) => (await get(`/media/review-media/${name}`)).status;
  const thumb = `${key.split(".")[0]}.w480.webp`;
  assert.deepEqual([await publicly(), await publicly(thumb)], [404, 404]);

  await patch(id, moderator.token, { status: "published" });
  assert.equal((await media()).url, `http://localhost/media/review-media/${key}`);
  assert.deepEqual([await publicly(), await publicly(thumb)], [200, 200]);

  await patch(id, admin.token, { status: "hidden" });
  assert.match((await media(author.token)).url, /\/api\/media\/private\//);
  assert.deepEqual([await publicly(), await publicly(thumb)], [404, 404]);

  await api.request("DELETE", `/api/reviews/${id}`, { token: author.token });
  // only the original stays, for 28 days in the trash
  assert.deepEqual((await api.storedFiles()).filter((f) => f.includes(key.split(".")[0]!)), [`trash/review-media/${key}`]);
});

test("a moderator's reason reaches the author and moderators only", async () => {
  const id = await insertReview(author.id, "pending");
  const r = await patch(id, moderator.token, { status: "draft", reason: "  Photos are blurry  " });
  assert.equal(r.status, 200);
  assert.equal(r.body.review.statusReason, "Photos are blurry");
  // notifications from the same second have no fixed order, so we search by review
  const told = async (status: Status) => (await get("/api/notifications?limit=100", author.token)).body.data
    .find((x: { payload: { reviewId: string; status: string } }) => x.payload.reviewId === id && x.payload.status === status);
  const n = await told("draft");
  assert.equal(n.type, "review_status");
  assert.deepEqual(n.payload, { reviewId: id, status: "draft", reason: "Photos are blurry" });

  assert.equal((await get(`/api/reviews/${id}`, author.token)).body.statusReason, "Photos are blurry");
  for (const query of ["", "?summary=1", "?page=1&summary=1"]) {
    const list = (await get(`/api/reviews/mine${query}`, author.token)).body;
    assert.equal((list.data ?? list).find((x: { id: string }) => x.id === id).statusReason, "Photos are blurry");
  }
  const exported = (await get("/api/account/export", author.token)).body.reviews.find((x: { id: string }) => x.id === id);
  assert.equal(exported.statusReason, "Photos are blurry");

  // the author submitting again doesn't change the reason; the moderator sees it in the queue
  await patch(id, author.token, { status: "pending", reason: "because I say so" });
  assert.equal((await row(id))!.statusReason, "Photos are blurry");
  const queued = (await get("/api/reviews/pending?summary=1", moderator.token)).body.find((x: { id: string }) => x.id === id);
  assert.equal(queued.statusReason, "Photos are blurry");

  const published = await patch(id, moderator.token, { status: "published" });
  assert.equal(published.body.review.statusReason, null);
  assert.deepEqual((await told("published")).payload, { reviewId: id, status: "published" });
});

test("statusReason is missing from what everybody else gets", async () => {
  // a state the API never creates itself: published with a reason; checks that the field doesn't leak from public lists
  const id = await insertReview(author.id, "published", { statusReason: "secret" });
  const stranger = await api.createUser({ role: "reviewer" }); // without one's own reviews in the list
  for (const token of [undefined, other.token, stranger.token]) {
    for (const path of [`/api/reviews/${id}`, `/api/reviews/${id}?include=comments`, `/api/reviews?smartphone_id=${phone.id}`,
      `/api/reviews?smartphone_id=${phone.id}&summary=1`, `/api/reviews?smartphone_id=${phone.id}&page=1`]) {
      const r = await get(path, token);
      assert.equal(r.status, 200);
      assert.ok(r.text.includes(id), path);
      assert.ok(!/statusReason|secret/.test(r.text), path);
    }
  }
  assert.equal((await get(`/api/reviews/${id}`, moderator.token)).body.statusReason, "secret");
});

test("reason: too long or not text is refused, a decision without one clears the old, an author's is ignored", async () => {
  const id = await insertReview(author.id, "pending");
  for (const reason of ["r".repeat(501), 5, {}]) {
    const r = await patch(id, moderator.token, { status: "draft", reason });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "INVALID_FIELD");
    assert.equal(r.body.field, "reason");
  }
  assert.equal((await row(id))!.status, "pending");
  assert.equal((await patch(id, moderator.token, { status: "draft", reason: "r".repeat(500) })).status, 200);
  await patch(id, admin.token, { status: "hidden" });
  assert.equal((await row(id))!.statusReason, null);

  const own = await insertReview(reviewer.id, "published");
  for (const [status, reason] of [["draft", "mine"], ["pending", 5]]) {
    assert.equal((await patch(own, reviewer.token, { status, reason })).status, 200);
    assert.equal((await row(own))!.statusReason, null);
  }
});

test("a review approved while its author's edit was on the way is not overwritten", async () => {
  const id = await insertReview(author.id, "pending");
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  // the author's request body arrives only after the review is approved
  const body = new ReadableStream({
    async start(ctrl) { await waiting; ctrl.enqueue(new TextEncoder().encode(JSON.stringify({ contentMarkdown: "Swapped" }))); ctrl.close(); },
  });
  const edit = api.app.request(`/api/reviews/${id}`, {
    method: "PATCH", body, duplex: "half", headers: { Authorization: `Bearer ${author.token}`, "Content-Type": "application/json", "Content-Length": "29" },
  } as RequestInit);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await patch(id, moderator.token, { status: "published" })).status, 200);
  release();
  assert.equal((await edit).status, 409);
  assert.equal((await row(id))!.contentMarkdown, "Text");
  assert.equal((await row(id))!.status, "published");
});

test("a merged phone's old id still finds its reviews and can still be reviewed", async () => {
  const oldId = randomUUID();
  const target = await api.createPhone(admin.id);
  await atomically(["catalogue"], async (w) => redirectPhone(w, oldId, target.id));
  const created = await post(reviewer.token, { smartphoneId: undefined, smartphoneIds: [oldId, target.id] });
  assert.equal(created.status, 201, created.text);
  assert.deepEqual(created.body.smartphoneIds, [target.id]);
  assert.deepEqual((await get(`/api/reviews?smartphone_id=${oldId}`)).body.map((r: { id: string }) => r.id), [created.body.id]);
  assert.equal((await post(reviewer.token, { smartphoneId: randomUUID() })).body.code, "SMARTPHONE_NOT_FOUND");
});

test("one uploaded image sent in two reviews at once ends up in exactly one", async () => {
  for (let i = 0; i < 10; i++) {
    await api.resetLimits();
    const objectKey = await api.waitingImage();
    const r = await Promise.all([1, 2, 3].map(() => post(moderator.token, { mediaItems: [{ objectKey }] })));
    assert.deepEqual(r.map((x) => x.status).sort(), [201, 409, 409]);
    const url = `storage://review-media/${objectKey}`;
    assert.equal((await api.db.select().from(api.schema.reviewMedia).where(eq(api.schema.reviewMedia.storageUrl, url))).length, 1);
  }
});

test("an image of somebody else's review can't be attached: neither its thumbnail nor its address in the old notation", async () => {
  const [victim, other] = [await api.createUser(), await api.createUser()];
  const id = await insertReview(victim.id, "draft");
  const thumb = `${randomUUID()}.w1280.webp`, key = await api.waitingImage();
  const mediaId = randomUUID();
  await api.db.insert(api.schema.reviewMedia).values({ id: mediaId, reviewId: id, type: "photo", storageUrl: `minio://review-media/${key}`, displayOrder: 0 });
  const before = await api.storedFiles();
  assert.deepEqual((await post(other.token, { mediaItems: [{ objectKey: thumb }] })).body.code, "INVALID_MEDIA");
  assert.equal((await post(other.token, { mediaItems: [{ objectKey: key }] })).status, 409);
  // the owner can still point to their image by its key: the same row and file stay
  const own = await patch(id, victim.token, { mediaItems: [{ objectKey: key }] });
  assert.equal(own.status, 200, own.text);
  assert.equal(own.body.review.media[0].id, mediaId);
  assert.deepEqual(await api.storedFiles(), before);
});
