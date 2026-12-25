import { env } from "cloudflare:workers";
import { Hono, type Context, type Next } from "hono";
import { eq, and, ne, desc, sql, type SQL } from "drizzle-orm";
import { isForeignKeyError } from "../db/helpers.js";
import { db } from "../db/index.js";
import { photo, camera, reviewUpload, bugReport, bugReportFile } from "../db/schema.js";
import { requireAuth, requireRole } from "../middleware/requireAuth.js";
import { storageUrl, publicUrl, mediaUrl, deleteStoredObject, BUCKETS, r2Key, variantUrl } from "../lib/storage.js";
import { fail } from "../lib/errors.js";
import { tooMany } from "../lib/rateLimit.js";
import { invalidPage } from "../lib/requests.js";
import { verifyUploadToken } from "../lib/uploadToken.js";
import { tidyNumber } from "../lib/numbers.js";
import { parseMultipartUpload, UploadError } from "../lib/multipart.js";
import type { Source } from "../lib/r2.js";
import type { HonoVariables } from "../types/honoTypes.js";
import { randomUUID } from "node:crypto";
import { DamagedImageError, sniffFile, storeStripped, readDimensions, type MetadataMode } from "../lib/images.js";
import { addDailyBytes, secondsToNextDay, takeDaily, usageDay } from "../services/dailyUsage.js";
import { downscaleStored, ensureVariants } from "../services/mediaVariants.js";
import { phoneSummaries } from "../services/phones.js";

type Variables = HonoVariables & { onReceived?: (bytes: number) => void };
const uploadRouter = new Hono<{ Variables: Variables }>();
type Ctx = Context<{ Variables: Variables }>;

const MB = 1024 * 1024;
const PHOTO_MAX = 60 * MB;                    // just the file
const SCREENSHOT_MAX = 10 * MB;
const CAMERA_REPORT_MAX = 2 * MB;             // read whole into memory
/** The whole request: file, fields and headers of the multipart parts. */
const bodyMax = (maxFileBytes: number) => maxFileBytes + MB;
const PHOTO_BODY_MAX = bodyMax(PHOTO_MAX);

/** Announced request size; null when the client didn't give it (Transfer-Encoding: chunked). */
function declaredBytes(c: Ctx): number | null {
  const raw = c.req.header("content-length");
  const n = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(n) ? n : null;
}

// Checks before an upload, in this order: account, size, daily limit. All of them answer before the body is read.

/**
 * A request that is too large is refused at once and doesn't use the daily limit, because nothing was received.
 * A request without Content-Length is measured by the parser while being received.
 */
const sizeLimit = (maxFileBytes: number) => async (c: Ctx, next: Next) => {
  if ((declaredBytes(c) ?? 0) > bodyMax(maxFileBytes)) {
    return fail(c, 413, "FILE_TOO_LARGE", `File is too large (max ${maxFileBytes / MB} MB)`);
  }
  await next();
};
const photoLimit = sizeLimit(PHOTO_MAX);

/**
 * Daily limit of files and bytes per user. A failed upload counts too, because it used bandwidth and CPU.
 * Without Content-Length we reserve the largest allowed size and give the excess back after handling the request.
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
 * Receives an upload as a stream (a large file lands in R2, not in memory).
 * NOTE for clients: required fields (e.g. cameraId, widthPx, heightPx) must be
 * sent BEFORE the "file" field.
 */
async function receive(c: Ctx, required: string[], maxFileBytes = PHOTO_MAX) {
  try {
    const upload = await parseMultipartUpload(c.req.raw, {
      maxFileBytes, maxBodyBytes: bodyMax(maxFileBytes), required, onReceived: c.get("onReceived"),
    });
    return { upload } as const;
  } catch (err) {
    if (err instanceof UploadError) {
      return { error: fail(c, err.status, err.code, err.message) } as const;
    }
    throw err;
  }
}

/** Digital zoom of a photo: a number 1-100; any other value (empty, not a number, out of range) = unknown (null). */
function optionalDigitalZoom(fields: Record<string, string>): number | null {
  const z = optionalNumber(fields, "exifDigitalZoom");
  return z !== null && z >= 1 && z <= 100 ? z : null;
}

function optionalNumber(fields: Record<string, string>, key: string): number | null {
  const raw = fields[key];
  if (raw === undefined || raw.trim() === "") return null;
  // the fraction "1/100" (exposure time) is a number too: 0.01
  const frac = /^\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*$/.exec(raw);
  const n = frac ? Number(frac[1]) / Number(frac[2]) : Number(raw);
  return Number.isFinite(n) ? tidyNumber(n) : null;
}

