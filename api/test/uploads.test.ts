import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import sharp from "sharp";
import { and, eq } from "drizzle-orm";
import { env as workerEnv } from "./cloudflare-workers.js";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());

const { signedUrl } = await import("../src/lib/storage.js");
const MB = 1024 * 1024;
const REVIEW = "/api/upload/review-media/upload";
const PHOTO = "/api/upload/photo/upload";
const DEVICE = "/api/upload/device-image/upload";

const owner = await api.createUser();
const phone = await api.createPhone(owner.id);
const cameraId = await api.createCamera(phone.id, owner.id);
const photoFields = { cameraId, widthPx: 64, heightPx: 48 };

const ftyp = (brand: string) => {
  const b = Buffer.alloc(64);
  b.writeUInt32BE(24, 0);
  b.write("ftyp" + brand, 4, "ascii");
  return b;
};
/** Bytes of the saved original. */
const storedFile = async (bucket: string, key: string) => Buffer.from(await (await api.media.get(`${bucket}/${key}`))!.arrayBuffer());
/** A real image with data appended after it, so that the file has exactly this many bytes. */
async function padded(bytes: number): Promise<Buffer> {
  const file = Buffer.alloc(bytes);
  (await api.jpeg()).copy(file);
  return file;
}
const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(60)]);
const uploadUsage = async (userId: string) => (await api.db.select().from(api.schema.dailyUsage)
  .where(and(eq(api.schema.dailyUsage.userId, userId), eq(api.schema.dailyUsage.action, "upload"))))[0];
async function setUsage(userId: string, count: number, bytes: number) {
  const day = new Date().toISOString().slice(0, 10);
  await api.db.insert(api.schema.dailyUsage).values({ userId, day, action: "upload", count, bytes })
    .onConflictDoUpdate({ target: [api.schema.dailyUsage.userId, api.schema.dailyUsage.day, api.schema.dailyUsage.action], set: { count, bytes } });
}
const local = (url: string) => url.replace("http://localhost:3000", "");
const tmpFiles = async () => (await api.storedFiles()).filter((f) => f.startsWith("tmp/"));

/** A multipart body as one buffer (for requests with Content-Length and through a real server). */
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
  // a thumbnail that can't be made (this isn't a real HEIC): its address serves the original, cached briefly
  const thumb = await api.request("GET", local(heic.body.thumbUrl));
  assert.deepEqual([thumb.status, thumb.headers.get("Content-Type"), thumb.headers.get("Cache-Control")], [200, "image/heic", "private, max-age=60"]);
  assert.equal((await api.db.select().from(api.schema.variantJob)).length, 1); // and a job to try again

  const photo = await api.request("POST", PHOTO, { token: owner.token, body: api.form(await api.jpeg(), photoFields) });
  assert.equal(photo.status, 201);
  assert.equal(photo.body.status, "pending");
});

test("actual and 35mm EXIF focal lengths stay separate in private, pending and public photo listings", async () => {
  const user = await api.createUser();
  const mod = await api.createUser({ role: "moderator" });
  const r = await api.request("POST", PHOTO, {
    token: user.token, body: api.form(await api.jpeg(), { ...photoFields, exifFocalLength: 6.5, exifFocalLength35mm: "49/2" }),
  });
  assert.equal(r.status, 201);
  const check = (rows: { id: string; exifFocalLength: number | null; exifFocalLength35mm: number | null }[]) => {
    const row = rows.find((p) => p.id === r.body.id);
    assert.ok(row);
    assert.deepEqual([row.exifFocalLength, row.exifFocalLength35mm], [6.5, 24.5]);
  };
  check((await api.request("GET", "/api/upload/photos/mine", { token: user.token })).body.data);
  check((await api.request("GET", "/api/admin/media/pending", { token: mod.token })).body.photos);
  assert.equal((await api.request("PATCH", `/api/admin/media/photos/${r.body.id}`, { token: mod.token, body: { status: "verified" } })).status, 200);
  check((await api.request("GET", `/api/smartphones/${phone.id}/photos`)).body.data);
});

