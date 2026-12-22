import type { Context, Next } from "hono";
import { clientIp } from "./clientIp.js";
import { fail } from "./errors.js";
import { PER_ADDRESS, PER_USER, STAFF_MULTIPLIER, type Rule } from "./limits.js";

// Liczniki okien czasowych w pamięci. Działa, dopóki API to jeden proces; drugi wymaga wspólnego magazynu.

type Entry = { count: number; resetAt: number };
type Table = { entries: Map<string, Entry>; sweptAt: number };
const MAX_ENTRIES = 50_000; // w każdej tabeli, ok. 10 MB - liczniki nie mogą same zapełnić pamięci
// Adresy i konta mają osobne tabele, żeby nie zabierały sobie miejsca.
const byAddress: Table = { entries: new Map(), sweptAt: 0 };
const byAccount: Table = { entries: new Map(), sweptAt: 0 };
const tableOf = (key: string) => (key.includes(" ip:") ? byAddress : byAccount);

function dropExpired(table: Table, now = Date.now()): void {
  table.sweptAt = now;
  for (const [k, e] of table.entries) if (e.resetAt <= now) table.entries.delete(k);
}
setInterval(() => { dropExpired(byAddress); dropExpired(byAccount); }, 60_000).unref();

function current(key: string, now: number): Entry | null {
  const e = tableOf(key).entries.get(key);
  return e && e.resetAt > now ? e : null;
}

const secondsLeft = (e: Entry, now: number) => Math.max(1, Math.ceil((e.resetAt - now) / 1000));

/** Zlicza jedno użycie. null = wolno; liczba = odmowa, tyle sekund do końca okna. */
export function hit(key: string, rule: Rule, now = Date.now()): number | null {
  let e = current(key, now);
  if (!e) {
    const table = tableOf(key), { entries } = table;
    // przegląd całej tabeli najwyżej raz na sekundę, bo przy pełnej tabeli trafiałby się przy każdym nowym adresie
    if (entries.size >= MAX_ENTRIES && now - table.sweptAt >= 1000) dropExpired(table, now);
    // nadal pełno: ustępuje najstarszy wpis (Map pamięta kolejność dodania)
    if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value!);
    entries.delete(key);
    entries.set(key, (e = { count: 0, resetAt: now + rule.windowMs }));
  }
  e.count++;
  if (e.count <= rule.max) return null;
  if (e.count === rule.max + 1) console.warn(`[limits] ${key}: over ${rule.max} per ${rule.windowMs / 1000} s`);
  return secondsLeft(e, now);
}

/** Czy limit jest już wyczerpany (bez zliczania); liczba = sekundy do końca okna. */
export function exhausted(key: string, rule: Rule, now = Date.now()): number | null {
  const e = current(key, now);
  return e && e.count >= rule.max ? secondsLeft(e, now) : null;
}

/** Cofa jedno użycie (np. zarezerwowane przed sprawdzeniem). */
export function undo(key: string): void {
  const e = tableOf(key).entries.get(key);
  if (e && e.count > 0) e.count--;
}

export function resetCounter(key: string): void { tableOf(key).entries.delete(key); }

/** Wpis "[limits]" raz na okno, a nie przy każdej odmowie. */
export function logLimitOnce(key: string, windowS: number): void {
  const once = { max: 1, windowMs: windowS * 1000 };
  if (exhausted(`log ${key}`, once) !== null) return;
  hit(`log ${key}`, once);
  console.warn(`[limits] ${key}: refused for ${windowS} s`);
}

/** Tylko dla testów. */
export function resetAllCounters(): void { byAddress.entries.clear(); byAccount.entries.clear(); }

/** 429 z nagłówkiem Retry-After (w sekundach). */
export function tooMany(c: Context<any, any, any>, retryAfterS: number): Response {
  c.header("Retry-After", String(retryAfterS));
  return fail(c, 429, "RATE_LIMITED", "Too many requests. Please try again later.");
}

const addressLimitsOn = process.env["ADDRESS_LIMITS"] !== "false";

/** Zlicza żądanie z adresu; odpowiedź 429 albo null. Adres nieznany -> bez limitu (patrz clientIp). */
export function checkAddress(c: Context<any, any, any>, name: keyof typeof PER_ADDRESS): Response | null {
  if (!addressLimitsOn) return null;
  const ip = clientIp(c);
  if (ip === null) return null;
  const wait = hit(`${name} ip:${ip}`, PER_ADDRESS[name]);
  return wait === null ? null : tooMany(c, wait);
}

export const isStaff = (role: string | null | undefined) => role === "moderator" || role === "admin";

/** Limit na minutę dla zalogowanego użytkownika. Zakładać zaraz po requireAuth / requireRole. */
export function limitUser(name: keyof typeof PER_USER) {
  return async (c: Context<any, any, any>, next: Next) => {
    const user = c.get("user") as { id: string; role?: string };
    const rule = PER_USER[name];
    const wait = hit(`${name} user:${user.id}`, isStaff(user.role) ? { ...rule, max: rule.max * STAFF_MULTIPLIER } : rule);
    if (wait !== null) return tooMany(c, wait);
    await next();
  };
}

/** Limity na adres dla całego /api, sprawdzane przed treścią żądania i sesją. */
export async function addressLimits(c: Context<any, any, any>, next: Next) {
  const { path, method } = c.req;
  if (path.startsWith("/api/media/private/")) {
    const denied = checkAddress(c, "signedMedia");
    if (denied) return denied;
    return next();
  }
  const denied = checkAddress(c, "api") ?? checkGroup(c, path, method);
  if (denied) return denied;
  await next();
}

function checkGroup(c: Context<any, any, any>, path: string, method: string): Response | null {
  if (method === "POST") {
    if (path === "/api/auth/sign-up/email") return checkAddress(c, "signUp");
    if (path === "/api/stats/visit" || /^\/api\/smartphones\/[^/]+\/view$/.test(path)) return checkAddress(c, "counters");
    if (path === "/api/smartphones/search") return checkAddress(c, "catalogue");
    return null;
  }
  const read = method === "GET" || method === "HEAD";
  return read && /^\/api\/(smartphones|brands)(\/|$)/.test(path) ? checkAddress(c, "catalogue") : null;
}
