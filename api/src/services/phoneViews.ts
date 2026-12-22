import { inArray, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { phoneViewPending, smartphone } from "../db/schema.js";

// Wyświetlenia czekają w phone_view_pending i co 5 minut (index.ts) trafiają do smartphone.view_count. Każdy zapis zmienia
// viewCount, a z nim ETag telefonu i list, więc zapisywanie na bieżąco psułoby odpowiedzi 304.

/** Wołać tylko dla istniejącego telefonu. */
export async function addView(smartphoneId: string): Promise<void> {
  await db.insert(phoneViewPending).values({ smartphoneId, n: 1 })
    .onConflictDoUpdate({ target: phoneViewPending.smartphoneId, set: { n: sql`${phoneViewPending.n} + 1` } });
}

/** Dopisuje czekające wyświetlenia; zwraca liczbę telefonów. Oba zapytania są jednym zapisem, więc nic nie zginie ani się nie powtórzy. */
export async function flushViews(): Promise<number> {
  const [, flushed] = await db.batch([
    db.update(smartphone)
      .set({ viewCount: sql`${smartphone.viewCount} + (SELECT p.n FROM ${phoneViewPending} p WHERE p.smartphone_id = ${smartphone.id})` })
      .where(inArray(smartphone.id, db.select({ id: phoneViewPending.smartphoneId }).from(phoneViewPending))),
    db.delete(phoneViewPending).returning({ id: phoneViewPending.smartphoneId }),
  ]);
  return flushed.length;
}
