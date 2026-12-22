import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";

// Prawdziwy proces serwera (src/index.ts): start, log żądań i czyste zatrzymanie. Resztę API sprawdzają
// testy z helpers.ts, które działają bez portu i sygnałów.

const API_DIR = join(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "ml-server-"));
const dbPath = join(dir, "db.sqlite");

function withDb<T>(run: (sqlite: Database.Database) => T): T {
  const sqlite = new Database(dbPath);
  try { return run(sqlite); } finally { sqlite.close(); }
}

withDb((sqlite) => {
  migrate(drizzle(sqlite), { migrationsFolder: join(API_DIR, "drizzle") });
  sqlite.exec(`
    INSERT INTO user (id, name, email) VALUES ('u1', 'Test', 'test@example.com');
    INSERT INTO brand (id, name) VALUES ('b1', 'Samsung');
    INSERT INTO smartphone (id, brand_id, added_by, model_name) VALUES ('p1', 'b1', 'u1', 'Galaxy S25');
  `);
});

// Windows nie dostarcza SIGTERM do procesu (child.kill() po prostu go zabija), więc tam ten sam sygnał zgłasza wewnątrz
// procesu dołączony moduł. Na Linuksie (CI) idzie prawdziwy sygnał, tak jak przy "docker stop".
const FAKE_SIGNALS = process.platform === "win32"
  ? ["--import", "data:text/javascript,process.on('message',(s)=>process.emit(s,s))"] : [];

const child = spawn(process.execPath, ["--import", "tsx", ...FAKE_SIGNALS, "src/index.ts"], {
  cwd: API_DIR,
  stdio: ["ignore", "pipe", "pipe", "ipc"],
  env: {
    ...process.env, NODE_ENV: "test", PORT: "0", DATABASE_PATH: dbPath, STORAGE_DIR: join(dir, "storage"),
    BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret", MIN_FREE_DISK_GB: "0", AUTO_AGGREGATION: "false",
  },
});
let log = "";
child.stdout!.on("data", (d) => { log += d; });
child.stderr!.on("data", (d) => { log += d; });
const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;

after(async () => {
  if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function logged(pattern: RegExp): Promise<RegExpExecArray> {
  for (const end = Date.now() + 30_000; Date.now() < end;) {
    const m = pattern.exec(log);
    if (m) return m;
    if (child.exitCode !== null || child.signalCode !== null) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no ${pattern} in the server log:\n${log}`);
}

const port = Number((await logged(/running on http:\/\/localhost:(\d+)/))[1]);
const base = `http://127.0.0.1:${port}`;
const views = () => withDb((s) => (s.prepare("SELECT view_count AS n FROM smartphone WHERE id = 'p1'").get() as { n: number }).n);

test("/health answers once the database is ready", async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { status: string }).status, "ok");
});

test("the request log has the path but never the query string", async () => {
  await fetch(`${base}/api/smartphones?q=secret-q`);
  await fetch(`${base}/api/media/private/photos/x.jpg?exp=1&sig=secret-sig`);
  await fetch(`${base}/api/auth/verify-email?token=secret-token`, { redirect: "manual" });
  await fetch(`${base}/account?token=secret-page`, { redirect: "manual" });
  for (const path of ["/api/smartphones", "/api/media/private/photos/x.jpg", "/api/auth/verify-email", "/account"]) {
    await logged(new RegExp(`GET ${path} \\d{3} `));
  }
  assert.doesNotMatch(log, /secret-|sig=|token=/);
});

test("SIGTERM: a request in flight finishes, new ones are refused, counted views are saved, exit code 0", async () => {
  for (let i = 0; i < 3; i++) {
    // każde z innego adresu, bo powtórne wejście z tego samego się nie liczy
    const res = await fetch(`${base}/api/smartphones/p1/view`, { method: "POST", headers: { "X-Real-IP": `203.0.113.${i + 1}` } });
    assert.deepEqual(await res.json(), { counted: true });
  }
  assert.equal(views(), 0, "views are kept in memory until the server saves them");

  // Żądanie z treścią wysłaną w połowie. "100 Continue" potwierdza, że serwer już je obsługuje.
  const body = JSON.stringify({ q: "Galaxy" });
  const slow = request(`${base}/api/smartphones/search`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), Expect: "100-continue" },
  });
  const answered = once(slow, "response");
  answered.catch(() => {}); // błąd zgłosi await niżej
  slow.flushHeaders();
  await once(slow, "continue");
  slow.write(body.slice(0, 5));

  if (process.platform === "win32") child.send("SIGTERM"); else child.kill("SIGTERM");
  await logged(/SIGTERM - finishing current requests/);

  const refused = connect(port, "127.0.0.1");
  await assert.rejects(once(refused, "connect"), "a stopping server must not take new connections");
  // dłużej niż sprzątanie bezczynnych połączeń co 500 ms: trwające żądanie nie może zostać do nich zaliczone
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(child.exitCode, null, "the server must wait for the request");

  slow.end(body.slice(5));
  const [res] = await answered;
  assert.equal(res.statusCode, 200);
  let text = "";
  for await (const chunk of res) text += chunk;
  assert.equal(JSON.parse(text).data[0].id, "p1");

  assert.deepEqual(await exited, [0, null]);
  assert.match(log, /\[server\] stopped$/m);
  assert.doesNotMatch(log, /cut off|could not save/);
  assert.equal(views(), 3);
});
