import { after, test } from "node:test";
import assert from "node:assert/strict";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());
const { normalizeIp } = await import("../src/lib/clientIp.js");
const { clearCounter, release, take } = await import("../src/lib/counter.js");
const { takeDaily, giveBackDaily } = await import("../src/services/dailyUsage.js");

test("IPv6 is counted by its first 64 bits, mapped IPv4 as IPv4", () => {
  assert.equal(normalizeIp("203.0.113.7"), "203.0.113.7");
  assert.equal(normalizeIp("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(normalizeIp("2001:db8:1:2::1"), normalizeIp("2001:db8:1:2:ffff:aaaa:bbbb:cccc"));
  assert.notEqual(normalizeIp("2001:db8:1:2::1"), normalizeIp("2001:db8:1:3::1"));
  assert.equal(normalizeIp("not an address"), null);
});

test("the 301st catalogue request in a minute gets 429, whatever X-Forwarded-For says, and other addresses still work", async () => {
  for (let i = 0; i < 300; i++) {
    const r = await api.request("GET", "/api/brands", { ip: "203.0.113.1", headers: { "X-Forwarded-For": `198.51.100.${i % 250}` } });
    assert.equal(r.status, 200);
  }
  const r = await api.request("GET", "/api/smartphones", { ip: "203.0.113.1", headers: { "X-Forwarded-For": "198.51.100.251", Origin: "http://localhost:5173" } });
  assert.equal(r.status, 429);
  assert.equal(r.body.code, "RATE_LIMITED");
  assert.ok(Number(r.headers.get("Retry-After")) > 0 && Number(r.headers.get("Retry-After")) <= 60);
  assert.match(r.headers.get("Access-Control-Expose-Headers") ?? "", /Retry-After/i);
  assert.equal((await api.request("GET", "/api/smartphones", { ip: "203.0.113.2" })).status, 200);
});

test("an internal or missing address is never limited", async () => {
  for (let i = 0; i < 310; i++) assert.equal((await api.request("GET", "/api/brands", { ip: "172.18.0.1" })).status, 200);
  for (let i = 0; i < 310; i++) assert.equal((await api.request("GET", "/api/brands")).status, 200);
});

test("window counter: refuses over the limit, also at once, and starts again after the window", async () => {
  const rule = { max: 2, windowMs: 1000 };
  assert.equal(await take("t", rule, 1), null);
  assert.equal(await take("t", rule, 10), null);
  assert.equal(await take("t", rule, 20), 1);
  assert.equal(await take("t", rule, 1001), null);
  await release("t");
  assert.equal(await take("t", rule, 1002), null);
  const together = await Promise.all(Array.from({ length: 5 }, () => take("many", rule)));
  assert.equal(together.filter((x) => x === null).length, 2);
  await clearCounter("many");
  assert.equal(await take("many", rule), null);
});

test("daily limit: stops at the maximum, a refusal does not count, staff get ten times as much", async () => {
  const u = await api.createUser();
  assert.equal(await takeDaily({ id: u.id }, "brand"), true);
  assert.equal(await takeDaily({ id: u.id }, "brand"), true);
  assert.equal(await takeDaily({ id: u.id }, "brand"), false);
  await giveBackDaily(u.id, "brand");
  assert.equal(await takeDaily({ id: u.id }, "brand"), true);
  assert.equal(await takeDaily({ id: u.id, role: "moderator" }, "brand"), true);
  const GB = 1024 ** 3;
  assert.equal(await takeDaily({ id: u.id }, "upload", { bytes: 1.5 * GB }), true);
  assert.equal(await takeDaily({ id: u.id }, "upload", { bytes: 0.6 * GB }), false);
  assert.equal(await takeDaily({ id: u.id }, "upload", { bytes: 0.4 * GB }), true);
});

test("a JSON body over 1 MB gets 413 and the API keeps working", async () => {
  const r = await api.request("POST", "/api/smartphones/search", { body: { q: "x".repeat(2 * 1024 * 1024) } });
  assert.equal(r.status, 413);
  assert.equal(r.body.code, "BODY_TOO_LARGE");
  assert.equal((await api.request("GET", "/health")).status, 200);
});

test("the request log has no query and no password reset token", async () => {
  await api.request("GET", "/api/auth/reset-password/secret-token-1?callbackURL=http://localhost:5173/x");
  await api.request("GET", "/api/smartphones?q=secret-query-1");
  const log = api.logs.join("\n");
  assert.match(log, /GET \/api\/auth\/reset-password\/\*\*\* /);
  assert.doesNotMatch(log, /secret-token-1|secret-query-1/);
});

test("every kind of limit is logged once, not at each refusal", async () => {
  await api.resetLimits();
  const u = await api.createUser();
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => { lines.push(a.join(" ")); };
  try {
    const { takeDaily } = await import("../src/services/dailyUsage.js");
    for (let i = 0; i < 14; i++) await takeDaily(u, "review");
    for (let i = 0; i < 10; i++) await api.createPhone(u.id);
    for (let i = 0; i < 3; i++) {
      const r = await api.request("POST", "/api/smartphones", { token: u.token, body: { brandName: "Log Brand", modelName: `Log ${i}` } });
      assert.equal(r.body.code, "PHONE_LIMIT_REACHED");
    }
  } finally {
    console.warn = warn;
  }
  const limits = lines.filter((l) => l.startsWith("[limits]"));
  assert.equal(limits.length, 2, limits.join("\n"));
});

test("removing many favourites one by one and putting them back stays within the limits", async () => {
  await api.resetLimits();
  const u = await api.createUser();
  const ids = await Promise.all(Array.from({ length: 80 }, async () => (await api.createPhone(u.id)).id));
  for (const method of ["POST", "DELETE", "POST"] as const) {
    for (const id of ids) assert.ok((await api.request(method, `/api/favorites/${id}`, { token: u.token })).status < 300);
  }
});
