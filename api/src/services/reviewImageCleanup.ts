import { inArray, lt } from "drizzle-orm";
import { inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import { reviewMedia, reviewUpload } from "../db/schema.js";
import { deleteFiles } from "./cameraDeletion.js";

const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const BATCH = 100; // każdy obraz to kilka operacji na R2

/**
 * Usuwa obrazy wysłane do recenzji, ale od 7 dni w żadnej niezapisane, razem z miniaturami. Wiersz znika pierwszy, więc
 * nikt nie podepnie już kasowanego obrazu. Zwraca liczbę usuniętych obrazów.
 */
export async function removeAbandonedReviewImages(now = Date.now()): Promise<number> {
  let removed = 0;
  for (;;) {
    const old = db.select({ url: reviewUpload.storageUrl }).from(reviewUpload)
      .where(lt(reviewUpload.createdAt, new Date(now - MAX_AGE_MS))).limit(BATCH);
    const rows = await db.delete(reviewUpload).where(inArray(reviewUpload.storageUrl, old)).returning({ url: reviewUpload.storageUrl });
    // zabezpieczenie: obraz zapisany w recenzji zostaje, nawet gdyby miał też wiersz w review_upload
    const attached = new Set((await db.select({ url: reviewMedia.storageUrl }).from(reviewMedia)
      .where(inList(reviewMedia.storageUrl, rows.map((r) => r.url)))).map((r) => r.url));
    const files = rows.map((r) => r.url).filter((url) => !attached.has(url));
    await deleteFiles(files);
    removed += files.length;
    if (rows.length < BATCH) return removed;
  }
}
