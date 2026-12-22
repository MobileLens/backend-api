import { Hono, type Context, type Next } from "hono";
import { eq, and, ne, desc, sql, type SQL } from "drizzle-orm";
import { db } from "../db/index.js";
import { photo, camera } from "../db/schema.js";
import { requireAuth, requireRole } from "../middleware/requireAuth.js";
import {
  storeFile, TMP_DIR, storageUrl, type Visibility, publicUrl, mediaUrl, deleteStoredObject, BUCKETS, type BucketName,
  variantUrl, freeDiskBytes,
} from "../lib/storage.js";
import { fail } from "../lib/errors.js";
import { MIN_FREE_DISK_BYTES } from "../lib/limits.js";
import { tooMany } from "../lib/rateLimit.js";
import { tidyNumber } from "../lib/numbers.js";
import { parseMultipartUpload, UploadError, type ParsedUpload } from "../lib/multipart.js";
import type { HonoVariables } from "../types/honoTypes.js";
import { randomUUID } from "node:crypto";
import { sniffFile, stripMetadataInPlace, downscaleInPlace, readDimensions, runImageJob } from "../lib/images.js";
import { addDailyBytes, secondsToNextDay, takeDaily, usageDay } from "../services/dailyUsage.js";
import { ensureVariants } from "../services/mediaVariants.js";
import { phoneSummaries } from "../services/phones.js";

type Variables = HonoVariables & { onReceived?: (bytes: number) => void };
const uploadRouter = new Hono<{ Variables: Variables }>();
type Ctx = Context<{ Variables: Variables }>;

const PHOTO_MAX = 60 * 1024 * 1024;           // sam plik
const PHOTO_BODY_MAX = PHOTO_MAX + 1024 * 1024; // całe żądanie: plik, pola i nagłówki części multipart

/** Zapowiedziany rozmiar żądania; null, gdy klient go nie podał (Transfer-Encoding: chunked). */
function declaredBytes(c: Ctx): number | null {
  const raw = c.req.header("content-length");
  const n = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(n) ? n : null;
}

// Kontrole przed uploadem, w tej kolejności: konto, wolne miejsce, rozmiar, limit dzienny. Wszystkie odpowiadają
// przed odczytaniem treści; resztę niechcianego żądania odbiera albo ucina @hono/node-server.

/** Gdy na dysku zostało mało miejsca, nie przyjmujemy nowych plików (baza i logi muszą mieć gdzie pisać). */
async function diskSpace(c: Ctx, next: Next) {
  const free = await freeDiskBytes();
  if (free !== null && free < MIN_FREE_DISK_BYTES) {
    return fail(c, 503, "UPLOADS_PAUSED", "Uploads are paused for now. Please try again later.");
  }
  await next();
}

/**
 * Za duże żądanie odpada od razu i nie zużywa limitu dziennego, bo nic nie zostało odebrane.
 * Żądanie bez Content-Length mierzy parser w trakcie odbioru.
 */
async function photoLimit(c: Ctx, next: Next) {
  if ((declaredBytes(c) ?? 0) > PHOTO_BODY_MAX) {
    return fail(c, 413, "FILE_TOO_LARGE", "Photo file is too large (max 60 MB)");
  }
  await next();
}

/**
 * Dzienny limit plików i bajtów na użytkownika. Nieudany upload też się liczy, bo zajął łącze, dysk i procesor.
 * Bez Content-Length zajmujemy największy dozwolony rozmiar, a po obsłudze żądania oddajemy nadwyżkę.
 */
async function dailyUploads(c: Ctx, next: Next) {
  const user = c.get("user"), day = usageDay(), declared = declaredBytes(c);
  if (!takeDaily(user, "upload", { bytes: declared ?? PHOTO_BODY_MAX, day })) return tooMany(c, secondsToNextDay());
  if (declared !== null) return next();
  let received = 0;
  c.set("onReceived", (bytes) => { received = bytes; });
  try { await next(); }
  finally { addDailyBytes(user.id, "upload", received - PHOTO_BODY_MAX, day); }
}

/**
 * Odbiera upload strumieniowo (plik ląduje na dysku tymczasowym, nie w RAM).
 * UWAGA dla klientów: pola wymagane (np. cameraId, widthPx, heightPx) muszą być
 * wysłane PRZED polem "file".
 */
