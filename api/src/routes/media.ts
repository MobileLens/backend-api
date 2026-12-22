import { env } from "cloudflare:workers";
import { and, eq, gt, inArray, lt, or, type SQL } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { db } from "../db/index.js";
import { photo, review, reviewMedia } from "../db/schema.js";
import { fail } from "../lib/errors.js";
import { BUCKETS, originalOf, r2Key, variantStem, verifySignature, type BucketName } from "../lib/storage.js";

const MIME: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", heic: "image/heic", avif: "image/avif",
};

/** Bucket i klucz ze ścieżki po `prefix`; null, gdy ścieżka jest błędna. */
function target(c: Context, prefix: string): { bucket: BucketName; key: string } | null {
  try {
    const [, bucket, key] = /^([^/]+)\/(.+)$/.exec(decodeURIComponent(c.req.path.slice(prefix.length)))!;
    r2Key(bucket!, key!);
    return { bucket: bucket as BucketName, key: key! };
  } catch { return null; }
}

const notFound = (c: Context) => fail(c, 404, "NOT_FOUND", "Not found");

/**
 * Wysyła plik. Gdy miniatury (jeszcze) nie ma, wysyła oryginał, z krótkim czasem w cache, żeby miniatura
 * szybko go zastąpiła.
 */
async function send(c: Context, bucket: BucketName, key: string, cache: { full: string; fallback: string }): Promise<Response> {
  const stem = variantStem(key);
  let served = key, cacheControl = cache.full;
  let head = await env.MEDIA.head(r2Key(bucket, key));
  if (!head && stem) {
    const original = await originalOf(bucket, stem);
    if (!original) return notFound(c);
    served = original;
    cacheControl = cache.fallback;
    head = await env.MEDIA.head(r2Key(bucket, original));
  }
  if (!head) return notFound(c);

  const size = head.size;
  const headers: Record<string, string> = {
    // rozszerzenie pochodzi z rozpoznanej zawartości (routes/upload.ts)
    "Content-Type": MIME[served.split(".").pop()!.toLowerCase()] ?? "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
  };
  if (c.req.method === "HEAD") return new Response(null, { headers: { ...headers, "Content-Length": String(size) } });

  // Aplikacje (Android i iOS) pobierają tylko pierwsze 128 KB zdjęcia, żeby odczytać EXIF.
  let start = 0, end = size - 1, partial = false;
  const range = /^bytes=(\d*)-(\d*)$/.exec(c.req.header("range") ?? "");
  if (range && (range[1] || range[2])) {
    partial = true;
    start = Math.max(0, range[1] ? parseInt(range[1], 10) : size - parseInt(range[2]!, 10));
    end = Math.min(size - 1, range[1] && range[2] ? parseInt(range[2], 10) : size - 1);
    if (start > end) return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
    headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  }
  const object = await env.MEDIA.get(r2Key(bucket, served), partial ? { range: { offset: start, length: end - start + 1 } } : undefined);
  if (!object) return notFound(c); // usunięty przed chwilą
  return new Response(object.body, { status: partial ? 206 : 200, headers: { ...headers, "Content-Length": String(end - start + 1) } });
}

/** Wiersz wskazuje na ten plik albo na oryginał tej miniatury (dawne wiersze mają minio://). */
function pointsTo(column: typeof photo.storageUrl | typeof reviewMedia.storageUrl, bucket: BucketName, key: string): SQL {
  const stem = variantStem(key);
  if (!stem) return inArray(column, [`storage://${bucket}/${key}`, `minio://${bucket}/${key}`]);
  // "/" jest zaraz po "." w ASCII, więc to wszystkie adresy zaczynające się od "stem."
  return or(...["storage", "minio"].map((scheme) =>
    and(gt(column, `${scheme}://${bucket}/${stem}.`), lt(column, `${scheme}://${bucket}/${stem}/`))))!;
}

/** Zdjęcie jest publiczne, gdy zatwierdził je moderator; obraz recenzji, gdy recenzja jest opublikowana. */
async function isPublic(bucket: BucketName, key: string): Promise<boolean> {
  if (bucket === BUCKETS.deviceImages) return true;
  const rows = bucket === BUCKETS.photos
    ? await db.select({ id: photo.id }).from(photo).where(and(pointsTo(photo.storageUrl, bucket, key), eq(photo.status, "verified"))).limit(1)
    : await db.select({ id: review.id }).from(reviewMedia).innerJoin(review, eq(reviewMedia.reviewId, review.id))
      .where(and(pointsTo(reviewMedia.storageUrl, bucket, key), eq(review.status, "published"))).limit(1);
  return rows.length > 0;
}

/** Pliki publiczne: /media/<bucket>/<klucz>. Ukrycie albo odrzucenie treści działa od razu, bo decyduje stan w bazie. */
export const publicMediaRouter = new Hono();
publicMediaRouter.get("/*", async (c) => {
  const t = target(c, "/media/");
  if (!t || !(await isPublic(t.bucket, t.key))) return notFound(c);
  return send(c, t.bucket, t.key, { full: "public, max-age=31536000, immutable", fallback: "public, max-age=300" });
});

/**
 * Pliki prywatne (niezweryfikowane zdjęcia, obrazy nieopublikowanych recenzji): tylko przez podpisany link wydany
 * komuś, kto ma do tego uprawnienia (patrz mediaUrl() w lib/storage.ts).
 */
export const mediaRouter = new Hono();
mediaRouter.get("/private/*", async (c) => {
  const t = target(c, "/api/media/private/");
  const exp = Number(c.req.query("exp"));
  if (!t || !verifySignature(t.bucket, t.key, exp, c.req.query("sig") ?? "")) {
    return fail(c, 403, "INVALID_SIGNATURE", "Invalid or expired link");
  }
  // link jest stały do czasu `exp`, więc przeglądarka/aplikacja może trzymać plik w cache do tego momentu
  const left = Math.max(0, exp - Math.floor(Date.now() / 1000));
  return send(c, t.bucket, t.key, { full: `private, max-age=${left}`, fallback: `private, max-age=${Math.min(left, 60)}` });
});
