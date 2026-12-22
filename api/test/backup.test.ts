import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseBackup } from "../src/backup.js";

Object.assign(process.env, { ACCOUNT_ID: "acc", DATABASE_ID: "db", D1_REST_API_TOKEN: "test-token" });
afterEach(() => mock.restoreAll());

/** Uruchamia kopię z podanymi odpowiedziami API; krok powtarza się po błędzie najwyżej trzy razy. */
async function run(answers: object[]) {
  const asked: unknown[] = [], saved: Record<string, string> = {};
  mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "https://dump.example/x") return new Response("CREATE TABLE a;");
    assert.equal(url, "https://api.cloudflare.com/client/v4/accounts/acc/d1/database/db/export");
    assert.equal((init!.headers as Record<string, string>)["Authorization"], "Bearer test-token");
    asked.push(JSON.parse(init!.body as string));
    return Response.json({ success: true, result: answers.shift() });
  });
  const step = {
    do: async (_name: string, ...rest: unknown[]) => {
      const job = rest.at(-1) as () => Promise<unknown>;
      for (let i = 1; ; i++) { try { return await job(); } catch (err) { if (i === 3) throw err; } }
    },
  };
  const env = { BACKUPS: { put: async (key: string, body: ReadableStream) => { saved[key] = await new Response(body).text(); } } };
  const work = new (DatabaseBackup as any)({}, env).run({}, step) as Promise<void>;
  return { work, asked, saved };
}

test("the nightly backup waits for the export and saves the dump under its date", async () => {
  const { work, asked, saved } = await run([
    { at_bookmark: "b1" }, { at_bookmark: "b1" }, { status: "complete", at_bookmark: "b1", result: { filename: "x.sql", signed_url: "https://dump.example/x" } },
  ]);
  await work;
  assert.deepEqual(asked.slice(1), [{ output_format: "polling", current_bookmark: "b1" }, { output_format: "polling", current_bookmark: "b1" }]);
  assert.deepEqual(saved, { [`d1/${new Date().toISOString().slice(0, 10)}.sql`]: "CREATE TABLE a;" });
});

test("a failed export is an error, not an empty backup", async () => {
  const failed = { status: "error", at_bookmark: "b1", error: "out of space" };
  const { work, saved } = await run([{ at_bookmark: "b1" }, failed, failed, failed]);
  await assert.rejects(work, /out of space/);
  assert.deepEqual(saved, {});
});
