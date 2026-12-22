import { env } from "cloudflare:workers";
import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Pliki leżą w jednym prywatnym zasobniku R2 (env.MEDIA):
 *   <bucket>/<klucz>        - oryginały i miniatury,
 *   tmp/<uuid>              - duże pliki w trakcie wysyłania; reguła R2 usuwa resztki po dniu,
 *   trash/<bucket>/<klucz>  - skasowane oryginały; reguła R2 usuwa je po 28 dniach.
 * O tym, czy plik jest publiczny, decyduje stan w bazie (routes/media.ts), a nie jego położenie: publiczne są pod
 * /media/*, do pozostałych API wydaje podpisane, krótkotrwałe linki.
 * W bazie trzymamy adresy `storage://bucket/klucz` (stare `minio://` nadal są rozpoznawane).
 */
export const BUCKETS = {
  photos:        "photos",
  reviewMedia:   "review-media",
  deviceImages:  "device-images",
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
  return url; // zwykłe http(s) bez zmian
}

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

/** Klucz obiektu w R2; rzuca błąd, gdy adres nie wskazuje na plik w jednym z naszych bucketów. */
export function r2Key(bucket: string, key: string): string {
  if (!BUCKET_NAMES.includes(bucket) || !isSafeKey(key)) throw new Error(`Unsafe storage path: ${bucket}/${key}`);
  return `${bucket}/${key}`;
}

// ── Warianty obrazów (miniatury) ──────────────────────────────────────────────
// Leżą obok oryginału: photos/<cam>/<uuid>.jpg -> photos/<cam>/<uuid>.w480.webp, photos/<cam>/<uuid>.w1280.webp
export const VARIANTS = ["w480", "w1280", "w512", "w1024"] as const;
export type Variant = (typeof VARIANTS)[number];

const VARIANT_SUFFIX = new RegExp(`\\.(${VARIANTS.join("|")})\\.webp$`);

/** Klucz bez rozszerzenia, wspólny dla oryginału i jego miniatur. */
const stemOf = (key: string) => key.replace(/\.[^./]+$/, "");

export const variantKey = (key: string, variant: Variant) => `${stemOf(key)}.${variant}.webp`;

/** Wspólna nazwa obrazu, gdy `key` jest miniaturą; null dla oryginału. */
export const variantStem = (key: string): string | null => (VARIANT_SUFFIX.test(key) ? key.replace(VARIANT_SUFFIX, "") : null);

/** Oryginał miniatury o podanym `stem` (rozszerzenie oryginału nie wynika z nazwy miniatury); null, gdy go nie ma. */
export async function originalOf(bucket: BucketName, stem: string): Promise<string | null> {
  const { objects } = await env.MEDIA.list({ prefix: r2Key(bucket, `${stem}.`), limit: 20 });
  const found = objects.map((o) => o.key.slice(bucket.length + 1)).find((k) => variantStem(k) === null);
  return found ?? null;
}

const extOf = (key: string) => /\.([a-z0-9]+)$/i.exec(key)?.[1]?.toLowerCase() ?? "";

/** Formaty, z których powstają miniatury. AVIF nie: Cloudflare Images nie umie go odczytać. */
const HAS_VARIANTS = new Set(["jpg", "jpeg", "png", "webp", "gif", "heic"]);
export const makesVariants = (key: string) => HAS_VARIANTS.has(extOf(key));

/**
 * Adres miniatury do pokazania klientowi albo null, gdy format ich nie ma - klient używa wtedy oryginału. Gdy miniatura
 * jeszcze nie powstała albo się nie udała, pod tym adresem jest oryginał (routes/media.ts).
 */
export function variantUrl(url: string | null, variant: Variant, isPublic: boolean): string | null {
  const parsed = url ? parseStorageUrl(url) : null;
  if (!parsed) return null;
  // zdjęcia telefonów w AVIF są sprzed przejścia na Cloudflare i mają miniatury zrobione wcześniej
  if (!makesVariants(parsed.key) && parsed.bucket !== BUCKETS.deviceImages) return null;
  return mediaUrl(storageUrl(parsed.bucket, variantKey(parsed.key, variant)), isPublic);
}

/** Czy plik jest w magazynie. Adres spoza niego (np. https://) nie jest sprawdzany. */
export async function fileExists(url: string): Promise<boolean> {
  const parsed = parseStorageUrl(url);
  return !parsed || (await env.MEDIA.head(r2Key(parsed.bucket, parsed.key))) !== null;
}

/**
 * Usuwa plik i jego miniatury. Oryginał trafia na 28 dni do trash/, żeby dało się cofnąć pomyłkę.
 * Brak pliku nie jest błędem.
 */
export async function deleteStoredObject(url: string): Promise<void> {
  const parsed = parseStorageUrl(url);
  if (!parsed) return;
  const key = r2Key(parsed.bucket, parsed.key);
  const original = await env.MEDIA.get(key);
  if (original) await env.MEDIA.put(`trash/${key}`, original.body);
  await env.MEDIA.delete([key, ...VARIANTS.map((v) => r2Key(parsed.bucket, variantKey(parsed.key, v)))]);
}

// ── Podpisane linki do plików prywatnych ─────────────────────────────────────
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

/** Link do pliku prywatnego, ważny godzinę. Wydawać go tylko po sprawdzeniu uprawnień. */
export function signedUrl(url: string | null): string | null {
  if (!url) return null;
  const parsed = parseStorageUrl(url);
  if (!parsed) return url;
  // Czas wygaśnięcia zaokrąglony do pełnej godziny (link ważny 1-2 h): w tym oknie adres jest
  // stały, więc aplikacje mogą trzymać obraz w cache zamiast pobierać go przy każdym odświeżeniu.
  const nowS = Math.floor(Date.now() / 1000);
  const exp = (Math.floor(nowS / SIGNED_URL_TTL_S) + 2) * SIGNED_URL_TTL_S;
  const path = parsed.key.split("/").map(encodeURIComponent).join("/");
  return `${API_BASE}/api/media/private/${parsed.bucket}/${path}?exp=${exp}&sig=${sign(parsed.bucket, parsed.key, exp)}`;
}

/** Adres do pokazania klientowi: plik publiczny => /media/..., prywatny => podpisany link. */
export function mediaUrl(url: string | null, isPublic: boolean): string | null {
  return isPublic ? publicUrl(url) : signedUrl(url);
}
