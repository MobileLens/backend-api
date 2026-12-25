import { env } from "cloudflare:workers";
import type { Context, Next } from "hono";
import { clientIp } from "./clientIp.js";
import { take } from "./counter.js";
import { fail } from "./errors.js";
import { SIGN_UPS_PER_ADDRESS, STAFF_MULTIPLIER, type AddressLimit, type Rule, type UserLimit } from "./limits.js";

// Per-minute limits are counted by Cloudflare (Rate Limiting): no database queries, but separately in each location and
// approximately. It doesn't say how much of the window is left, so Retry-After is always a full minute.
const WINDOW_S = 60;

const byAddress: Record<AddressLimit, RateLimit> = {
  api: env.LIMIT_API,
  signedMedia: env.LIMIT_SIGNED_MEDIA,
  publicMedia: env.LIMIT_PUBLIC_MEDIA,
  catalogue: env.LIMIT_CATALOGUE,
  cameraFilters: env.LIMIT_CAMERA_FILTERS,
  counters: env.LIMIT_COUNTERS,
};
const byUser: Record<UserLimit, RateLimit> = {
  comments: env.LIMIT_COMMENTS,
  writes: env.LIMIT_WRITES,
  favorites: env.LIMIT_FAVORITES,
};

const logged = new Map<string, number>(); // key -> until when not to repeat the entry
const MAX_LOGGED = 5000;

/** The "[limits]" entry once per window (in one Worker instance) rather than on every refusal. */
export function logLimitOnce(key: string, windowS: number): void {
  const now = Date.now();
  if ((logged.get(key) ?? 0) > now) return;
  if (logged.size >= MAX_LOGGED) logged.clear();
  logged.set(key, now + windowS * 1000);
  console.warn(`[limits] ${key}: refused for ${windowS} s`);
}

/** Only for tests. */
export function resetLimitLog(): void { logged.clear(); }

/** 429 with a Retry-After header (in seconds). */
export function tooMany(c: Context<any, any, any>, retryAfterS: number): Response {
  c.header("Retry-After", String(retryAfterS));
  return fail(c, 429, "RATE_LIMITED", "Too many requests. Please try again later.");
}

/** The address for limits; null = unknown (see clientIp), or the per-address limits are off. */
const limitedIp = (c: Context<any, any, any>) => (process.env["ADDRESS_LIMITS"] === "false" ? null : clientIp(c));

/** Counts a request from an address; a 429 answer or null. Unknown address -> no limit. */
export async function checkAddress(c: Context<any, any, any>, name: AddressLimit): Promise<Response | null> {
  const ip = limitedIp(c);
  if (ip === null || (await byAddress[name].limit({ key: ip })).success) return null;
  logLimitOnce(`${name} ip:${ip}`, WINDOW_S);
  return tooMany(c, WINDOW_S);
}

/** Like checkAddress, but exact and with any time window (counter in D1). */
export async function checkAddressRule(c: Context<any, any, any>, name: string, rule: Rule): Promise<Response | null> {
  const ip = limitedIp(c);
  if (ip === null) return null;
  const wait = await take(`${name} ip:${ip}`, rule);
  if (wait === null) return null;
  logLimitOnce(`${name} ip:${ip}`, wait);
  return tooMany(c, wait);
}

export const isStaff = (role: string | null | undefined) => role === "moderator" || role === "admin";

/** Per-minute limit for a signed-in user. Put it right after requireAuth / requireRole. */
export function limitUser(name: UserLimit) {
  return async (c: Context<any, any, any>, next: Next) => {
    const user = c.get("user") as { id: string; role?: string };
    // the configured limit is STAFF_MULTIPLIER times higher, and an ordinary user spends that many times more
    const delta = isStaff(user.role) ? 1 : STAFF_MULTIPLIER;
    if (!(await byUser[name].limit({ key: user.id, delta })).success) {
      logLimitOnce(`${name} user:${user.id}`, WINDOW_S);
      return tooMany(c, WINDOW_S);
    }
    await next();
  };
}

/** Per-address limit for public files, checked before the database and R2. */
export async function publicMediaLimit(c: Context<any, any, any>, next: Next) {
  const denied = await checkAddress(c, "publicMedia");
  if (denied) return denied;
  await next();
}

/** Per-address limits for the whole /api, checked before the request body and the session. */
export async function addressLimits(c: Context<any, any, any>, next: Next) {
  const { path, method } = c.req;
  if (path.startsWith("/api/media/private/")) {
    const denied = await checkAddress(c, "signedMedia");
    if (denied) return denied;
    return next();
  }
  const denied = await checkAddress(c, "api") ?? await checkGroup(c, path, method);
  if (denied) return denied;
  await next();
}

async function checkGroup(c: Context<any, any, any>, path: string, method: string): Promise<Response | null> {
  if (method === "POST") {
    if (path === "/api/auth/sign-up/email") return checkAddressRule(c, "signUp", SIGN_UPS_PER_ADDRESS);
    if (path === "/api/stats/visit" || /^\/api\/smartphones\/[^/]+\/view$/.test(path)) return checkAddress(c, "counters");
    if (path === "/api/smartphones/search") return checkAddress(c, "catalogue");
    return null;
  }
  const read = method === "GET" || method === "HEAD";
  return read && /^\/api\/(smartphones|brands)(\/|$)/.test(path) ? checkAddress(c, "catalogue") : null;
}
