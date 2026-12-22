import { eq, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { smartphone } from "../db/schema.js";

// Wyświetlenia zbierane w pamięci i zapisywane co 5 minut (index.ts) oraz przy zatrzymaniu serwera. Każdy zapis zmienia
// viewCount, a z nim ETag telefonu i list, więc zapisywanie na bieżąco psułoby odpowiedzi 304.

const pending = new Map<string, number>();

/** Wołać tylko dla istniejącego telefonu. */
export function addView(smartphoneId: string): void {
  pending.set(smartphoneId, (pending.get(smartphoneId) ?? 0) + 1);
}

/** Zapisuje zebrane wyświetlenia. Przy błędzie zostają w pamięci do następnego razu. */
export function flushViews(): number {
  if (pending.size === 0) return 0;
  const batch = [...pending];
  db.transaction((tx) => {
    for (const [id, n] of batch) {
      tx.update(smartphone).set({ viewCount: sql`${smartphone.viewCount} + ${n}` }).where(eq(smartphone.id, id)).run();
    }
  });
  pending.clear(); // synchronicznie po transakcji, więc nic nie mogło dojść w międzyczasie
  return batch.length;
}
