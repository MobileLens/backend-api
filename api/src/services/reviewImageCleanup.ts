import { inArray, lt } from "drizzle-orm";
import { inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import { reviewMedia, reviewUpload } from "../db/schema.js";
import { deleteFiles } from "./cameraDeletion.js";

const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const BATCH = 100; // each image is several operations on R2

/**
 * Deletes images uploaded for reviews but saved in none for 7 days, together with their thumbnails. The row goes first, so
 * nobody can attach an image being deleted. Returns the number of images deleted.
 */
export async function removeAbandonedReviewImages(now = Date.now()): Promise<number> {
  let removed = 0;
  for (;;) {
    const old = db.select({ url: reviewUpload.storageUrl }).from(reviewUpload)
      .where(lt(reviewUpload.createdAt, new Date(now - MAX_AGE_MS))).limit(BATCH);
    const rows = await db.delete(reviewUpload).where(inArray(reviewUpload.storageUrl, old)).returning({ url: reviewUpload.storageUrl });
    // safeguard: an image saved in a review stays, even if it also had a row in review_upload
    const attached = new Set((await db.select({ url: reviewMedia.storageUrl }).from(reviewMedia)
      .where(inList(reviewMedia.storageUrl, rows.map((r) => r.url)))).map((r) => r.url));
    const files = rows.map((r) => r.url).filter((url) => !attached.has(url));
    await deleteFiles(files);
    removed += files.length;
    if (rows.length < BATCH) return removed;
  }
}
