/** Nazwa do zapisania: bez niewidocznych i sterujących znaków, pojedyncze spacje, znaki pełnej szerokości jako zwykłe. */
export const cleanName = (s: string) =>
  s.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").replace(/\p{C}/gu, "").trim();

/** Najdłuższa nazwa przed czyszczeniem (cleanName skraca niewidoczne znaki i spacje); sprawdzać przed cleanName. */
export const RAW_NAME_MAX = 512;

/** Klucz do porównywania nazw marek (kolumna brand.name_key): dodatkowo bez wielkości liter, także polskich. */
export const brandKey = (s: string) => cleanName(s).toLowerCase();

/**
 * Klucz sortowania naturalnego: małe litery, a liczby dopełnione zerami do 12 cyfr, więc porównanie
 * tekstowe daje kolejność "Galaxy S8, S9, S20" i "Pixel 9, 10" (a nie "S20, S8" jak przy zwykłym tekście).
 * D1 nie ma własnych funkcji SQL, dlatego klucz jest zapisany w kolumnach sort_key.
 */
export function naturalKey(text: string): string {
  return text.toLowerCase().replace(/\d+/g, (d) => (d.replace(/^0+(?=\d)/, "")).padStart(12, "0"));
}
