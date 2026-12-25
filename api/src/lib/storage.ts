import { env } from "cloudflare:workers";
import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Files are in one private R2 bucket (env.MEDIA):
 *   <bucket>/<key>        - originals and thumbnails,
 *   tmp/<uuid>            - large files being uploaded; an R2 rule deletes leftovers after a day,
 *   trash/<bucket>/<key>  - deleted originals; an R2 rule deletes them after 28 days.
 * Whether a file is public is decided by the state in the database (routes/media.ts), not by its location: public ones are
 * under /media/*, and for the others the API issues signed, short-lived links.
 * The database stores addresses `storage://bucket/key` (the old `minio://` is still recognised).
 */
export const BUCKETS = {
  photos:        "photos",
  reviewMedia:   "review-media",
  deviceImages:  "device-images",
  bugReports:    "bug-reports",
} as const;

export type BucketName = (typeof BUCKETS)[keyof typeof BUCKETS];

const BUCKET_NAMES = Object.values(BUCKETS) as string[];

export function storageUrl(bucket: BucketName, objectKey: string): string {
  return `storage://${bucket}/${objectKey}`;
}

const PUBLIC_MEDIA_URL = (
  process.env["PUBLIC_MEDIA_URL"] ?? "http://localhost:3000/media"
).replace(/\/+$/, "");

export function publicUrl(url: string | null): string | null {
  if (!url) return null;
  const parsed = parseStorageUrl(url);
  if (parsed) return `${PUBLIC_MEDIA_URL}/${parsed.bucket}/${parsed.key}`;
  return url; // plain http(s) unchanged
}

/** The other way round: storage:// for the public address of our file; any other address unchanged. */
export const fromPublicUrl = (url: string): string =>
  url.startsWith(`${PUBLIC_MEDIA_URL}/`) ? `storage://${url.slice(PUBLIC_MEDIA_URL.length + 1)}` : url;

export function parseStorageUrl(url: string): { bucket: BucketName; key: string } | null {
  const m = /^(?:storage|minio):\/\/([^/]+)\/(.+)$/.exec(url);
  if (!m) return null;
  const bucket = m[1]!;
  const key = m[2]!;
  if (!BUCKET_NAMES.includes(bucket) || !isSafeKey(key)) return null;
  return { bucket: bucket as BucketName, key };
}

