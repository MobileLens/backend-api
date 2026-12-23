import { createHash } from "node:crypto";
import { revisionOf } from "../db/atomically.js";

// Ready catalogue answers in the memory of one Worker instance. An entry is valid until the catalogue's version number
// in the database changes (db/atomically.ts), so a change made by another instance shows at once.

type Entry = { at: number; revision: number; value: unknown };

const FIXED_TTL_MS = 10 * 60 * 1000;
const SEARCH_TTL_MS = 30 * 1000;      // the same as the list's max-age; also covers the view counter, which doesn't change the version number
const MAX_SEARCHES = 200;

const fixed = new Map<string, Entry>();
const searches = new Map<string, Entry>();

async function through<T>(map: Map<string, Entry>, key: string, ttl: number, max: number, load: () => Promise<T>): Promise<T> {
  // We read the number before the data: after a change during the calculation, the result gets the old number and nobody uses it.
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

/** Answers without parameters from the client (facets, names, phones per brand). `key` must come from the code, not the request. */
export const cachedFixed = <T>(key: string, load: () => Promise<T>) => through(fixed, key, FIXED_TTL_MS, 20, load);

/** Search results. The key is shortened to a hash, because the client's query can be long. The result must not be modified. */
export function cachedSearch<T>(query: unknown, load: () => Promise<T>): Promise<T> {
  const key = createHash("sha256").update(JSON.stringify(query)).digest("base64");
  return through(searches, key, SEARCH_TTL_MS, MAX_SEARCHES, load);
}
