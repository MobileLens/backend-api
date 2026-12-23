import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { startApi } from "./helpers.js";

// SIGN_UP_EMAILS (staging): only the listed addresses may create an account.
const LIST = " tester@example.com, Second.Tester@Example.com ,";
const api = await startApi();
after(() => api.close());
beforeEach(() => { process.env["SIGN_UP_EMAILS"] = LIST; });

const PASSWORD = "Test1234!pass";
const signUp = (email: unknown, headers?: Record<string, string>) =>
  api.request("POST", "/api/auth/sign-up/email", { body: { email, password: PASSWORD, name: "Someone" }, headers });
const accounts = async () => (await api.db.select({ email: api.schema.user.email }).from(api.schema.user)).map((u) => u.email).sort();

test("listed addresses can sign up, whatever the letter case", async () => {
  assert.equal((await signUp("Tester@Example.com")).status, 200);
  assert.equal((await signUp("second.tester@example.com")).status, 200);
});

test("others are refused and get no account", async () => {
  const before = await accounts();
  for (const email of ["stranger@example.com", "tester@example.com.evil.example", "xtester@example.com", "tester+1@example.com"]) {
    const r = await signUp(email);
    assert.equal(r.status, 403, email);
    assert.equal(r.body.code, "SIGN_UP_NOT_ALLOWED", email);
  }
  assert.match((await signUp("stranger@example.com", { "Accept-Language": "pl" })).body.message, /^Rejestracja/);
  for (const email of ["", " ", null, undefined, ["tester@example.com"]]) assert.ok((await signUp(email)).status >= 400);
  assert.deepEqual(await accounts(), before);
});

test("an empty list lets nobody in", async () => {
  process.env["SIGN_UP_EMAILS"] = "";
  assert.equal((await signUp("new@example.com")).body.code, "SIGN_UP_NOT_ALLOWED");
});

test("an existing account outside the list still signs in", async () => {
  delete process.env["SIGN_UP_EMAILS"];
  const u = await api.createUser(); // without the setting everyone can sign up
  process.env["SIGN_UP_EMAILS"] = LIST;
  assert.equal((await api.request("POST", "/api/auth/sign-in/email", { body: { email: u.email, password: u.password } })).status, 200);
});
