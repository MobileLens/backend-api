import { createHash } from "node:crypto";
import { revisionOf } from "../db/atomically.js";

// Gotowe odpowiedzi katalogu w pamięci jednej instancji Workera. Wpis jest ważny, dopóki nie zmieni się numer wersji
// katalogu w bazie (db/atomically.ts), więc zmianę zrobioną przez inną instancję widać od razu.

type Entry = { at: number; revision: number; value: unknown };

const FIXED_TTL_MS = 10 * 60 * 1000;
const SEARCH_TTL_MS = 30 * 1000;      // tyle samo co max-age listy; obejmuje też licznik wyświetleń, który nie zmienia numeru wersji
const MAX_SEARCHES = 200;

const fixed = new Map<string, Entry>();
const searches = new Map<string, Entry>();

async function through<T>(map: Map<string, Entry>, key: string, ttl: number, max: number, load: () => Promise<T>): Promise<T> {
  // Numer czytamy przed danymi: po zmianie w trakcie liczenia wynik dostanie stary numer i nikt go już nie użyje.
  const revision = await revisionOf("catalogue");
  const now = Date.now();
  const hit = map.get(key);
  if (hit && hit.revision === revision && now - hit.at < ttl) return hit.value as T;
  const value = await load();
  map.delete(key);
  if (map.size >= max) map.delete(map.keys().next().value!);
  map.set(key, { at: now, revision, value });
  return value;
}

/** Odpowiedzi bez parametrów od klienta (facets, names, liczba telefonów marek). `key` musi pochodzić z kodu, nie z żądania. */
export const cachedFixed = <T>(key: string, load: () => Promise<T>) => through(fixed, key, FIXED_TTL_MS, 20, load);

/** Wyniki wyszukiwania. Klucz jest skracany do hasha, bo zapytanie klienta może być długie. Wyniku nie wolno zmieniać. */
export function cachedSearch<T>(query: unknown, load: () => Promise<T>): Promise<T> {
  const key = createHash("sha256").update(JSON.stringify(query)).digest("base64");
  return through(searches, key, SEARCH_TTL_MS, MAX_SEARCHES, load);
}
