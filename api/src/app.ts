import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import {
  authRouter, brandsRouter, smartphonesRouter, camerasRouter,
  uploadRouter, reviewsRouter, favoritesRouter, adminRouter, accountRouter,
  notificationsRouter, statsRouter, mediaRouter, publicMediaRouter, reportsRouter, adminReportsRouter, adminBuildModelsRouter,
} from "./routes/index.js";
import { fail } from "./lib/errors.js";
import { MAX_BODY_BYTES } from "./lib/limits.js";
import { addressLimits } from "./lib/rateLimit.js";
import { BusyError } from "./db/atomically.js";
import { pingDatabase } from "./db/index.js";

export const app = new Hono();

// Log żądań: sama ścieżka, bez parametrów (mogą zawierać podpisane linki do zdjęć i tokeny z maili).
// Link do resetu hasła ma token w samej ścieżce, więc tam jest zasłaniany.
const logPath = (path: string) => path.replace(/(\/reset-password(?:\/|%2F)).+/i, "$1***");
app.use("*", async (c, next) => {
  const start = performance.now();
  await next();
  console.log(`${c.req.method} ${logPath(c.req.path)} ${c.res.status} ${Math.round(performance.now() - start)}ms`);
});


export const allowedOrigins = (process.env["ALLOWED_ORIGINS"] ?? "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

app.use("*", cors({
  origin: (origin) => (origin && allowedOrigins.includes(origin) ? origin : ""),
  allowHeaders: ["Authorization", "Content-Type", "Accept-Language"],
  allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
  exposeHeaders: ["Retry-After"],
  credentials: true,
}));


// Odpowiedzi API bez własnych ustawień cache (dane zależne od zalogowanego użytkownika) nie mogą
// trafić do wspólnego cache: tylko prywatny cache z potwierdzeniem przy każdym użyciu.
app.use("/api/*", async (c, next) => {
  await next();
  if (c.req.method === "GET" && !c.res.headers.has("Cache-Control")) {
    c.header("Cache-Control", "private, no-cache");
    c.header("Vary", "Authorization", { append: true });
  }
});


// Limity na adres przed czytaniem treści i sesji (lib/limits.ts).
app.use("/api/*", addressLimits);

// Treść żądania trafia w całości do pamięci, więc poza uploadem (strumieniowy, z własnym limitem) jest mała.
const bodyTooLarge = (c: Context) => fail(c, 413, "BODY_TOO_LARGE", "Request body is too large (max 1 MB)");
const countedBody = bodyLimit({ maxSize: MAX_BODY_BYTES, onError: bodyTooLarge });
app.use("*", async (c, next) => {
  if (c.req.path.startsWith("/api/upload/")) return next();
  const headers = c.req.raw.headers;
  // Znana długość: odmowa bez dotykania treści.
  if (headers.has("content-length") && !headers.has("transfer-encoding")) {
    return Number(headers.get("content-length")) <= MAX_BODY_BYTES ? next() : bodyTooLarge(c);
  }
  return countedBody(c, next);
});


app.get("/health", async (c) => {
  try {
    await pingDatabase();
    return c.json({ status: "ok", ts: new Date().toISOString() });
  } catch (err) {
    console.error("[health] database check failed:", err);
    return c.json({ status: "error", ts: new Date().toISOString() }, 503);
  }
});


app.route("/api/auth",        authRouter);
app.route("/api/brands",      brandsRouter);
app.route("/api/smartphones", smartphonesRouter);
app.route("/api/cameras",     camerasRouter);
app.route("/api/upload",      uploadRouter);
app.route("/api/reviews",     reviewsRouter);
app.route("/api/favorites",   favoritesRouter);
// osobne routery z własną kontrolą roli; muszą być przed ogólnym /api/admin
app.route("/api/admin/reports",      adminReportsRouter);
app.route("/api/admin/build-models", adminBuildModelsRouter);
app.route("/api/admin",       adminRouter);
app.route("/api/account",     accountRouter);
app.route("/api/notifications", notificationsRouter);
app.route("/api/stats",       statsRouter);
app.route("/api/media",       mediaRouter);
app.route("/api/reports",     reportsRouter);
app.route("/media",           publicMediaRouter);



// Adres strony (frontendu). Wejście przeglądarką na domenę API poza /api (np. po linku z maila
// z callbackURL "/" albo "/account") przekierowuje na tę samą ścieżkę na stronie zamiast 404.
const FRONTEND_URL = (() => {
  const raw = (process.env["FRONTEND_URL"] ?? "https://mobilens.tech").trim().replace(/\/+$/, "");
  return /^https?:\/\/[^/]+$/.test(raw) ? raw : null;
})();

app.notFound((c) => {
  const path = c.req.path;
  const isPage = (c.req.method === "GET" || c.req.method === "HEAD")
    && !path.startsWith("/api/") && path !== "/api" && path !== "/health" && !path.startsWith("/media/") && !path.startsWith("/.well-known/");
  if (FRONTEND_URL && isPage) {
    const query = new URL(c.req.url).search;
    // ścieżka zawsze zaczyna się od "/", a host jest stały - nie da się przekierować na inną domenę
    return c.redirect(`${FRONTEND_URL}${path}${query}`, 302);
  }
  return fail(c, 404, "NOT_FOUND", "Not found");
});

app.onError((err, c) => {
  // baza zmieniała się pod żądaniem kilka razy z rzędu (db/atomically.ts); nic nie zostało zapisane
  if (err instanceof BusyError) {
    c.header("Retry-After", "1");
    return fail(c, 503, "BUSY", "The server is busy. Please try again.");
  }
  console.error("[error]", err);
  return fail(c, 500, "INTERNAL_ERROR", "Internal server error");
});
