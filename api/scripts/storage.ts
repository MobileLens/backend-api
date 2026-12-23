import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

// Creates the R2 buckets and sets the rules that delete old files in them. Safe to run again: existing buckets
// and files stay. Usage: npm run storage staging (or production); with "dry-run" at the end it only shows the requests.
//
// This is a script rather than commands to paste, because npx on Windows loses the quotes in JSON (PowerShell and Git Bash).

const DAY = 24 * 60 * 60;
const after = (days: number) => ({ condition: { type: "Age", maxAge: days * DAY } });
/** R2's default rule; setting our own rules removes it, so we pass it again. */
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
  console.error("Usage: npm run storage staging | production [dry-run]");
  process.exit(1);
}

const CF = join(dirname(createRequire(import.meta.url).resolve("cf/package.json")), "bin/cf");
/** Runs cf without a shell, so the arguments arrive unchanged. */
function cf(...args: string[]): { ok: boolean; output: string } {
  const run = spawnSync(process.execPath, [CF, "r2", "buckets", ...args, "--cf-r2-jurisdiction", "eu", ...(option ? ["--dry-run"] : [])], { encoding: "utf8" });
  return { ok: run.status === 0, output: `${run.stdout}${run.stderr}`.trim() };
}
function must(what: string, result: ReturnType<typeof cf>): void {
  if (!result.ok) { console.error(`ERROR: ${what}\n${result.output}`); process.exit(1); }
  console.log(option ? result.output : `OK: ${what}`);
}

for (const [base, rules] of Object.entries(BUCKETS)) {
  const name = target === "staging" ? `${base}-staging` : base;
  if (!option && cf("get", name).ok) console.log(`OK: ${name} already exists`);
  else must(`bucket ${name}`, cf("create", "--name", name));
  must(`rules ${name}`, cf("lifecycle", "replace", name, "--rules", JSON.stringify(rules), "--force"));
}
