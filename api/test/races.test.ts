import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { startApi } from "./helpers.js";

// Requests during which someone else changes the same thing. `slow` sends the headers at once but the body only after
// running `meanwhile`, as on a slow connection, so the order of events is always the same.
const api = await startApi();
after(() => api.close());
const { db, schema } = api;
const { giveBackDaily, takeDaily } = await import("../src/services/dailyUsage.js");
const { runDailyMaintenance } = await import("../src/services/maintenance.js");
beforeEach(() => api.resetLimits());

const admin = await api.createUser({ role: "admin" });
const mod = await api.createUser({ role: "moderator" });

async function slow(method: string, path: string, token: string, body: object, meanwhile: () => unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const stream = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      await new Promise((r) => setTimeout(r, 40)); // the request gets as far as waiting for the body
      await meanwhile();
      ctrl.enqueue(bytes);
      ctrl.close();
    },
  });
  const res = await api.app.request(path, {
    method, body: stream, duplex: "half", headers: {
      Authorization: `Bearer ${token}`, "Content-Type": "application/json",
      "Content-Length": String(bytes.length), // without a length the whole body is received before the endpoint starts working
    },
  } as RequestInit);
  return { status: res.status, body: await res.json() as any };
}
const ok = async (p: ReturnType<typeof api.request>) => { const r = await p; assert.ok(r.status < 300, `${r.status} ${r.text}`); return r.body; };

const images = (n: number) => Promise.all(Array.from({ length: n }, async () => ({ objectKey: await api.waitingImage() })));
const newReview = (token: string, smartphoneId: string, over: object = {}) =>
  ok(api.request("POST", "/api/reviews", { token, body: { smartphoneId, title: "Title", contentMarkdown: "Text", ...over } }));
const reviewRow = async (id: string) => (await db.select().from(schema.review).where(eq(schema.review.id, id)))[0]!;

test("a review edited while it is being approved is not published", async () => {
  const author = await api.createUser();
  const { id } = await newReview(author.token, (await api.createPhone(admin.id)).id);
  const r = await slow("PATCH", `/api/reviews/${id}`, mod.token, { status: "published" }, () =>
    ok(api.request("PATCH", `/api/reviews/${id}`, { token: author.token, body: { contentMarkdown: "Something else" } })));
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "ALREADY_REVIEWED");
  assert.equal((await reviewRow(id)).status, "pending");
  // returning it to the author publishes nothing, so it doesn't need another look
  assert.equal((await slow("PATCH", `/api/reviews/${id}`, mod.token, { status: "draft" }, () =>
    ok(api.request("PATCH", `/api/reviews/${id}`, { token: author.token, body: { title: "New title" } })))).status, 200);
});

test("a review hidden and submitted again while its author is publishing it is not published", async () => {
  const author = await api.createUser({ role: "reviewer" });
  const { id } = await newReview(author.token, (await api.createPhone(admin.id)).id);
  const set = (token: string, status: string) => ok(api.request("PATCH", `/api/reviews/${id}`, { token, body: { status } }));
  await set(author.token, "pending");
  const r = await slow("PATCH", `/api/reviews/${id}`, author.token, { status: "published" }, async () => {
    await set(admin.token, "hidden");
    await set(author.token, "pending"); // the same status as when the request began
  });
  assert.deepEqual([r.status, r.body.code], [409, "ALREADY_REVIEWED"]);
  assert.equal((await reviewRow(id)).status, "pending");
});

test("logos of one brand changed at once: only the file of the saved one stays", async () => {
  const { brandId } = await api.createPhone(admin.id, { brandName: "Many Logos" });
  const logos = await Promise.all(Array.from({ length: 5 }, () => api.picture()));
  await Promise.all(logos.map((l) => ok(api.request("PATCH", `/api/brands/${brandId}`, { token: mod.token, body: { logoUrl: l.url } }))));
  const saved = (await db.select().from(schema.brand).where(eq(schema.brand.id, brandId)))[0]!.logoUrl;
  for (const l of logos) assert.equal(await l.inStorage(), l.url === saved);
});

