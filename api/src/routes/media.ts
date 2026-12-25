import { env } from "cloudflare:workers";
import { and, eq, gt, inArray, lt, or, type SQL } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { db } from "../db/index.js";
import { photo, review, reviewMedia } from "../db/schema.js";
import { fail } from "../lib/errors.js";
import { BUCKETS, originalOf, r2Key, variantStem, verifySignature, type BucketName } from "../lib/storage.js";

const MIME: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", heic: "image/heic", avif: "image/avif",
  txt: "text/plain; charset=utf-8", // camera reports; plain text, so that a browser never runs what a phone reported
};

/** Bucket and key from the path after `prefix`; null when the path is invalid. */
function target(c: Context, prefix: string): { bucket: BucketName; key: string } | null {
  try {
    const [, bucket, key] = /^([^/]+)\/(.+)$/.exec(decodeURIComponent(c.req.path.slice(prefix.length)))!;
    r2Key(bucket!, key!);
    return { bucket: bucket as BucketName, key: key! };
  } catch { return null; }
}

const notFound = (c: Context) => fail(c, 404, "NOT_FOUND", "Not found");

type Range = { offset: number; length?: number } | { suffix: number };

/** The part asked for by the Range header; undefined = the whole file (no header, or one we don't support). */
function rangeOf(c: Context): Range | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(c.req.header("range") ?? "");
  if (!m || (!m[1] && !m[2])) return undefined;
  const bytes = (digits: string) => Math.min(parseInt(digits, 10), Number.MAX_SAFE_INTEGER);
  if (!m[1]) return { suffix: bytes(m[2]!) };
  const offset = bytes(m[1]);
  // an end before the start gives length 0, which R2 refuses like a start after the end of the file
  return m[2] ? { offset, length: Math.max(0, Math.min(bytes(m[2]) - offset + 1, Number.MAX_SAFE_INTEGER)) } : { offset };
}

const OUT_OF_RANGE = "out of range";

/** The file with its body, in one R2 operation: they are billed, so no head() before get(). A HEAD request needs no body. */
async function read(c: Context, key: string, range: Range | undefined): Promise<R2Object | R2ObjectBody | typeof OUT_OF_RANGE | null> {
  if (c.req.method === "HEAD") return env.MEDIA.head(key);
  try {
    return await env.MEDIA.get(key, { range });
  } catch (err) {
    // InvalidRange; R2 gives the error's number only at the end of the message
    if (range && err instanceof Error && err.message.endsWith("(10039)")) return OUT_OF_RANGE;
    throw err;
  }
}

/**
 * Sends a file. When the thumbnail doesn't exist (yet), sends the original with a short cache time, so that the
 * thumbnail replaces it soon.
 */
async function send(c: Context, bucket: BucketName, key: string, cache: { full: string; fallback: string }): Promise<Response> {
  const stem = variantStem(key);
  const range = rangeOf(c);
  let served = key, cacheControl = cache.full;
  let object = await read(c, r2Key(bucket, key), range);
  if (!object && stem) {
    const original = await originalOf(bucket, stem);
    if (!original) return notFound(c);
    served = original;
    cacheControl = cache.fallback;
    object = await read(c, r2Key(bucket, original), range);
  }
  if (!object) return notFound(c);

  const headers: Record<string, string> = {
    // the extension comes from the recognised content (routes/upload.ts)
    "Content-Type": MIME[served.split(".").pop()!.toLowerCase()] ?? "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
  };
  if (object === OUT_OF_RANGE) {
    const file = await env.MEDIA.head(r2Key(bucket, served)); // the error doesn't say how large the file is
    if (!file) return notFound(c); // deleted a moment ago
    return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${file.size}` } });
  }
  if (!("body" in object)) return new Response(null, { headers: { ...headers, "Content-Length": String(object.size) } });

  // The apps (Android and iOS) download only the first 128 KB of a photo to read its EXIF.
  if (range) {
    // R2 sends less when the range is longer than the file
    const offset = "suffix" in range ? Math.max(0, object.size - range.suffix) : range.offset;
    const length = Math.min(object.size - offset, "suffix" in range ? range.suffix : range.length ?? object.size);
    headers["Content-Range"] = `bytes ${offset}-${offset + length - 1}/${object.size}`;
    return new Response(object.body, { status: 206, headers: { ...headers, "Content-Length": String(length) } });
  }
  return new Response(object.body, { headers: { ...headers, "Content-Length": String(object.size) } });
}

/** The row points to this file, or to the original of this thumbnail (old rows have minio://). */
function pointsTo(column: typeof photo.storageUrl | typeof reviewMedia.storageUrl, bucket: BucketName, key: string): SQL {
  const stem = variantStem(key);
  if (!stem) return inArray(column, [`storage://${bucket}/${key}`, `minio://${bucket}/${key}`]);
  // "/" comes right after "." in ASCII, so these are all addresses starting with "stem."
  return or(...["storage", "minio"].map((scheme) =>
    and(gt(column, `${scheme}://${bucket}/${stem}.`), lt(column, `${scheme}://${bucket}/${stem}/`))))!;
}

/** A photo is public when a moderator has approved it; a review image when the review is published. */
async function isPublic(bucket: BucketName, key: string): Promise<boolean> {
  if (bucket === BUCKETS.deviceImages) return true;
  if (bucket === BUCKETS.bugReports) return false; // only signed links, for staff and the author's data export
  const rows = bucket === BUCKETS.photos
    ? await db.select({ id: photo.id }).from(photo).where(and(pointsTo(photo.storageUrl, bucket, key), eq(photo.status, "verified"))).limit(1)
    : await db.select({ id: review.id }).from(reviewMedia).innerJoin(review, eq(reviewMedia.reviewId, review.id))
      .where(and(pointsTo(reviewMedia.storageUrl, bucket, key), eq(review.status, "published"))).limit(1);
  return rows.length > 0;
}

/** Public files: /media/<bucket>/<key>. Hiding or rejecting content works at once, because the state in the database decides. */
export const publicMediaRouter = new Hono();
publicMediaRouter.get("/*", async (c) => {
  const t = target(c, "/media/");
  if (!t || !(await isPublic(t.bucket, t.key))) return notFound(c);
  return send(c, t.bucket, t.key, { full: "public, max-age=31536000, immutable", fallback: "public, max-age=300" });
});

/**
 * Private files (unverified photos, images of unpublished reviews, files of bug reports): only through a signed link issued
 * to someone with permission (see mediaUrl() in lib/storage.ts).
 */
export const mediaRouter = new Hono();
mediaRouter.get("/private/*", async (c) => {
  const t = target(c, "/api/media/private/");
  const exp = Number(c.req.query("exp"));
  if (!t || !verifySignature(t.bucket, t.key, exp, c.req.query("sig") ?? "")) {
    return fail(c, 403, "INVALID_SIGNATURE", "Invalid or expired link");
  }
  // the link is constant until `exp`, so the browser/app may keep the file in its cache until then
  const left = Math.max(0, exp - Math.floor(Date.now() / 1000));
  return send(c, t.bucket, t.key, { full: `private, max-age=${left}`, fallback: `private, max-age=${Math.min(left, 60)}` });
});
