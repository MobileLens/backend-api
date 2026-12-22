import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { startApi } from "./helpers.js";

// Żądania, w trakcie których ktoś inny zmienia to samo. `slow` wysyła nagłówki od razu, a treść dopiero po wykonaniu
// `meanwhile` - tak jak na wolnym łączu - więc kolejność zdarzeń jest zawsze taka sama.
const api = await startApi();
after(() => api.close());
const { db, schema } = api;
const { resetAllCounters, hit, exhausted } = await import("../src/lib/rateLimit.js");
const { backfillBrandKeys } = await import("../src/services/backfills.js");
const { giveBackDaily, takeDaily } = await import("../src/services/dailyUsage.js");
const { runDailyMaintenance } = await import("../src/services/maintenance.js");
beforeEach(() => resetAllCounters());

const admin = await api.createUser({ role: "admin" });
const mod = await api.createUser({ role: "moderator" });

async function slow(method: string, path: string, token: string, body: object, meanwhile: () => unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const stream = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      await new Promise((r) => setTimeout(r, 40)); // żądanie dochodzi do czekania na treść
      await meanwhile();
      ctrl.enqueue(bytes);
      ctrl.close();
    },
  });
  const res = await api.app.request(path, {
    method, body: stream, duplex: "half", headers: {
      Authorization: `Bearer ${token}`, "Content-Type": "application/json",
      "Content-Length": String(bytes.length), // bez długości cała treść jest odbierana, zanim zacznie działać endpoint
    },
  } as RequestInit);
  return { status: res.status, body: await res.json() as any };
}
const ok = async (p: ReturnType<typeof api.request>) => { const r = await p; assert.ok(r.status < 300, `${r.status} ${r.text}`); return r.body; };

const storage = (visibility: string) => join(api.dir, "storage", visibility, "review-media");
function images(n: number): { objectKey: string }[] {
  mkdirSync(storage("private"), { recursive: true });
  return Array.from({ length: n }, () => {
    const objectKey = `${randomUUID()}.jpg`;
    writeFileSync(join(storage("private"), objectKey), "x");
    return { objectKey };
  });
}
const newReview = (token: string, smartphoneId: string, over: object = {}) =>
  ok(api.request("POST", "/api/reviews", { token, body: { smartphoneId, title: "Title", contentMarkdown: "Text", ...over } }));
const reviewRow = (id: string) => db.select().from(schema.review).where(eq(schema.review.id, id)).all()[0]!;

test("a review edited while it is being approved is not published", async () => {
  const author = await api.createUser();
  const { id } = await newReview(author.token, api.createPhone(admin.id).id);
  const r = await slow("PATCH", `/api/reviews/${id}`, mod.token, { status: "published" }, () =>
    ok(api.request("PATCH", `/api/reviews/${id}`, { token: author.token, body: { contentMarkdown: "Something else" } })));
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "ALREADY_REVIEWED");
  assert.equal(reviewRow(id).status, "pending");
  // zwrócenie autorowi nie publikuje niczego, więc nie wymaga ponownego obejrzenia
  assert.equal((await slow("PATCH", `/api/reviews/${id}`, mod.token, { status: "draft" }, () =>
    ok(api.request("PATCH", `/api/reviews/${id}`, { token: author.token, body: { title: "New title" } })))).status, 200);
});

test("a phone merged or deleted while a review with photos is saved never gives a 500", async () => {
  for (let i = 0; i < 8; i++) {
    resetAllCounters();
    const target = api.createPhone(admin.id).id, source = api.createPhone(admin.id).id;
    const [saved] = await Promise.all([
      api.request("POST", "/api/reviews", { token: mod.token, body: { smartphoneId: source, title: "T", contentMarkdown: "x", mediaItems: images(30) } }),
      new Promise((r) => setTimeout(r, i)).then(() =>
        i % 2 ? api.request("POST", `/api/smartphones/${target}/merge`, { token: admin.token, body: { sourceId: source } })
              : api.request("DELETE", `/api/smartphones/${source}`, { token: admin.token })),
    ]);
    assert.ok([201, 404].includes(saved.status), `${saved.status} ${saved.text}`);
    if (i % 2) {
      assert.equal(saved.status, 201);
      assert.equal(reviewRow(saved.body.id).smartphoneId, target);
    }
  }
});