test("a phone merged or deleted while a review with photos is saved never gives a 500", async () => {
  for (let i = 0; i < 8; i++) {
    await api.resetLimits();
    const target = (await api.createPhone(admin.id)).id, source = (await api.createPhone(admin.id)).id;
    const [saved] = await Promise.all([
      api.request("POST", "/api/reviews", { token: mod.token, body: { smartphoneId: source, title: "T", contentMarkdown: "x", mediaItems: await images(30) } }),
      new Promise((r) => setTimeout(r, i)).then(() =>
        i % 2 ? api.request("POST", `/api/smartphones/${target}/merge`, { token: admin.token, body: { sourceId: source } })
              : api.request("DELETE", `/api/smartphones/${source}`, { token: admin.token })),
    ]);
    assert.ok([201, 404].includes(saved.status), `${saved.status} ${saved.text}`);
    if (i % 2) {
      assert.equal(saved.status, 201);
      assert.equal((await reviewRow(saved.body.id)).smartphoneId, target);
    }
  }
});

test("hiding a review while its images are being published leaves them private", async () => {
  const phone = (await api.createPhone(admin.id)).id;
  for (let i = 0; i < 6; i++) {
    await api.resetLimits();
    const items = await images(20);
    const { id } = await newReview((await api.createUser()).token, phone, { mediaItems: items });
    await Promise.all([
      ok(api.request("PATCH", `/api/reviews/${id}`, { token: mod.token, body: { status: "published" } })),
      (async () => {
        while ((await reviewRow(id)).status !== "published") await new Promise((r) => setImmediate(r));
        await ok(api.request("PATCH", `/api/reviews/${id}`, { token: admin.token, body: { status: "hidden" } }));
      })(),
    ]);
    assert.equal((await reviewRow(id)).status, "hidden");
    const files = await api.storedFiles();
    for (const { objectKey } of items) assert.ok(files.includes(`review-media/${objectKey}`));
    assert.equal((await api.request("GET", `/media/review-media/${items[0]!.objectKey}`)).status, 404);
  }
});

test("two saves by the same author can't bring back an image whose file is gone", async () => {
  const author = await api.createUser();
  const { id } = await newReview(author.token, (await api.createPhone(admin.id)).id, { mediaItems: await images(2) });
  const media = await db.select().from(schema.reviewMedia).where(eq(schema.reviewMedia.reviewId, id));
  const more = await images(20);
  const save = (mediaItems: object[]) => api.request("PATCH", `/api/reviews/${id}`, { token: author.token, body: { mediaItems } });
  await Promise.all([save([{ id: media[0]!.id }]), save([{ id: media[0]!.id }, { id: media[1]!.id }, ...more])]);
  const files = await api.storedFiles();
  for (const m of await db.select().from(schema.reviewMedia).where(eq(schema.reviewMedia.reviewId, id))) {
    assert.ok(files.includes(m.storageUrl.replace("storage://", "")), m.storageUrl);
  }
});

test("a comment whose author or review disappears while it is being sent is refused and leaves no name", async () => {
  const author = await api.createUser();
  const phone = (await api.createPhone(admin.id)).id;
  const published = async () => {
    const { id } = await newReview(author.token, phone);
    await db.update(schema.review).set({ status: "published" }).where(eq(schema.review.id, id));
    return id;
  };
  const leaving = await api.createUser({ name: "Leaving Person" });
  const a = await published();
  assert.equal((await slow("POST", `/api/reviews/${a}/comments`, leaving.token, { content: "Hi" }, () =>
    ok(api.request("DELETE", "/api/account", { token: leaving.token })))).status, 401);
  assert.equal((await db.select().from(schema.reviewComment).where(eq(schema.reviewComment.reviewId, a))).length, 0);
  assert.ok(!JSON.stringify(await db.select().from(schema.notification)).includes("Leaving Person"));

  const b = await published();
  assert.equal((await slow("POST", `/api/reviews/${b}/comments`, mod.token, { content: "Hi" }, () =>
    ok(api.request("DELETE", `/api/reviews/${b}`, { token: author.token })))).status, 404);
});

test("moderators editing or approving the same camera at once don't lose each other's changes", async () => {
  const u = await api.createUser();
  const phone = (await api.createPhone(admin.id)).id;
  for (const path of ["", "/review"]) {
    const id = await api.createCamera(phone, u.id, { status: "pending", focalLengthMm: path ? 5 : 9 });
    const r = await slow("PATCH", `/api/cameras/${id}${path}`, mod.token, { status: "approved", pixelPitchUm: 2 }, () =>
      ok(api.request("PATCH", `/api/cameras/${id}`, { token: admin.token, body: { aperture: 2.8 } })));
    assert.equal(r.status, 200);
    const cam = (await db.select().from(schema.camera).where(eq(schema.camera.id, id)))[0]!;
    assert.deepEqual([cam.aperture, cam.pixelPitchUm], [2.8, 2]);
  }
  const gone = await api.createCamera(phone, u.id);
  assert.equal((await slow("PATCH", `/api/cameras/${gone}`, mod.token, { videoModes: [{ widthPx: 1920, heightPx: 1080, fpsMax: 60 }] }, () =>
    ok(api.request("DELETE", `/api/cameras/${gone}`, { token: mod.token })))).status, 404);
});

