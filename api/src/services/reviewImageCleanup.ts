import { unlinkSync } from "node:fs";
import { opendir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { inArray } from "drizzle-orm";
import { db } from "../db/index.js";
import { reviewMedia } from "../db/schema.js";
import { BUCKETS, PRIVATE_DIR, VARIANTS, parseStorageUrl } from "../lib/storage.js";

const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const BATCH = 50; // tyle obrazów naraz sprawdzamy i usuwamy bez oddawania sterowania

const VARIANT_SUFFIX = new RegExp(`\\.(${VARIANTS.join("|")})\\.webp$`);

/** Wspólna nazwa oryginału i jego miniatur: x.jpg, x.w480.webp i x.w480.webp.tmp -> x. */
function imageName(key: string): string {
  const file = key.replace(/\.tmp$/, "");
  return VARIANT_SUFFIX.test(file) ? file.replace(VARIANT_SUFFIX, "") : file.replace(/\.[^./]+$/, "");
}

/** Nazwy obrazów zapisanych w recenzjach. */
function attachedImages(): Set<string> {
  const names = new Set<string>();
  for (const { url } of db.select({ url: reviewMedia.storageUrl }).from(reviewMedia).all()) {
    const parsed = parseStorageUrl(url); // storage:// albo dawne minio://
    if (parsed?.bucket === BUCKETS.reviewMedia) names.add(imageName(parsed.key));
  }
  return names;
}

/** Które z tych plików ktoś zdążył w międzyczasie zapisać w recenzji. */
function attachedNow(keys: string[]): Set<string> {
  const urls = keys.flatMap((k) => ["storage", "minio"].map((scheme) => `${scheme}://${BUCKETS.reviewMedia}/${k}`));
  const rows = db.select({ url: reviewMedia.storageUrl }).from(reviewMedia).where(inArray(reviewMedia.storageUrl, urls)).all();
  return new Set(rows.map((r) => imageName(parseStorageUrl(r.url)!.key)));
}

/** Czas zapisu pliku; null, gdy plik już zniknął. */
async function modifiedAt(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mtimeMs;
  } catch { return null; }
}

/**
 * Usuwa z dysku obrazy wysłane do recenzji, ale nigdy w niej niezapisane (starsze niż 7 dni), razem z miniaturami.
 * Miniatury nie mają własnego wiersza, więc o wszystkich plikach obrazu decyduje wiersz oryginału.
 * Zwraca liczbę usuniętych plików.
 */
export async function removeAbandonedReviewImages(now = Date.now()): Promise<number> {
  const dir = join(PRIVATE_DIR, BUCKETS.reviewMedia);
  const attached = attachedImages();

  // opendir czyta katalog partiami; readdir z recursive przy 100 000 plików zatrzymywał API na 2 s
  const images = new Map<string, string[]>();
  for await (const entry of await opendir(dir, { recursive: true, bufferSize: 1000 })) {
    if (!entry.isFile()) continue;
    const f = relative(dir, join(entry.parentPath, entry.name)).replaceAll("\\", "/");
    const name = imageName(f);
    if (attached.has(name)) continue;
    const group = images.get(name);
    if (group) group.push(f); else images.set(name, [f]);
  }

  // obraz jest porzucony, gdy żaden jego plik nie jest nowszy niż 7 dni
  const abandoned: { name: string; files: string[] }[] = [];
  for (const [name, group] of images) {
    const times = await Promise.all(group.map((f) => modifiedAt(join(dir, f))));
    const existing = group.filter((_, i) => times[i] !== null);
    if (existing.length > 0 && times.every((t) => t === null || t < now - MAX_AGE_MS)) abandoned.push({ name, files: existing });
  }

  let removed = 0;
  for (let i = 0; i < abandoned.length; i += BATCH) {
    const batch = abandoned.slice(i, i + BATCH);
    // Od listowania mogło minąć trochę czasu. Sprawdzenie i usunięcie są synchroniczne, więc żadne żądanie
    // nie zapisze obrazu w recenzji pomiędzy nimi.
    const saved = attachedNow(batch.flatMap((b) => b.files));
    for (const { name, files: group } of batch) {
      if (saved.has(name)) continue;
      for (const f of group) {
        try { unlinkSync(join(dir, f)); removed++; }
        catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[review-images] could not remove ${f}:`, err);
        }
      }
    }
    await new Promise((resolve) => setImmediate(resolve)); // żądania czekające w kolejce
  }
  return removed;
}
