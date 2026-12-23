import { eq } from "drizzle-orm";
import type { Writes } from "../db/atomically.js";
import { inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import { smartphoneRedirect } from "../db/schema.js";

/** The phone's current id: when `id` was merged into another phone, that phone's id, otherwise unchanged. */
export async function currentPhoneId(id: string): Promise<string> {
  return (await db.select({ to: smartphoneRedirect.smartphoneId }).from(smartphoneRedirect)
    .where(eq(smartphoneRedirect.oldId, id)))[0]?.to ?? id;
}

/** The same for a list; the result has the same length and order. */
export async function currentPhoneIds(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const moved = new Map((await db.select({ from: smartphoneRedirect.oldId, to: smartphoneRedirect.smartphoneId })
    .from(smartphoneRedirect).where(inList(smartphoneRedirect.oldId, ids))).map((r) => [r.from, r.to]));
  return ids.map((id) => moved.get(id) ?? id);
}

/**
 * Remembers the merge `sourceId` -> `targetId` (before the source is deleted).
 * Earlier redirects to the source lead straight to the target from then on.
 */
export function redirectPhone(w: Writes, sourceId: string, targetId: string): void {
  w.add(
    db.update(smartphoneRedirect).set({ smartphoneId: targetId }).where(eq(smartphoneRedirect.smartphoneId, sourceId)),
    db.insert(smartphoneRedirect).values({ oldId: sourceId, smartphoneId: targetId, createdAt: new Date() })
      .onConflictDoUpdate({ target: smartphoneRedirect.oldId, set: { smartphoneId: targetId } }),
  );
}
