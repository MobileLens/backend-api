import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());
const { removeAbandonedReviewImages } = await import("../src/services/reviewImageCleanup.js");
const { runDailyMaintenance } = await import("../src/services/maintenance.js");

const DAY = 24 * 3600 * 1000;
const user = await api.createUser();
const phone = await api.createPhone(user.id);
const reviewId = randomUUID();
await api.db.insert(api.schema.review).values({
  id: reviewId, authorId: user.id, smartphoneId: phone.id, title: "T", contentMarkdown: "x", status: "draft",
});

const daysAgo = (n: number) => new Date(Date.now() - n * DAY);
const attach = (url: string) => api.db.insert(api.schema.reviewMedia)
  .values({ id: randomUUID(), reviewId, type: "photo", storageUrl: url, displayOrder: 0 });
const inUse = async () => (await api.storedFiles()).filter((f) => !f.startsWith("trash/"));

test("removes images nobody attached for 7 days, keeps newer and attached ones", async () => {
  const [gone, fresh, attached] = [await api.waitingImage("jpg", daysAgo(7.1)), await api.waitingImage("jpg", daysAgo(6.9)), await api.waitingImage("jpg", daysAgo(9))];
  await attach(`storage://review-media/${attached}`);
  assert.equal(await removeAbandonedReviewImages(), 1);
  assert.deepEqual(await inUse(), [fresh, attached].map((k) => `review-media/${k}`).sort());
  assert.ok((await api.storedFiles()).includes(`trash/review-media/${gone}`));
  assert.equal(await removeAbandonedReviewImages(), 0);
  assert.equal(await removeAbandonedReviewImages(Date.now() + DAY), 1);
});

test("a real upload survives until it is 7 days old; the daily job removes it with its thumbnails", async () => {
  const up = async () => (await api.request("POST", "/api/upload/review-media/upload", { token: user.token, body: api.form(await api.jpeg(1500, 900)) })).body.objectKey as string;
  const saved = await up(), abandoned = await up();
  const r = await api.request("POST", "/api/reviews", {
    token: user.token, body: { smartphoneId: phone.id, title: "Draft", contentMarkdown: "text", mediaItems: [{ objectKey: saved }] },
  });
  assert.equal(r.status, 201);
  const of = async (key: string) => (await inUse()).filter((f) => f.includes(key.split(".")[0]!)).length;
  assert.deepEqual([await of(saved), await of(abandoned)], [3, 3]);
  assert.equal((await runDailyMaintenance(Date.now() + 6.9 * DAY))["reviewImages"], 0);
  await runDailyMaintenance(Date.now() + 7.1 * DAY);
  assert.deepEqual([await of(saved), await of(abandoned)], [3, 0]);
});

test("a review saved while the job is running has its image or is refused", async () => {
  const user = await api.createUser(); // the "week later" cleanup deleted the previous one's sessions
  for (let i = 0; i < 8; i++) {
    const objectKey = await api.waitingImage("jpg", daysAgo(8));
    const [r] = await Promise.all([
      api.request("POST", "/api/reviews", { token: user.token, body: { smartphoneId: phone.id, title: "T", contentMarkdown: "x", mediaItems: [{ objectKey }] } }),
      new Promise((resolve) => setTimeout(resolve, i * 4)).then(() => removeAbandonedReviewImages()),
    ]);
    assert.ok([201, 409].includes(r.status), r.text);
    assert.equal((await inUse()).includes(`review-media/${objectKey}`), r.status === 201);
  }
});

test("removes more images than fit in one batch", async () => {
  await Promise.all(Array.from({ length: 250 }, () => api.waitingImage("jpg", daysAgo(8))));
  assert.equal(await removeAbandonedReviewImages(), 250);
});
