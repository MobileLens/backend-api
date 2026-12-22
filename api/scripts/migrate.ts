import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { naturalKey } from "../src/lib/names.js";

// Przenoszenie danych do D1 i odtwarzanie kopii. Kolejność poleceń: DEPLOY.md. Uruchamianie: npm run data -- <polecenie> …
//
//   prepare <baza.sqlite> <pliki.txt> <wynik.sqlite>   kopia bazy z VPS w układzie dla Cloudflare (oryginał bez zmian);
//           na końcu można dodać --drop-videos: wynik jest wtedy bez filmów użytkowników
//   sql     <wynik.sqlite | kopia.sql> <dane.sql>      same dane jako SQL, który D1 przyjmie
//   import  <id bazy> <dane.sql>                       wczytuje dane do pustej bazy D1 po migracjach
//   export  <id bazy> <kopia.sql>                      pobiera całą bazę D1
//   compare <wynik.sqlite> <kopia.sql>                 porównuje każdy wiersz
//
// import i export potrzebują zmiennych CLOUDFLARE_ACCOUNT_ID i CLOUDFLARE_API_TOKEN (uprawnienie D1: Edit).

const MIGRATIONS = join(import.meta.dirname, "../drizzle");
const LAST_ON_VPS = 10; // 0010_mobilens_hosts; dalsze migracje są tylko dla Cloudflare

/** Tabele, których danych nie przenosimy: techniczne albo wypełniane przez migracje. */
const SKIPPED = /^(sqlite_|_cf_|__drizzle|d1_migrations$|revision$|write_guard$|counter$)/;

type Row = Record<string, null | number | bigint | string | Uint8Array>;
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const all = <T = Row>(db: DatabaseSync, sql: string, ...params: (string | number)[]) => db.prepare(sql).all(...params) as T[];

// ── prepare ───────────────────────────────────────────────────────────────────

/**
 * `files` = ścieżki plików z obu katalogów magazynu (files/ i private/), po jednej w wierszu, np. "photos/<id>/<id>.jpg".
 * Zwraca opis tego, co wymaga uwagi. Rzuca błąd, gdy bazy nie da się bezpiecznie przenieść.
 */
export function prepare(source: string, files: string[], target: string, dropVideos = false): string[] {
  if (existsSync(target)) throw new Error(`${target} już istnieje`);
  const original = new DatabaseSync(source, { readOnly: true });
  try { original.prepare("VACUUM INTO ?").run(target); } finally { original.close(); } // razem z danymi z pliku -wal
  const db = new DatabaseSync(target);
  const notes: string[] = [];
  try {
    applyMigrations(db, notes, dropVideos);
    db.exec("BEGIN");
    for (const [table, column] of [["photo", "storage_url"], ["review_media", "storage_url"], ["smartphone", "image_url"], ["brand", "logo_url"]] as const) {
      db.exec(`UPDATE ${table} SET ${column} = 'storage://' || substr(${column}, 9) WHERE ${column} LIKE 'minio://%'`);
    }
    const setKey = db.prepare("UPDATE brand SET sort_key = ? WHERE id = ?");
    for (const b of all<{ id: string; name: string }>(db, "SELECT id, name FROM brand")) setKey.run(naturalKey(b.name), b.id);
    const unsorted = all(db, "SELECT id FROM smartphone WHERE sort_key IS NULL").length;
    if (unsorted) throw new Error(`${unsorted} telefonów bez sort_key: uruchom najpierw starą wersję API na tej kopii (DEPLOY.md)`);

    checkFiles(db, files, notes);
    db.exec("COMMIT");
    const broken = all(db, "PRAGMA foreign_key_check");
    if (broken.length) throw new Error(`Zerwane powiązania w bazie: ${JSON.stringify(broken.slice(0, 5))}`);
    db.exec("PRAGMA journal_mode = DELETE");
    db.close();
  } catch (err) {
    db.close();
    for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(target + suffix, { force: true }); // to nasza niedokończona kopia
    throw err;
  }
  return notes;
}

