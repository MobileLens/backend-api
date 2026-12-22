import { SQL, sql, type SQLWrapper } from "drizzle-orm";
import { SQLiteAsyncDialect, type SQLiteSession, type SQLiteTable } from "drizzle-orm/sqlite-core";
import type { BatchItem } from "drizzle-orm/batch";
import { db } from "./index.js";

export type Statement = BatchItem<"sqlite">;

const MAX_PARAMS = 100; // D1: tyle parametrów w jednym zapytaniu

const dialect = new SQLiteAsyncDialect();

/** Własny SQL jako część batch() albo atomically. Zwykłe db.run(sql`…`) z parametrami kończy się tam błędem drizzle. */
export function rawStatement(query: SQL): Statement {
  const { session } = db as unknown as { session: SQLiteSession<"async", D1Result, never, never> }; // drizzle nie podaje go w typach
  const prepared = session.prepareOneTimeQuery(dialect.sqlToQuery(query), undefined, "run", false);
  return { _prepare: () => prepared } as unknown as Statement;
}

/** `kolumna IN (lista)` dla listy dowolnej długości: cała lista to jeden parametr (inArray ma limit 100). */
export function inList(column: SQLWrapper, values: readonly string[]): SQL {
  return sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(values)}))`;
}

/** INSERT wielu wierszy podzielony tak, żeby żadne zapytanie nie przekroczyło limitu parametrów D1. */
export function insertRows<T extends SQLiteTable>(table: T, rows: T["$inferInsert"][]): Statement[] {
  const columns = Math.max(1, ...rows.map((r) => Object.values(r).filter((v) => v !== undefined).length));
  const size = Math.max(1, Math.floor(MAX_PARAMS / columns));
  const out: Statement[] = [];
  for (let i = 0; i < rows.length; i += size) out.push(db.insert(table).values(rows.slice(i, i + size)));
  return out;
}

/**
 * Czy zapis zmienił jakikolwiek wiersz. D1 dolicza do `changes` wiersze zmienione przez wyzwalacze i kaskady, więc sama
 * liczba nic nie znaczy - gdy jest potrzebna, użyj returning().
 */
export async function changed(write: PromiseLike<D1Result>): Promise<boolean> {
  return (await write).meta.changes > 0;
}

/** Komunikat błędu razem z przyczyną (drizzle może opakować błąd bazy we własny). */
function errorText(err: unknown): string {
  const e = err as { message?: string; cause?: unknown } | null | undefined;
  return e ? `${e.message ?? ""} ${e.cause ? errorText(e.cause) : ""}` : "";
}

export const isUniqueError = (err: unknown) => errorText(err).includes("UNIQUE constraint failed");
export const isForeignKeyError = (err: unknown) => errorText(err).includes("FOREIGN KEY constraint failed");
export const isGuardError = (err: unknown) => errorText(err).includes("CHECK constraint failed: write_guard_ok");
