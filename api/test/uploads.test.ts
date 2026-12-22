import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { serve } from "@hono/node-server";
import sharp from "sharp";
import { and, eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

const api = await startApi();
const server = serve({ fetch: api.app.fetch, port: 0, hostname: "127.0.0.1" }) as Server;
await new Promise<void>((resolve) => { if (server.listening) resolve(); else server.once("listening", () => resolve()); });
const port = (server.address() as AddressInfo).port;
after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  api.close();
});

const { signedUrl } = await import("../src/lib/storage.js");
const MB = 1024 * 1024;
const REVIEW = "/api/upload/review-media/upload";
const PHOTO = "/api/upload/photo/upload";
const DEVICE = "/api/upload/device-image/upload";

const owner = await api.createUser();
const phone = api.createPhone(owner.id);
const cameraId = api.createCamera(phone.id, owner.id);
const photoFields = { cameraId, widthPx: 64, heightPx: 48 };

const ftyp = (brand: string) => {
  const b = Buffer.alloc(64);
  b.writeUInt32BE(24, 0);
  b.write("ftyp" + brand, 4, "ascii");
  return b;
};
const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(60)]);
const uploadUsage = (userId: string) => api.db.select().from(api.schema.dailyUsage)
  .where(and(eq(api.schema.dailyUsage.userId, userId), eq(api.schema.dailyUsage.action, "upload"))).all()[0];
function setUsage(userId: string, count: number, bytes: number) {
  const day = new Date().toISOString().slice(0, 10);
  api.db.insert(api.schema.dailyUsage).values({ userId, day, action: "upload", count, bytes })
    .onConflictDoUpdate({ target: [api.schema.dailyUsage.userId, api.schema.dailyUsage.day, api.schema.dailyUsage.action], set: { count, bytes } }).run();
}
const local = (url: string) => url.replace("http://localhost:3000", "");
const tmpFiles = () => api.storedFiles().filter((f) => f.startsWith("tmp/"));