test("missing or invalid 35mm EXIF focal lengths are unknown, never inferred from actual focal length", async () => {
  const user = await api.createUser();
  const file = await api.jpeg();
  for (const value of [undefined, 0, -1, "1/0", "bad"]) {
    const fields = { ...photoFields, exifFocalLength: 6.5, ...(value === undefined ? {} : { exifFocalLength35mm: value }) };
    const r = await api.request("POST", PHOTO, { token: user.token, body: api.form(file, fields) });
    assert.equal(r.status, 201);
    const [row] = await api.db.select().from(api.schema.photo).where(eq(api.schema.photo.id, r.body.id));
    assert.equal(row!.exifFocalLength35mm, null, String(value));
  }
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
    assert.equal(r.body.thumbUrl !== null, ext !== "avif", ext); // AVIF: no thumbnails
  }
});

test("videos are refused on every upload route, also renamed to .jpg", async () => {
  const mod = await api.createUser({ role: "moderator" });
  const before = await api.storedFiles();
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
  assert.deepEqual(await api.storedFiles(), before);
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
  assert.equal(await uploadUsage(mod.id), undefined); // catalogue pictures don't use the user's limit
});

test("a file of exactly 60 MB passes, one byte more gets 413, with and without Content-Length", async () => {
  const u = await api.createUser();
  const file = await padded(60 * MB + 1);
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
  assert.deepEqual(await tmpFiles(), []);
});

test("a request over 61 MB is refused by its Content-Length without using the daily limit", async () => {
  const u = await api.createUser();
  const m = multipart(await api.jpeg());
  const r = await api.request("POST", REVIEW, {
    token: u.token, headers: { "Content-Type": m.type, "Content-Length": String(3 * 1024 * MB) }, body: m.body,
  });
  assert.equal(r.status, 413);
  assert.equal(await uploadUsage(u.id), undefined);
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
  assert.ok((await uploadUsage(u.id))!.bytes > 61 * MB);
  assert.deepEqual(await tmpFiles(), []);
});

test("the 101st file of a day gets 429 with the time left, shared by both routes; failed uploads count", async () => {
  const u = await api.createUser();
  await setUsage(u.id, 98, 0);
  assert.equal((await api.request("POST", REVIEW, { token: u.token, body: api.form(webm) })).status, 400);
  assert.equal((await api.request("POST", PHOTO, { token: u.token, body: api.form(await api.jpeg(), photoFields) })).status, 201);
  for (const [path, fields] of [[REVIEW, {}], [PHOTO, photoFields]] as const) {
    const r = await api.request("POST", path, { token: u.token, body: api.form(await api.jpeg(), fields) });
    assert.equal(r.status, 429);
    assert.equal(r.body.code, "RATE_LIMITED");
    const wait = Number(r.headers.get("Retry-After"));
    assert.ok(wait > 0 && wait <= 24 * 3600);
  }
  assert.equal((await uploadUsage(u.id))!.count, 100);
  assert.equal((await api.request("POST", REVIEW, { token: owner.token, body: api.form(await api.jpeg()) })).status, 201);
});

test("2 GB a day: counted from Content-Length, or from the received bytes when it is missing", async () => {
  const u = await api.createUser();
  const m = multipart(await api.jpeg());
  const send = (withLength: boolean) => api.request("POST", REVIEW, {
    token: u.token, body: m.body, headers: { "Content-Type": m.type, ...(withLength ? { "Content-Length": String(m.body.length) } : {}) },
  });
  assert.equal((await send(true)).status, 201);
  assert.equal((await uploadUsage(u.id))!.bytes, m.body.length);
  assert.equal((await send(false)).status, 201);
  assert.equal((await uploadUsage(u.id))!.bytes, 2 * m.body.length);

  await setUsage(u.id, 5, 2 * 1024 * MB - m.body.length + 1);
  assert.equal((await send(true)).status, 429);
  assert.equal((await send(false)).status, 429); // an unknown size reserves the largest allowed (61 MB)
  await setUsage(u.id, 5, 2 * 1024 * MB - 150 * MB);
  const r = await Promise.all([1, 2, 3, 4].map(() => send(false)));
  assert.deepEqual(r.map((x) => x.status).sort(), [201, 201, 429, 429]); // parallel ones don't exceed the limit either
  assert.equal((await uploadUsage(u.id))!.bytes, 2 * 1024 * MB - 150 * MB + 2 * m.body.length);

  await setUsage(u.id, 5, 2 * 1024 * MB);
  assert.equal((await send(true)).status, 429);

  await api.db.update(api.schema.user).set({ role: "moderator" }).where(eq(api.schema.user.id, u.id));
  assert.equal((await send(true)).status, 201); // a moderator has ten times more
});

