import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { hashPassword } from "better-auth/crypto";
import { Miniflare } from "miniflare";
import sharp from "sharp";
import { applyMigrations } from "./miniflare.js";

// The built Worker (`cf build`) in Cloudflare's real runtime (workerd), over real HTTP. The other tests
// run the code in Node, so they can't see anything that works differently in a Worker.

const API = join(import.meta.dirname, "..");
execFileSync(process.execPath, [join(API, "node_modules/cf/bin/cf"), "build", "--mode", "development"], { cwd: API, stdio: ["ignore", "ignore", "inherit"] });
const OUT = join(API, ".cloudflare/output/v1/workers/default");
const { env, triggers, name, compatibilityDate, compatibilityFlags, placement } = JSON.parse(readFileSync(join(OUT, "worker.config.json"), "utf8"));

let log = "";
const mf = new Miniflare({
  handleStructuredLogs: ({ message }: { message: string }) => { log += `${message}\n`; },
  workers: [{
    config: {
      name, compatibilityDate, compatibilityFlags,
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: readFileSync(join(OUT, "bundle/index.js"), "utf8") } } },
      env: { ...env, DB: { type: "d1", id: "db" }, BETTER_AUTH_SECRET: { type: "text", value: "test-secret-test-secret-test-secret" } },
    },
  }],
} as ConstructorParameters<typeof Miniflare>[0]);
after(() => mf.dispose());

const base = (await mf.ready).origin;
const db = (await mf.getD1Database("DB")) as unknown as D1Database;
const media = (await mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
await applyMigrations(db);

const MB = 1024 * 1024;
const PASSWORD = "Test1234!pass";
const UPLOAD = "/api/upload/review-media/upload";
const post = (path: string, body: unknown, token?: string) => fetch(base + path, {
  method: "POST", headers: { "Content-Type": "application/json", Origin: "https://mobilens.tech", ...(token && { Authorization: `Bearer ${token}` }) }, body: JSON.stringify(body),
});
const signUp = async (email: string) => {
  const res = await post("/api/auth/sign-up/email", { email, password: PASSWORD, name: "Someone" });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return JSON.parse(text) as { token: string; user: { id: string } };
};
const upload = async (token: string, file: Uint8Array) => {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(file)]), "photo.jpg");
  return fetch(base + UPLOAD, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });
};
const jpeg = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: "#884422" } }).jpeg().toBuffer();
const me = await signUp("someone@example.com");

test("/health answers and a page outside the API goes to the website", async () => {
  const res = await fetch(`${base}/health`);
  assert.deepEqual([res.status, ((await res.json()) as any).status], [200, "ok"]);
  const page = await fetch(`${base}/account`, { redirect: "manual" });
  assert.ok(page.headers.get("location")?.startsWith("https://mobilens.tech/"), String(page.headers.get("location")));
});

// Found on staging: in a Worker that Cloudflare runs away from where the request arrives, limit() always answers "success".
// The local runtime doesn't do that, so only the setting can be checked here.
test("the Worker has no placement, because the per-minute limits don't work with it", () => {
  assert.ok(Object.values(env as Record<string, { type: string }>).some((b) => b.type === "rate-limit"));
  assert.equal(placement, undefined);
});

test("accounts: a session works, and so does a password stored by the old Node server", async () => {
  const session = await fetch(`${base}/api/auth/get-session`, { headers: { Authorization: `Bearer ${me.token}` } });
  assert.equal(((await session.json()) as any).user.id, me.user.id);

  const old = await signUp("old@example.com");
  await db.prepare("UPDATE account SET password = ? WHERE user_id = ?").bind(await hashPassword("From the VPS 1!"), old.user.id).run();
  assert.equal((await post("/api/auth/sign-in/email", { email: "old@example.com", password: PASSWORD })).status, 401);
  assert.equal((await post("/api/auth/sign-in/email", { email: "old@example.com", password: "From the VPS 1!" })).status, 200);
});