test("hiding a review while its images are being published leaves them private", async () => {
  const phone = api.createPhone(admin.id).id;
  for (let i = 0; i < 6; i++) {
    resetAllCounters();
    const items = images(20);
    const { id } = await newReview((await api.createUser()).token, phone, { mediaItems: items });
    await Promise.all([
      ok(api.request("PATCH", `/api/reviews/${id}`, { token: mod.token, body: { status: "published" } })),
      (async () => {
        while (reviewRow(id).status !== "published") await new Promise((r) => setImmediate(r));
        await ok(api.request("PATCH", `/api/reviews/${id}`, { token: admin.token, body: { status: "hidden" } }));
      })(),
    ]);
    assert.equal(reviewRow(id).status, "hidden");
    const files = api.storedFiles();
    for (const { objectKey } of items) {
      assert.ok(files.includes(`private/review-media/${objectKey}`));
      assert.ok(!files.includes(`files/review-media/${objectKey}`));
    }
  }
});

test("two saves by the same author can't bring back an image whose file is gone", async () => {
  const author = await api.createUser();
  const { id } = await newReview(author.token, api.createPhone(admin.id).id, { mediaItems: images(2) });
  const media = db.select().from(schema.reviewMedia).where(eq(schema.reviewMedia.reviewId, id)).all();
  const save = (mediaItems: object[]) => api.request("PATCH", `/api/reviews/${id}`, { token: author.token, body: { mediaItems } });
  await Promise.all([save([{ id: media[0]!.id }]), save([{ id: media[0]!.id }, { id: media[1]!.id }, ...images(20)])]);
  const files = api.storedFiles();
  for (const m of db.select().from(schema.reviewMedia).where(eq(schema.reviewMedia.reviewId, id)).all()) {
    assert.ok(files.includes(m.storageUrl.replace("storage://", "private/")), m.storageUrl);
  }
});

test("a comment whose author or review disappears while it is being sent is refused and leaves no name", async () => {
  const author = await api.createUser();
  const phone = api.createPhone(admin.id).id;
  const published = async () => {
    const { id } = await newReview(author.token, phone);
    db.update(schema.review).set({ status: "published" }).where(eq(schema.review.id, id)).run();
    return id;
  };
  const leaving = await api.createUser({ name: "Leaving Person" });
  const a = await published();
  assert.equal((await slow("POST", `/api/reviews/${a}/comments`, leaving.token, { content: "Hi" }, () =>
    ok(api.request("DELETE", "/api/account", { token: leaving.token })))).status, 401);
  assert.equal(db.select().from(schema.reviewComment).where(eq(schema.reviewComment.reviewId, a)).all().length, 0);
  assert.ok(!JSON.stringify(db.select().from(schema.notification).all()).includes("Leaving Person"));

  const b = await published();
  assert.equal((await slow("POST", `/api/reviews/${b}/comments`, mod.token, { content: "Hi" }, () =>
    ok(api.request("DELETE", `/api/reviews/${b}`, { token: author.token })))).status, 404);
});

test("moderators editing or approving the same camera at once don't lose each other's changes", async () => {
  const u = await api.createUser();
  const phone = api.createPhone(admin.id).id;
  for (const path of ["", "/review"]) {
    const id = api.createCamera(phone, u.id, { status: "pending", focalLengthMm: path ? 5 : 9 });
    const r = await slow("PATCH", `/api/cameras/${id}${path}`, mod.token, { status: "approved", pixelPitchUm: 2 }, () =>
      ok(api.request("PATCH", `/api/cameras/${id}`, { token: admin.token, body: { aperture: 2.8 } })));
    assert.equal(r.status, 200);
    const cam = db.select().from(schema.camera).where(eq(schema.camera.id, id)).all()[0]!;
    assert.deepEqual([cam.aperture, cam.pixelPitchUm], [2.8, 2]);
  }
  const gone = api.createCamera(phone, u.id);
  assert.equal((await slow("PATCH", `/api/cameras/${gone}`, mod.token, { videoModes: [{ widthPx: 1920, heightPx: 1080, fpsMax: 60 }] }, () =>
    ok(api.request("DELETE", `/api/cameras/${gone}`, { token: mod.token })))).status, 404);
});