function applyMigrations(db: DatabaseSync, notes: string[], dropVideos: boolean): void {
  const { entries } = JSON.parse(readFileSync(join(MIGRATIONS, "meta/_journal.json"), "utf8")) as { entries: { idx: number; when: number; tag: string }[] };
  const applied = new Set(all<{ at: number }>(db, "SELECT created_at AS at FROM __drizzle_migrations").map((m) => Number(m.at)));
  const missing = entries.filter((e) => e.idx <= LAST_ON_VPS && !applied.has(e.when));
  if (missing.length) throw new Error(`Brak migracji ${missing.map((m) => m.tag).join(", ")}: uruchom najpierw starą wersję API na tej kopii (DEPLOY.md)`);

  const videos = all<{ n: number }>(db, "SELECT count(*) AS n FROM review_media WHERE type = 'video'")[0]!.n
    + (applied.has(entries[LAST_ON_VPS + 1]!.when) ? 0 : all<{ n: number }>(db, "SELECT count(*) AS n FROM video WHERE status != 'deleted'")[0]!.n);
  if (videos && !dropVideos) throw new Error(`W bazie są filmy (${videos}), a nowa wersja ich nie obsługuje. Decyzja: DEPLOY.md, "Filmy"`);
  if (videos) {
    db.exec("DELETE FROM review_media WHERE type = 'video'"); // tabelę video usuwa migracja 0011
    notes.push(`pominięte filmy: ${videos}`);
  }

  db.exec("PRAGMA foreign_keys = OFF");
  for (const { tag } of entries.filter((e) => e.idx > LAST_ON_VPS && !applied.has(e.when))) {
    db.exec("BEGIN");
    db.exec(readFileSync(join(MIGRATIONS, `${tag}.sql`), "utf8"));
    db.exec("COMMIT");
    notes.push(`migracja ${tag}`);
  }
}

const VARIANT = /\.w\d+\.webp$/;

