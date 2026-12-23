import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { bearer, jwt } from "better-auth/plugins";
import { createAuthMiddleware, APIError, isAPIError } from "better-auth/api";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import * as schema from "../db/schema.js";
import { sendMail, buildMail } from "./mailer.js";
import { banDetails, getActiveBan } from "./bans.js";
import { MAILS_PER_ADDRESS, SIGN_IN_FAILURES } from "./limits.js";
import { allowedOrigins } from "./origins.js";
import { inBackground } from "./background.js";
import { clearCounter, release, take } from "./counter.js";
import { logLimitOnce } from "./rateLimit.js";

const isProd = process.env["NODE_ENV"] === "production";
const secretFromEnv = process.env["BETTER_AUTH_SECRET"];

if (isProd && !secretFromEnv) {
  throw new Error(
    "BETTER_AUTH_SECRET is not set in production. Add it as a Worker secret."
  );
}

// E-mail confirmation at sign-up is controlled by EMAIL_VERIFICATION from cloudflare.config.ts
// ("true" = required, anything else or missing = not required). Turn it on only once a test e-mail arrives.
const mailEnabled = process.env["EMAIL_VERIFICATION"] === "true";

const PASSWORD_STRENGTH_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]).{8,}$/;

/**
 * Counter key for an e-mail address. Lower case as in better-auth (otherwise "Jan@x" and "jan@x" would have separate counters).
 * A hash, because the key goes to the log and should have a fixed length; to find a person in the log, hash their address.
 */
const emailKey = (email: string) =>
  `e-mail:${createHash("sha256").update(email.toLowerCase()).digest("hex").slice(0, 32)}`;

// ── Wrong passwords for one e-mail address ───────────────────────────────────────────────
// An attempt is counted up front, before the password is checked, so the limit also holds for parallel requests. A wrong
// password leaves it in the counter, a correct one clears the counter, and any other outcome (unconfirmed e-mail, ban,
// server error) takes it back.

const signInKey = (email: string) => `sign-in ${emailKey(email)}`;
const openAttempts = new WeakMap<Request, string>(); // request -> the counter in which it holds a place

async function startSignInAttempt(request: Request, email: string): Promise<void> {
  const key = signInKey(email);
  const wait = await take(key, SIGN_IN_FAILURES);
  if (wait !== null) {
    logLimitOnce(key, wait);
    throw new APIError("TOO_MANY_REQUESTS", {
      message: "Too many requests. Please try again later.",
      code: "RATE_LIMITED",
    }, { "Retry-After": String(wait) });
  }
  openAttempts.set(request, key);
}

/** Takes back an attempt that ended neither with a wrong password nor with a sign-in. Call after every better-auth request. */
export async function releaseSignInAttempt(request: Request): Promise<void> {
  const key = openAttempts.get(request);
  if (key && openAttempts.delete(request)) await release(key);
}

// ── E-mails ──────────────────────────────────────────────────────────────────────────────

/**
 * Sends an e-mail unless the address already got too many of them in the last hour. Over the limit it silently sends nothing:
 * a different answer would reveal that the account exists. In the background, so that response time doesn't reveal it either.
 */
function sendLimited(kind: "password reset" | "confirmation", to: string, mail: Parameters<typeof buildMail>[0]): void {
  const key = `${kind} ${emailKey(to)}`;
  inBackground(`mailer: ${kind}`, (async () => {
    const wait = await take(key, MAILS_PER_ADDRESS);
    if (wait !== null) return logLimitOnce(key, wait);
    try {
      await sendMail({ to, ...buildMail(mail) });
    } catch (err) {
      await release(key); // it wasn't sent, so it doesn't count
      throw err;
    }
  })());
}

/**
 * SIGN_UP_EMAILS (a secret, only on staging) lists the addresses that may create an account, comma-separated.
 * Not set: everyone may. Set but empty: nobody.
 */
function maySignUp(email: string): boolean {
  const list = process.env["SIGN_UP_EMAILS"];
  return list === undefined || list.split(",").some((e) => e.trim() !== "" && e.trim().toLowerCase() === email.toLowerCase());
}