async function receive(c: Ctx, required: string[]) {
  try {
    const upload = await parseMultipartUpload(c.req.raw, {
      maxFileBytes: PHOTO_MAX, maxBodyBytes: PHOTO_BODY_MAX, required, tmpDir: TMP_DIR, onReceived: c.get("onReceived"),
    });
    return { upload } as const;
  } catch (err) {
    if (err instanceof UploadError) {
      return { error: fail(c, err.status, err.code, err.message) } as const;
    }
    throw err;
  }
}

/** Zoom cyfrowy zdjęcia: liczba 1-100; inna wartość (pusta, nie-liczba, poza zakresem) = nieznany (null). */
export function optionalDigitalZoom(fields: Record<string, string>): number | null {
  const z = optionalNumber(fields, "exifDigitalZoom");
  return z !== null && z >= 1 && z <= 100 ? z : null;
}

function optionalNumber(fields: Record<string, string>, key: string): number | null {
  const raw = fields[key];
  if (raw === undefined || raw.trim() === "") return null;
  // ułamek "1/100" (czas naświetlania) też jest liczbą: 0.01
  const frac = /^\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*$/.exec(raw);
  const n = frac ? Number(frac[1]) / Number(frac[2]) : Number(raw);
  return Number.isFinite(n) ? tidyNumber(n) : null;
}

/**
 * Zdjęcia do galerii i obrazy recenzji lądują w katalogu PRYWATNYM i stają się publiczne dopiero po
 * weryfikacji (moderator) albo opublikowaniu recenzji. Obrazy urządzeń (moderator) są od razu publiczne.
 */
async function putFile(
  bucket: BucketName, objectKey: string, upload: ParsedUpload, visibility: Visibility = "private",
) {
  // Caddy ustala Content-Type po rozszerzeniu pliku, a rozszerzenie pochodzi z rozpoznanej zawartości.
  await storeFile(bucket, objectKey, upload.file.path, visibility);
}

/** Naruszenie klucza obcego SQLite (np. aparat usunięty między sprawdzeniem a zapisem). */
function isForeignKeyError(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "SQLITE_CONSTRAINT_FOREIGNKEY";
}

/** Jeśli zapis rekordu się nie uda, nie zostawiamy osieroconego pliku na dysku. */
async function removeOrphan(url: string) {
  try {
    await deleteStoredObject(url);
  } catch (err) {
    console.error("[upload] could not remove orphaned object:", err);
  }
}

const DEVICE_IMAGE_SIDE = 1600;            // dłuższy bok zdjęcia telefonu w katalogu

const unsupported = (c: Ctx, what: string) =>
  fail(c, 400, "UNSUPPORTED_MEDIA_TYPE", `Unsupported file type. Accepted: ${what}`);