/** If saving the record fails, we don't leave an orphaned file. */
async function removeOrphan(url: string) {
  try {
    await deleteStoredObject(url);
  } catch (err) {
    console.error("[upload] could not remove orphaned object:", err);
  }
}

const DEVICE_IMAGE_SIDE = 1600;            // longer side of a phone picture in the catalogue

const unsupported = (c: Ctx, what: string) =>
  fail(c, 400, "UNSUPPORTED_MEDIA_TYPE", `Unsupported file type. Accepted: ${what}`);

/** Saves the image without private metadata; a file it can't be removed from is refused. null = saved. */
async function store(c: Ctx, file: Source, key: string, ext: string, mode: MetadataMode): Promise<Response | null> {
  try {
    await storeStripped(file, key, ext, mode);
    return null;
  } catch (err) {
    if (!(err instanceof DamagedImageError)) throw err;
    console.warn("[upload] damaged image refused:", err.message);
    return fail(c, 400, "INVALID_IMAGE", "The image file is damaged");
  }
}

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

    // the file's type from its content, not from the client's header
    const type = await sniffFile(upload.file);
    if (!type) return unsupported(c, "JPEG, PNG, WebP, GIF, HEIC, AVIF");

    // The photo is private until a moderator approves it. Camera data stays in the EXIF (model, lens, focal length,
    // aperture, exposure time, ISO, date); GPS, serial numbers and owner data are removed.
    const objectKey = `${cameraId}/${randomUUID()}.${type.ext}`;
    const stored = storageUrl(BUCKETS.photos, objectKey);
    const refused = await store(c, upload.file, r2Key(BUCKETS.photos, objectKey), type.ext, "camera");
    if (refused) return refused;

    const focal35mm = optionalNumber(upload.fields, "exifFocalLength35mm");
    const newPhoto = {
      id:               randomUUID(),
      uploaderId:       user.id,
      cameraId,
      storageUrl:       stored,
      exifFocalLength:  optionalNumber(upload.fields, "exifFocalLength"),
      exifFocalLength35mm: focal35mm !== null && focal35mm > 0 ? focal35mm : null,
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
      // the camera (or the whole phone) was deleted while the file was being sent
      if (isForeignKeyError(err)) return fail(c, 404, "CAMERA_NOT_FOUND", "Camera not found");
      throw err;
    }
    await ensureVariants(stored, "photo");
    // deleted while thumbnails were being made: they appeared after the files were deleted, so we clean them up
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
 * Photos uploaded by the signed-in user (to camera galleries), newest at the top.
 * ?status=pending|verified, ?cameraId=, ?smartphoneId=, ?page= (from 1), ?limit= (default 30, max 100).
 * Pending photos have signed links (valid 1-2 h), verified ones public links.
 */