test("a photo gets thumbnails, and signed links serve it, also in parts", async () => {
  const res = await upload(me.token, await jpeg(1500, 1000));
  const text = await res.text();
  assert.equal(res.status, 201, text);
  const { url, thumbUrl, widthPx, heightPx } = JSON.parse(text);
  assert.deepEqual([widthPx, heightPx], [1500, 1000]);
  const here = (link: string) => base + new URL(link).pathname + new URL(link).search;
  const thumb = await fetch(here(thumbUrl));
  assert.deepEqual([thumb.status, thumb.headers.get("content-type")], [200, "image/webp"]);
  assert.equal((await sharp(Buffer.from(await thumb.arrayBuffer())).metadata()).width, 480);
  const part = await fetch(here(url), { headers: { Range: "bytes=0-1" } });
  assert.deepEqual([part.status, [...new Uint8Array(await part.arrayBuffer())]], [206, [0xff, 0xd8]]);
});

test("public files: whole, in parts, and a range outside the file, with an address that is counted", async () => {
  await media.put("device-images/range.jpg", "0123456789");
  const get = async (range?: string) => {
    const res = await fetch(`${base}/media/device-images/range.jpg`, { headers: { "CF-Connecting-IP": "203.0.113.30", ...(range && { Range: range }) } });
    return [res.status, await res.text(), res.headers.get("content-range")];
  };
  assert.deepEqual(await get(), [200, "0123456789", null]);
  assert.deepEqual(await get("bytes=8-500"), [206, "89", "bytes 8-9/10"]);
  assert.deepEqual(await get("bytes=-3"), [206, "789", "bytes 7-9/10"]);
  assert.deepEqual(await get("bytes=10-"), [416, "", "bytes */10"]);
  const head = await fetch(`${base}/media/device-images/range.jpg`, { method: "HEAD" });
  assert.deepEqual([head.status, head.headers.get("content-length")], [200, "10"]);
});

test("a photo of almost 60 MB goes through R2 in parts and is stored whole", async () => {
  const small = await jpeg(64, 48);
  const file = Buffer.concat([small.subarray(0, -2), Buffer.alloc(59 * MB, 0x11), small.subarray(-2)]);
  const res = await upload(me.token, file);
  const text = await res.text();
  assert.equal(res.status, 201, text);
  const key = `review-media/${JSON.parse(text).objectKey}`;
  assert.equal((await media.head(key))!.size, file.length);
  const tail = await (await media.get(key, { range: { suffix: 1000 } }))!.arrayBuffer();
  assert.ok(Buffer.from(tail).equals(file.subarray(-1000)));
  assert.deepEqual((await media.list({ prefix: "tmp/" })).objects, []);
});

test("a bug report from a guest with a screenshot and a camera report, and staff can open both", async () => {
  const sent = await post("/api/bug-reports", { source: "android", kind: "wrong_specs", description: "The main lens has a wrong aperture" });
  const { id, uploadToken } = (await sent.json()) as { id: string; uploadToken: string };
  assert.equal(sent.status, 201);
  const attach = async (path: string, file: Uint8Array | string) => {
    const form = new FormData();
    form.append("file", new Blob([typeof file === "string" ? file : new Uint8Array(file)]), "file");
    const res = await fetch(`${base}/api/upload/bug-reports/${id}/${path}`, { method: "POST", headers: { "X-Upload-Token": uploadToken }, body: form });
    return [res.status, await res.text()];
  };
  const camera = "android.lens.info.availableApertures: 1.7 – zażółć\n".repeat(20_000); // about 1 MB
  assert.deepEqual(await attach("screenshots/1", await jpeg(300, 600)), [201, '{"ok":true}']);
  assert.deepEqual(await attach("camera-report", camera), [201, '{"ok":true}']);

  // not a new account: more sign-ups in a row are refused
  const role = (name: string) => db.prepare("UPDATE user SET role = ? WHERE id = ?").bind(name, me.user.id).run();
  await role("moderator");
  const list = await fetch(`${base}/api/admin/bug-reports`, { headers: { Authorization: `Bearer ${me.token}` } });
  await role("user");
  const [report] = ((await list.json()) as { data: any[] }).data;
  const here = (link: string) => fetch(base + new URL(link).pathname + new URL(link).search);
  assert.equal((await sharp(Buffer.from(await (await here(report.screenshots[0].url)).arrayBuffer())).metadata()).width, 300);
  assert.equal(await (await here(report.cameraReportUrl)).text(), camera);
});

