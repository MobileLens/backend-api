import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());

const PASSWORD = "Test1234!pass";
const signUp = (body: object, headers?: Record<string, string>) =>
  api.request("POST", "/api/auth/sign-up/email", { body, headers });
const signIn = (email: string, password = PASSWORD, opts: { ip?: string; headers?: Record<string, string> } = {}) =>
  api.request("POST", "/api/auth/sign-in/email", { body: { email, password }, ...opts });
const sessionsOf = (userId: string) =>
  api.db.select().from(api.schema.session).where(eq(api.schema.session.userId, userId));
const ban = (userId: string, over: Partial<typeof api.schema.userBan.$inferInsert> = {}) =>
  api.db.insert(api.schema.userBan).values({ id: randomUUID(), userId, reason: "Spam in reviews", createdAt: new Date(), ...over });

test("sign-up gives a working session and never a role chosen by the client", async () => {
  const r = await signUp({ email: "New.Person@Example.com", password: PASSWORD, name: "New" });
  assert.equal(r.status, 200);
  assert.equal(r.body.user.email, "new.person@example.com");
  const me = await api.request("GET", "/api/auth/get-session", { token: r.body.token });
  assert.equal(me.body.user.id, r.body.user.id);
  assert.equal(me.body.user.role, "user");

  await signUp({ email: "wannabe@example.com", password: PASSWORD, name: "Admin", role: "admin" });
  const row = (await api.db.select().from(api.schema.user).where(eq(api.schema.user.email, "wannabe@example.com")))[0];
  assert.notEqual(row?.role, "admin");
});

test("sign-up refuses weak and missing passwords, bad and taken e-mails", async () => {
  for (const password of ["Short1!", "alllowercase1!", "ALLUPPERCASE1!", "NoDigitsHere!", "NoSpecial123"]) {
    const r = await signUp({ email: "weak@example.com", password, name: "Weak" });
    assert.equal(r.status, 400, password);
    assert.equal(r.body.code, "PASSWORD_TOO_WEAK", password);
  }
  assert.equal((await signUp({ email: "weak@example.com", name: "Weak" })).body.code, "PASSWORD_REQUIRED");
  assert.equal((await signUp({ email: "not-an-email", password: PASSWORD, name: "Weak" })).status, 400);
  const u = await api.createUser();
  const taken = await signUp({ email: u.email.toUpperCase(), password: PASSWORD, name: "Copy" });
  assert.equal(taken.status, 422);
  assert.equal(taken.body.code, "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL");
});

test("error messages follow Accept-Language, and ?lang wins over it", async () => {
  const body = { email: "weak@example.com", password: "weak", name: "Weak" };
  const pl = { "Accept-Language": "pl-PL" };
  assert.match((await signUp(body, pl)).body.message, /^Hasło musi/);
  assert.match((await api.request("POST", "/api/auth/sign-up/email?lang=en", { body, headers: pl })).body.message, /^Password must/);
});

test("a changed or missing password does not sign in; signing out ends only that session", async () => {
  const u = await api.createUser();
  const wrong = await signIn(u.email, "Wrong1234!pass");
  const unknown = await signIn("nobody@example.com");
  assert.equal(wrong.status, 401);
  assert.equal(wrong.text, unknown.text); // doesn't show whether the account exists
  assert.equal((await api.request("POST", "/api/auth/sign-in/email", { body: { email: u.email } })).status, 400);

  const second = await signIn(u.email);
  assert.equal(second.status, 200);
  assert.equal((await api.request("POST", "/api/auth/sign-out", { token: u.token, body: {} })).status, 200);
  assert.equal((await api.request("GET", "/api/favorites", { token: u.token })).status, 401);
  assert.equal((await api.request("GET", "/api/favorites", { token: second.body.token })).status, 200);
});

test("the session stores the address from CF-Connecting-IP, not a made-up X-Forwarded-For", async () => {
  const u = await api.createUser();
  await signIn(u.email, PASSWORD, { ip: "203.0.113.9", headers: { "X-Forwarded-For": "198.51.100.1" } });
  await signIn(u.email, PASSWORD, { headers: { "X-Forwarded-For": "198.51.100.1" } });
  await signIn(u.email, PASSWORD, { ip: "2001:db8:1:2:aaaa:bbbb:cccc:dddd" });
  const stored = (await sessionsOf(u.id)).map((s) => s.ipAddress);
  assert.ok(stored.includes("203.0.113.9"));
  assert.ok(!stored.includes("198.51.100.1"));
  assert.ok(stored.includes("2001:0db8:0001:0002:0000:0000:0000:0000")); // the whole /64 as one address
});

