import { Hono, type Context } from "hono";
import { auth, releaseSignInAttempt } from "../lib/auth.js";
import { logLimitOnce } from "../lib/rateLimit.js";
import { clientIp } from "../lib/clientIp.js";
import { fail } from "../lib/errors.js";
import { langOf, localize } from "../lib/i18n.js";

const authRouter = new Hono();

/**
 * Every 429 from better-auth in the same form as the rest of the API: `code` and Retry-After (its own limit has no code
 * and uses X-Retry-After). `message` next to `error`, because in /api/auth answers clients read `message`.
 */
function rateLimited(c: Context, res: Response): Response {
  const own = res.headers.get("Retry-After"); // our own sign-in lock, already logged (lib/auth.ts)
  const seconds = Math.max(1, Number(own ?? res.headers.get("X-Retry-After")) || 0);
  if (own === null) {
    // without the token from a password reset link (/reset-password/<token>)
    const action = c.req.path.replace(/(\/reset-password)\/.*/, "$1").slice(0, 80);
    logLimitOnce(`${action} ip:${clientIp(c) ?? "unknown"}`, seconds);
  }
  const message = "Too many requests. Please try again later.";
  c.header("Retry-After", String(seconds));
  return fail(c, 429, "RATE_LIMITED", message, { message: localize(langOf(c), "RATE_LIMITED", message) });
}

// better-auth handles everything; we translate errors to Polish when the client asks for PL
// (Accept-Language: pl or ?lang=pl). The error code (`code`) stays unchanged.
authRouter.all("/*", async (c) => {
  const request = c.req.raw;
  let res: Response;
  try {
    res = await auth.handler(request);
  } finally {
    await releaseSignInAttempt(request);
  }
  if (res.status === 429) return rateLimited(c, res);

  const lang = langOf(c);
  if (lang !== "pl" || res.status < 400) return res;
  if (!(res.headers.get("content-type") ?? "").includes("application/json")) return res;

  try {
    const body = await res.clone().json() as { code?: string; message?: string };
    if (!body?.code) return res;
    const message = localize(lang, body.code, body.message ?? "", body);
    if (message === (body.message ?? "")) return res;
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify({ ...body, message }), { status: res.status, headers });
  } catch {
    return res;
  }
});

export { authRouter };
