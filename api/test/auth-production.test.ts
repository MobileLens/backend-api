import { after, test } from "node:test";
import assert from "node:assert/strict";
import { startApi } from "./helpers.js";

// better-auth's own limit (3 sign-ins per 10 s from an address) works only in production.
const api = await startApi({ NODE_ENV: "production" });
after(() => api.close());

const signIn = (email: string, ip: string, headers: Record<string, string> = {}, query = "") =>
  api.request("POST", `/api/auth/sign-in/email${query}`, { body: { email, password: "Wrong1234!pass" }, ip, headers });

test("better-auth's 429 has our shape, counts CF-Connecting-IP and ignores X-Forwarded-For", async () => {
  for (let i = 0; i < 3; i++) {
    assert.equal((await signIn(`a${i}@example.com`, "203.0.113.5", { "X-Forwarded-For": `198.51.100.${i}` })).status, 401);
  }
  const r = await signIn("a4@example.com", "203.0.113.5", { "X-Forwarded-For": "198.51.100.99", Origin: "http://localhost:5173" });
  assert.equal(r.status, 429);
  const text = "Too many requests. Please try again later.";
  assert.deepEqual(r.body, { error: text, message: text, code: "RATE_LIMITED" });
  const wait = Number(r.headers.get("Retry-After"));
  assert.ok(wait >= 1 && wait <= 10, `Retry-After ${wait}`);
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), "http://localhost:5173");
  assert.equal(r.headers.get("Access-Control-Allow-Credentials"), "true");
  assert.match(r.headers.get("Access-Control-Expose-Headers") ?? "", /Retry-After/i);

  assert.match((await signIn("a4@example.com", "203.0.113.5", { "Accept-Language": "pl" })).body.message, /^Zbyt wiele/);
  assert.match((await signIn("a4@example.com", "203.0.113.5", {}, "?lang=pl")).body.error, /^Zbyt wiele/);
  assert.equal((await signIn("a4@example.com", "203.0.113.6")).status, 401);
  assert.deepEqual(api.logs.filter((l) => l.startsWith("[limits]") && l.includes("sign-in")).map((l) => l.replace(/\d+ s$/, "N s")),
    ["[limits] /api/auth/sign-in/email ip:203.0.113.5: refused for N s"]);
});

test("one IPv6 network counts as one address", async () => {
  for (let i = 0; i < 3; i++) assert.equal((await signIn(`b${i}@example.com`, `2001:db8:5:6::${i + 1}`)).status, 401);
  assert.equal((await signIn("b4@example.com", "2001:db8:5:6:ffff::1")).status, 429);
  assert.equal((await signIn("b4@example.com", "2001:db8:5:7::1")).status, 401);
});

test("the lock per e-mail works across addresses here too", async () => {
  for (let i = 0; i < 10; i++) assert.equal((await signIn("victim@example.com", `192.0.2.${i + 1}`)).status, 401);
  const r = await signIn("victim@example.com", "192.0.2.200");
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get("Retry-After")) > 60);
});

test("a reset token from the link never gets into the limit's log entry", async () => {
  for (let i = 0; i < 101; i++) await api.request("GET", "/api/auth/reset-password/secret-token?callbackURL=%2F", { ip: "203.0.113.8" });
  const line = api.logs.find((l) => l.startsWith("[limits]") && l.includes("reset-password"));
  assert.ok(line);
  assert.ok(!line.includes("secret-token"));
});
