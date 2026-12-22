import { Hono, type Context, type Next } from "hono";
import { eq, and, ne, desc, sql, type SQL } from "drizzle-orm";
import { isForeignKeyError } from "../db/helpers.js";
import { db } from "../db/index.js";
import { photo, camera, reviewUpload } from "../db/schema.js";
import { requireAuth, requireRole } from "../middleware/requireAuth.js";
import { storageUrl, publicUrl, mediaUrl, deleteStoredObject, BUCKETS, r2Key, variantUrl } from "../lib/storage.js";
import { fail } from "../lib/errors.js";
import { tooMany } from "../lib/rateLimit.js";
import { tidyNumber } from "../lib/numbers.js";
import { parseMultipartUpload, UploadError } from "../lib/multipart.js";
import type { HonoVariables } from "../types/honoTypes.js";
import { randomUUID } from "node:crypto";
import { sniffFile, storeStripped, readDimensions } from "../lib/images.js";
import { addDailyBytes, secondsToNextDay, takeDaily, usageDay } from "../services/dailyUsage.js";
import { downscaleStored, ensureVariants } from "../services/mediaVariants.js";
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

// Kontrole przed uploadem, w tej kolejności: konto, rozmiar, limit dzienny. Wszystkie odpowiadają przed odczytaniem treści.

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
 * Dzienny limit plików i bajtów na użytkownika. Nieudany upload też się liczy, bo zajął łącze i procesor.
 * Bez Content-Length zajmujemy największy dozwolony rozmiar, a po obsłudze żądania oddajemy nadwyżkę.
 */
async function dailyUploads(c: Ctx, next: Next) {
  const user = c.get("user"), day = usageDay(), declared = declaredBytes(c);
  if (!(await takeDaily(user, "upload", { bytes: declared ?? PHOTO_BODY_MAX, day }))) return tooMany(c, secondsToNextDay());
  if (declared !== null) return next();
  let received = 0;
  c.set("onReceived", (bytes) => { received = bytes; });
  try { await next(); }
  finally { await addDailyBytes(user.id, "upload", received - PHOTO_BODY_MAX, day); }
}

/**
 * Odbiera upload strumieniowo (duży plik ląduje w R2, nie w pamięci).
 * UWAGA dla klientów: pola wymagane (np. cameraId, widthPx, heightPx) muszą być
 * wysłane PRZED polem "file".
 */
async function receive(c: Ctx, required: string[]) {
  try {
    const upload = await parseMultipartUpload(c.req.raw, {
      maxFileBytes: PHOTO_MAX, maxBodyBytes: PHOTO_BODY_MAX, required, onReceived: c.get("onReceived"),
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

/** Jeśli zapis rekordu się nie uda, nie zostawiamy osieroconego pliku. */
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

uploadRouter.post("/photo/upload", requireAuth, photoLimit, dailyUploads, async (c) => {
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
    const type = await sniffFile(upload.file);
    if (!type) return unsupported(c, "JPEG, PNG, WebP, GIF, HEIC, AVIF");

    // Zdjęcie jest prywatne, dopóki nie zatwierdzi go moderator. Z EXIF zostają dane aparatu (model, obiektyw, ogniskowa,
    // przysłona, czas, ISO, data); GPS, numery seryjne i dane właściciela są usuwane.
    const objectKey = `${cameraId}/${randomUUID()}.${type.ext}`;
    const stored = storageUrl(BUCKETS.photos, objectKey);
    await storeStripped(upload.file, r2Key(BUCKETS.photos, objectKey), type.ext, "camera");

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
    await ensureVariants(stored, "photo");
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
uploadRouter.post("/review-media/upload", requireAuth, photoLimit, dailyUploads, async (c) => {
  const r = await receive(c, []);
  if ("error" in r) return r.error;
  const { upload } = r;

  try {
    const type = await sniffFile(upload.file);
    if (!type) return unsupported(c, "JPEG, PNG, WebP, GIF, HEIC, AVIF");

    const dims = await readDimensions(upload.file, type.ext);
    const objectKey = `${randomUUID()}.${type.ext}`;
    const stored = storageUrl(BUCKETS.reviewMedia, objectKey);
    await storeStripped(upload.file, r2Key(BUCKETS.reviewMedia, objectKey), type.ext, "camera");
    try {
      await db.insert(reviewUpload).values({ storageUrl: stored, createdAt: new Date() });
    } catch (err) {
      await removeOrphan(stored); // bez tego wiersza nikt by pliku nie podpiął ani nie posprzątał
      throw err;
    }
    await ensureVariants(stored, "review");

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
// Nie wlicza się do limitu dziennego, który dotyczy zdjęć użytkowników. HEIC i AVIF nie: przeglądarki albo Cloudflare Images
// ich nie obsługują, a to zdjęcie widzą wszyscy.
uploadRouter.post("/device-image/upload", requireRole("moderator"), photoLimit, async (c) => {
  const r = await receive(c, []);
  if ("error" in r) return r.error;
  const { upload } = r;

  try {
    const type = await sniffFile(upload.file);
    if (!type || type.ext === "heic" || type.ext === "avif") return unsupported(c, "JPEG, PNG, WebP, GIF");

    const dims = await readDimensions(upload.file, type.ext);
    const objectKey = `${randomUUID()}.${type.ext}`;
    const stored = storageUrl(BUCKETS.deviceImages, objectKey);
    await storeStripped(upload.file, r2Key(BUCKETS.deviceImages, objectKey), type.ext, "orientation");
    if (!dims || Math.max(dims.width, dims.height) > DEVICE_IMAGE_SIDE) await downscaleStored(stored, DEVICE_IMAGE_SIDE);
    await ensureVariants(stored, "device");

    return c.json({
      objectKey, storageUrl: stored, url: publicUrl(stored),
      imageThumbUrl: variantUrl(stored, "w512", true), imageMediumUrl: variantUrl(stored, "w1024", true),
    }, 201);
  } finally {
    await upload.cleanup();
  }
});

export { uploadRouter };