uploadRouter.post("/photo/upload", requireAuth, diskSpace, photoLimit, dailyUploads, async (c) => {
  const user = c.get("user");
  const r = await receive(c, ["cameraId", "widthPx", "heightPx"]);
  if ("error" in r) return r.error;
  const { upload } = r;

  try {
    const cameraId = upload.fields["cameraId"] ?? "";
    const widthPx  = Number(upload.fields["widthPx"]);
    const heightPx = Number(upload.fields["heightPx"]);

    if (!cameraId || !widthPx || !heightPx) {
      return fail(c, 400, "MISSING_FIELDS", "cameraId, widthPx and heightPx are required");
    }
    for (const [field, n] of [["widthPx", widthPx], ["heightPx", heightPx]] as const) {
      if (!Number.isSafeInteger(n) || n < 1) return fail(c, 400, "INVALID_FIELD", `${field} must be a positive integer`, { field });
    }

    const cam = await db.select({ id: camera.id }).from(camera).where(eq(camera.id, cameraId));
    if (!cam[0]) return fail(c, 404, "CAMERA_NOT_FOUND", "Camera not found");

    // typ pliku z jego zawartości, nie z nagłówka klienta
    const type = await sniffFile(upload.file.path);
    if (!type) return unsupported(c, "JPEG, PNG, WebP, GIF, HEIC, AVIF");

    // Z EXIF zostają dane aparatu (model, obiektyw, ogniskowa, przysłona, czas, ISO, data);
    // GPS, numery seryjne i dane właściciela są usuwane.
    await stripMetadataInPlace(upload.file.path, type.ext, "camera");

    const objectKey = `${cameraId}/${randomUUID()}.${type.ext}`;
    const stored = storageUrl(BUCKETS.photos, objectKey);
    await putFile(BUCKETS.photos, objectKey, upload);

    const newPhoto = {
      id:               randomUUID(),
      uploaderId:       user.id,
      cameraId,
      storageUrl:       stored,
      exifFocalLength:  optionalNumber(upload.fields, "exifFocalLength"),
      exifAperture:     optionalNumber(upload.fields, "exifAperture"),
      exifIso:          optionalNumber(upload.fields, "exifIso"),
      exifShutterSpeed: optionalNumber(upload.fields, "exifShutterSpeed"),
      exifDigitalZoom:  optionalDigitalZoom(upload.fields),
      widthPx,
      heightPx,
      uploadDate:       new Date(),
      status:           "pending" as const,
    };

    try {
      await db.insert(photo).values(newPhoto);
    } catch (err) {
      await removeOrphan(stored);
      // aparat (albo cały telefon) usunięty w trakcie wysyłania pliku
      if (isForeignKeyError(err)) return fail(c, 404, "CAMERA_NOT_FOUND", "Camera not found");
      throw err;
    }
    await ensureVariants(BUCKETS.photos, objectKey, "photo");
    // usunięcie w trakcie tworzenia miniatur: miniatury powstały już po skasowaniu plików, sprzątamy je
    const saved = (await db.select({ status: photo.status }).from(photo).where(eq(photo.id, newPhoto.id)))[0];
    if (!saved || saved.status === "deleted") await removeOrphan(stored);
    if (!saved) return fail(c, 404, "CAMERA_NOT_FOUND", "Camera not found");
    return c.json({
      id: newPhoto.id, status: "pending", objectKey,
      thumbUrl: variantUrl(stored, "w480", false),
      mediumUrl: variantUrl(stored, "w1280", false),
    }, 201);
  } finally {
    await upload.cleanup();
  }
});

/**
 * Zdjęcia wgrane przez zalogowanego użytkownika (do galerii aparatów), najnowsze na górze.
 * ?status=pending|verified, ?cameraId=, ?smartphoneId=, ?page= (od 1), ?limit= (domyślnie 30, maks. 100).
 * Oczekujące zdjęcia mają podpisane linki (ważne 1-2 h), zweryfikowane - publiczne.
 */
uploadRouter.get("/photos/mine", requireAuth, async (c) => {
  const user = c.get("user");
  const q = c.req.query();
  const page = q["page"] === undefined ? 1 : Number(q["page"]);
  const limit = q["limit"] === undefined ? 30 : Number(q["limit"]);
  if (!Number.isInteger(page) || page < 1 || page > 1_000_000 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    return fail(c, 400, "INVALID_PAGE", "page must be >= 1 and limit between 1 and 100");
  }
  const conds: SQL[] = [eq(photo.uploaderId, user.id), ne(photo.status, "deleted")];
  if (q["status"] !== undefined) {
    if (q["status"] !== "pending" && q["status"] !== "verified") {
      return fail(c, 400, "INVALID_FIELD", "status must be pending or verified", { field: "status" });
    }
    conds.push(eq(photo.status, q["status"]));
  }
  if (q["cameraId"]) conds.push(eq(photo.cameraId, q["cameraId"]));
  if (q["smartphoneId"]) conds.push(eq(camera.smartphoneId, q["smartphoneId"]));
  const where = and(...conds);

  const rows = await db.select({
    id: photo.id, cameraId: photo.cameraId, smartphoneId: camera.smartphoneId,
    cameraType: camera.type, facing: camera.facing, status: photo.status, storageUrl: photo.storageUrl,
    widthPx: photo.widthPx, heightPx: photo.heightPx,
    exifFocalLength: photo.exifFocalLength, exifAperture: photo.exifAperture,
    exifIso: photo.exifIso, exifShutterSpeed: photo.exifShutterSpeed, exifDigitalZoom: photo.exifDigitalZoom,
    uploadDate: photo.uploadDate,
  }).from(photo).innerJoin(camera, eq(photo.cameraId, camera.id))
    .where(where).orderBy(desc(photo.uploadDate), desc(sql`${photo}.rowid`))
    .limit(limit).offset((page - 1) * limit);
  const total = (await db.select({ n: sql<number>`count(*)` }).from(photo)
    .innerJoin(camera, eq(photo.cameraId, camera.id)).where(where))[0]?.n ?? 0;
  const phones = await phoneSummaries(rows.map((r) => r.smartphoneId));

  c.header("Cache-Control", "private, no-cache");
  return c.json({
    data: rows.map(({ storageUrl: s, ...r }) => {
      const pub = r.status === "verified";
      return {
        ...r,
        phone: phones.get(r.smartphoneId) ?? null,
        url: mediaUrl(s, pub),
        thumbUrl: variantUrl(s, "w480", pub),
        mediumUrl: variantUrl(s, "w1280", pub),
      };
    }),
    page, limit, total,
  });
});

