import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { env as workerEnv } from "./cloudflare-workers.js";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());
const { signedUrl } = await import("../src/lib/storage.js");
const { PER_ADDRESS } = await import("../src/lib/limits.js");

const TEXT = "0123456789";
/** A public file with ten known bytes; returns its path. */
async function publicFile(ext = "jpg", content = TEXT): Promise<string> {
  const key = `device-images/${randomUUID()}.${ext}`;
  await api.media.put(key, content);
  return `/media/${key}`;
}
const get = (path: string, range?: string) => api.request("GET", path, range ? { headers: { Range: range } } : {});

/** The R2 operations made by `run`: they are what R2 charges for. */
async function operations(run: () => Promise<unknown>): Promise<string[]> {
  const env = workerEnv as unknown as { MEDIA: R2Bucket };
  const media = env.MEDIA;
  const names: string[] = [];
  env.MEDIA = new Proxy(media, {
    get(target, name) {
      const value = Reflect.get(target, name) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => { names.push(String(name)); return value.apply(target, args) as unknown; };
    },
  });
  try { await run(); } finally { env.MEDIA = media; }
  return names;
}

test("an image costs one R2 read, whole or in part, public or private", async () => {
  const path = await publicFile();
  const key = `${randomUUID()}.jpg`;
  await api.media.put(`review-media/${key}`, TEXT);
  const link = signedUrl(`storage://review-media/${key}`)!.replace("http://localhost:3000", "");
  for (const url of [path, link]) {
    for (const [range, status] of [[undefined, 200], ["bytes=0-3", 206], ["bytes=-3", 206]] as const) {
      const made = await operations(async () => assert.equal((await get(url, range)).status, status));
      assert.deepEqual(made, ["get"], `${url} ${range}`);
    }
  }
  assert.deepEqual(await operations(() => api.request("HEAD", path)), ["head"]);
  assert.deepEqual(await operations(() => get(`/media/device-images/${randomUUID()}.jpg`)), ["get"]);
});

test("a missing thumbnail serves the original, cached briefly, without checking the original first", async () => {
  const path = await publicFile("png");
  const thumb = path.replace(".png", ".w512.webp");
  const made = await operations(async () => {
    const r = await get(thumb);
    assert.deepEqual([r.status, r.text, r.headers.get("Content-Type"), r.headers.get("Cache-Control")], [200, TEXT, "image/png", "public, max-age=300"]);
  });
  assert.deepEqual(made, ["get", "list", "get"]);

  const part = await get(thumb, "bytes=2-4");
  assert.deepEqual([part.status, part.text, part.headers.get("Content-Range")], [206, "234", "bytes 2-4/10"]);
  const past = await get(thumb, "bytes=10-");
  assert.deepEqual([past.status, past.headers.get("Content-Range")], [416, "bytes */10"]);
  const head = await api.request("HEAD", thumb);
  assert.deepEqual([head.status, head.headers.get("Content-Length"), head.headers.get("Content-Type")], [200, "10", "image/png"]);
});

test("byte ranges: from the start, the middle and the end, and longer than the file", async () => {
  const path = await publicFile();
  for (const [range, text, contentRange] of [
    ["bytes=0-3", "0123", "bytes 0-3/10"],
    ["bytes=4-", "456789", "bytes 4-9/10"],
    ["bytes=8-500", "89", "bytes 8-9/10"],
    ["bytes=-3", "789", "bytes 7-9/10"],
    ["bytes=-500", TEXT, "bytes 0-9/10"],
    ["bytes=0-", TEXT, "bytes 0-9/10"],
    ["bytes=8-99999999999999999999999", "89", "bytes 8-9/10"],
    ["bytes=-99999999999999999999999", TEXT, "bytes 0-9/10"],
  ] as const) {
    const r = await get(path, range);
    assert.deepEqual([r.status, r.text, r.headers.get("Content-Range"), r.headers.get("Content-Length")], [206, text, contentRange, String(text.length)], range);
  }
  for (const range of ["bytes=-", "bytes=0-1,4-5", "lines=0-3", "bytes=a-b"]) {
    const r = await get(path, range);
    assert.deepEqual([r.status, r.text, r.headers.get("Content-Range")], [200, TEXT, null], range);
  }
});

test("a range outside the file gets 416 with the file's size", async () => {
  const path = await publicFile();
  for (const range of ["bytes=10-", "bytes=50-60", "bytes=-0", "bytes=5-2", "bytes=99999999999999999999999-"]) {
    const r = await get(path, range);
    assert.deepEqual([r.status, r.text, r.headers.get("Content-Range")], [416, "", "bytes */10"], range);
  }
  const empty = await get(await publicFile("jpg", ""), "bytes=0-");
  assert.deepEqual([empty.status, empty.headers.get("Content-Range")], [416, "bytes */0"]);
  assert.equal((await get(`/media/device-images/${randomUUID()}.jpg`, "bytes=50-60")).status, 404);
});

test("a storage error is a 500, not a 416", async () => {
  const path = await publicFile();
  const env = workerEnv as unknown as { MEDIA: R2Bucket };
  const media = env.MEDIA;
  env.MEDIA = { get: () => Promise.reject(new Error("get: We encountered an internal error. Please try again. (10001)")) } as unknown as R2Bucket;
  try { assert.equal((await get(path, "bytes=0-3")).status, 500); } finally { env.MEDIA = media; }
});

test("public files have their own limit per address, checked before the database and storage", async () => {
  await api.resetLimits();
  const path = await publicFile();
  const ip = "203.0.113.20";
  // addresses of no file count too; they are quick, because they don't reach the database
  for (let i = 0; i < PER_ADDRESS.publicMedia - 1; i++) assert.equal((await api.request("GET", "/media/nothing", { ip })).status, 404);
  assert.equal((await api.request("GET", path, { ip })).status, 200);

  for (const method of ["GET", "HEAD"]) {
    const made = await operations(async () => {
      const r = await api.request(method, path, { ip, headers: { Origin: "http://localhost:5173" } });
      assert.equal(r.status, 429);
      assert.equal(r.headers.get("Retry-After"), "60");
      assert.equal(r.headers.get("Access-Control-Allow-Origin"), "http://localhost:5173");
      if (method === "GET") assert.equal(r.body.code, "RATE_LIMITED");
    });
    assert.deepEqual(made, []);
  }
  // other addresses, the API and signed links are counted separately
  assert.equal((await api.request("GET", path, { ip: "203.0.113.21" })).status, 200);
  assert.equal((await api.request("GET", "/api/brands", { ip })).status, 200);
  assert.equal((await api.request("GET", "/api/media/private/photos/x.jpg", { ip })).status, 403);
  await api.resetLimits();
  assert.equal((await api.request("GET", path, { ip })).status, 200);
});

test("an unknown address is not limited on public files", async () => {
  await api.resetLimits();
  for (let i = 0; i <= PER_ADDRESS.publicMedia; i++) assert.equal((await get("/media/nothing")).status, 404);
});
