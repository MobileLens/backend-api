import { and, inArray, ne } from "drizzle-orm";
import { db } from "../db/index.js";
import { brand, smartphone } from "../db/schema.js";
import { BUCKETS, fromPublicUrl, parseStorageUrl, publicUrl, storageUrl } from "../lib/storage.js";

/** The key of a catalogue picture; null for no picture, a link to another site and files of other kinds (users' photos). */
function pictureKey(url: string | null): string | null {
  const file = url ? parseStorageUrl(fromPublicUrl(url)) : null;
  return file?.bucket === BUCKETS.deviceImages ? file.key : null;
}

/**
 * For a phone or brand (`ownerId`) that is losing its picture or logo `url` (to `replacement`, if any): the file to delete
 * with deleteFiles after the write, because catalogue pictures are public for as long as they exist. Empty when another
 * phone or brand uses the file. Call it inside atomically (group catalogue).
 */
export async function abandonedPicture(url: string | null, ownerId: string, replacement: string | null = null): Promise<string[]> {
  const key = pictureKey(url);
  if (!key || key === pictureKey(replacement)) return [];
  const file = storageUrl(BUCKETS.deviceImages, key);
  const addresses = [file, file.replace("storage:", "minio:"), publicUrl(file)!];
  // ids are UUIDs, so a phone's id never excludes a brand
  const phones = await db.select({ id: smartphone.id }).from(smartphone)
    .where(and(inArray(smartphone.imageUrl, addresses), ne(smartphone.id, ownerId))).limit(1);
  const brands = await db.select({ id: brand.id }).from(brand)
    .where(and(inArray(brand.logoUrl, addresses), ne(brand.id, ownerId))).limit(1);
  return phones.length + brands.length > 0 ? [] : [file];
}
