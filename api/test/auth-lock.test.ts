import { after, mock, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());

const PASSWORD = "Test1234!pass";
const WRONG = "Wrong1234!pass";
const signIn = (email: string, password: string, opts: { ip?: string; headers?: Record<string, string> } = {}) =>
  api.request("POST", "/api/auth/sign-in/email", { body: { email, password }, ...opts });
const fail = async (email: string, times: number) => {
  for (let i = 0; i < times; i++) assert.equal((await signIn(email, WRONG, { ip: `198.51.100.${i + 1}` })).status, 401);
};
const resetLink = (email: string) =>
  api.logs.filter((l) => l.includes(`to: ${email} `)).at(-1)?.match(/reset-password\/([\w-]+)/)?.[1];

test("the 11th attempt after 10 wrong passwords is refused, from any address and even with the right password", async () => {
  const u = await api.createUser();
  await fail(u.email, 10);
  const r = await signIn(u.email, WRONG, { ip: "203.0.113.77", headers: { Origin: "http://localhost:5173" } });
  assert.equal(r.status, 429);
  assert.equal(r.body.code, "RATE_LIMITED");
  assert.ok(r.body.message && r.body.error);
  const wait = Number(r.headers.get("Retry-After"));
  assert.ok(wait > 800 && wait <= 900, `Retry-After ${wait}`);
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), "http://localhost:5173");
  assert.match(r.headers.get("Access-Control-Expose-Headers") ?? "", /Retry-After/i);
  assert.equal((await signIn(u.email, PASSWORD)).status, 429);
  assert.match((await signIn(u.email, PASSWORD, { headers: { "Accept-Language": "pl" } })).body.message, /^Zbyt wiele/);

  // open sessions and other accounts keep working
  assert.equal((await api.request("GET", "/api/favorites", { token: u.token })).status, 200);
  const other = await api.createUser();
  assert.equal((await signIn(other.email, PASSWORD)).status, 200);

  // one log entry, without the e-mail address itself
  const lines = api.logs.filter((l) => l.startsWith("[limits] sign-in"));
  assert.equal(lines.length, 1);
  assert.ok(!lines[0]!.includes(u.email));
});

test("an e-mail without an account answers exactly the same", async () => {
  const u = await api.createUser();
  const answers = async (email: string) => {
    const texts: string[] = [];
    for (let i = 0; i < 12; i++) { const r = await signIn(email, WRONG); texts.push(`${r.status} ${r.text}`); }
    return texts;
  };
  const real = await answers(u.email);
  assert.deepEqual(await answers("nobody@example.com"), real);
  assert.match(real[9]!, /^401/);
  assert.match(real[10]!, /^429/);
});

test("case variants share one counter, and spaces don't get past it", async () => {
  const u = await api.createUser({ email: "mixed.case@example.com" });
  const variants = ["Mixed.Case@example.com", "MIXED.CASE@EXAMPLE.COM", "mixed.case@Example.com"];
  for (let i = 0; i < 10; i++) assert.equal((await signIn(variants[i % 3]!, WRONG)).status, 401);
  assert.equal((await signIn(u.email, PASSWORD)).status, 429);
  assert.equal((await signIn("mIxEd.cAsE@example.com", PASSWORD)).status, 429);
  assert.equal((await signIn(` ${u.email} `, PASSWORD)).status, 400); // better-auth doesn't accept spaces
});

test("the sign-in limit also counts parallel requests", async () => {
  const u = await api.createUser();
  const results = await Promise.all(Array.from({ length: 200 }, (_, i) => signIn(u.email, WRONG, { ip: `203.0.113.${i % 250}` })));
  assert.equal(results.filter((r) => r.status === 401).length, 10);
  assert.equal(results.filter((r) => r.status === 429).length, 190);
});

test("a successful sign-in clears the counter and never uses it up", async () => {
  const u = await api.createUser();
  for (let round = 0; round < 2; round++) {
    await fail(u.email, 9);
    assert.equal((await signIn(u.email, PASSWORD)).status, 200);
  }
  for (let i = 0; i < 12; i++) assert.equal((await signIn(u.email, PASSWORD)).status, 200);
});

test("a password reset works while locked and unlocks the account", async () => {
  const u = await api.createUser();
  await fail(u.email, 10);
  assert.equal((await signIn(u.email, PASSWORD)).status, 429);
  assert.equal((await api.request("POST", "/api/auth/request-password-reset", { body: { email: u.email } })).status, 200);
  const token = resetLink(u.email);
  assert.ok(token);
  // a failed reset doesn't unlock
  assert.equal((await api.request("POST", "/api/auth/reset-password", { body: { token: "made-up", newPassword: "Fresh1234!pass" } })).status, 400);
  assert.equal((await signIn(u.email, PASSWORD)).status, 429);
  assert.equal((await api.request("POST", "/api/auth/reset-password", { body: { token, newPassword: "Fresh1234!pass" } })).status, 200);
  assert.equal((await signIn(u.email, PASSWORD)).status, 401);
  assert.equal((await signIn(u.email, "Fresh1234!pass")).status, 200);
});

test("only a wrong password counts: not a ban, a broken request or a server error", async () => {
  const u = await api.createUser();
  await api.db.insert(api.schema.userBan).values({ id: randomUUID(), userId: u.id, reason: "x", createdAt: new Date() });
  for (let i = 0; i < 12; i++) assert.equal((await signIn(u.email, PASSWORD)).status, 403);
  for (let i = 0; i < 12; i++) {
    assert.equal((await api.request("POST", "/api/auth/sign-in/email", { body: { email: u.email } })).status, 400);
    assert.equal((await api.request("POST", "/api/auth/sign-in/email", { body: { email: { a: 1 }, password: WRONG } })).status, 400);
  }
  await api.db.run(sql`ALTER TABLE account RENAME TO account_gone`);
  try {
    for (let i = 0; i < 12; i++) assert.equal((await signIn(u.email, WRONG)).status, 500);
  } finally {
    await api.db.run(sql`ALTER TABLE account_gone RENAME TO account`);
  }
  await fail(u.email, 10);
  assert.equal((await signIn(u.email, PASSWORD)).status, 429);
});

test("the lock ends 15 minutes after the first wrong password", async () => {
  const u = await api.createUser();
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    await fail(u.email, 10);
    mock.timers.tick(14 * 60_000);
    const r = await signIn(u.email, PASSWORD);
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get("Retry-After")) <= 60);
    mock.timers.tick(61_000);
    assert.equal((await signIn(u.email, PASSWORD)).status, 200);
  } finally {
    mock.timers.reset();
  }
});
