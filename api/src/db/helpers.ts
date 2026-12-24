import { SQL, sql, type SQLWrapper } from "drizzle-orm";
import { SQLiteAsyncDialect, type SQLiteSession, type SQLiteTable } from "drizzle-orm/sqlite-core";
import type { BatchItem } from "drizzle-orm/batch";
import { db } from "./index.js";

export type Statement = BatchItem<"sqlite">;

const MAX_PARAMS = 100; // D1: this many parameters in one query

const dialect = new SQLiteAsyncDialect();

/** Custom SQL as part of batch() or atomically. A plain db.run(sql`…`) with parameters ends in a drizzle error there. */
export function rawStatement(query: SQL): Statement {
  const { session } = db as unknown as { session: SQLiteSession<"async", D1Result, never, never> }; // drizzle leaves it out of its types
  const prepared = session.prepareOneTimeQuery(dialect.sqlToQuery(query), undefined, "run", false);
  return { _prepare: () => prepared } as unknown as Statement;
}

/** `column IN (list)` for a list of any length: the whole list is one parameter (inArray is limited to 100). */
export function inList(column: SQLWrapper, values: readonly string[]): SQL {
  return sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(values)}))`;
}

/** Number of rows in one table that meet `where` (all of them without it). */
export async function count(table: SQLiteTable, where?: SQL): Promise<number> {
  return (await db.select({ n: sql<number>`count(*)` }).from(table).where(where))[0]?.n ?? 0;
}

/** INSERT of many rows, split so that no query exceeds D1's parameter limit. */
export function insertRows<T extends SQLiteTable>(table: T, rows: T["$inferInsert"][]): Statement[] {
  const columns = Math.max(1, ...rows.map((r) => Object.values(r).filter((v) => v !== undefined).length));
  const size = Math.max(1, Math.floor(MAX_PARAMS / columns));
  const out: Statement[] = [];
  for (let i = 0; i < rows.length; i += size) out.push(db.insert(table).values(rows.slice(i, i + size)));
  return out;
}

/**
 * Whether a write changed any row. D1 adds rows changed by triggers and cascades to `changes`, so the number
 * itself means nothing; when you need it, use returning().
 */
export async function changed(write: PromiseLike<D1Result>): Promise<boolean> {
  return (await write).meta.changes > 0;
}

/** The error message together with its cause (drizzle may wrap a database error in its own). */
function errorText(err: unknown): string {
  const e = err as { message?: string; cause?: unknown } | null | undefined;
  return e ? `${e.message ?? ""} ${e.cause ? errorText(e.cause) : ""}` : "";
}

export const isUniqueError = (err: unknown) => errorText(err).includes("UNIQUE constraint failed");
export const isForeignKeyError = (err: unknown) => errorText(err).includes("FOREIGN KEY constraint failed");
export const isGuardError = (err: unknown) => errorText(err).includes("CHECK constraint failed: write_guard_ok");
