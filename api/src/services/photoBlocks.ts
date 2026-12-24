import { and, desc, eq, notInArray, type SQL } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db } from "../db/index.js";
import { camera, photo, photoBlock } from "../db/schema.js";
import { publicUrl, variantUrl } from "../lib/storage.js";

// Hiding an uploader's gallery photos. Who uploaded a photo is not public, so nothing here may return the uploader, and
// these blocks stay apart from blocks of authors (blocks.ts): if one block hid both, the reviews that vanish along with
// the photos would give the uploader's name away.

/** SQL condition: the photo's uploader is not blocked by the viewer. undefined for someone not signed in. */
export function photoNotBlockedBy(viewerId: string | null): SQL | undefined {
  if (!viewerId) return undefined;
  return notInArray(photo.uploaderId,
    db.select({ id: photoBlock.uploaderId }).from(photoBlock).where(eq(photoBlock.blockerId, viewerId)));
}

/** The uploader of a photo that is in the gallery; null = there is no such photo. */
export async function galleryUploader(photoId: string): Promise<string | null> {
  return (await db.select({ id: photo.uploaderId }).from(photo).innerJoin(camera, eq(photo.cameraId, camera.id))
    .where(and(eq(photo.id, photoId), eq(photo.status, "verified"), eq(camera.status, "approved"))))[0]?.id ?? null;
}

/** Blocking the same person again changes nothing. Returns the block's id. */
export async function blockUploader(blockerId: string, uploaderId: string, photoId: string): Promise<string> {
  // the update changes nothing; it is there because DO NOTHING returns no row
  return (await db.insert(photoBlock).values({ id: randomUUID(), blockerId, uploaderId, photoId, createdAt: new Date() })
    .onConflictDoUpdate({ target: [photoBlock.blockerId, photoBlock.uploaderId], set: { blockerId } })
    .returning({ id: photoBlock.id }))[0]!.id;
}

export async function removePhotoBlock(blockerId: string, id: string): Promise<void> {
  await db.delete(photoBlock).where(and(eq(photoBlock.id, id), eq(photoBlock.blockerId, blockerId)));
}

/** The user's photo blocks, newest first. photo = the one they blocked through, null once it is no longer public. */
export async function photoBlocksOf(blockerId: string) {
  const rows = await db.select({ id: photoBlock.id, createdAt: photoBlock.createdAt, photoId: photo.id, storageUrl: photo.storageUrl })
    .from(photoBlock).leftJoin(photo, and(eq(photoBlock.photoId, photo.id), eq(photo.status, "verified")))
    .where(eq(photoBlock.blockerId, blockerId))
    .orderBy(desc(photoBlock.createdAt), desc(photoBlock.id));
  return rows.map(({ id, createdAt, photoId, storageUrl }) => ({
    id, createdAt,
    photo: photoId && storageUrl ? {
      id: photoId,
      url: publicUrl(storageUrl),
      thumbUrl: variantUrl(storageUrl, "w480", true),
      mediumUrl: variantUrl(storageUrl, "w1280", true),
    } : null,
  }));
}
