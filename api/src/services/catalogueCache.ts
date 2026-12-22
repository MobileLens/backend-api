import { createHash } from "node:crypto";

// Gotowe odpowiedzi katalogu w pamięci. Każda zmiana telefonu, aparatu lub marki musi wywołać catalogueChanged()
// (po zatwierdzeniu transakcji).

type Entry = { at: number; value: unknown };

const FIXED_TTL_MS = 10 * 60 * 1000;  // zabezpieczenie na wypadek zmian w bazie z pominięciem API
const SEARCH_TTL_MS = 30 * 1000;      // tyle samo co max-age listy; obejmuje też licznik wyświetleń i nowe miniatury
const MAX_SEARCHES = 200;

const fixed = new Map<string, Entry>();
const searches = new Map<string, Entry>();
let generation = 0;

export function catalogueChanged(): void {
  generation++;
  fixed.clear();
  searches.clear();
}

async function through<T>(map: Map<string, Entry>, key: string, ttl: number, max: number, load: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = map.get(key);
  if (hit && now - hit.at < ttl) return hit.value as T;
  const startedAt = generation;
  const value = await load();
  // zmiana w trakcie liczenia: wynik może być już nieaktualny, więc go nie zapamiętujemy
  if (startedAt === generation) {
    map.delete(key);
    if (map.size >= max) map.delete(map.keys().next().value!);
    map.set(key, { at: now, value });
  }
  return value;
}

/** Odpowiedzi bez parametrów od klienta (facets, names, liczba telefonów marek). `key` musi pochodzić z kodu, nie z żądania. */
export const cachedFixed = <T>(key: string, load: () => Promise<T>) => through(fixed, key, FIXED_TTL_MS, 20, load);

/** Wyniki wyszukiwania. Klucz jest skracany do hasha, bo zapytanie klienta może być długie. Wyniku nie wolno zmieniać. */
export function cachedSearch<T>(query: unknown, load: () => Promise<T>): Promise<T> {
  const key = createHash("sha256").update(JSON.stringify(query)).digest("base64");
  return through(searches, key, SEARCH_TTL_MS, MAX_SEARCHES, load);
}
