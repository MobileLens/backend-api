import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { smartphoneRedirect } from "../db/schema.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Aktualne id telefonu: gdy `id` zostało scalone z innym telefonem - id tamtego, inaczej bez zmian. */
export function currentPhoneId(id: string): string {
  return db.select({ to: smartphoneRedirect.smartphoneId }).from(smartphoneRedirect)
    .where(eq(smartphoneRedirect.oldId, id)).all()[0]?.to ?? id;
}

/**
 * Zapamiętuje scalenie `sourceId` -> `targetId` (w transakcji scalania, przed usunięciem źródła).
 * Wcześniejsze przekierowania na źródło prowadzą odtąd od razu do celu.
 */
export function redirectPhone(tx: Tx, sourceId: string, targetId: string): void {
  tx.update(smartphoneRedirect).set({ smartphoneId: targetId }).where(eq(smartphoneRedirect.smartphoneId, sourceId)).run();
  tx.insert(smartphoneRedirect).values({ oldId: sourceId, smartphoneId: targetId, createdAt: new Date() })
    .onConflictDoUpdate({ target: smartphoneRedirect.oldId, set: { smartphoneId: targetId } }).run();
}
