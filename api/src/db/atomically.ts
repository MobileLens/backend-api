import { sql } from "drizzle-orm";
import { db } from "./index.js";
import { isGuardError, type Statement } from "./helpers.js";
import { revision, writeGuard } from "./schema.js";

// D1 nie ma transakcji, w których można najpierw czytać, a potem pisać - tylko db.batch(), który zapisuje wszystko albo nic.
// Dlatego każda grupa tabel ma numer wersji (tabela revision). Zwiększają go wyzwalacze przy KAŻDEJ zmianie wiersza, także
// kaskadowej, więc nie da się o tym zapomnieć w kodzie. Zapis przechodzi tylko wtedy, gdy od odczytu nic się nie zmieniło.

/** Grupy tabel. Zmiana listy wymaga migracji z wyzwalaczami (jak 0012); zgodność sprawdza test/atomically.test.ts. */
export const SCOPES = {
  catalogue:     ["brand", "smartphone", "smartphone_build_model", "smartphone_redirect", "camera", "camera_video_mode"],
  photos:        ["photo"],
  reviews:       ["review", "review_smartphone", "review_media", "review_comment", "review_upload"],
  accounts:      ["user", "user_ban", "promotion_offer", "user_block"],
  notifications: ["notification"],
} as const;
export type Scope = keyof typeof SCOPES;

const ATTEMPTS = 10;

/** Zbiera zapisy, które zostaną wykonane razem. */
export class Writes {
  readonly statements: Statement[] = [];
  add(...statements: Statement[]): void { this.statements.push(...statements); }
}

/** Dane zmieniały się przy każdej próbie; app.ts odpowiada 503. */
export class BusyError extends Error {}

/** Aktualny numer wersji grupy tabel. */
export async function revisionOf(scope: Scope): Promise<number> {
  return (await db.select({ n: revision.n }).from(revision).where(sql`${revision.scope} = ${scope}`))[0]?.n ?? 0;
}

async function revisionsOf(scopes: readonly Scope[]): Promise<string> {
  const rows = await db.select().from(revision).orderBy(revision.scope);
  return JSON.stringify(rows.filter((r) => scopes.includes(r.scope as Scope)).map((r) => [r.scope, r.n]));
}

/** Wstawia niedozwolony wiersz (CHECK ok = 1), gdy któraś wersja jest inna niż przy odczycie - to cofa cały batch. */
const guard = (before: string) => db.insert(writeGuard).select(sql`
  SELECT 0 WHERE EXISTS (
    SELECT 1 FROM json_each(${before}) j
    WHERE NOT EXISTS (SELECT 1 FROM revision r WHERE r.scope = j.value ->> 0 AND r.n = j.value ->> 1)
  )`);

/**
 * Odczyty i zapisy, które muszą dotyczyć tego samego stanu bazy (dawniej db.transaction).
 *
 *   await atomically(["catalogue"], async (w) => {
 *     const row = await db.select()…;           // zwykłe odczyty, tylko z tabel wymienionych grup
 *     if (!row) return fail(c, 404, …);         // Response = odmowa: nic nie zostaje zapisane
 *     w.add(db.update(…), db.insert(…));        // bez await: zapisy idą razem na końcu
 *   });
 *
 * `run` nie widzi własnych zapisów i może zostać wywołane ponownie, gdy ktoś inny zmienił dane, więc nie może mieć
 * innych skutków (maili, plików, powiadomień) - te rób po powrocie z atomically.
 */
export async function atomically<T>(scopes: readonly Scope[], run: (w: Writes) => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const before = await revisionsOf(scopes);
    const w = new Writes();
    const result = await run(w);
    if (w.statements.length === 0 || result instanceof Response) {
      // odmowa też musi wynikać z jednego stanu bazy, a nie z odczytów sprzed i po cudzej zmianie
      if ((await revisionsOf(scopes)) === before) return result;
    } else {
      try {
        await db.batch([guard(before), ...w.statements]);
        return result;
      } catch (err) {
        // Tylko odmowa strażnika oznacza na pewno, że nic nie zapisano. Po innym błędzie (np. zerwane połączenie) nie wiadomo.
        if (!isGuardError(err)) throw err;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(1000, 40 * 2 ** attempt)));
  }
  throw new BusyError(`${scopes.join(", ")}: data kept changing`);
}
