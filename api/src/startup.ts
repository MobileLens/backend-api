import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { db, optimizeDatabase } from "./db/index.js";
import { camera } from "./db/schema.js";
import { sensorDenominatorOf } from "./lib/cameraSpec.js";
import { ensureStorageDirs } from "./lib/storage.js";
import { backfillBrandKeys, backfillSortKeys } from "./services/backfills.js";
import { tidyStoredNumbers } from "./services/numberCleanup.js";
import { backfillReviewPhones } from "./services/reviewPhones.js";
import { backfillSensorApprox } from "./services/sensorApproxService.js";

/** Przygotowanie katalogów i uzupełnienie danych sprzed nowych kolumn. Przed przyjęciem pierwszego żądania. */
export async function prepareData(): Promise<void> {
  await ensureStorageDirs();

  // Liczby zapisane przed zaokrąglaniem (szum float32 z Androida) - jednorazowo, potem nic nie zmienia.
  const tidied = tidyStoredNumbers();
  if (tidied > 0) console.log(`[numbers] tidied ${tidied} rows`);

  // Rozmiar matrycy jako liczba (do filtrów) dla aparatów zapisanych przed dodaniem tej kolumny.
  for (const r of db.select({ id: camera.id, f: camera.sensorFormat }).from(camera)
    .where(and(isNotNull(camera.sensorFormat), isNull(camera.sensorDenominator))).all()) {
    const d = sensorDenominatorOf(r.f);
    if (d !== null) db.update(camera).set({ sensorDenominator: d }).where(eq(camera.id, r.id)).run();
  }

  // Przybliżony rozmiar matrycy (sensorFormatApprox) dla aparatów zapisanych wcześniej albo po zmianie wzoru.
  const approxUpdated = backfillSensorApprox();
  if (approxUpdated > 0) console.log(`[sensor] approximation updated for ${approxUpdated} cameras`);

  // Recenzje sprzed recenzji porównawczych: wiersz z telefonem głównym w review_smartphone.
  const linkedReviews = backfillReviewPhones();
  if (linkedReviews > 0) console.log(`[reviews] linked ${linkedReviews} reviews to their smartphones`);

  const sortKeys = backfillSortKeys();
  if (sortKeys > 0) console.log(`[smartphones] sort key set for ${sortKeys} phones`);
  const brandKeys = backfillBrandKeys();
  if (brandKeys > 0) console.log(`[brands] name key set for ${brandKeys} brands`);

  // Statystyki dla planisty zapytań SQLite.
  optimizeDatabase();
}
