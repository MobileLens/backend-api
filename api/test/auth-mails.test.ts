import { after, mock, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

// As on the server: e-mail confirmation on. Without the EMAIL resource, e-mails go to the log.
const api = await startApi({ EMAIL_VERIFICATION: "true" });
after(() => api.close());

const PASSWORD = "Test1234!pass";
const PAGE = "http://localhost:5173/login?verified=1";
const post = (path: string, body: object, token?: string) => api.request("POST", `/api/auth/${path}`, { body, token });
const mailsTo = (email: string, subject = "") =>
  api.logs.filter((l) => l.startsWith("[mailer]") && l.includes(`to: ${email} | ${subject}`));
/** The link's path from the last e-mail. */
const lastLink = (email: string) => {
  const url = new URL(mailsTo(email).at(-1)!.match(/http:\/\/localhost:3000\S+/)![0]);
  return url.pathname + url.search;
};
const signUp = async (email: string) => {
  const r = await post("sign-up/email", { email, password: PASSWORD, name: "Someone", callbackURL: PAGE });
  assert.equal(r.status, 200);
  return r;
};
const userRow = async (email: string) => (await api.db.select().from(api.schema.user).where(eq(api.schema.user.email, email)))[0];
const sessionsOf = (userId: string) =>
  api.db.select().from(api.schema.session).where(eq(api.schema.session.userId, userId));
const ban = (userId: string) =>
  api.db.insert(api.schema.userBan).values({ id: randomUUID(), userId, reason: "Spam", createdAt: new Date() });

test("at most 3 password resets an hour to one address; the answer never changes", async () => {
  await signUp("reset@example.com");
  const answers = new Set<string>();
  for (const email of ["reset@example.com", "RESET@example.com", "reset@example.com", "Reset@example.com", "reset@example.com", "nobody@example.com"]) {
    const r = await post("request-password-reset", { email });
    answers.add(`${r.status} ${r.text}`);
  }
  assert.equal(answers.size, 1);
  assert.equal(mailsTo("reset@example.com", "Reset hasła").length, 3);
  assert.equal(mailsTo("nobody@example.com").length, 0);
  // a separate counter: a confirmation can still be sent
  await post("send-verification-email", { email: "reset@example.com" });
  assert.equal(mailsTo("reset@example.com", "Potwierdź adres").length, 2);

  mock.timers.enable({ apis: ["Date"], now: Date.now() + 61 * 60_000 });
  try {
    await post("request-password-reset", { email: "reset@example.com" });
    assert.equal(mailsTo("reset@example.com", "Reset hasła").length, 4);
  } finally {
    mock.timers.reset();
  }
});

test("at most 3 confirmations an hour, the one from sign-up included; the answer never changes", async () => {
  await signUp("confirm@example.com");
  const answers = new Set<string>();
  for (let i = 0; i < 4; i++) {
    const r = await post("send-verification-email", { email: i % 2 ? "Confirm@example.com" : "confirm@example.com" });
    answers.add(`${r.status} ${r.text}`);
  }
  const unknown = await post("send-verification-email", { email: "nobody@example.com" });
  answers.add(`${unknown.status} ${unknown.text}`);
  assert.equal(answers.size, 1);
  assert.equal(mailsTo("confirm@example.com").length, 3);
});

test("signing up again or signing in unconfirmed sends nothing and doesn't lock the account", async () => {
  const first = await signUp("twice@example.com");
  const again = await signUp("twice@example.com");
  assert.deepEqual(Object.keys(again.body.user).sort(), Object.keys(first.body.user).sort());
  assert.equal(again.body.token, null);
  for (let i = 0; i < 12; i++) {
    const r = await post("sign-in/email", { email: "twice@example.com", password: PASSWORD });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "EMAIL_NOT_VERIFIED");
  }
  assert.equal(mailsTo("twice@example.com").length, 1);
});

test("changing the e-mail: confirmation to the old address, then to the new one, each limited", async () => {
  await signUp("old@example.com");
  const confirmed = await api.request("GET", lastLink("old@example.com"));
  assert.equal(confirmed.status, 302);
  assert.equal(confirmed.headers.get("Location"), PAGE);
  const { token } = (await post("sign-in/email", { email: "old@example.com", password: PASSWORD })).body;

  const change = () => post("change-email", { newEmail: "new@example.com", callbackURL: PAGE }, token);
  const answers = new Set<string>();
  for (let i = 0; i < 4; i++) { const r = await change(); answers.add(`${r.status} ${r.text}`); }
  assert.equal(answers.size, 1);
  assert.equal(mailsTo("old@example.com").length, 3); // including the sign-up

  const confirmLink = lastLink("old@example.com");
  for (let i = 0; i < 5; i++) assert.equal((await api.request("GET", confirmLink)).status, 302);
  assert.equal(mailsTo("new@example.com").length, 3);
  assert.equal(await userRow("new@example.com"), undefined);
  assert.equal((await api.request("GET", lastLink("new@example.com"), { token })).status, 302);
  assert.ok(await userRow("new@example.com"));
});

test("a banned user gets no session from a confirmation link, only a redirect with the error", async () => {
  await signUp("banned@example.com");
  const { id } = (await userRow("banned@example.com"))!;
  await ban(id);
  const r = await api.request("GET", lastLink("banned@example.com"));
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("Location"), `${PAGE}&error=USER_BANNED`);
  assert.equal(r.headers.get("Set-Cookie"), null);
  assert.equal((await sessionsOf(id)).length, 0);

  // confirmed e-mail, so signing in reaches the ban
  const signIn = await post("sign-in/email", { email: "banned@example.com", password: PASSWORD });
  assert.equal(signIn.status, 403);
  assert.deepEqual([signIn.body.code, signIn.body.reason, signIn.body.expiresAt], ["USER_BANNED", "Spam", null]);
  assert.equal((await post("sign-in/email", { email: "banned@example.com", password: "Wrong1234!pass" })).status, 401);
  assert.equal((await sessionsOf(id)).length, 0);
});

test("a confirmation link without a page to return to answers a banned user with JSON", async () => {
  await signUp("banned2@example.com");
  await ban((await userRow("banned2@example.com"))!.id);
  const r = await api.request("GET", lastLink("banned2@example.com").replace(/&callbackURL=.*/, ""));
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "USER_BANNED");
});