/** Treść multipart jako jeden bufor (do żądań z Content-Length i przez prawdziwy serwer). */
function multipart(file: Buffer, fields: Record<string, string | number> = {}) {
  const boundary = "----test" + randomUUID();
  const head = Object.entries(fields).map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join("")
    + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`;
  return { type: `multipart/form-data; boundary=${boundary}`, body: Buffer.concat([Buffer.from(head), file, Buffer.from(`\r\n--${boundary}--\r\n`)]) };
}

test("a JPEG and a HEIC review image get 201 with type photo", async () => {
  const jpg = await api.request("POST", REVIEW, { token: owner.token, body: api.form(await api.jpeg(2000, 1000)) });
  assert.equal(jpg.status, 201);
  assert.equal(jpg.body.type, "photo");
  assert.match(jpg.body.objectKey, /\.jpg$/);
  assert.deepEqual([jpg.body.widthPx, jpg.body.heightPx], [2000, 1000]);
  assert.ok(jpg.body.thumbUrl && jpg.body.mediumUrl);

  const heic = await api.request("POST", REVIEW, { token: owner.token, body: api.form(ftyp("heic"), {}, "IMG_1.HEIC") });
  assert.equal(heic.status, 201);
  assert.equal(heic.body.type, "photo");
  assert.match(heic.body.objectKey, /\.heic$/);
  assert.equal(heic.body.thumbUrl, null);

  const photo = await api.request("POST", PHOTO, { token: owner.token, body: api.form(await api.jpeg(), photoFields) });
  assert.equal(photo.status, 201);
  assert.equal(photo.body.status, "pending");
});

test("PNG, WebP, GIF and AVIF are accepted", async () => {
  const img = sharp({ create: { width: 40, height: 30, channels: 3, background: "#123456" } });
  for (const [ext, file] of [
    ["png", await img.clone().png().toBuffer()], ["webp", await img.clone().webp().toBuffer()],
    ["gif", await img.clone().gif().toBuffer()], ["avif", await img.clone().avif({ effort: 0 }).toBuffer()],
  ] as const) {
    const r = await api.request("POST", REVIEW, { token: owner.token, body: api.form(file) });
    assert.equal(r.status, 201, ext);
    assert.ok(r.body.objectKey.endsWith(`.${ext}`), ext);
    assert.equal(r.body.thumbUrl !== null, ext !== "avif", ext); // AVIF jak HEIC: bez miniatur
  }
});

test("videos are refused on every upload route, also renamed to .jpg", async () => {
  const mod = await api.createUser({ role: "moderator" });
  const before = api.storedFiles();
  const videos: Record<string, Buffer> = {
    "a.mp4": ftyp("isom"), "b.mp4": ftyp("mp42"), "c.mov": ftyp("qt  "), "d.3gp": ftyp("3gp4"), "e.webm": webm, "renamed.jpg": ftyp("isom"),
  };
  for (const [name, file] of Object.entries(videos)) {
    for (const [path, fields] of [[REVIEW, {}], [PHOTO, photoFields], [DEVICE, {}]] as const) {
      const r = await api.request("POST", path, { token: mod.token, body: api.form(file, fields, name) });
      assert.equal(r.status, 400, `${path} ${name}`);
      assert.equal(r.body.code, "UNSUPPORTED_MEDIA_TYPE");
      assert.doesNotMatch(r.body.error, /MP4|MOV|WebM/);
    }
  }
  assert.deepEqual(api.storedFiles(), before);
});

test("the video upload route is gone", async () => {
  const r = await api.request("POST", "/api/upload/video/upload", { token: owner.token, body: api.form(ftyp("isom"), { ...photoFields, fps: 30 }) });
  assert.equal(r.status, 404);
});

test("uploads need an account, and a device image a moderator", async () => {
  const file = await api.jpeg();
  assert.equal((await api.request("POST", REVIEW, { body: api.form(file) })).status, 401);
  assert.equal((await api.request("POST", PHOTO, { body: api.form(file, photoFields) })).status, 401);
  assert.equal((await api.request("POST", DEVICE, { token: owner.token, body: api.form(file) })).status, 403);
  const mod = await api.createUser({ role: "moderator" });
  assert.equal((await api.request("POST", DEVICE, { token: mod.token, body: api.form(file) })).status, 201);
  assert.equal(uploadUsage(mod.id), undefined); // zdjęcia katalogowe nie zużywają limitu użytkownika
});

test("a file of exactly 60 MB passes, one byte more gets 413, with and without Content-Length", async () => {
  const u = await api.createUser();
  const file = Buffer.alloc(60 * MB + 1);
  (await api.jpeg()).copy(file); // reszta to dane doklejone za obrazem
  for (const withLength of [true, false]) {
    for (const [size, status] of [[60 * MB, 201], [60 * MB + 1, 413]] as const) {
      const m = multipart(file.subarray(0, size));
      const headers: Record<string, string> = { "Content-Type": m.type };
      if (withLength) headers["Content-Length"] = String(m.body.length);
      const r = await api.request("POST", REVIEW, { token: u.token, headers, body: m.body });
      assert.equal(r.status, status, `${size} bytes, Content-Length: ${withLength}`);
      if (status === 413) assert.equal(r.body.code, "FILE_TOO_LARGE");
    }
  }
  assert.deepEqual(tmpFiles(), []);
});

test("a request over 61 MB is refused by its Content-Length without using the daily limit", async () => {
  const u = await api.createUser();
  const m = multipart(await api.jpeg());
  const r = await api.request("POST", REVIEW, {
    token: u.token, headers: { "Content-Type": m.type, "Content-Length": String(3 * 1024 * MB) }, body: m.body,
  });
  assert.equal(r.status, 413);
  assert.equal(uploadUsage(u.id), undefined);
});

test("a request without Content-Length is cut off once it passes 61 MB, and its bytes count", async () => {
  const u = await api.createUser();
  const { type, body } = multipart(await api.jpeg());
  let sent = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(ctrl) { ctrl.enqueue(sent === 0 ? body.subarray(0, body.length - 60) : new Uint8Array(MB)); sent++; },
  });
  const res = await api.app.request(REVIEW, {
    method: "POST", headers: { Authorization: `Bearer ${u.token}`, "Content-Type": type }, body: endless, duplex: "half",
  } as RequestInit);
  assert.equal(res.status, 413);
  assert.ok(sent < 70, `read ${sent} MB`);
  assert.ok(uploadUsage(u.id)!.bytes > 61 * MB);
  assert.deepEqual(tmpFiles(), []);
});

test("the 101st file of a day gets 429 with the time left, shared by both routes; failed uploads count", async () => {
  const u = await api.createUser();
  setUsage(u.id, 98, 0);
  assert.equal((await api.request("POST", REVIEW, { token: u.token, body: api.form(webm) })).status, 400);
  assert.equal((await api.request("POST", PHOTO, { token: u.token, body: api.form(await api.jpeg(), photoFields) })).status, 201);
  for (const [path, fields] of [[REVIEW, {}], [PHOTO, photoFields]] as const) {
    const r = await api.request("POST", path, { token: u.token, body: api.form(await api.jpeg(), fields) });
    assert.equal(r.status, 429);
    assert.equal(r.body.code, "RATE_LIMITED");
    const wait = Number(r.headers.get("Retry-After"));
    assert.ok(wait > 0 && wait <= 24 * 3600);
  }
  assert.equal(uploadUsage(u.id)!.count, 100);
  assert.equal((await api.request("POST", REVIEW, { token: owner.token, body: api.form(await api.jpeg()) })).status, 201);
});

test("2 GB a day: counted from Content-Length, or from the received bytes when it is missing", async () => {
  const u = await api.createUser();
  const m = multipart(await api.jpeg());
  const send = (withLength: boolean) => api.request("POST", REVIEW, {
    token: u.token, body: m.body, headers: { "Content-Type": m.type, ...(withLength ? { "Content-Length": String(m.body.length) } : {}) },
  });
  assert.equal((await send(true)).status, 201);
  assert.equal(uploadUsage(u.id)!.bytes, m.body.length);
  assert.equal((await send(false)).status, 201);
  assert.equal(uploadUsage(u.id)!.bytes, 2 * m.body.length);

  setUsage(u.id, 5, 2 * 1024 * MB - m.body.length + 1);
  assert.equal((await send(true)).status, 429);
  assert.equal((await send(false)).status, 429); // nieznany rozmiar rezerwuje największy dozwolony (61 MB)
  setUsage(u.id, 5, 2 * 1024 * MB - 150 * MB);
  const r = await Promise.all([1, 2, 3, 4].map(() => send(false)));
  assert.deepEqual(r.map((x) => x.status).sort(), [201, 201, 429, 429]); // równoległe też nie przekroczą limitu
  assert.equal(uploadUsage(u.id)!.bytes, 2 * 1024 * MB - 150 * MB + 2 * m.body.length);

  setUsage(u.id, 5, 2 * 1024 * MB);
  assert.equal((await send(true)).status, 429);

  api.db.update(api.schema.user).set({ role: "moderator" }).where(eq(api.schema.user.id, u.id)).run();
  assert.equal((await send(true)).status, 201); // moderator ma dziesięć razy więcej
});

/** Wysyła żądanie przez prawdziwe połączenie; `stopAfter` zrywa je po tylu bajtach. */
function overHttp(token: string, m: { type: string; body: Buffer }, stopAfter?: number) {
  return new Promise<{ status: number; body: any } | null>((resolve, reject) => {
    const req = httpRequest({
      port, host: "127.0.0.1", method: "POST", path: REVIEW,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": m.type, "Content-Length": m.body.length },
    }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (d) => parts.push(d));
      res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(parts).toString()) }));
    });
    req.on("error", (err) => (stopAfter === undefined ? reject(err) : resolve(null)));
    if (stopAfter === undefined) req.end(m.body);
    else req.write(m.body.subarray(0, stopAfter), () => setTimeout(() => req.destroy(), 100));
  });
}

test("a refusal sent before the body is read reaches a client that is still sending", async () => {
  const u = await api.createUser();
  setUsage(u.id, 100, 0);
  const r = await overHttp(u.token, multipart(Buffer.alloc(30 * MB)));
  assert.equal(r?.status, 429);
  assert.equal(r?.body.code, "RATE_LIMITED");
  assert.equal((await api.request("GET", "/health")).status, 200);
});

test("an upload cut off half way leaves no temporary file", async () => {
  const u = await api.createUser();
  const file = Buffer.alloc(5 * MB);
  (await api.jpeg()).copy(file);
  const cut = overHttp(u.token, multipart(file), 3 * MB);
  await sleep(60);
  const during = readdirSync(join(api.dir, "storage", "tmp")).length;
  assert.equal(await cut, null);
  for (let i = 0; i < 40 && readdirSync(join(api.dir, "storage", "tmp")).length > 0; i++) await sleep(50);
  assert.equal(during, 1); // plik tymczasowy naprawdę powstał
  assert.deepEqual(readdirSync(join(api.dir, "storage", "tmp")), []);
  assert.equal(uploadUsage(u.id)!.count, 1);
});

test("a GIF with very large dimensions is stored without thumbnails", async () => {
  const gif = await sharp({ create: { width: 9000, height: 9000, channels: 3, background: "#123456" } }).gif({ effort: 1 }).toBuffer();
  assert.ok(gif.length < MB);
  const r = await api.request("POST", REVIEW, { token: owner.token, body: api.form(gif) });
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.widthPx, r.body.heightPx], [9000, 9000]);
  assert.equal(r.body.thumbUrl, null);
  assert.equal(r.body.mediumUrl, null);
});

test("a JPEG with very many segments is handled quickly", async () => {
  const jpg = await api.jpeg();
  const junk = Buffer.alloc(20 * MB);
  for (let i = 0; i < junk.length; i += 4) junk.writeUInt32BE(0xffdd0002, i);
  const start = Date.now();
  const r = await api.request("POST", REVIEW, { token: owner.token, body: api.form(Buffer.concat([jpg.subarray(0, 2), junk, jpg.subarray(2)])) });
  assert.equal(r.status, 201);
  assert.ok(api.logs.some((l) => l.includes("too many segments")));
  assert.ok(Date.now() - start < 30_000);
});

test("GPS and the serial number are removed from EXIF, camera data and the image stay; appended data goes", async () => {
  const gps = { GPSLatitudeRef: "N", GPSLatitude: "52/1 13/1 0/1", GPSLongitudeRef: "E", GPSLongitude: "21/1 0/1 0/1" };
  const jpg = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#884422" } }).withExif({
    IFD0: { Make: "TestMake", Model: "TestModel", Artist: "SecretArtist" },
    IFD2: { FNumber: "17/10", BodySerialNumber: "SecretSerial" },
    IFD3: gps,
  }).jpeg().toBuffer();
  assert.ok(jpg.includes("SecretArtist") && jpg.includes("SecretSerial"));
  assert.ok(hasGps((await sharp(jpg).metadata()).exif!), "the test photo must have GPS");

  const withVideo = Buffer.concat([jpg, ftyp("mp42"), Buffer.from("MotionPhotoSecret")]);
  const r = await api.request("POST", REVIEW, { token: owner.token, body: api.form(withVideo) });
  assert.equal(r.status, 201);
  const stored = readFileSync(join(api.dir, "storage", "private", "review-media", r.body.objectKey));
  for (const secret of ["SecretArtist", "SecretSerial", "MotionPhotoSecret", "ftyp"]) assert.ok(!stored.includes(secret), secret);
  const exif = (await sharp(stored).metadata()).exif!;
  assert.ok(!hasGps(exif));
  assert.ok(exif.includes("TestMake") && exif.includes("TestModel"));
  assert.deepEqual(await sharp(stored).raw().toBuffer(), await sharp(jpg).raw().toBuffer());
});

/** Czy IFD0 bloku EXIF ma wskaźnik do danych GPS (0x8825). */
function hasGps(exif: Buffer): boolean {
  const t = exif.toString("latin1", 0, 4) === "Exif" ? exif.subarray(6) : exif;
  const le = t.toString("latin1", 0, 2) === "II";
  const u16 = (o: number) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const ifd = le ? t.readUInt32LE(4) : t.readUInt32BE(4);
  return Array.from({ length: u16(ifd) }, (_, i) => u16(ifd + 2 + i * 12)).includes(0x8825);
}

test("private links: valid, part of the file, HEAD, expired, tampered, other file and other bucket", async () => {
  const up = await api.request("POST", REVIEW, { token: owner.token, body: api.form(await api.jpeg()) });
  const link = local(up.body.url);
  const size = statSync(join(api.dir, "storage", "private", "review-media", up.body.objectKey)).size;
  const code = async (path: string) => { const r = await api.request("GET", path); return [r.status, r.body?.code]; };

  const ok = await api.request("GET", link);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("Content-Type"), "image/jpeg");
  assert.equal(ok.headers.get("Content-Length"), String(size));
  assert.match(ok.headers.get("Cache-Control")!, /^private, max-age=\d+$/);

  // tak aplikacje czytają EXIF
  const part = await api.request("GET", link, { headers: { Range: "bytes=0-99" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("Content-Range"), `bytes 0-99/${size}`);
  const head = await api.request("HEAD", link);
  assert.deepEqual([head.status, head.headers.get("Content-Length"), head.text], [200, String(size), ""]);

  const denied = [403, "INVALID_SIGNATURE"];
  const url = new URL(up.body.url);
  const sig = url.searchParams.get("sig")!, exp = Number(url.searchParams.get("exp"));
  assert.deepEqual(await code(`${url.pathname}?exp=${exp}&sig=${(sig[0] === "0" ? "1" : "0") + sig.slice(1)}`), denied);
  assert.deepEqual(await code(`${url.pathname}?exp=${exp + 3600}&sig=${sig}`), denied);
  assert.deepEqual(await code(url.pathname), denied);
  assert.deepEqual(await code(`${url.pathname.replace("review-media", "photos")}?exp=${exp}&sig=${sig}`), denied);
  assert.deepEqual(await code(`${url.pathname.replace("review-media", "secrets")}?exp=${exp}&sig=${sig}`), denied);
  assert.deepEqual(await code(`${url.pathname.replace(up.body.objectKey, "other.jpg")}?exp=${exp}&sig=${sig}`), denied);

  // ten sam, poprawnie podpisany link po upływie ważności
  const realNow = Date.now;
  try {
    Date.now = () => (exp + 1) * 1000;
    assert.deepEqual(await code(link), denied);
  } finally { Date.now = realNow; }
  assert.deepEqual(await code(local(signedUrl("storage://review-media/missing.jpg")!)), [404, "NOT_FOUND"]);
});

test("GET /photos/mine lists only the user's photos and never a moderator's reason", async () => {
  const u = await api.createUser();
  const up = await api.request("POST", PHOTO, { token: u.token, body: api.form(await api.jpeg(), photoFields) });
  api.db.update(api.schema.photo).set({ reviewReason: "secret reason" }).where(eq(api.schema.photo.id, up.body.id)).run();
  const r = await api.request("GET", "/api/upload/photos/mine", { token: u.token });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data.map((p: { id: string }) => p.id), [up.body.id]);
  assert.doesNotMatch(r.text, /reviewReason|secret reason/);
  const gallery = await api.request("GET", `/api/smartphones/${phone.id}/photos`);
  assert.equal(gallery.status, 200);
  assert.doesNotMatch(gallery.text, /reviewReason/);
});

test("images that need a lot of memory to decode get no thumbnails, similar ordinary ones do", async () => {
  const user = await api.createUser();
  const plain = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: "#246" } });
  const frames = await Promise.all(["#246", "#642"].map((background) => sharp({ create: { width: 16, height: 16, channels: 3, background } }).png().toBuffer()));
  const animated = await sharp(frames, { join: { animated: true } }).webp().toBuffer();
  assert.equal(animated.toString("latin1", 12, 16), "VP8X");
  const largeCanvas = Buffer.from(animated);
  largeCanvas.writeUIntLE(16319, 24, 3);
  largeCanvas.writeUIntLE(12239, 27, 3);
  const cases: [string, Buffer, boolean][] = [
    ["small animated WebP", animated, true],
    ["animated WebP on a large canvas", largeCanvas, false],
    ["large lossless WebP", await plain(9000, 7000).webp({ lossless: true, effort: 0 }).toBuffer(), false],
    ["large ordinary WebP", await plain(9000, 7000).webp({ effort: 0 }).toBuffer(), true],
    ["large progressive JPEG 4:4:4", await plain(7000, 5200).jpeg({ progressive: true, chromaSubsampling: "4:4:4" }).toBuffer(), false],
    ["12 MP progressive JPEG", await plain(4000, 3000).jpeg({ progressive: true }).toBuffer(), true],
    ["large baseline JPEG", await plain(9000, 7000).jpeg().toBuffer(), true],
    ["AVIF", await plain(600, 400).avif({ effort: 0 }).toBuffer(), false],
  ];
  for (const [name, file, thumbs] of cases) {
    const r = await api.request("POST", REVIEW, { token: user.token, body: api.form(file) });
    assert.equal(r.status, 201, `${name}: ${r.text}`);
    assert.equal(r.body.thumbUrl !== null, thumbs, name);
  }
});

test("a photo's width and height must be positive integers", async () => {
  const file = await api.jpeg();
  for (const over of [{ widthPx: -5 }, { heightPx: "1e400" }, { widthPx: 1.5 }]) {
    const r = await api.request("POST", PHOTO, { token: owner.token, body: api.form(file, { ...photoFields, ...over }) });
    assert.equal(r.status, 400, JSON.stringify(over));
  }
});

test("thumbnails follow an original that changes its folder while they are being made", async () => {
  const { ensureVariants } = await import("../src/services/mediaVariants.js");
  const { setVisibility, BUCKETS } = await import("../src/lib/storage.js");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const file = await api.jpeg(3000, 2000);
  for (let i = 0; i < 6; i++) {
    const key = `${randomUUID()}.jpg`;
    mkdirSync(join(api.dir, "storage", "files", "review-media"), { recursive: true });
    writeFileSync(join(api.dir, "storage", "files", "review-media", key), file);
    const making = ensureVariants(BUCKETS.reviewMedia, key, "review");
    await sleep(i * 15);
    await setVisibility(BUCKETS.reviewMedia, key, "private").catch(() => {}); // Windows: plik bywa zajęty
    await making;
    const stem = key.slice(0, 36);
    const mine = api.storedFiles().filter((f) => f.includes(stem));
    const folder = mine.find((f) => f.endsWith(key))!.split("/")[0];
    assert.ok(mine.every((f) => f.startsWith(`${folder}/`)), mine.join());
  }
});