test("an upload cut off half way leaves nothing behind", async () => {
  const u = await api.createUser();
  const before = await api.storedFiles();
  const m = multipart(await padded(20 * MB));
  let sent = 0;
  const broken = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (sent >= 12 * MB) { ctrl.error(new Error("connection lost")); return; }
      ctrl.enqueue(m.body.subarray(sent, sent += 64 * 1024));
    },
  });
  const res = await api.app.request(REVIEW, {
    method: "POST", headers: { Authorization: `Bearer ${u.token}`, "Content-Type": m.type, "Content-Length": String(m.body.length) }, body: broken, duplex: "half",
  } as RequestInit);
  assert.equal(res.status, 400);
  assert.deepEqual(await api.storedFiles(), before);
  assert.equal((await uploadUsage(u.id))!.count, 1);
});

test("a file over 20 MB is stored whole; its thumbnail address serves the original", async () => {
  const u = await api.createUser();
  const noise = (await import("node:crypto")).randomBytes(3000 * 2600 * 3);
  const png = await sharp(noise, { raw: { width: 3000, height: 2600, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
  assert.ok(png.length > 20 * MB);
  const r = await api.request("POST", REVIEW, { token: u.token, body: api.form(png) });
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.widthPx, r.body.heightPx], [3000, 2600]);
  const stem = r.body.objectKey.split(".")[0];
  assert.deepEqual((await api.storedFiles()).filter((f) => f.includes(stem)), [`review-media/${r.body.objectKey}`]);
  const thumb = await api.request("HEAD", local(r.body.thumbUrl));
  assert.deepEqual([thumb.status, thumb.headers.get("Content-Type"), thumb.headers.get("Content-Length")], [200, "image/png", String(png.length)]);
  assert.deepEqual(await sharp(await storedFile("review-media", r.body.objectKey)).raw().toBuffer(), noise);
});

test("a rotated photo reports its upright size and gets an upright thumbnail", async () => {
  const img = sharp({ create: { width: 900, height: 600, channels: 3, background: "#884422" } }).withMetadata({ orientation: 6 });
  for (const file of [await img.clone().jpeg().toBuffer(), await img.clone().webp().toBuffer()]) {
    const r = await api.request("POST", REVIEW, { token: owner.token, body: api.form(file) });
    assert.deepEqual([r.body.widthPx, r.body.heightPx], [600, 900]);
    const thumb = await storedFile("review-media", r.body.objectKey.replace(/\.\w+$/, ".w480.webp"));
    const { format, width, height } = await sharp(thumb).metadata();
    assert.deepEqual([format, width, height], ["webp", 480, 720]);
  }
});

test("a phone image is made smaller, loses its metadata and is public at once; HEIC and AVIF are refused", async () => {
  const mod = await api.createUser({ role: "moderator" });
  const big = await sharp({ create: { width: 3200, height: 2000, channels: 3, background: "#884422" } }).withExif({ IFD0: { Model: "SecretModel" } }).jpeg().toBuffer();
  const r = await api.request("POST", DEVICE, { token: mod.token, body: api.form(big) });
  assert.equal(r.status, 201, r.text);
  const path = new URL(r.body.url).pathname;
  const key = path.split("/").pop()!;
  const stored = await storedFile("device-images", key);
  assert.ok(!stored.includes("SecretModel"));
  const { format, width, height } = await sharp(stored).metadata();
  assert.deepEqual([format, width, height], ["jpeg", 1600, 1000]);
  const got = await api.request("GET", path);
  assert.deepEqual([got.status, got.headers.get("Cache-Control"), got.headers.get("X-Content-Type-Options")],
    [200, "public, max-age=31536000, immutable", "nosniff"]);
  assert.equal((await api.request("GET", path.replace(/\.\w+$/, ".w512.webp"))).headers.get("Content-Type"), "image/webp");
  const avif = await sharp({ create: { width: 40, height: 30, channels: 3, background: "#123456" } }).avif({ effort: 0 }).toBuffer();
  for (const file of [ftyp("heic"), avif]) {
    assert.equal((await api.request("POST", DEVICE, { token: mod.token, body: api.form(file) })).body.code, "UNSUPPORTED_MEDIA_TYPE");
  }
});

test("a JPEG with very many segments is refused quickly", async () => {
  const jpg = await api.jpeg();
  const junk = Buffer.alloc(20 * MB);
  for (let i = 0; i < junk.length; i += 4) junk.writeUInt32BE(0xffdd0002, i);
  const start = Date.now();
  const r = await api.request("POST", REVIEW, { token: owner.token, body: api.form(Buffer.concat([jpg.subarray(0, 2), junk, jpg.subarray(2)])) });
  assert.deepEqual([r.status, r.body.code], [400, "INVALID_IMAGE"]);
  assert.ok(api.logs.some((l) => l.includes("too many segments")));
  assert.ok(Date.now() - start < 30_000);
});

const gpsPhoto = () => sharp({ create: { width: 64, height: 48, channels: 3, background: "#884422" } }).withExif({
  IFD0: { Make: "TestMake" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "52/1 13/1 0/1" },
}).jpeg().toBuffer();

test("a photo whose metadata can't be removed is refused, not saved with it", async () => {
  const mod = await api.createUser({ role: "moderator" });
  const jpg = await gpsPhoto();
  // one stray byte between segments: image viewers still open it
  const at = jpg.indexOf(Buffer.from([0xff, 0xdb]));
  const damaged = Buffer.concat([jpg.subarray(0, at), Buffer.from([0]), jpg.subarray(at)]);
  assert.equal((await sharp(damaged, { failOn: "none" }).metadata()).width, 64);
  const png = await sharp({ create: { width: 40, height: 30, channels: 3, background: "#123456" } }).png().toBuffer();
  const emptyChunk = Buffer.from("0000000074455874" + "00000000", "hex"); // tEXt
  const manyChunks = Buffer.concat([png.subarray(0, 33), Buffer.alloc(emptyChunk.length * 100_001, emptyChunk), png.subarray(33)]);

  const before = await api.storedFiles();
  for (const [name, file] of [["damaged JPEG", damaged], ["PNG with too many chunks", manyChunks]] as const) {
    for (const [path, fields] of [[REVIEW, {}], [PHOTO, photoFields], [DEVICE, {}]] as const) {
      const r = await api.request("POST", path, { token: mod.token, body: api.form(file, fields) });
      assert.deepEqual([r.status, r.body.code], [400, "INVALID_IMAGE"], `${path} ${name}`);
    }
  }
  assert.deepEqual(await api.storedFiles(), before);
  assert.equal((await api.db.select().from(api.schema.photo).where(eq(api.schema.photo.uploaderId, mod.id))).length, 0);
});

test("a storage error while metadata is being removed doesn't save the original either", async () => {
  const env = workerEnv as unknown as { MEDIA: R2Bucket };
  const media = env.MEDIA;
  const before = await api.storedFiles();
  let failed = 0;
  env.MEDIA = new Proxy(media, {
    get(target, name) {
      if (name === "put") return (key: string, ...rest: [never]) => {
        if (key.startsWith("review-media/") && failed++ === 0) return Promise.reject(new Error("R2 is unavailable"));
        return media.put(key, ...rest);
      };
      const value = Reflect.get(target, name) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try {
    const r = await api.request("POST", REVIEW, { token: owner.token, body: api.form(await gpsPhoto()) });
    assert.equal(failed, 1);
    assert.equal(r.status, 500);
  } finally { env.MEDIA = media; }
  assert.deepEqual(await api.storedFiles(), before);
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
  const stored = await storedFile("review-media", r.body.objectKey);
  for (const secret of ["SecretArtist", "SecretSerial", "MotionPhotoSecret", "ftyp"]) assert.ok(!stored.includes(secret), secret);
  const exif = (await sharp(stored).metadata()).exif!;
  assert.ok(!hasGps(exif));
  assert.ok(exif.includes("TestMake") && exif.includes("TestModel"));
  assert.deepEqual(await sharp(stored).raw().toBuffer(), await sharp(jpg).raw().toBuffer());
});

/** Whether IFD0 of the EXIF block has a pointer to GPS data (0x8825). */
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
  const size = (await storedFile("review-media", up.body.objectKey)).length;
  const code = async (path: string) => { const r = await api.request("GET", path); return [r.status, r.body?.code]; };

  const ok = await api.request("GET", link);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("Content-Type"), "image/jpeg");
  assert.equal(ok.headers.get("Content-Length"), String(size));
  assert.match(ok.headers.get("Cache-Control")!, /^private, max-age=\d+$/);

  // this is how the apps read EXIF
  const part = await api.request("GET", link, { headers: { Range: "bytes=0-99" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("Content-Range"), `bytes 0-99/${size}`);
  const past = await api.request("GET", link, { headers: { Range: `bytes=${size}-` } });
  assert.deepEqual([past.status, past.headers.get("Content-Range")], [416, `bytes */${size}`]);
  const tail = await api.request("GET", link, { headers: { Range: "bytes=-10" } });
  assert.deepEqual([tail.status, tail.headers.get("Content-Length")], [206, "10"]);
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

  // the same, correctly signed link after it has expired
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
  await api.db.update(api.schema.photo).set({ reviewReason: "secret reason" }).where(eq(api.schema.photo.id, up.body.id));
  const r = await api.request("GET", "/api/upload/photos/mine", { token: u.token });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data.map((p: { id: string }) => p.id), [up.body.id]);
  assert.doesNotMatch(r.text, /reviewReason|secret reason/);
  const gallery = await api.request("GET", `/api/smartphones/${phone.id}/photos`);
  assert.equal(gallery.status, 200);
  assert.doesNotMatch(gallery.text, /reviewReason/);
});

test("a photo's width and height must be positive integers", async () => {
  const file = await api.jpeg();
  for (const over of [{ widthPx: -5 }, { heightPx: "1e400" }, { widthPx: 1.5 }]) {
    const r = await api.request("POST", PHOTO, { token: owner.token, body: api.form(file, { ...photoFields, ...over }) });
    assert.equal(r.status, 400, JSON.stringify(over));
  }
});

test("an original deleted while its thumbnails are being made leaves no thumbnails", async () => {
  const { ensureVariants } = await import("../src/services/mediaVariants.js");
  const { deleteStoredObject } = await import("../src/lib/storage.js");
  const file = await api.jpeg(3000, 2000);
  for (let i = 0; i < 6; i++) {
    const key = `${randomUUID()}.jpg`, url = `storage://review-media/${key}`;
    await api.media.put(`review-media/${key}`, file);
    const making = ensureVariants(url, "review");
    await sleep(i * 15);
    await deleteStoredObject(url);
    await making;
    assert.deepEqual((await api.storedFiles()).filter((f) => f.includes(key.slice(0, 36))), [`trash/review-media/${key}`]);
  }
});

test("failed thumbnails are tried again later and dropped after the last attempt", async () => {
  const { retryVariants } = await import("../src/services/mediaVariants.js");
  const jobs = () => api.db.select().from(api.schema.variantJob);
  await api.db.delete(api.schema.variantJob);
  const good = `${randomUUID()}.jpg`, bad = `${randomUUID()}.heic`;
  await api.media.put(`review-media/${good}`, await api.jpeg(900, 600));
  await api.media.put(`review-media/${bad}`, ftyp("heic"));
  await api.db.insert(api.schema.variantJob).values([good, bad].map((k) => ({ storageUrl: `storage://review-media/${k}`, kind: "review" as const, nextAt: new Date(0) })));
  assert.equal(await retryVariants(), 1);
  assert.ok((await api.storedFiles()).includes(`review-media/${good.replace(".jpg", ".w480.webp")}`));
  assert.deepEqual((await jobs()).map((j) => [j.storageUrl.endsWith(bad), j.attempts]), [[true, 1]]);
  assert.equal(await retryVariants(), 0);
  assert.equal((await jobs())[0]!.attempts, 1); // not time yet
  for (let i = 0; i < 3; i++) await retryVariants(Date.now() + 48 * 3600_000 * (i + 1));
  assert.deepEqual(await jobs(), []);
});