/** Szuka plików, których brakuje, i zapisuje obrazy recenzji nieużyte w żadnej (usunie je codzienne sprzątanie). */
function checkFiles(db: DatabaseSync, files: string[], notes: string[]): void {
  const stored = new Set(files.map((f) => f.trim().replace(/^\.?\//, "").replace(/^(files|private)\//, "")).filter(Boolean));
  const used = new Set<string>();
  const missing: string[] = [];
  for (const { url, what } of all<{ url: string; what: string }>(db, `
      SELECT storage_url AS url, 'zdjęcie ' || id AS what FROM photo WHERE status != 'deleted'
      UNION ALL SELECT storage_url, 'recenzja ' || review_id FROM review_media
      UNION ALL SELECT image_url, 'telefon ' || id FROM smartphone WHERE image_url LIKE 'storage://%'
      UNION ALL SELECT logo_url, 'marka ' || id FROM brand WHERE logo_url LIKE 'storage://%'`)) {
    if (!url.startsWith("storage://")) continue;
    const key = url.slice("storage://".length);
    used.add(key);
    if (!stored.has(key)) missing.push(`${what}: ${key}`);
  }
  const add = db.prepare("INSERT OR IGNORE INTO review_upload (storage_url, created_at) VALUES (?, ?)");
  let waiting = 0;
  for (const f of stored) {
    if (!f.startsWith("review-media/") || VARIANT.test(f) || used.has(f)) continue;
    add.run(`storage://${f}`, Math.floor(Date.now() / 1000));
    waiting++;
  }
  notes.push(`obrazy recenzji nieużyte w żadnej: ${waiting} (znikną po 7 dniach)`);
  notes.push(`brakujące pliki: ${missing.length}`, ...missing.map((m) => `  ${m}`));
}

// ── sql ───────────────────────────────────────────────────────────────────────

const MAX_STATEMENT = 90_000; // D1: 100 KB na jedno zapytanie
const CHUNK = 40_000;         // bajtów tekstu w jednym kawałku

function literal(v: Row[string]): string {
  if (v === null) return "NULL";
  if (typeof v === "number") return Number.isInteger(v) && Math.abs(v) < 1e15 ? String(v) : v.toPrecision(17);
  if (typeof v === "bigint") return String(v);
  if (typeof v === "string") {
    if (v.includes("\0")) throw new Error("Tekst ze znakiem NUL");
    return `'${v.replaceAll("'", "''")}'`;
  }
  return `x'${Buffer.from(v).toString("hex")}'`;
}

/** Dzieli tekst na kawałki do CHUNK bajtów, nie rozcinając znaków. */
function pieces(text: string): string[] {
  const out: string[] = [];
  let part = "", size = 0;
  for (const char of text) {
    const n = Buffer.byteLength(char) + (char === "'" ? 1 : 0);
    if (size + n > CHUNK) { out.push(part); part = ""; size = 0; }
    part += char; size += n;
  }
  out.push(part);
  return out;
}

/** Tabele w kolejności, w której wskazywane są przed wskazującymi. */
function dataTables(db: DatabaseSync): string[] {
  const names = all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((t) => t.name).filter((n) => !SKIPPED.test(n));
  const out: string[] = [];
  const visit = (name: string, path: string[]) => {
    if (out.includes(name) || path.includes(name)) return;
    for (const fk of all<{ table: string }>(db, `PRAGMA foreign_key_list(${quote(name)})`)) if (names.includes(fk.table)) visit(fk.table, [...path, name]);
    out.push(name);
  };
  for (const n of names) visit(n, []);
  return out;
}

const keyColumns = (db: DatabaseSync, table: string) =>
  all<{ name: string; pk: number }>(db, `PRAGMA table_info(${quote(table)})`).filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);

/** Dane wszystkich tabel jako INSERT-y mieszczące się w limicie D1; długie teksty są dopisywane kawałkami. */
export function statements(db: DatabaseSync): string[] {
  const out = ["PRAGMA defer_foreign_keys = TRUE;"];
  for (const table of dataTables(db)) {
    const keys = keyColumns(db, table);
    let batch: string[] = [], size = 0, head = "";
    const flush = () => { if (batch.length) out.push(`${head}${batch.join(",\n")};`); batch = []; size = 0; };
    for (const row of all(db, `SELECT * FROM ${quote(table)}`)) {
      head = `INSERT INTO ${quote(table)} (${Object.keys(row).map(quote).join(", ")}) VALUES\n`;
      const rest: string[] = [];
      const values = Object.entries(row).map(([column, v]) => {
        if (typeof v !== "string" || v.length < CHUNK / 4) return literal(v);
        const [first, ...more] = pieces(v);
        const where = keys.map((k) => `${quote(k)} = ${literal(row[k]!)}`).join(" AND ");
        if (more.length && !where) throw new Error(`${table}: długi tekst w tabeli bez klucza`);
        for (const p of more) rest.push(`UPDATE ${quote(table)} SET ${quote(column)} = ${quote(column)} || ${literal(p)} WHERE ${where};`);
        return literal(first!);
      });
      const text = `(${values.join(", ")})`, bytes = Buffer.byteLength(text) + 2;
      if (size + bytes > MAX_STATEMENT - 2000) flush();
      batch.push(text); size += bytes;
      if (rest.length) { flush(); out.push(...rest); }
    }
    flush();
  }
  const tooLong = out.find((s) => Buffer.byteLength(s) > 100_000);
  if (tooLong) throw new Error(`Za długie zapytanie: ${tooLong.slice(0, 120)}…`);
  return out;
}

export const toSql = (db: DatabaseSync): string => statements(db).join("\n") + "\n";

/** Otwiera plik SQLite albo wczytuje zrzut SQL (kopia z D1) do bazy w pamięci. */
export function open(path: string): DatabaseSync {
  if (readFileSync(path).subarray(0, 15).toString() === "SQLite format 3") return new DatabaseSync(path, { readOnly: true });
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec(readFileSync(path, "utf8"));
  return db;
}

// ── compare ───────────────────────────────────────────────────────────────────

/** Różnice między dwiema bazami, wiersz po wierszu; pusta lista = takie same dane. */
export function compare(a: DatabaseSync, b: DatabaseSync): { rows: number; differences: string[] } {
  const differences: string[] = [];
  let rows = 0;
  const [ta, tb] = [dataTables(a), dataTables(b)];
  for (const t of new Set([...ta, ...tb])) {
    if (!ta.includes(t) || !tb.includes(t)) { differences.push(`tabela ${t} jest tylko w ${ta.includes(t) ? "pierwszej" : "drugiej"} bazie`); continue; }
    const keys = keyColumns(a, t);
    const read = (db: DatabaseSync) => new Map(all(db, `SELECT * FROM ${quote(t)}`).map((r) => {
      const sorted = Object.fromEntries(Object.entries(r).sort(([x], [y]) => (x < y ? -1 : 1)));
      return [JSON.stringify(keys.length ? keys.map((k) => r[k]) : sorted), JSON.stringify(sorted)];
    }));
    const [ra, rb] = [read(a), read(b)];
    rows += ra.size;
    if (ra.size !== rb.size) differences.push(`${t}: ${ra.size} i ${rb.size} wierszy`);
    for (const [key, value] of ra) if (rb.get(key) !== value) differences.push(`${t} ${key}: ${rb.has(key) ? "inna treść" : "brak w drugiej"}`);
    for (const key of rb.keys()) if (!ra.has(key)) differences.push(`${t} ${key}: brak w pierwszej`);
  }
  return { rows, differences };
}

// ── import i export (REST API) ────────────────────────────────────────────────

type Status = {
  status?: "complete" | "error"; error?: string; at_bookmark?: string; messages?: string[]; filename?: string; upload_url?: string;
  result?: { signed_url?: string; num_queries?: number };
};

function api(databaseId: string, action: "import" | "export") {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  if (!account || !token) throw new Error("Ustaw CLOUDFLARE_ACCOUNT_ID i CLOUDFLARE_API_TOKEN");
  const ask = async (body: object): Promise<Status> => {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${databaseId}/${action}`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
    const answer = (await res.json()) as { result?: Status; errors?: { message: string }[] };
    if (!res.ok || !answer.result) throw new Error(`D1 ${action}: ${res.status} ${answer.errors?.map((e) => e.message).join("; ")}`);
    if (answer.result.status === "error") throw new Error(`D1 ${action}: ${answer.result.error}`);
    return answer.result;
  };
  const finish = async (status: Status, again: (bookmark: string) => object): Promise<Status> => {
    while (status.status !== "complete") {
      if (!status.at_bookmark) throw new Error(`D1 ${action}: brak at_bookmark`);
      await new Promise((r) => setTimeout(r, 1000));
      status = await ask(again(status.at_bookmark));
    }
    return status;
  };
  return { ask, finish };
}

export async function importSql(databaseId: string, sql: string): Promise<number> {
  const { ask, finish } = api(databaseId, "import");
  const body = Buffer.from(sql), etag = createHash("md5").update(body).digest("hex");
  let status = await ask({ action: "init", etag });
  if (status.upload_url) {
    const put = await fetch(status.upload_url, { method: "PUT", body });
    if (!put.ok) throw new Error(`Wysyłanie pliku: ${put.status}`);
    status = await ask({ action: "ingest", etag, filename: status.filename });
  }
  return (await finish(status, (current_bookmark) => ({ action: "poll", current_bookmark }))).result?.num_queries ?? 0;
}

export async function exportSql(databaseId: string): Promise<string> {
  const { ask, finish } = api(databaseId, "export");
  const done = await finish(await ask({ output_format: "polling" }), (current_bookmark) => ({ output_format: "polling", current_bookmark }));
  const dump = await fetch(done.result!.signed_url!);
  if (!dump.ok) throw new Error(`Pobieranie kopii: ${dump.status}`);
  return dump.text();
}

// ── polecenia ─────────────────────────────────────────────────────────────────

async function main([command, ...args]: string[]): Promise<void> {
  const need = (n: number) => { if (args.length !== n) throw new Error(`${command}: potrzebne argumenty: ${n}, podane: ${args.length}`); };
  switch (command) {
    case "prepare": {
      const dropVideos = args.at(-1) === "--drop-videos";
      if (dropVideos) args.pop();
      need(3);
      for (const note of prepare(args[0]!, readFileSync(args[1]!, "utf8").split(/\r?\n/), args[2]!, dropVideos)) console.log(note);
      return;
    }
    case "sql": need(2); writeFileSync(args[1]!, toSql(open(args[0]!)), { flag: "wx" }); return;
    case "import": need(2); console.log(`wykonane zapytania: ${await importSql(args[0]!, readFileSync(args[1]!, "utf8"))}`); return;
    case "export": need(2); writeFileSync(args[1]!, await exportSql(args[0]!), { flag: "wx" }); return;
    case "compare": {
      need(2);
      const { rows, differences } = compare(open(args[0]!), open(args[1]!));
      for (const d of differences.slice(0, 50)) console.log(d);
      console.log(differences.length ? `RÓŻNICE: ${differences.length}` : `Takie same dane: ${rows} wierszy`);
      if (differences.length) process.exitCode = 1;
      return;
    }
    default: throw new Error("Polecenia: prepare, sql, import, export, compare (opis na początku scripts/migrate.ts)");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err: Error) => { console.error(`BŁĄD: ${err.message}`); process.exitCode = 1; });
}
