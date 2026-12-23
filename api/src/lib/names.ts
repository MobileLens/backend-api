/** The name to save: no invisible or control characters, single spaces, full-width characters as ordinary ones. */
export const cleanName = (s: string) =>
  s.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").replace(/\p{C}/gu, "").trim();

/** Longest name before cleaning (cleanName shortens invisible characters and spaces); check it before cleanName. */
export const RAW_NAME_MAX = 512;

/** Key for comparing brand names (the brand.name_key column): additionally ignores letter case, Polish letters included. */
export const brandKey = (s: string) => cleanName(s).toLowerCase();

/**
 * Natural sort key: lower case, with numbers zero-padded to 12 digits, so comparing as text
 * gives the order "Galaxy S8, S9, S20" and "Pixel 9, 10" (not "S20, S8" as with plain text).
 * D1 has no custom SQL functions, so the key is stored in the sort_key columns.
 */
export function naturalKey(text: string): string {
  return text.toLowerCase().replace(/\d+/g, (d) => (d.replace(/^0+(?=\d)/, "")).padStart(12, "0"));
}
