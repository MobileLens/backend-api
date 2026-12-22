import { eq } from "drizzle-orm";
import type { Writes } from "../db/atomically.js";
import { inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import { smartphoneRedirect } from "../db/schema.js";

/** Aktualne id telefonu: gdy `id` zostało scalone z innym telefonem - id tamtego, inaczej bez zmian. */
export async function currentPhoneId(id: string): Promise<string> {
  return (await db.select({ to: smartphoneRedirect.smartphoneId }).from(smartphoneRedirect)
    .where(eq(smartphoneRedirect.oldId, id)))[0]?.to ?? id;
}

/** To samo dla listy; wynik ma tę samą długość i kolejność. */
export async function currentPhoneIds(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const moved = new Map((await db.select({ from: smartphoneRedirect.oldId, to: smartphoneRedirect.smartphoneId })
    .from(smartphoneRedirect).where(inList(smartphoneRedirect.oldId, ids))).map((r) => [r.from, r.to]));
  return ids.map((id) => moved.get(id) ?? id);
}

/**
 * Zapamiętuje scalenie `sourceId` -> `targetId` (przed usunięciem źródła).
 * Wcześniejsze przekierowania na źródło prowadzą odtąd od razu do celu.
 */
export function redirectPhone(w: Writes, sourceId: string, targetId: string): void {
  w.add(
    db.update(smartphoneRedirect).set({ smartphoneId: targetId }).where(eq(smartphoneRedirect.smartphoneId, sourceId)),
    db.insert(smartphoneRedirect).values({ oldId: sourceId, smartphoneId: targetId, createdAt: new Date() })
      .onConflictDoUpdate({ target: smartphoneRedirect.oldId, set: { smartphoneId: targetId } }),
  );
}
