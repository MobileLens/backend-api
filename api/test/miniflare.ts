import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";

const MIGRATIONS = join(import.meta.dirname, "../drizzle");

/** Runs queries from localD1() in a real (local) D1. */
const WORKER = `export default { async fetch(request, env) {
  const { mode, statements } = await request.json();
  const list = statements.map(([sql, params]) => env.DB.prepare(sql).bind(...params));
  try {
    return Response.json({ result: mode === "batch" ? await env.DB.batch(list) : mode === "raw" ? await list[0].raw() : await list[0].all() });
  } catch (err) {
    return Response.json({ error: err.message });
  }
} }`;

/**
 * D1 with one request per query. The object from getBindings() makes three (prepare, bind, result), and the tests send
 * thousands of queries.
 */
function localD1(mf: Miniflare): D1Database {
  type Prepared = { sql: string; params: unknown[] };
  const send = async (mode: "all" | "raw" | "batch", list: Prepared[]) => {
    const res = await mf.dispatchFetch("http://d1/", { method: "POST", body: JSON.stringify({ mode, statements: list.map((s) => [s.sql, s.params]) }) });
    const { result, error } = (await res.json()) as { result: any; error?: string };
    if (error !== undefined) throw new Error(error);
    return result;
  };
  const prepare = (sql: string, params: unknown[] = []) => {
    const self: Prepared = { sql, params };
    return {
      ...self,
      bind: (...values: unknown[]) => {
        if (values.includes(undefined)) throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'");
        return prepare(sql, values);
      },
      all: () => send("all", [self]),
      run: () => send("all", [self]),
      raw: () => send("raw", [self]),
      first: async () => (await send("all", [self])).results[0] ?? null,
    };
  };
  return { prepare, batch: (list: Prepared[]) => send("batch", list) } as unknown as D1Database;
}

/** Local D1, R2 and Images: the same code that `cf dev` runs on. The data disappears after dispose(). */
export async function startResources() {
  const mf = new Miniflare({
    workers: [{
      config: {
        name: "resources",
        compatibilityDate: "2026-12-17",
        manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: WORKER } } },
        env: { DB: { type: "d1", id: "db" }, MEDIA: { type: "r2", name: "media" }, IMAGES: { type: "images" } },
      },
    }],
  });
  const bindings = { ...await mf.getBindings<Pick<Cloudflare.Env, "MEDIA" | "IMAGES">>(), DB: localD1(mf) };
  await applyMigrations(bindings.DB);
  return { bindings, dispose: () => mf.dispose() };
}

/** All migrations from the drizzle folder, in order. */
export async function applyMigrations(d1: D1Database): Promise<void> {
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    const statements = readFileSync(join(MIGRATIONS, file), "utf8").split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);
    await d1.batch(statements.map((s) => d1.prepare(s)));
  }
}
