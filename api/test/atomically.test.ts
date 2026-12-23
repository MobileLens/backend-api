import { after, test } from "node:test";
import assert from "node:assert/strict";
import { eq, sql } from "drizzle-orm";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());
const { atomically, BusyError, revisionOf, SCOPES } = await import("../src/db/atomically.js");
const { rawStatement } = await import("../src/db/helpers.js");
const { db, schema } = api;

const admin = await api.createUser({ role: "admin" });
const phone = await api.createPhone(admin.id);
const name = async () => (await db.select().from(schema.smartphone).where(eq(schema.smartphone.id, phone.id)))[0]!.modelName;
const rename = (modelName: string) => db.update(schema.smartphone).set({ modelName }).where(eq(schema.smartphone.id, phone.id));

test("every table of every scope has its three triggers", async () => {
  const triggers = await db.all<{ name: string; sql: string }>(sql`SELECT name, sql FROM sqlite_master WHERE type = 'trigger'`);
  const expected: string[] = [];
  for (const [scope, tables] of Object.entries(SCOPES)) {
    for (const table of tables) {
      for (const op of ["insert", "update", "delete"]) {
        const wanted = `rev_${table}_${op}`;
        expected.push(wanted);
        const found = triggers.find((t) => t.name === wanted);
        assert.ok(found, `no trigger ${wanted}: a migration that recreates the table must add it again`);
        assert.match(found.sql, new RegExp(`AFTER ${op} ON \`${table}\``, "i"));
        assert.ok(found.sql.includes(`'${scope}'`), `${wanted} must bump ${scope}`);
      }
    }
  }
  assert.deepEqual(triggers.map((t) => t.name).filter((name) => name.startsWith("rev_")).sort(), expected.sort());
});

test("a change between reading and writing makes the whole work run again on fresh data", async () => {
  await rename("A");
  let runs = 0;
  await atomically(["catalogue"], async (w) => {
    const read = await name();
    if (++runs === 1) await rename("B");
    w.add(rename(`${read}+`));
  });
  assert.equal(runs, 2);
  assert.equal(await name(), "B+");
});

test("a refusal based on data that has changed meanwhile is not trusted either", async () => {
  await rename("A");
  let runs = 0;
  const result = await atomically(["catalogue"], async () => {
    const read = await name();
    if (++runs === 1) await rename("B");
    return new Response(read, { status: 409 });
  });
  assert.deepEqual([runs, await result.text()], [2, "B"]);
});

test("a refusal writes nothing, and a failing statement undoes the ones before it without a second try", async () => {
  await rename("A");
  await atomically(["catalogue"], async (w) => { w.add(rename("refused")); return new Response(null, { status: 409 }); });
  assert.equal(await name(), "A");
  let runs = 0;
  await assert.rejects(atomically(["catalogue"], async (w) => {
    runs++;
    w.add(rename("undone"), db.insert(schema.favorite).values({ userId: "nobody", smartphoneId: phone.id, addedAt: new Date() }));
  }), /FOREIGN KEY/);
  assert.deepEqual([runs, await name()], [1, "A"]);
});

test("changes outside the named scopes do not matter, and data that never stops changing ends with BusyError", async () => {
  let runs = 0;
  await atomically(["reviews"], async (w) => {
    runs++;
    await rename(`X${runs}`);
    w.add(db.delete(schema.review).where(eq(schema.review.id, "none")));
  });
  assert.equal(runs, 1);
  await assert.rejects(atomically(["catalogue"], async (w) => { await rename(`Y${runs++}`); w.add(rename("never")); }), BusyError);
  assert.notEqual(await name(), "never");
});

test("20 parallel read-and-add changes all count", async () => {
  await db.update(schema.smartphone).set({ modelName: "0" }).where(eq(schema.smartphone.id, phone.id));
  const add = () => atomically(["catalogue"], async (w) => { w.add(rename(String(Number(await name()) + 1))); })
    .catch((err: unknown) => { if (!(err instanceof BusyError)) throw err; return "busy" as const; });
  const results = await Promise.all(Array.from({ length: 20 }, add));
  assert.equal(await name(), String(results.filter((r) => r !== "busy").length)); // a refusal is allowed, a lost change is not
  assert.ok(results.filter((r) => r === "busy").length <= 2);
});

test("own SQL with parameters works inside a batch", async () => {
  const before = await revisionOf("catalogue");
  await atomically(["catalogue"], async (w) => {
    w.add(rawStatement(sql`UPDATE ${schema.smartphone} SET model_name = ${"it's raw"} WHERE id = ${phone.id}`));
  });
  assert.equal(await name(), "it's raw");
  assert.equal(await revisionOf("catalogue"), before + 1);
});
