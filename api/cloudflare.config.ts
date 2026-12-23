import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { PER_ADDRESS, PER_USER, STAFF_MULTIPLIER } from "./src/lib/limits.ts";

// Tryby: production, staging (--mode staging); bez trybu = praca lokalna (npm run dev), wszystko na tym komputerze.
// Sekrety (BETTER_AUTH_SECRET, D1_REST_API_TOKEN) nie są w repozytorium: DEPLOY.md.

/** Z `cf auth whoami` i z odpowiedzi na `cf d1 create`. To nie są sekrety. */
const ACCOUNT_ID = "ed959b471f82bc5c8fbd5e75737f5ab9";
const DATABASE_ID = { staging: "b43bcf2d-bdda-4299-adb5-176036388f9a", production: "ea1ac217-0356-47da-9905-abb8dc9ee595" };

/** Baza na tym komputerze; ten sam numer jest w `npm run migrate:local`. */
const LOCAL_DATABASE_ID = "00000000-0000-4000-8000-000000000000";

const SITE = "https://mobilens.tech";

export default defineConfig(({ mode }) => {
  const live = mode === "production" || mode === "staging" ? mode : null;
  if (live && (!ACCOUNT_ID || !DATABASE_ID[live])) {
    throw new Error(`Uzupełnij ACCOUNT_ID i DATABASE_ID.${live} w cloudflare.config.ts (DEPLOY.md)`);
  }
  const suffix = live === "staging" ? "-staging" : "";
  const host = `api${suffix}.mobilens.tech`;
  const api = live ? `https://${host}` : "http://localhost:3000";
  const name = `mobilens-api${suffix}`;

  // Numery liczników muszą być różne w całym koncie, także między staging a produkcją.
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
      // Jedno żądanie robi po kilka zapytań do bazy, a ta jest w UE: Worker ma działać obok niej.
      placement: { region: "aws:eu-central-1" },
      triggers: [triggers.scheduled({ schedule: "*/5 * * * *" }), triggers.scheduled({ schedule: "17 3 * * *" })],
      exports: {
        DatabaseBackup: exports.workflow({
          name: `${name}-backup`, jurisdiction: "eu", ...(live ? { schedules: "40 2 * * *" } : {}),
        }),
      },
      observability: {
        enabled: true,
        redactQueryString: true, // podpisane linki do zdjęć i tokeny z maili
        // własna linia logu (app.ts) zasłania też token resetu hasła w ścieżce; automatyczny wpis by go pokazał
        logs: { invocationLogs: false },
      },
      env: {
        DB: bindings.d1(live ? { id: DATABASE_ID[live], jurisdiction: "eu" } : { id: LOCAL_DATABASE_ID }),
        MEDIA: bindings.r2({ name: `mobilens-media${suffix}`, jurisdiction: "eu" }),
        BACKUPS: bindings.r2({ name: `mobilens-backups${suffix}`, jurisdiction: "eu" }),
        IMAGES: bindings.images(),
        // lokalnie maile trafiają do logu
        ...(live ? { EMAIL: bindings.sendEmail({ allowedSenderAddresses: ["no-reply@mobilens.tech"] }) } : {}),

        LIMIT_API: perMinute(1, PER_ADDRESS.api),
        LIMIT_SIGNED_MEDIA: perMinute(2, PER_ADDRESS.signedMedia),
        LIMIT_CATALOGUE: perMinute(3, PER_ADDRESS.catalogue),
        LIMIT_CAMERA_FILTERS: perMinute(4, PER_ADDRESS.cameraFilters),
        LIMIT_COUNTERS: perMinute(5, PER_ADDRESS.counters),
        // zwykły użytkownik zużywa STAFF_MULTIPLIER na żądanie, moderator 1 (lib/rateLimit.ts)
        LIMIT_COMMENTS: perMinute(6, PER_USER.comments * STAFF_MULTIPLIER),
        LIMIT_WRITES: perMinute(7, PER_USER.writes * STAFF_MULTIPLIER),
        LIMIT_FAVORITES: perMinute(8, PER_USER.favorites * STAFF_MULTIPLIER),

        BETTER_AUTH_SECRET: bindings.secret(),
        ...(live ? { D1_REST_API_TOKEN: bindings.secret() } : {}),
        ACCOUNT_ID: bindings.text(ACCOUNT_ID),
        DATABASE_ID: bindings.text(live ? DATABASE_ID[live] : ""),

        NODE_ENV: bindings.text(live ? "production" : "development"),
        // Publiczny adres API (linki w mailach i do prywatnych plików)
        API_BASE_URL: bindings.text(api),
        // Opublikowane recenzje mają ten adres w treści: zmiana tylko w porozumieniu z zespołami aplikacji.
        PUBLIC_MEDIA_URL: bindings.text(`${api}/media`),
        // Strony, z których przeglądarka może wołać API, po przecinku, bez "/" na końcu
        ALLOWED_ORIGINS: bindings.text(live === "production" ? SITE : `${SITE},http://localhost:5173`),
        // Tam trafia ktoś, kto otworzy w przeglądarce adres API spoza /api
        FRONTEND_URL: bindings.text(SITE),
        MAIL_FROM: bindings.text("Mobilens <no-reply@mobilens.tech>"),
        // Potwierdzanie adresu e-mail przy rejestracji. Wymaga działającej poczty: bez maila nikt nowy się nie zaloguje.
        // Lokalnie wyłączone, bo maile trafiają tylko do logu.
        EMAIL_VERIFICATION: bindings.text(live ? "true" : "false"),
        // "false" wyłącza limity na adres IP
        ADDRESS_LIMITS: bindings.text("true"),
        // "true": powiadomienia photo_reviewed i review_comment. Dopiero gdy aplikacje je obsługują.
        NEW_NOTIFICATION_TYPES: bindings.text("false"),
        // "true": zdjęcie telefonu wymaga źródła, autora i licencji. Dopiero gdy panel WWW je wysyła.
        REQUIRE_IMAGE_SOURCE: bindings.text("false"),
        // "true": zgłoszenia aparatów zatwierdza automatycznie zgodność kilku osób, a nie moderator
        AUTO_AGGREGATION: bindings.text("false"),
      },
    },
  };
});
