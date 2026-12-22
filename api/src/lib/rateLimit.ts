import { env } from "cloudflare:workers";
import type { Context, Next } from "hono";
import { clientIp } from "./clientIp.js";
import { take } from "./counter.js";
import { fail } from "./errors.js";
import { SIGN_UPS_PER_ADDRESS, STAFF_MULTIPLIER, type AddressLimit, type UserLimit } from "./limits.js";

// Limity na minutę liczy Cloudflare (Rate Limiting): bez zapytań do bazy, ale osobno w każdej lokalizacji i w przybliżeniu.
// Nie podaje, ile zostało do końca okna, więc Retry-After to zawsze cała minuta.
const WINDOW_S = 60;

const byAddress: Record<AddressLimit, RateLimit> = {
  api: env.LIMIT_API,
  signedMedia: env.LIMIT_SIGNED_MEDIA,
  catalogue: env.LIMIT_CATALOGUE,
  cameraFilters: env.LIMIT_CAMERA_FILTERS,
  counters: env.LIMIT_COUNTERS,
};
const byUser: Record<UserLimit, RateLimit> = {
  comments: env.LIMIT_COMMENTS,
  writes: env.LIMIT_WRITES,
  favorites: env.LIMIT_FAVORITES,
};

const logged = new Map<string, number>(); // klucz -> do kiedy nie powtarzać wpisu
const MAX_LOGGED = 5000;

/** Wpis "[limits]" raz na okno (w jednej instancji Workera), a nie przy każdej odmowie. */
export function logLimitOnce(key: string, windowS: number): void {
  const now = Date.now();
  if ((logged.get(key) ?? 0) > now) return;
  if (logged.size >= MAX_LOGGED) logged.clear();
  logged.set(key, now + windowS * 1000);
  console.warn(`[limits] ${key}: refused for ${windowS} s`);
}

/** Tylko dla testów. */
export function resetLimitLog(): void { logged.clear(); }

/** 429 z nagłówkiem Retry-After (w sekundach). */
export function tooMany(c: Context<any, any, any>, retryAfterS: number): Response {
  c.header("Retry-After", String(retryAfterS));
  return fail(c, 429, "RATE_LIMITED", "Too many requests. Please try again later.");
}

/** Adres do limitów; null = nieznany (patrz clientIp) albo limity na adres są wyłączone. */
const limitedIp = (c: Context<any, any, any>) => (process.env["ADDRESS_LIMITS"] === "false" ? null : clientIp(c));

/** Zlicza żądanie z adresu; odpowiedź 429 albo null. Adres nieznany -> bez limitu. */
export async function checkAddress(c: Context<any, any, any>, name: AddressLimit): Promise<Response | null> {
  const ip = limitedIp(c);
  if (ip === null || (await byAddress[name].limit({ key: ip })).success) return null;
  logLimitOnce(`${name} ip:${ip}`, WINDOW_S);
  return tooMany(c, WINDOW_S);
}

async function checkSignUp(c: Context<any, any, any>): Promise<Response | null> {
  const ip = limitedIp(c);
  if (ip === null) return null;
  const wait = await take(`signUp ip:${ip}`, SIGN_UPS_PER_ADDRESS);
  if (wait === null) return null;
  logLimitOnce(`signUp ip:${ip}`, wait);
  return tooMany(c, wait);
}

export const isStaff = (role: string | null | undefined) => role === "moderator" || role === "admin";

/** Limit na minutę dla zalogowanego użytkownika. Zakładać zaraz po requireAuth / requireRole. */
export function limitUser(name: UserLimit) {
  return async (c: Context<any, any, any>, next: Next) => {
    const user = c.get("user") as { id: string; role?: string };
    // limit w konfiguracji jest STAFF_MULTIPLIER razy większy, a zwykły użytkownik zużywa tyle razy więcej
    const delta = isStaff(user.role) ? 1 : STAFF_MULTIPLIER;
    if (!(await byUser[name].limit({ key: user.id, delta })).success) {
      logLimitOnce(`${name} user:${user.id}`, WINDOW_S);
      return tooMany(c, WINDOW_S);
    }
    await next();
  };
}

/** Limity na adres dla całego /api, sprawdzane przed treścią żądania i sesją. */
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
    if (path === "/api/auth/sign-up/email") return checkSignUp(c);
    if (path === "/api/stats/visit" || /^\/api\/smartphones\/[^/]+\/view$/.test(path)) return checkAddress(c, "counters");
    if (path === "/api/smartphones/search") return checkAddress(c, "catalogue");
    return null;
  }
  const read = method === "GET" || method === "HEAD";
  return read && /^\/api\/(smartphones|brands)(\/|$)/.test(path) ? checkAddress(c, "catalogue") : null;
}
