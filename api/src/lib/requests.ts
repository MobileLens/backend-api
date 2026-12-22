import type { Context } from "hono";

const REASON_MAX = 500;
export const REASON_ERROR = `reason must be a string of at most ${REASON_MAX} characters`;

/** Powód decyzji moderatora: tekst bez spacji na brzegach; brak, null i "" -> null. undefined = błędna wartość. */
export function parseReason(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") return undefined;
  const reason = raw.trim();
  return reason.length > REASON_MAX ? undefined : reason || null;
}

/** ?page= (od 1) i ?limit= (1-100, domyślnie 50) list moderatora. null = błędna wartość. */
export function parsePage(c: Context<any, any, any>): { page: number; limit: number; offset: number } | null {
  const page = Number(c.req.query("page") ?? 1);
  const limit = Number(c.req.query("limit") ?? 50);
  const ok = Number.isSafeInteger(page) && page >= 1 && Number.isInteger(limit) && limit >= 1 && limit <= 100;
  return ok ? { page, limit, offset: (page - 1) * limit } : null;
}

const MAX_PAGE = 1_000_000; // OFFSET musi się zmieścić w liczbie całkowitej SQLite

/** ?page= i ?limit= list, które błędne wartości poprawiają zamiast odrzucać (mniej niż 1 -> 1, za duży limit -> maxLimit). */
export function clampPage(c: Context<any, any, any>, defaultLimit: number, maxLimit: number): { page: number; limit: number; offset: number } {
  const read = (name: string, fallback: number, max: number) => {
    const n = parseInt(c.req.query(name) ?? "", 10);
    return Number.isNaN(n) ? fallback : Math.min(max, Math.max(1, n));
  };
  const page = read("page", 1, MAX_PAGE), limit = read("limit", defaultLimit, maxLimit);
  return { page, limit, offset: (page - 1) * limit };
}

/** Listy bez stronicowania zostają w starym kształcie, dopóki klient nie poda któregoś z parametrów. */
export const wantsPage = (c: Context<any, any, any>, params = ["page", "limit"]) =>
  params.some((p) => c.req.query(p) !== undefined);
