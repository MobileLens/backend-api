import { Hono, type Context } from "hono";
import { randomUUID } from "node:crypto";
import { db } from "../db/index.js";
import { bugReport, BUG_REPORT_KINDS, BUG_REPORT_SOURCES } from "../db/schema.js";
import { optionalUser } from "../middleware/requireAuth.js";
import { fail } from "../lib/errors.js";
import { GUEST_BUG_REPORTS_PER_ADDRESS } from "../lib/limits.js";
import { checkAddressRule, tooMany } from "../lib/rateLimit.js";
import { signUploadToken } from "../lib/uploadToken.js";
import { giveBackDaily, secondsToNextDay, takeDaily, usageDay } from "../services/dailyUsage.js";
import type { HonoVariables } from "../types/honoTypes.js";

const bugReportsRouter = new Hono<{ Variables: HonoVariables }>();

const DESCRIPTION_MIN = 10;
const DESCRIPTION_MAX = 2000;
/** Optional texts and their longest length. */
const TEXTS = { appVersion: 100, system: 300, device: 200, page: 300, crash: 20_000, phoneId: 64, lens: 200 } as const;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_MAX = 254;

const invalid = (c: Context, field: string, message: string) => fail(c, 400, "INVALID_FIELD", message, { field });

/**
 * Removes the parameters of addresses: they can hold signed photo links and tokens from e-mails.
 * The line and column after a script's address in a stack trace (":12:345") stay.
 */
const withoutParameters = (text: string) => text
  .replace(/(https?:\/\/[^\s?#"'<>()]*)[?#][^\s"'<>)]*?(:\d+:\d+)?(?=[\s"'<>)]|$)/g, "$1$2")
  .replace(/[?#][^\s"'<>()?#=]+=[^\s"'<>)]*/g, "");

/** The text without surrounding spaces; missing or empty -> null; undefined = not a text, or too long. */
function optionalText(raw: unknown, max: number): string | null | undefined {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  return text.length > max ? undefined : text || null;
}

// Works without an account, because signing in may be exactly what is broken. Files go separately, with the
// uploadToken from the answer (routes/upload.ts), so a failed upload never loses the report.
bugReportsRouter.post("/", async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(c, 400, "INVALID_BODY", "Request body must be valid JSON");

  const kind = (body["kind"] ?? "bug") as (typeof BUG_REPORT_KINDS)[number];
  const source = body["source"] as (typeof BUG_REPORT_SOURCES)[number];
  if (!BUG_REPORT_KINDS.includes(kind)) return invalid(c, "kind", `kind must be one of: ${BUG_REPORT_KINDS.join(", ")}`);
  if (!BUG_REPORT_SOURCES.includes(source)) return invalid(c, "source", `source must be one of: ${BUG_REPORT_SOURCES.join(", ")}`);
  if (kind === "wrong_specs" && source === "web") return invalid(c, "kind", "wrong_specs is only for the apps, which can read the phone's cameras");

  const description = optionalText(body["description"], DESCRIPTION_MAX);
  if (!description || description.length < DESCRIPTION_MIN) {
    return invalid(c, "description", `description must have ${DESCRIPTION_MIN} to ${DESCRIPTION_MAX} characters`);
  }
  const texts = {} as Record<keyof typeof TEXTS, string | null>;
  for (const [field, max] of Object.entries(TEXTS) as [keyof typeof TEXTS, number][]) {
    const text = optionalText(body[field], max);
    if (text === undefined) return invalid(c, field, `${field} must be a string of at most ${max} characters`);
    texts[field] = text;
  }

  const user = await optionalUser(c);
  const contactEmail = user ? null : optionalText(body["contactEmail"], EMAIL_MAX);
  if (contactEmail === undefined || (contactEmail && !EMAIL.test(contactEmail))) {
    return invalid(c, "contactEmail", "contactEmail must be an e-mail address");
  }

  const day = usageDay();
  if (!user) {
    const denied = await checkAddressRule(c, "bugReport", GUEST_BUG_REPORTS_PER_ADDRESS);
    if (denied) return denied;
  } else if (!(await takeDaily(user, "bug_report", { day }))) {
    return tooMany(c, secondsToNextDay());
  }

  const id = randomUUID();
  try {
    await db.insert(bugReport).values({
      id, kind, source, description, reporterId: user?.id ?? null, contactEmail, ...texts,
      page: texts.page?.replace(/[?#].*$/s, "") || null,
      crash: texts.crash && withoutParameters(texts.crash),
      createdAt: new Date(),
    });
  } catch (err) {
    if (user) await giveBackDaily(user.id, "bug_report", day);
    throw err;
  }
  return c.json({ id, uploadToken: signUploadToken(id) }, 201);
});

export { bugReportsRouter };
