import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { PER_ADDRESS, PER_USER, STAFF_MULTIPLIER } from "./src/lib/limits.ts";

// Modes: production, staging (--mode staging); no mode = local work (npm run dev), everything on this computer.
// Secrets (BETTER_AUTH_SECRET, D1_REST_API_TOKEN, GITHUB_TOKEN, EXTRA_ORIGINS, SIGN_UP_EMAILS) are not in the repository: DEPLOY.md.

/** From `cf auth whoami` and the answer to `cf d1 create`. These are not secrets. */
const ACCOUNT_ID = "ed959b471f82bc5c8fbd5e75737f5ab9";
const DATABASE_ID = { staging: "b43bcf2d-bdda-4299-adb5-176036388f9a", production: "ea1ac217-0356-47da-9905-abb8dc9ee595" };

/** The database on this computer; `npm run migrate:local` has the same id. */
const LOCAL_DATABASE_ID = "00000000-0000-4000-8000-000000000000";

const SITE = "https://mobilens.tech";

export default defineConfig(({ mode }) => {
  const live = mode === "production" || mode === "staging" ? mode : null;
  if (live && (!ACCOUNT_ID || !DATABASE_ID[live])) {
    throw new Error(`Fill in ACCOUNT_ID and DATABASE_ID.${live} in cloudflare.config.ts (DEPLOY.md)`);
  }
  const suffix = live === "staging" ? "-staging" : "";
  const host = `api${suffix}.mobilens.tech`;
  const api = live ? `https://${host}` : "http://localhost:3000";
  const name = `mobilens-api${suffix}`;

  // Limiter ids must be different across the whole account, also between staging and production.
  const perMinute = (n: number, limit: number) =>
    bindings.rateLimit({ namespace: String((live === "staging" ? 2000 : 1000) + n), simple: { limit, period: 60 } });

  return {
    worker: {
      name,
      entrypoint,
      compatibilityDate: "2026-12-17",
      compatibilityFlags: ["nodejs_compat"],
      ...(live ? { domains: [host] } : {}),
      workersDev: false,
      // No `placement`: in a Worker that runs away from where the request arrives, the per-minute limits below never refuse.
      triggers: [triggers.scheduled({ schedule: "*/5 * * * *" }), triggers.scheduled({ schedule: "17 3 * * *" })],
      exports: {
        DatabaseBackup: exports.workflow({
          name: `${name}-backup`, jurisdiction: "eu", ...(live ? { schedules: "40 2 * * *" } : {}),
        }),
      },
      observability: {
        enabled: true,
        redactQueryString: true, // signed photo links and tokens from e-mails
        // our own log line (app.ts) also hides the password reset token in the path; the automatic entry would show it
        logs: { invocationLogs: false },
      },
      env: {
        DB: bindings.d1(live ? { id: DATABASE_ID[live], jurisdiction: "eu" } : { id: LOCAL_DATABASE_ID }),
        MEDIA: bindings.r2({ name: `mobilens-media${suffix}`, jurisdiction: "eu" }),
        BACKUPS: bindings.r2({ name: `mobilens-backups${suffix}`, jurisdiction: "eu" }),
        IMAGES: bindings.images(),
        // locally, e-mails go to the log
        ...(live ? { EMAIL: bindings.sendEmail({ allowedSenderAddresses: ["no-reply@mobilens.tech"] }) } : {}),

        LIMIT_API: perMinute(1, PER_ADDRESS.api),
        LIMIT_SIGNED_MEDIA: perMinute(2, PER_ADDRESS.signedMedia),
        LIMIT_CATALOGUE: perMinute(3, PER_ADDRESS.catalogue),
        LIMIT_CAMERA_FILTERS: perMinute(4, PER_ADDRESS.cameraFilters),
        LIMIT_COUNTERS: perMinute(5, PER_ADDRESS.counters),
        LIMIT_PUBLIC_MEDIA: perMinute(9, PER_ADDRESS.publicMedia),
        // an ordinary user spends STAFF_MULTIPLIER per request, a moderator 1 (lib/rateLimit.ts)
        LIMIT_COMMENTS: perMinute(6, PER_USER.comments * STAFF_MULTIPLIER),
        LIMIT_WRITES: perMinute(7, PER_USER.writes * STAFF_MULTIPLIER),
        LIMIT_FAVORITES: perMinute(8, PER_USER.favorites * STAFF_MULTIPLIER),

        BETTER_AUTH_SECRET: bindings.secret(),
        // GITHUB_TOKEN: turning bug reports into GitHub issues
        ...(live ? { D1_REST_API_TOKEN: bindings.secret(), GITHUB_TOKEN: bindings.secret() } : {}),
        ACCOUNT_ID: bindings.text(ACCOUNT_ID),
        DATABASE_ID: bindings.text(live ? DATABASE_ID[live] : ""),

        NODE_ENV: bindings.text(live ? "production" : "development"),
        // Public API address (links in e-mails and to private files)
        API_BASE_URL: bindings.text(api),
        // Published reviews have this address in their text: change it only together with the app teams.
        PUBLIC_MEDIA_URL: bindings.text(`${api}/media`),
        // Sites whose pages may call the API, comma-separated, without a trailing "/"
        ALLOWED_ORIGINS: bindings.text(live === "production" ? SITE : `${SITE},http://localhost:5173`),
        // More of them, for addresses that must not be in this public repository: the staging website (DEPLOY.md)
        ...(live === "staging" ? { EXTRA_ORIGINS: bindings.secret() } : {}),
        // Who may create an account on staging, which is public; a secret, because these are people's addresses (DEPLOY.md)
        ...(live === "staging" ? { SIGN_UP_EMAILS: bindings.secret() } : {}),
        // Where someone lands who opens an API address outside /api in a browser
        FRONTEND_URL: bindings.text(SITE),
        MAIL_FROM: bindings.text("Mobilens <no-reply@mobilens.tech>"),
        // E-mail confirmation at sign-up. Needs working e-mail: without the message nobody new can sign in.
        // Off locally, because e-mails only go to the log there.
        EMAIL_VERIFICATION: bindings.text(live ? "true" : "false"),
        // "false" turns off the limits per IP address
        ADDRESS_LIMITS: bindings.text("true"),
        // "true": photo_reviewed and review_comment notifications. Only once the apps support them.
        NEW_NOTIFICATION_TYPES: bindings.text("false"),
        // "true": a new phone picture needs a source, author and licence
        REQUIRE_IMAGE_SOURCE: bindings.text("true"),
        // "true": camera submissions are approved automatically when several people agree, except for lenses
        // that a moderator has dealt with (services/cameraAggregation.ts)
        AUTO_AGGREGATION: bindings.text("true"),
      },
    },
  };
});
