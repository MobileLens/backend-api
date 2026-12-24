import type { Context } from "hono";
import { fail } from "./errors.js";

const REASON_MAX = 500;
export const REASON_ERROR = `reason must be a string of at most ${REASON_MAX} characters`;

/** Reason for a moderator's decision: text without surrounding spaces; missing, null and "" -> null. undefined = invalid value. */
export function parseReason(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") return undefined;
  const reason = raw.trim();
  return reason.length > REASON_MAX ? undefined : reason || null;
}

/** ?page= (from 1) and ?limit= (1-100, default 50) of the moderator's lists. null = invalid value. */
export function parsePage(c: Context<any, any, any>): { page: number; limit: number; offset: number } | null {
  const page = Number(c.req.query("page") ?? 1);
  const limit = Number(c.req.query("limit") ?? 50);
  const ok = Number.isSafeInteger(page) && page >= 1 && Number.isInteger(limit) && limit >= 1 && limit <= 100;
  return ok ? { page, limit, offset: (page - 1) * limit } : null;
}

/** The answer when parsePage refuses. */
export const invalidPage = (c: Context<any, any, any>) =>
  fail(c, 400, "INVALID_PAGE", "page must be >= 1 and limit between 1 and 100");

const MAX_PAGE = 1_000_000; // OFFSET must fit in an SQLite integer

/** ?page= and ?limit= of lists that correct invalid values instead of refusing them (below 1 -> 1, limit too high -> maxLimit). */
export function clampPage(c: Context<any, any, any>, defaultLimit: number, maxLimit: number): { page: number; limit: number; offset: number } {
  const read = (name: string, fallback: number, max: number) => {
    const n = parseInt(c.req.query(name) ?? "", 10);
    return Number.isNaN(n) ? fallback : Math.min(max, Math.max(1, n));
  };
  const page = read("page", 1, MAX_PAGE), limit = read("limit", defaultLimit, maxLimit);
  return { page, limit, offset: (page - 1) * limit };
}

/** Lists without pagination keep their old shape until the client sends one of the parameters. */
export const wantsPage = (c: Context<any, any, any>, params = ["page", "limit"]) =>
  params.some((p) => c.req.query(p) !== undefined);