test("a too large upload is refused while the client is still sending, and the next request works", async () => {
  const status = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(base + UPLOAD, {
      method: "POST", headers: { Authorization: `Bearer ${me.token}`, "Content-Type": "multipart/form-data; boundary=x", "Content-Length": 80 * MB },
    }, (res) => { res.resume(); resolve(res.statusCode!); req.destroy(); });
    req.on("error", reject);
    req.write(Buffer.alloc(64 * 1024));
  });
  assert.equal(status, 413);
  assert.equal((await fetch(`${base}/health`)).status, 200);
});

test("both scheduled jobs run: views are added every 5 minutes, old counters go once a day", async () => {
  const id = randomUUID();
  await db.batch([
    db.prepare("INSERT INTO brand (id, name, name_key, sort_key, created_at) VALUES ('b1', 'Samsung', 'samsung', 'samsung', 0)"),
    db.prepare("INSERT INTO smartphone (id, brand_id, added_by, model_name, sort_key, created_at) VALUES (?, 'b1', ?, 'Galaxy S25', 'galaxy s25', 0)").bind(id, me.user.id),
    db.prepare("INSERT INTO counter (key, count, reset_at) VALUES ('old', 1, 1)"),
  ]);
  const view = await fetch(`${base}/api/smartphones/${id}/view`, { method: "POST" });
  assert.equal(view.status, 200, await view.text());
  const views = async () => (await db.prepare("SELECT view_count AS n FROM smartphone WHERE id = ?").bind(id).first<{ n: number }>())!.n;
  assert.equal(await views(), 0);

  const crons = triggers.map((t: { schedule: string }) => t.schedule) as string[];
  assert.equal(crons.length, 2);
  const worker = await mf.getWorker();
  for (const cron of crons) assert.equal((await worker.scheduled({ cron, scheduledTime: new Date() })).outcome, "ok");
  assert.equal(await views(), 1);
  const trending = await (await fetch(`${base}/api/smartphones?sort=trending`)).json() as { data: { id: string; recentViewCount: number }[] };
  assert.deepEqual(trending.data.map((p) => [p.id, p.recentViewCount]), [[id, 1]]);
  assert.equal(await db.prepare("SELECT 1 FROM counter WHERE key = 'old'").first(), null);
  assert.doesNotMatch(log, /\[cron\]/);
});

test("with the settings we deploy, a phone picture needs its source, author and licence", async () => {
  const mod = await signUp("moderator@example.com");
  await db.prepare("UPDATE user SET role = 'moderator' WHERE id = ?").bind(mod.user.id).run();
  const phone = { brandName: "Google", modelName: "Pixel 9", imageUrl: "https://example.com/1.jpg" };
  const refused = await post("/api/smartphones", phone, mod.token);
  const { code, field } = (await refused.json()) as { code: string; field: string };
  assert.deepEqual([refused.status, code, field], [400, "MISSING_FIELDS", "imageSourceUrl"]);
  const added = await post("/api/smartphones", { ...phone, imageSourceUrl: "https://example.com", imageAuthor: "Ann", imageLicence: "CC BY" }, mod.token);
  assert.equal(added.status, 201, await added.text());
});

test("the request log has the path but never the query string", async () => {
  await fetch(`${base}/api/smartphones?q=secret-q`);
  await fetch(`${base}/api/media/private/photos/x.jpg?exp=1&sig=secret-sig`);
  await fetch(`${base}/api/auth/verify-email?token=secret-token`, { redirect: "manual" });
  for (const path of ["/api/smartphones", "/api/media/private/photos/x.jpg", "/api/auth/verify-email"]) {
    for (let i = 0; i < 40 && !log.includes(`GET ${path} `); i++) await new Promise((r) => setTimeout(r, 25));
    assert.match(log, new RegExp(`GET ${path} \\d{3} `));
  }
  assert.doesNotMatch(log, /secret-(q|sig|token)/);
});
