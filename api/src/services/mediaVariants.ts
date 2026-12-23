import { env } from "cloudflare:workers";
import { eq, lte, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { variantJob } from "../db/schema.js";
import { makesVariants, parseStorageUrl, r2Key, variantKey, type Variant } from "../lib/storage.js";

type Spec = { variant: Variant; width: number; quality: number };

/** Which thumbnails are made for each kind of file. */
export const VARIANT_SPECS: Record<"photo" | "review" | "device", Spec[]> = {
  photo:  [{ variant: "w480", width: 480, quality: 75 }, { variant: "w1280", width: 1280, quality: 80 }],
  review: [{ variant: "w480", width: 480, quality: 75 }, { variant: "w1280", width: 1280, quality: 82 }],
  device: [{ variant: "w512", width: 512, quality: 80 }, { variant: "w1024", width: 1024, quality: 82 }],
};
export type VariantKind = keyof typeof VARIANT_SPECS;

/** Cloudflare Images doesn't accept larger files. */
export const IMAGES_MAX_BYTES = 20 * 1024 * 1024;

const RETRY_AFTER_MIN = [5, 30, 120, 720]; // further attempts; after that only the original remains

/**
 * Makes a file's thumbnails. Never throws: failed ones go to variant_job and we try again (retryVariants).
 * Files that are too large and formats without thumbnails are skipped; the client then gets the original.
 */
export async function ensureVariants(url: string, kind: VariantKind): Promise<void> {
  try {
    await makeVariants(url, kind);
  } catch (err) {
    console.error(`[variants] ${url} failed:`, err);
    await db.insert(variantJob).values({ storageUrl: url, kind, nextAt: new Date(Date.now() + RETRY_AFTER_MIN[0]! * 60_000) })
      .onConflictDoNothing();
  }
}

async function makeVariants(url: string, kind: VariantKind): Promise<void> {
  const parsed = parseStorageUrl(url);
  if (!parsed || !makesVariants(parsed.key)) return;
  const original = r2Key(parsed.bucket, parsed.key);
  const made = await Promise.all(VARIANT_SPECS[kind].map(async ({ variant, width, quality }) => {
    const source = await env.MEDIA.get(original);
    if (!source) return null;
    if (source.size > IMAGES_MAX_BYTES) { await source.body.cancel(); return null; }
    const image = await env.IMAGES.input(source.body).transform({ width, fit: "scale-down" }).output({ format: "image/webp", quality });
    const key = r2Key(parsed.bucket, variantKey(parsed.key, variant));
    await env.MEDIA.put(key, await image.response().arrayBuffer());
    return key;
  }));
  // original deleted meanwhile: nobody would ever delete its thumbnails
  const keys = made.filter((k) => k !== null);
  if (keys.length > 0 && !(await env.MEDIA.head(original))) await env.MEDIA.delete(keys);
}

/** Retries failed thumbnails (every 5 minutes, index.ts). Returns the number that succeeded. */
export async function retryVariants(now = Date.now()): Promise<number> {
  const jobs = await db.select().from(variantJob).where(lte(variantJob.nextAt, new Date(now))).orderBy(variantJob.nextAt).limit(20);
  let done = 0;
  for (const job of jobs) {
    const mine = eq(variantJob.storageUrl, job.storageUrl);
    try {
      await makeVariants(job.storageUrl, job.kind);
      await db.delete(variantJob).where(mine);
      done++;
    } catch (err) {
      const wait = RETRY_AFTER_MIN[job.attempts + 1];
      console.error(`[variants] ${job.storageUrl} failed again${wait ? "" : ", giving up"}:`, err);
      if (wait === undefined) await db.delete(variantJob).where(mine);
      else await db.update(variantJob).set({ attempts: sql`${variantJob.attempts} + 1`, nextAt: new Date(now + wait * 60_000) }).where(mine);
    }
  }
  return done;
}

/**
 * Scales a saved image down to `maxSide` px on its longer side, in the same format. If that fails, the larger one stays.
 * GIFs don't change (animations).
 */
export async function downscaleStored(url: string, maxSide: number): Promise<void> {
  const parsed = parseStorageUrl(url)!;
  const format = ({ jpg: "image/jpeg", png: "image/png", webp: "image/webp" } as const)[parsed.key.split(".").pop() as "jpg"];
  if (!format) return;
  const key = r2Key(parsed.bucket, parsed.key);
  try {
    const source = await env.MEDIA.get(key);
    if (!source) return;
    const image = await env.IMAGES.input(source.body).transform({ width: maxSide, height: maxSide, fit: "scale-down" })
      .output({ format, quality: 85 });
    await env.MEDIA.put(key, await image.response().arrayBuffer());
  } catch (err) {
    console.error("[images] downscale failed:", err);
  }
}