test("a phone is deleted completely or not at all, also when another one is merged into it meanwhile", async () => {
  const u = await api.createUser();
  for (let i = 0; i < 8; i++) {
    const target = (await api.createPhone(admin.id)).id, source = (await api.createPhone(admin.id)).id;
    await api.createCamera(target, u.id); await api.createCamera(source, u.id);
    const r = await Promise.all([
      api.request("DELETE", `/api/smartphones/${target}`, { token: admin.token }),
      api.request("POST", `/api/smartphones/${target}/merge`, { token: admin.token, body: { sourceId: source } }),
    ]);
    assert.ok(r.every((x) => x.status === 200 || x.status === 404), r.map((x) => x.text).join());
    assert.equal((await db.select().from(schema.smartphone).where(eq(schema.smartphone.id, target))).length, 0);
  }
  assert.deepEqual(await db.all(sql`PRAGMA foreign_key_check`), []);
});

test("a daily use goes back to its own day", async () => {
  const u = await api.createUser();
  await takeDaily(u, "review", { day: "2026-01-01" });
  await takeDaily(u, "review", { day: "2026-01-02" });
  await giveBackDaily(u.id, "review", "2026-01-01");
  assert.deepEqual((await db.select().from(schema.dailyUsage).where(eq(schema.dailyUsage.userId, u.id))).map((x) => [x.day, x.count]).sort(),
    [["2026-01-01", 0], ["2026-01-02", 1]]);
});

test("daily maintenance removes everything that is due in batches", async () => {
  const u = await api.createUser();
  const old = Math.floor(Date.now() / 1000) - 400 * 24 * 3600;
  await db.run(sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12000)
    INSERT INTO notification (id, user_id, type, payload, created_at) SELECT 'old' || i, ${u.id}, 'role_changed', '{}', ${old} FROM n`);
  const removed = await runDailyMaintenance();
  assert.equal(removed["notifications"], 12000);
  assert.equal((await api.request("GET", "/api/account/export", { token: u.token })).status, 200); // the valid session stays
});

test("two merges and an edit of the same phone at once: every answer is true and nothing is lost", async () => {
  const u = await api.createUser();
  for (let i = 0; i < 6; i++) {
    const [target, a, b] = [await api.createPhone(admin.id), await api.createPhone(admin.id), await api.createPhone(admin.id)];
    const cams = [await api.createCamera(a.id, u.id, { focalLengthMm: 4 }), await api.createCamera(b.id, u.id, { focalLengthMm: 8 })];
    const merge = (sourceId: string) => api.request("POST", `/api/smartphones/${target.id}/merge`, { token: admin.token, body: { sourceId } });
    const r = await Promise.all([merge(a.id), merge(b.id),
      api.request("PATCH", `/api/smartphones/${target.id}`, { token: mod.token, body: { modelName: `Renamed ${i}` } })]);
    assert.deepEqual(r.map((x) => x.status), [200, 200, 200], r.map((x) => x.text).join());
    assert.equal((await db.select().from(schema.smartphone).where(eq(schema.smartphone.id, target.id)))[0]!.modelName, `Renamed ${i}`);
    for (const id of cams) assert.equal((await db.select().from(schema.camera).where(eq(schema.camera.id, id)))[0]!.smartphoneId, target.id);
    for (const old of [a.id, b.id]) assert.equal((await api.request("GET", `/api/smartphones/${old}`)).body.id, target.id);
  }
});

test("a camera approved by two moderators at once is approved once, with one notification", async () => {
  const u = await api.createUser();
  const id = await api.createCamera((await api.createPhone(admin.id)).id, u.id, { status: "pending" });
  const approve = (token: string) => api.request("PATCH", `/api/cameras/${id}/review`, { token, body: { status: "approved" } });
  const r = await Promise.all([approve(mod.token), approve(admin.token)]);
  assert.deepEqual(r.map((x) => x.status).sort(), [200, 409], r.map((x) => x.text).join());
  assert.equal((await db.select().from(schema.notification).where(eq(schema.notification.userId, u.id))).length, 1);
});