// Obraz do recenzji: maks. 60 MB, w pełnej rozdzielczości (bez ponownego kodowania),
// z danymi aparatu w EXIF (bez GPS i numerów seryjnych) i miniaturami 480 px oraz 1280 px.
uploadRouter.post("/review-media/upload", requireAuth, diskSpace, photoLimit, dailyUploads, async (c) => {
  const r = await receive(c, []);
  if ("error" in r) return r.error;
  const { upload } = r;

  try {
    const type = await sniffFile(upload.file.path);
    if (!type) return unsupported(c, "JPEG, PNG, WebP, GIF, HEIC, AVIF");

    await stripMetadataInPlace(upload.file.path, type.ext, "camera");
    const dims = await runImageJob(() => readDimensions(upload.file.path));

    const objectKey = `${randomUUID()}.${type.ext}`;
    await putFile(BUCKETS.reviewMedia, objectKey, upload);
    const stored = storageUrl(BUCKETS.reviewMedia, objectKey);
    await ensureVariants(BUCKETS.reviewMedia, objectKey, "review");

    // plik jest prywatny do czasu opublikowania recenzji; autor dostaje podpisany link do podglądu
    return c.json({
      objectKey,
      storageUrl: stored,
      url: mediaUrl(stored, false),
      type: "photo",
      widthPx: dims?.width ?? null,
      heightPx: dims?.height ?? null,
      thumbUrl: variantUrl(stored, "w480", false),
      mediumUrl: variantUrl(stored, "w1280", false),
    }, 201);
  } finally {
    await upload.cleanup();
  }
});

// Zdjęcie telefonu do katalogu (moderator): zmniejszane do 1600 px, bez metadanych, z miniaturami 512 i 1024 px.
// Nie wlicza się do limitu dziennego, który dotyczy zdjęć użytkowników; przed pełnym dyskiem chroni diskSpace.
uploadRouter.post("/device-image/upload", requireRole("moderator"), diskSpace, photoLimit, async (c) => {
  const r = await receive(c, []);
  if ("error" in r) return r.error;
  const { upload } = r;

  try {
    const type = await sniffFile(upload.file.path);
    if (!type || type.ext === "heic") return unsupported(c, "JPEG, PNG, WebP, GIF, AVIF");

    await stripMetadataInPlace(upload.file.path, type.ext, "orientation");
    await runImageJob(() => downscaleInPlace(upload.file.path, type.ext, DEVICE_IMAGE_SIDE));

    const objectKey = `${randomUUID()}.${type.ext}`;
    await putFile(BUCKETS.deviceImages, objectKey, upload, "public");
    const stored = storageUrl(BUCKETS.deviceImages, objectKey);
    await ensureVariants(BUCKETS.deviceImages, objectKey, "device");

    return c.json({
      objectKey, storageUrl: stored, url: publicUrl(stored),
      imageThumbUrl: variantUrl(stored, "w512", true), imageMediumUrl: variantUrl(stored, "w1024", true),
    }, 201);
  } finally {
    await upload.cleanup();
  }
});

export { uploadRouter };