test("a banned user learns it, with the reason, only with the right password", async () => {
  const u = await api.createUser();
  const admin = await api.createUser({ role: "admin" });
  const expiresAt = new Date(Math.ceil(Date.now() / 1000) * 1000 + 3600_000).toISOString();
  const banned = await api.request("POST", `/api/admin/users/${u.id}/ban`, { token: admin.token, body: { reason: "Spam in reviews", expiresAt } });
  assert.equal(banned.status, 201);
  assert.equal((await api.request("GET", "/api/favorites", { token: u.token })).status, 401);

  const wrong = await signIn(u.email, "Wrong1234!pass");
  assert.equal(wrong.status, 401);
  assert.equal(wrong.text, (await signIn("nobody@example.com")).text);

  const right = await signIn(u.email);
  assert.equal(right.status, 403);
  assert.deepEqual(right.body, { message: "Your account has been banned", code: "USER_BANNED", reason: "Spam in reviews", expiresAt });
  assert.equal(right.headers.get("Set-Cookie"), null);
  assert.equal(right.headers.get("set-auth-token"), null);
  assert.equal((await sessionsOf(u.id)).length, 0);

  const pl = await signIn(u.email, PASSWORD, { headers: { "Accept-Language": "pl" } });
  assert.equal(pl.body.message, "Twoje konto zostało zablokowane");
  assert.equal(pl.body.reason, "Spam in reviews");
});

test("a permanent ban has expiresAt null; expired and revoked bans don't stop anyone", async () => {
  const forever = await api.createUser();
  await ban(forever.id);
  assert.equal((await signIn(forever.email)).body.expiresAt, null);
  // a session that survived: the same text from the rest of the API
  const r = await api.request("GET", "/api/favorites", { token: forever.token });
  assert.equal(r.status, 403);
  assert.deepEqual([r.body.code, r.body.reason, r.body.expiresAt], ["USER_BANNED", "Spam in reviews", null]);

  const past = await api.createUser();
  await ban(past.id, { expiresAt: new Date(Date.now() - 60_000) });
  await ban(past.id, { revokedAt: new Date() });
  assert.equal((await signIn(past.email)).status, 200);
});

test("changing the password can sign out other devices and needs the current one", async () => {
  const u = await api.createUser();
  const change = (currentPassword: string, newPassword: string) => api.request("POST", "/api/auth/change-password",
    { token: u.token, body: { currentPassword, newPassword, revokeOtherSessions: true } });
  assert.equal((await change("Wrong1234!pass", "Newer1234!pass")).body.code, "INVALID_PASSWORD");
  assert.equal((await change(PASSWORD, "weak")).body.code, "PASSWORD_TOO_WEAK");
  const ok = await change(PASSWORD, "Newer1234!pass");
  assert.equal(ok.status, 200);
  assert.equal((await api.request("GET", "/api/favorites", { token: u.token })).status, 401);
  assert.equal((await api.request("GET", "/api/favorites", { token: ok.body.token })).status, 200);
  assert.equal((await signIn(u.email, "Newer1234!pass")).status, 200);
});

test("auth reads its body, also of unknown length, and refuses more than 1 MB", async () => {
  const u = await api.createUser();
  const small = JSON.stringify({ email: u.email, password: PASSWORD });
  const big = JSON.stringify({ email: u.email, password: "x".repeat(1024 * 1024 + 100) });
  const send = (body: string, chunked: boolean) => api.app.request("/api/auth/sign-in/email", {
    method: "POST", duplex: "half", body: chunked ? new Blob([body]).stream() : body,
    headers: { "Content-Type": "application/json", ...(chunked ? {} : { "Content-Length": String(Buffer.byteLength(body)) }) },
  } as RequestInit);
  for (const chunked of [false, true]) {
    const ok = await send(small, chunked);
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as any).user.id, u.id);
    const refused = await send(big, chunked);
    assert.equal(refused.status, 413);
    assert.equal(((await refused.json()) as any).code, "BODY_TOO_LARGE");
  }
});