uploadRouter.get("/photos/mine", requireAuth, async (c) => {
  const user = c.get("user");
  const q = c.req.query();
  const page = q["page"] === undefined ? 1 : Number(q["page"]);
  const limit = q["limit"] === undefined ? 30 : Number(q["limit"]);
  if (!Number.isInteger(page) || page < 1 || page > 1_000_000 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    return invalidPage(c);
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
    exifFocalLength: photo.exifFocalLength, exifFocalLength35mm: photo.exifFocalLength35mm,
    exifAperture: photo.exifAperture,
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

// Image for a review: max 60 MB, in full resolution (not re-encoded),
// with camera data in EXIF (no GPS or serial numbers) and thumbnails of 480 px and 1280 px.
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
    const refused = await store(c, upload.file, r2Key(BUCKETS.reviewMedia, objectKey), type.ext, "camera");
    if (refused) return refused;
    try {
      await db.insert(reviewUpload).values({ storageUrl: stored, createdAt: new Date() });
    } catch (err) {
      await removeOrphan(stored); // without this row nobody could attach the file or clean it up
      throw err;
    }
    await ensureVariants(stored, "review");

    // the file is private until the review is published; the author gets a signed link for the preview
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

// Phone picture for the catalogue (moderator): scaled down to 1600 px, without metadata, with thumbnails of 512 and 1024 px.
// Not counted in the daily limit, which concerns users' photos. No HEIC or AVIF: browsers or Cloudflare Images
// don't support them, and everyone sees this picture.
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
    const refused = await store(c, upload.file, r2Key(BUCKETS.deviceImages, objectKey), type.ext, "orientation");
    if (refused) return refused;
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

// ── Files of a bug report ────────────────────────────────────────────────────
// No session: the X-Upload-Token from the answer to POST /api/bug-reports gives access, also to people without an account.
// The number of reports is limited, and so are the places for files in each, so these don't use the daily upload limit.

type BugFile = { kind: "screenshot" | "camera_report"; position: number };
const SCREENSHOT_PLACES = 3;

/** Whether this report can get a file here; null = yes. Everything is checked before the body is read. */
async function refusal(c: Ctx, reportId: string, { kind, position }: BugFile): Promise<Response | null> {
  if (!verifyUploadToken(reportId, c.req.header("x-upload-token") ?? "")) {
    return fail(c, 403, "INVALID_UPLOAD_TOKEN", "The time to add files to this report has passed");
  }
  if (!Number.isInteger(position)) {
    return fail(c, 400, "INVALID_FIELD", `position must be between 1 and ${SCREENSHOT_PLACES}`, { field: "position" });
  }
  const report = await db.select({ id: bugReport.id }).from(bugReport).where(eq(bugReport.id, reportId));
  if (!report[0]) return fail(c, 404, "REPORT_NOT_FOUND", "Report not found");
  const file = await db.select({ kind: bugReportFile.kind }).from(bugReportFile)
    .where(and(eq(bugReportFile.reportId, reportId), eq(bugReportFile.kind, kind), eq(bugReportFile.position, position)));
  // a retry after a lost answer: the file is already here
  return file[0] ? c.json({ ok: true }) : null;
}

/** Adds the saved file to the report. When someone else has just filled this place, their file stays and this one goes. */
async function attach(c: Ctx, reportId: string, { kind, position }: BugFile, stored: string): Promise<Response> {
  try {
    const added = await db.insert(bugReportFile).values({ reportId, kind, position, storageUrl: stored })
      .onConflictDoNothing().returning({ position: bugReportFile.position });
    if (added.length > 0) return c.json({ ok: true }, 201);
    await removeOrphan(stored);
    return c.json({ ok: true });
  } catch (err) {
    await removeOrphan(stored);
    if (isForeignKeyError(err)) return fail(c, 404, "REPORT_NOT_FOUND", "Report not found"); // deleted in the meantime
    throw err;
  }
}

uploadRouter.post("/bug-reports/:id/screenshots/:position", sizeLimit(SCREENSHOT_MAX), async (c) => {
  const id = c.req.param("id") as string, raw = c.req.param("position") as string;
  const place: BugFile = { kind: "screenshot", position: /^[1-9]$/.test(raw) && Number(raw) <= SCREENSHOT_PLACES ? Number(raw) : NaN };
  const denied = await refusal(c, id, place);
  if (denied) return denied;
  const r = await receive(c, [], SCREENSHOT_MAX);
  if ("error" in r) return r.error;
  const { upload } = r;
  try {
    // only types whose metadata can be removed and that every browser shows
    const type = await sniffFile(upload.file);
    if (!type || !["jpg", "png", "webp"].includes(type.ext)) return unsupported(c, "JPEG, PNG, WebP");
    const key = `${id}/${randomUUID()}.${type.ext}`;
    const refused = await store(c, upload.file, r2Key(BUCKETS.bugReports, key), type.ext, "orientation");
    if (refused) return refused;
    return await attach(c, id, place, storageUrl(BUCKETS.bugReports, key));
  } finally {
    await upload.cleanup();
  }
});

/** The bytes as they are when they are UTF-8 text; null for anything else. */
function textOnly(data: Buffer): Buffer | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data).includes("\0") ? null : data;
  } catch { return null; }
}

uploadRouter.post("/bug-reports/:id/camera-report", sizeLimit(CAMERA_REPORT_MAX), async (c) => {
  const id = c.req.param("id") as string;
  const place: BugFile = { kind: "camera_report", position: 1 };
  const denied = await refusal(c, id, place);
  if (denied) return denied;
  const r = await receive(c, [], CAMERA_REPORT_MAX);
  if ("error" in r) return r.error;
  const { upload } = r;
  try {
    const text = textOnly(await upload.file.read(0, upload.file.size));
    if (!text) return unsupported(c, "plain text (UTF-8)");
    const key = `${id}/${randomUUID()}.txt`;
    await env.MEDIA.put(r2Key(BUCKETS.bugReports, key), text);
    return await attach(c, id, place, storageUrl(BUCKETS.bugReports, key));
  } finally {
    await upload.cleanup();
  }
});

export { uploadRouter };
