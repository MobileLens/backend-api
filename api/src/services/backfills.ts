import { eq, inArray } from "drizzle-orm";
import { db, naturalKey } from "../db/index.js";
import { brand, smartphone } from "../db/schema.js";
import { brandKey } from "../lib/names.js";

/** Klucz sortowania telefonów sprzed tej kolumny (albo po zmianie naturalKey). Bezpieczne przy każdym starcie. */
export function backfillSortKeys(): number {
  const stale = db.select({ id: smartphone.id, name: smartphone.modelName, key: smartphone.sortKey }).from(smartphone).all()
    .filter((r) => r.key !== naturalKey(r.name));
  db.transaction((tx) => {
    for (const r of stale) tx.update(smartphone).set({ sortKey: naturalKey(r.name) }).where(eq(smartphone.id, r.id)).run();
  });
  return stale.length;
}

/**
 * Klucz nazwy marek: sprzed tej kolumny albo nieaktualny (starsza wersja API zmieniła samą nazwę). Bezpieczne przy
 * każdym starcie. Marka, która powtarza już istniejącą, zostaje bez klucza (do scalenia ręcznie).
 */
export function backfillBrandKeys(): number {
  const rows = db.select({ id: brand.id, name: brand.name, key: brand.nameKey }).from(brand).all();
  const stale = rows.filter((r) => r.key !== brandKey(r.name));
  const taken = new Set(rows.filter((r) => r.key === brandKey(r.name)).map((r) => r.key));
  if (stale.length === 0) return 0;
  let done = 0;
  db.transaction((tx) => {
    // najpierw zwolnienie starych kluczy: mogą być potrzebne innej marce
    tx.update(brand).set({ nameKey: null }).where(inArray(brand.id, stale.map((r) => r.id))).run();
    for (const r of stale) {
      const k = brandKey(r.name);
      if (!k || taken.has(k)) {
        console.warn(`[brands] "${r.name}" (${r.id}) duplicates another brand - merge it by hand`);
        continue;
      }
      taken.add(k);
      tx.update(brand).set({ nameKey: k }).where(eq(brand.id, r.id)).run();
      done++;
    }
  });
  return done;
}
