import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());
const { removeAbandonedReviewImages } = await import("../src/services/reviewImageCleanup.js");
const { runDailyMaintenance } = await import("../src/services/maintenance.js");

const DAY = 24 * 3600 * 1000;
const user = await api.createUser();
const phone = api.createPhone(user.id);
const reviewId = randomUUID();
api.db.insert(api.schema.review).values({
  id: reviewId, authorId: user.id, smartphoneId: phone.id, title: "T", contentMarkdown: "x", status: "draft",
}).run();

function put(path: string, ageDays: number) {
  const full = join(api.dir, "storage", path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, "x");
  const t = new Date(Date.now() - ageDays * DAY);
  utimesSync(full, t, t);
}
const attach = (url: string) => api.db.insert(api.schema.reviewMedia)
  .values({ id: randomUUID(), reviewId, type: "photo", storageUrl: url, displayOrder: 0 }).run();
const P = "private/review-media";
const left = () => api.storedFiles().sort();
function clear() {
  api.db.delete(api.schema.reviewMedia).run();
  for (const f of api.storedFiles()) rmSync(join(api.dir, "storage", f));
}

test("removes old images nobody attached with their thumbnails, keeps new and attached ones", async () => {
  const keep = [
    // zapisane w recenzji: miniatury należą do oryginału, choć nie mają własnego wiersza
    `${P}/kept.jpg`, `${P}/kept.w480.webp`, `${P}/kept.w1280.webp`,
    `${P}/keptwebp.webp`, `${P}/keptwebp.w480.webp`, `${P}/keptwebp.w1280.webp`,
    `${P}/minio.png`, `${P}/minio.w480.webp`,
    `${P}/elsewhere.w480.webp`,                      // oryginał jest już w katalogu publicznym
    // młodsze niż 7 dni
    `${P}/new.jpg`, `${P}/new.w480.webp`,
    // inne katalogi nie są ruszane
    "private/photos/cam/old.jpg", "files/review-media/old.jpg", "private/videos/old.mp4",
  ];
  const drop = [
    `${P}/gone.jpg`, `${P}/gone.w480.webp`, `${P}/gone.w1280.webp`,
    `${P}/gonewebp.webp`, `${P}/gonewebp.w480.webp`,
    `${P}/gone.heic.jpg`,
    `${P}/lonely.w480.webp`, `${P}/broken.w480.webp.tmp`, `${P}/clip.mp4`,
  ];
  for (const f of [...keep, ...drop]) put(f, f.includes("/new.") ? 6.9 : 7.1);
  attach("storage://review-media/kept.jpg");
  attach("storage://review-media/keptwebp.webp");
  attach("minio://review-media/minio.png");
  attach("storage://review-media/elsewhere.jpg");
  attach("storage://photos/gone.jpg"); // ta sama nazwa w innym katalogu nie chroni pliku

  assert.equal(await removeAbandonedReviewImages(), drop.length);
  assert.deepEqual(left(), keep.sort());
  assert.equal(await removeAbandonedReviewImages(), 0);
  assert.equal(await removeAbandonedReviewImages(Date.now() + DAY), 2); // new.jpg i jego miniatura dzień później
  clear();
});

test("a real upload survives until it is 7 days old; the daily job removes it with its thumbnails", async () => {
  const up = async () => (await api.request("POST", "/api/upload/review-media/upload", { token: user.token, body: api.form(await api.jpeg(1500, 900)) })).body.objectKey as string;
  const saved = await up(), abandoned = await up();
  const r = await api.request("POST", "/api/reviews", {
    token: user.token, body: { smartphoneId: phone.id, title: "Draft", contentMarkdown: "text", mediaItems: [{ objectKey: saved }] },
  });
  assert.equal(r.status, 201);
  const of = (key: string) => left().filter((f) => f.includes(key.split(".")[0]!)).length;
  assert.deepEqual([of(saved), of(abandoned)], [3, 3]);
  assert.equal((await runDailyMaintenance(Date.now() + 6.9 * DAY))["reviewImages"], 0);
  await runDailyMaintenance(Date.now() + 7.1 * DAY);
  assert.deepEqual([of(saved), of(abandoned)], [3, 0]);
  clear();
});

test("an image attached while the job is running is kept", async () => {
  for (let i = 0; i < 300; i++) { put(`${P}/race${i}.jpg`, 8); put(`${P}/race${i}.w480.webp`, 8); }
  const job = removeAbandonedReviewImages();
  await new Promise((resolve) => setTimeout(resolve, 5)); // lista zapisanych obrazów jest już wczytana albo właśnie powstaje
  attach("storage://review-media/race299.jpg");
  attach("minio://review-media/race298.jpg");
  await job;
  assert.deepEqual(left().filter((f) => f.includes("/race")),
    [`${P}/race298.jpg`, `${P}/race298.w480.webp`, `${P}/race299.jpg`, `${P}/race299.w480.webp`]);
  clear();
});

test("asks the database a few times, not once per file", async () => {
  for (let i = 0; i < 1000; i++) put(`${P}/many${i}.jpg`, 8);
  const client = (api.db as unknown as { $client: { prepare: (sql: string) => unknown } }).$client;
  const prepare = client.prepare.bind(client);
  let queries = 0;
  client.prepare = (sql) => { queries++; return prepare(sql); };
  try {
    assert.equal(await removeAbandonedReviewImages(), 1000);
  } finally { client.prepare = prepare; }
  assert.ok(queries > 0 && queries < 50, `${queries} queries`);
  clear();
});
