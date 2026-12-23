import { sql } from "drizzle-orm";
import { db } from "./index.js";
import { isGuardError, type Statement } from "./helpers.js";
import { revision, writeGuard } from "./schema.js";

// D1 has no transactions in which you can read first and write later, only db.batch(), which saves everything or nothing.
// So each group of tables has a version number (the revision table). Triggers increase it on EVERY row change, cascades
// included, so code can't forget to. A write goes through only if nothing has changed since the read.

/** Groups of tables. Changing the list needs a migration with triggers (like 0012); test/atomically.test.ts checks they match. */
export const SCOPES = {
  catalogue:     ["brand", "smartphone", "smartphone_build_model", "smartphone_redirect", "camera", "camera_video_mode", "camera_photo_mode", "sensor"],
  photos:        ["photo"],
  reviews:       ["review", "review_smartphone", "review_media", "review_comment", "review_upload"],
  accounts:      ["user", "user_ban", "promotion_offer", "user_block"],
  notifications: ["notification"],
} as const;
export type Scope = keyof typeof SCOPES;

const ATTEMPTS = 10;

/** Collects writes that will be executed together. */
export class Writes {
  readonly statements: Statement[] = [];
  add(...statements: Statement[]): void { this.statements.push(...statements); }
}

/** The data changed on every attempt; app.ts answers 503. */
export class BusyError extends Error {}

/** Current version number of a group of tables. */
export async function revisionOf(scope: Scope): Promise<number> {
  return (await db.select({ n: revision.n }).from(revision).where(sql`${revision.scope} = ${scope}`))[0]?.n ?? 0;
}

async function revisionsOf(scopes: readonly Scope[]): Promise<string> {
  const rows = await db.select().from(revision).orderBy(revision.scope);
  return JSON.stringify(rows.filter((r) => scopes.includes(r.scope as Scope)).map((r) => [r.scope, r.n]));
}

/** Inserts a forbidden row (CHECK ok = 1) when any version differs from the one read, which rolls back the whole batch. */
const guard = (before: string) => db.insert(writeGuard).select(sql`
  SELECT 0 WHERE EXISTS (
    SELECT 1 FROM json_each(${before}) j
    WHERE NOT EXISTS (SELECT 1 FROM revision r WHERE r.scope = j.value ->> 0 AND r.n = j.value ->> 1)
  )`);

/**
 * Reads and writes that must concern the same state of the database (formerly db.transaction).
 *
 *   await atomically(["catalogue"], async (w) => {
 *     const row = await db.select()…;           // ordinary reads, only from tables of the listed groups
 *     if (!row) return fail(c, 404, …);         // Response = refusal: nothing is saved
 *     w.add(db.update(…), db.insert(…));        // no await: the writes go together at the end
 *   });
 *
 * `run` does not see its own writes and may be called again when someone else changed the data, so it must not have
 * other effects (e-mails, files, notifications); do those after atomically returns.
 */
export async function atomically<T>(scopes: readonly Scope[], run: (w: Writes) => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const before = await revisionsOf(scopes);
    const w = new Writes();
    const result = await run(w);
    if (w.statements.length === 0 || result instanceof Response) {
      // a refusal must also follow from one state of the database, not from reads before and after someone else's change
      if ((await revisionsOf(scopes)) === before) return result;
    } else {
      try {
        await db.batch([guard(before), ...w.statements]);
        return result;
      } catch (err) {
        // Only the guard's refusal means for certain that nothing was saved. After another error (e.g. a lost connection) we can't know.
        if (!isGuardError(err)) throw err;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(1000, 40 * 2 ** attempt)));
  }
  throw new BusyError(`${scopes.join(", ")}: data kept changing`);
}
