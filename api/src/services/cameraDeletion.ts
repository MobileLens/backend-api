import { sql } from "drizzle-orm";
import { atomically, type Writes } from "../db/atomically.js";
import { inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import { camera, photo } from "../db/schema.js";
import { deleteStoredObject } from "../lib/storage.js";

/**
 * Deletes cameras together with their photos.
 * Photos have a foreign key to the camera with ON DELETE RESTRICT, so they have to be deleted first;
 * video modes (camera_video_mode) go with the camera by cascade.
 * Rows are deleted in one write and files only after it (a file cleanup error doesn't undo the deletion from the database).
 */
export async function deleteCamerasWithMedia(cameraIds: string[]) {
  const { files, ...counts } = await atomically(["catalogue", "photos"], (w) => deleteCameraRows(w, cameraIds));
  await deleteFiles(files);
  return counts;
}

/** The database part, inside atomically (groups catalogue and photos). `files` must then be deleted with deleteFiles. */
export async function deleteCameraRows(w: Writes, cameraIds: string[]) {
  if (cameraIds.length === 0) return { cameras: 0, photos: 0, files: [] as string[] };
  const photos = await db.select({ storageUrl: photo.storageUrl }).from(photo).where(inList(photo.cameraId, cameraIds));
  const cameras = (await db.select({ n: sql<number>`count(*)` }).from(camera).where(inList(camera.id, cameraIds)))[0]?.n ?? 0;
  w.add(
    db.delete(photo).where(inList(photo.cameraId, cameraIds)),
    db.delete(camera).where(inList(camera.id, cameraIds)),
  );
  return { cameras, photos: photos.length, files: photos.map((p) => p.storageUrl) };
}

/** Deletes files after the database write is committed; an error only goes to the log. */
export async function deleteFiles(files: string[]): Promise<void> {
  const results = await Promise.allSettled(files.map((u) => deleteStoredObject(u)));
  for (const r of results) {
    if (r.status === "rejected") console.error("[media] storage cleanup failed:", r.reason);
  }
}