/** Longest values of account fields; the name is shown next to every review and comment. */
const PROFILE_LIMITS: Record<string, [field: string, max: number][]> = {
  "/sign-up/email": [["name", 200], ["username", 200], ["image", 512], ["email", 320]],
  "/update-user":   [["name", 200], ["username", 200], ["image", 512]],
  "/change-email":  [["newEmail", 320]],
};

export const auth = betterAuth({
  disabledPaths: ["/verify-password"], // no client uses this
  database: drizzleAdapter(db, {
    provider: "sqlite",
    schema: {
      user:         schema.user,
      session:      schema.session,
      account:      schema.account,
      verification: schema.verification,
      jwks:         schema.jwks,
    },
  }),

  emailAndPassword: {
    enabled: true,
    requireEmailVerification: mailEnabled,
    minPasswordLength: 8,
    maxPasswordLength: 128,
    resetPasswordTokenExpiresIn: 60 * 60, // 1 hour
    sendResetPassword: async ({ user, url }) => {
      sendLimited("password reset", user.email, {
        name: user.name,
        subject: { pl: "Reset hasła w Mobilens", en: "Mobilens password reset" },
        intro: {
          pl: "Aby ustawić nowe hasło, użyj linku poniżej (ważny 1 godzinę).",
          en: "To set a new password, use the link below (valid for 1 hour).",
        },
        cta:    { pl: "Ustaw nowe hasło", en: "Set a new password" },
        footer: {
          pl: "Jeśli to nie Ty, zignoruj tę wiadomość.",
          en: "If this wasn't you, ignore this message.",
        },
        url,
      });
    },
    onPasswordReset: async ({ user }) => clearCounter(signInKey(user.email)),
  },

  emailVerification: {
    sendOnSignUp: mailEnabled,
    autoSignInAfterVerification: true,
    expiresIn: 60 * 60 * 24, // 24 hours
    sendVerificationEmail: async ({ user, url }) => {
      sendLimited("confirmation", user.email, {
        name: user.name,
        subject: { pl: "Potwierdź adres e-mail w Mobilens", en: "Confirm your Mobilens e-mail" },
        intro: {
          pl: "Potwierdź swój adres e-mail, klikając link poniżej (ważny 24 godziny).",
          en: "Confirm your e-mail address using the link below (valid for 24 hours).",
        },
        cta:    { pl: "Potwierdź adres e-mail", en: "Confirm e-mail address" },
        footer: {
          pl: "Jeśli to nie Ty zakładałeś konto, zignoruj tę wiadomość.",
          en: "If you didn't create an account, ignore this message.",
        },
        url,
      });
    },
  },

  secret: secretFromEnv ?? "dev-only-insecure-secret",
  baseURL: process.env["API_BASE_URL"] ?? "http://localhost:3000",
  trustedOrigins: allowedOrigins,

  advanced: {
    ipAddress: {
      ipAddressHeaders: ["cf-connecting-ip"], // set by Cloudflare; the same header as in lib/clientIp.ts
      ipv6Subnet: 64,
    },
  },
  // better-auth's limits are per address too, so the same switch turns them off together with ours (lib/rateLimit.ts).
  // The lock after wrong passwords is counted per account and always works.
  // The counter is in D1, because there are many Worker instances.
  rateLimit: {
    enabled: isProd && process.env["ADDRESS_LIMITS"] !== "false",
    customStorage: {
      consume: async (key, rule) => {
        const retryAfter = await take(`auth ${key}`, { max: rule.max, windowMs: rule.window * 1000 });
        return { allowed: retryAfter === null, retryAfter };
      },
    },
  },

  plugins: [
    bearer(),
    jwt({
      jwks: {
        keyPairConfig: { alg: "EdDSA" },
      },
    }),
  ],

  user: {
    changeEmail: {
      enabled: true,
      sendChangeEmailConfirmation: async ({ user, newEmail, url }) => {
        sendLimited("confirmation", user.email, {
          name: user.name,
          subject: { pl: "Potwierdź zmianę adresu e-mail", en: "Confirm your e-mail change" },
          intro: {
            pl: `Ktoś poprosił o zmianę adresu e-mail na ${newEmail}.`,
            en: `Someone asked to change your e-mail address to ${newEmail}.`,
          },
          cta:    { pl: "Potwierdź zmianę", en: "Confirm the change" },
          footer: {
            pl: "Jeśli to nie Ty, zignoruj tę wiadomość.",
            en: "If this wasn't you, ignore this message.",
          },
          url,
        });
      },
    },
    additionalFields: {
      username: { type: "string", required: false, unique: true },
      // input: false => the client can't set the role when signing up or updating the profile
      role:     { type: "string", required: false, defaultValue: "user", input: false },
    },
  },

  databaseHooks: {
    user: {
      update: {
        before: async (data, ctx) => {
          const username = (data as { username?: unknown }).username;
          if (typeof username !== "string" || ctx?.path !== "/update-user") return;
          const owner = (await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.username, username)))[0];
          if (owner && owner.id !== ctx.context.session?.user.id) {
            throw new APIError("CONFLICT", { message: "This username is already taken", code: "USERNAME_TAKEN" });
          }
        },
      },
    },
    session: {
      create: {
        // A banned user gets no new session (existing ones are deleted with the ban). A session is created only after the
        // password is checked, so only the account's owner learns about the ban, not everyone who knows their e-mail.
        before: async (session, ctx) => {
          const ban = await getActiveBan(session.userId);
          if (!ban) return;
          // A link from an e-mail opens in a browser: go back to the website, as with other link errors, instead of showing JSON.
          const page = ctx?.path === "/verify-email" ? ctx.query?.["callbackURL"] as string | undefined : undefined;
          if (page) throw ctx!.redirect(`${page}${page.includes("?") ? "&" : "?"}error=USER_BANNED`);
          throw new APIError("FORBIDDEN", {
            message: "Your account has been banned",
            code: "USER_BANNED",
            ...banDetails(ban),
          });
        },
      },
    },
  },

  // Messages in English; routes/auth.ts translates them to Polish by `code`.
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path === "/sign-in/email") {
        const email: unknown = ctx.body?.email;
        if (ctx.request && typeof email === "string") await startSignInAttempt(ctx.request, email);
        return;
      }

      for (const [field, max] of PROFILE_LIMITS[ctx.path] ?? []) {
        const value: unknown = ctx.body?.[field];
        if (value === undefined || (value === null && field !== "name" && field !== "email")) continue;
        if (typeof value !== "string" || value.length > max) {
          throw new APIError("BAD_REQUEST", { message: `${field} must be a string of at most ${max} characters`, code: "INVALID_FIELD", field });
        }
      }

      const isSignUp = ctx.path === "/sign-up/email";
      const isReset  = ctx.path === "/reset-password";
      const isChange = ctx.path === "/change-password";
      if (!isSignUp && !isReset && !isChange) return;

      if (isSignUp && !maySignUp(String(ctx.body?.email))) {
        throw new APIError("FORBIDDEN", { message: "Sign-up is limited to approved e-mail addresses", code: "SIGN_UP_NOT_ALLOWED" });
      }

      const password = (isSignUp ? ctx.body?.password : ctx.body?.newPassword) as unknown;

      if (!password || typeof password !== "string") {
        throw new APIError("BAD_REQUEST", {
          message: "Password is required.",
          code: "PASSWORD_REQUIRED",
        });
      }

      if (!PASSWORD_STRENGTH_REGEX.test(password)) {
        throw new APIError("BAD_REQUEST", {
          message:
            "Password must be at least 8 characters long and contain a lowercase letter, " +
            "an uppercase letter, a digit and a special character.",
          code: "PASSWORD_TOO_WEAK",
        });
      }
    }),

    after: createAuthMiddleware(async (ctx) => {
      if (ctx.path !== "/sign-in/email" || !ctx.request) return;
      const key = openAttempts.get(ctx.request);
      if (!key) return;
      const result = ctx.context.returned;
      if (!isAPIError(result)) await clearCounter(key);
      else if (result.body?.code !== "INVALID_EMAIL_OR_PASSWORD") return; // releaseSignInAttempt will take it back
      openAttempts.delete(ctx.request);
    }),
  },
});

export type Auth = typeof auth;
