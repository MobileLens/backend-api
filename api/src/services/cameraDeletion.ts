import { sql } from "drizzle-orm";
import { atomically, type Writes } from "../db/atomically.js";
import { inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import { camera, photo } from "../db/schema.js";
import { deleteStoredObject } from "../lib/storage.js";

/**
 * Usuwa aparaty razem z ich zdjęciami.
 * Zdjęcia mają klucz obcy do aparatu z ON DELETE RESTRICT, więc trzeba je usunąć najpierw;
 * tryby wideo (camera_video_mode) znikają kaskadowo razem z aparatem.
 * Wiersze są usuwane jednym zapisem, a pliki dopiero po nim (błąd sprzątania plików nie cofa usunięcia z bazy).
 */
export async function deleteCamerasWithMedia(cameraIds: string[]) {
  const { files, ...counts } = await atomically(["catalogue", "photos"], (w) => deleteCameraRows(w, cameraIds));
  await deleteFiles(files);
  return counts;
}

/** Część bazodanowa, wewnątrz atomically (grupy catalogue i photos). `files` trzeba potem usunąć przez deleteFiles. */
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

/** Usuwa pliki po zatwierdzonym zapisie w bazie; błąd trafia tylko do logu. */
export async function deleteFiles(files: string[]): Promise<void> {
  const results = await Promise.allSettled(files.map((u) => deleteStoredObject(u)));
  for (const r of results) {
    if (r.status === "rejected") console.error("[media] storage cleanup failed:", r.reason);
  }
}
