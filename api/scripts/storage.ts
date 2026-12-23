import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

// Tworzy buckety R2 i ustawia w nich reguły kasowania starych plików. Można uruchomić ponownie: istniejące buckety
// i pliki zostają. Uruchamianie: npm run storage staging (albo production); z "dry-run" na końcu tylko pokazuje żądania.
//
// To skrypt, a nie polecenia do wklejenia, bo npx w Windows gubi cudzysłowy w JSON (w PowerShell i w Git Bash).

const DAY = 24 * 60 * 60;
const after = (days: number) => ({ condition: { type: "Age", maxAge: days * DAY } });
/** Domyślna reguła R2; ustawienie własnych reguł usuwa ją, więc podajemy ją jeszcze raz. */
const UNFINISHED = { id: "unfinished", enabled: true, conditions: { prefix: "" }, abortMultipartUploadsTransition: after(7) };

const BUCKETS = {
  "mobilens-media": [
    { id: "tmp", enabled: true, conditions: { prefix: "tmp/" }, deleteObjectsTransition: after(1), abortMultipartUploadsTransition: after(1) },
    { id: "trash", enabled: true, conditions: { prefix: "trash/" }, deleteObjectsTransition: after(28) },
    UNFINISHED,
  ],
  "mobilens-backups": [
    { id: "old", enabled: true, conditions: { prefix: "d1/" }, deleteObjectsTransition: after(28) },
    UNFINISHED,
  ],
};

const [target, option] = process.argv.slice(2);
if ((target !== "staging" && target !== "production") || (option && option !== "dry-run")) {
  console.error("Użycie: npm run storage staging | production [dry-run]");
  process.exit(1);
}

const CF = join(dirname(createRequire(import.meta.url).resolve("cf/package.json")), "bin/cf");
/** Uruchamia cf bez powłoki, więc argumenty dochodzą bez zmian. */
function cf(...args: string[]): { ok: boolean; output: string } {
  const run = spawnSync(process.execPath, [CF, "r2", "buckets", ...args, "--cf-r2-jurisdiction", "eu", ...(option ? ["--dry-run"] : [])], { encoding: "utf8" });
  return { ok: run.status === 0, output: `${run.stdout}${run.stderr}`.trim() };
}
function must(what: string, result: ReturnType<typeof cf>): void {
  if (!result.ok) { console.error(`BŁĄD: ${what}\n${result.output}`); process.exit(1); }
  console.log(option ? result.output : `OK: ${what}`);
}

for (const [base, rules] of Object.entries(BUCKETS)) {
  const name = target === "staging" ? `${base}-staging` : base;
  if (!option && cf("get", name).ok) console.log(`OK: ${name} już istnieje`);
  else must(`bucket ${name}`, cf("create", "--name", name));
  must(`reguły ${name}`, cf("lifecycle", "replace", name, "--rules", JSON.stringify(rules), "--force"));
}