test("a phone is deleted completely or not at all, also when another one is merged into it meanwhile", async () => {
  const u = await api.createUser();
  for (let i = 0; i < 8; i++) {
    const target = api.createPhone(admin.id).id, source = api.createPhone(admin.id).id;
    api.createCamera(target, u.id); api.createCamera(source, u.id);
    const r = await Promise.all([
      api.request("DELETE", `/api/smartphones/${target}`, { token: admin.token }),
      api.request("POST", `/api/smartphones/${target}/merge`, { token: admin.token, body: { sourceId: source } }),
    ]);
    assert.ok(r.every((x) => x.status === 200 || x.status === 404), r.map((x) => x.text).join());
    assert.equal(db.select().from(schema.smartphone).where(eq(schema.smartphone.id, target)).all().length, 0);
  }
  assert.deepEqual(db.all(sql`PRAGMA foreign_key_check`), []);
});

test("brand keys heal after an older version renamed a brand, and duplicates without a key are still found", async () => {
  const u = await api.createUser();
  const brandOf = async (brandName: string, modelName: string) =>
    (await ok(api.request("POST", "/api/smartphones", { token: u.token, body: { brandName, modelName } }))).brandId as string;
  const apple = await brandOf("Apple", "One");
  db.update(schema.brand).set({ name: "Pear" }).where(eq(schema.brand.id, apple)).run();
  assert.equal(backfillBrandKeys(), 1);
  assert.equal(backfillBrandKeys(), 0);
  assert.equal(await brandOf("PEAR", "Two"), apple);
  assert.notEqual(await brandOf("Apple", "Three"), apple);

  const duplicate = randomUUID();
  db.insert(schema.brand).values({ id: duplicate, name: "nothing" }).run();
  assert.equal(await brandOf("Nothing", "Phone 1"), duplicate);
  assert.equal((await api.request("GET", "/api/smartphones/by-model?model=Phone%201&brand=NOTHING")).status, 200);
});

test("many addresses can't push out account counters, and a daily use goes back to its own day", async () => {
  hit("sign-in someone", { max: 1, windowMs: 60_000 });
  for (let i = 0; i < 50_100; i++) hit(`api ip:${i}`, { max: 1, windowMs: 60_000 });
  assert.notEqual(exhausted("sign-in someone", { max: 1, windowMs: 60_000 }), null);

  const u = await api.createUser();
  takeDaily(u, "review", { day: "2026-01-01" });
  takeDaily(u, "review", { day: "2026-01-02" });
  giveBackDaily(u.id, "review", "2026-01-01");
  assert.deepEqual(db.select().from(schema.dailyUsage).where(eq(schema.dailyUsage.userId, u.id)).all().map((x) => [x.day, x.count]).sort(),
    [["2026-01-01", 0], ["2026-01-02", 1]]);
});

test("daily maintenance removes everything that is due in batches and lets requests in between", async () => {
  const u = await api.createUser();
  const old = Math.floor(Date.now() / 1000) - 400 * 24 * 3600;
  db.run(sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12000)
    INSERT INTO notification (id, user_id, type, payload, created_at) SELECT 'old' || i, ${u.id}, 'role_changed', '{}', ${old} FROM n`);
  let turns = 0;
  const timer = setInterval(() => turns++, 0);
  const removed = await runDailyMaintenance();
  clearInterval(timer);
  assert.equal(removed["notifications"], 12000);
  assert.ok(turns >= 2, `${turns} turns`);
  assert.equal((await api.request("GET", "/api/account/export", { token: u.token })).status, 200); // ważna sesja zostaje
});
