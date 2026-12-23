import { after, test } from "node:test";
import assert from "node:assert/strict";
import { startApi } from "./helpers.js";

// EXTRA_ORIGINS adds sites to ALLOWED_ORIGINS without naming them in the (public) repository.
const EXTRA = "https://unlisted-site.example.workers.dev";
// better-auth checks origins only outside NODE_ENV "test".
const api = await startApi({ NODE_ENV: "production", EXTRA_ORIGINS: ` ${EXTRA} , https://*.wildcard.example, *` });
after(() => api.close());

const LISTED = "http://localhost:5173";
const REFUSED = ["https://other.example.workers.dev", `${EXTRA}.evil.example`, "https://a.wildcard.example"];

const allowOrigin = async (origin: string) =>
  (await api.request("GET", "/api/brands", { headers: { Origin: origin } })).headers.get("Access-Control-Allow-Origin");
// better-auth checks the origin only of requests with a cookie. A new address each time, because of its limit per address.
let requests = 0;
const resetMail = (origin: string, redirectTo: string) => api.request("POST", "/api/auth/request-password-reset", {
  body: { email: "nobody@example.com", redirectTo }, headers: { Origin: origin, Cookie: "a=b" }, ip: `203.0.113.${++requests}`,
});

test("pages of the listed and the extra sites may read the API's answers", async () => {
  for (const origin of [LISTED, EXTRA]) assert.equal(await allowOrigin(origin), origin);
});

test("other sites may not, and a wildcard allows nothing", async () => {
  for (const origin of REFUSED) assert.ok(!(await allowOrigin(origin)), origin);
});

test("e-mail links may lead to the extra site, but not to others", async () => {
  assert.equal((await resetMail(EXTRA, `${EXTRA}/reset-password`)).status, 200);
  for (const origin of REFUSED) {
    assert.equal((await resetMail(origin, `${EXTRA}/reset-password`)).status, 403, `from ${origin}`);
    assert.equal((await resetMail(EXTRA, `${origin}/reset-password`)).status, 403, `to ${origin}`);
  }
});