function isSafeKey(key: string): boolean {
  if (!key || key.includes("\0") || key.includes("\\") || key.startsWith("/")) return false;
  return key.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/** The object's key in R2; throws when the address doesn't point to a file in one of our buckets. */
export function r2Key(bucket: string, key: string): string {
  if (!BUCKET_NAMES.includes(bucket) || !isSafeKey(key)) throw new Error(`Unsafe storage path: ${bucket}/${key}`);
  return `${bucket}/${key}`;
}

// ── Image variants (thumbnails) ───────────────────────────────────────────────
// They are next to the original: photos/<cam>/<uuid>.jpg -> photos/<cam>/<uuid>.w480.webp, photos/<cam>/<uuid>.w1280.webp
export const VARIANTS = ["w480", "w1280", "w512", "w1024"] as const;
export type Variant = (typeof VARIANTS)[number];

const VARIANT_SUFFIX = new RegExp(`\\.(${VARIANTS.join("|")})\\.webp$`);

/** The key without its extension, shared by the original and its thumbnails. */
const stemOf = (key: string) => key.replace(/\.[^./]+$/, "");

export const variantKey = (key: string, variant: Variant) => `${stemOf(key)}.${variant}.webp`;

/** The image's shared name when `key` is a thumbnail; null for an original. */
export const variantStem = (key: string): string | null => (VARIANT_SUFFIX.test(key) ? key.replace(VARIANT_SUFFIX, "") : null);

/** The original of the thumbnail with this `stem` (its extension doesn't follow from the thumbnail's name); null when there is none. */
export async function originalOf(bucket: BucketName, stem: string): Promise<string | null> {
  const { objects } = await env.MEDIA.list({ prefix: r2Key(bucket, `${stem}.`), limit: 20 });
  const found = objects.map((o) => o.key.slice(bucket.length + 1)).find((k) => variantStem(k) === null);
  return found ?? null;
}

const extOf = (key: string) => /\.([a-z0-9]+)$/i.exec(key)?.[1]?.toLowerCase() ?? "";

/** Formats that thumbnails are made from. Not AVIF: Cloudflare Images can't read it. */
const HAS_VARIANTS = new Set(["jpg", "jpeg", "png", "webp", "gif", "heic"]);
export const makesVariants = (key: string) => HAS_VARIANTS.has(extOf(key));

/**
 * Thumbnail address to show the client, or null when the format has none; the client then uses the original. While the
 * thumbnail doesn't exist yet, or couldn't be made, this address serves the original (routes/media.ts).
 */
export function variantUrl(url: string | null, variant: Variant, isPublic: boolean): string | null {
  const parsed = url ? parseStorageUrl(url) : null;
  if (!parsed) return null;
  // AVIF phone pictures are from before the move to Cloudflare and have thumbnails made earlier
  if (!makesVariants(parsed.key) && parsed.bucket !== BUCKETS.deviceImages) return null;
  return mediaUrl(storageUrl(parsed.bucket, variantKey(parsed.key, variant)), isPublic);
}

/** Address fields of a phone picture in answers. */
export const pictureUrls = (url: string | null) => ({
  imageUrl: publicUrl(url), imageThumbUrl: variantUrl(url, "w512", true), imageMediumUrl: variantUrl(url, "w1024", true),
});

/** Whether the file is in storage. An address outside it (e.g. https://) is not checked. */
export async function fileExists(url: string): Promise<boolean> {
  const parsed = parseStorageUrl(url);
  return !parsed || (await env.MEDIA.head(r2Key(parsed.bucket, parsed.key))) !== null;
}

/**
 * Deletes a file and its thumbnails. The original goes to trash/ for 28 days, so that a mistake can be undone.
 * A missing file is not an error.
 */
export async function deleteStoredObject(url: string): Promise<void> {
  const parsed = parseStorageUrl(url);
  if (!parsed) return;
  const key = r2Key(parsed.bucket, parsed.key);
  const original = await env.MEDIA.get(key);
  if (original) await env.MEDIA.put(`trash/${key}`, original.body);
  await env.MEDIA.delete([key, ...VARIANTS.map((v) => r2Key(parsed.bucket, variantKey(parsed.key, v)))]);
}

// ── Signed links to private files ────────────────────────────────────────────
const API_BASE = (process.env["API_BASE_URL"] ?? "http://localhost:3000").replace(/\/+$/, "");
const SIGN_SECRET = process.env["BETTER_AUTH_SECRET"] ?? "dev-only-insecure-secret";
const SIGNED_URL_TTL_S = 60 * 60;

function sign(bucket: string, key: string, exp: number): string {
  return createHmac("sha256", SIGN_SECRET).update(`${bucket}/${key}:${exp}`).digest("hex");
}

export function verifySignature(bucket: string, key: string, exp: number, sig: string): boolean {
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expected = Buffer.from(sign(bucket, key, exp), "hex");
  let given: Buffer;
  try { given = Buffer.from(sig, "hex"); } catch { return false; }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Link to a private file, valid for 1-2 hours. Issue it only after checking permissions. */
export function signedUrl(url: string | null): string | null {
  if (!url) return null;
  const parsed = parseStorageUrl(url);
  if (!parsed) return url;
  // Expiry rounded to a full hour (the link is valid 1-2 h): within that window the address is
  // constant, so apps can keep the image in their cache instead of downloading it on every refresh.
  const nowS = Math.floor(Date.now() / 1000);
  const exp = (Math.floor(nowS / SIGNED_URL_TTL_S) + 2) * SIGNED_URL_TTL_S;
  const path = parsed.key.split("/").map(encodeURIComponent).join("/");
  return `${API_BASE}/api/media/private/${parsed.bucket}/${path}?exp=${exp}&sig=${sign(parsed.bucket, parsed.key, exp)}`;
}

/** Address to show the client: public file => /media/..., private => a signed link. */
export function mediaUrl(url: string | null, isPublic: boolean): string | null {
  return isPublic ? publicUrl(url) : signedUrl(url);
}
