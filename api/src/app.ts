import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import {
  authRouter, brandsRouter, smartphonesRouter, camerasRouter,
  uploadRouter, reviewsRouter, favoritesRouter, adminRouter, accountRouter,
  notificationsRouter, statsRouter, mediaRouter, publicMediaRouter, reportsRouter, adminReportsRouter, bugReportsRouter, adminBugReportsRouter, adminBuildModelsRouter,
  adminOverviewRouter,
} from "./routes/index.js";
import { fail } from "./lib/errors.js";
import { MAX_BODY_BYTES } from "./lib/limits.js";
import { allowedOrigins } from "./lib/origins.js";
import { addressLimits, publicMediaLimit } from "./lib/rateLimit.js";
import { BusyError } from "./db/atomically.js";
import { pingDatabase } from "./db/index.js";

export const app = new Hono();

// Request log: only the path, without parameters (they may hold signed photo links and tokens from e-mails).
// The password reset link has its token in the path itself, so it is masked there.
const logPath = (path: string) => path.replace(/(\/reset-password(?:\/|%2F)).+/i, "$1***");
app.use("*", async (c, next) => {
  const start = performance.now();
  await next();
  console.log(`${c.req.method} ${logPath(c.req.path)} ${c.res.status} ${Math.round(performance.now() - start)}ms`);
});

app.use("*", cors({
  origin: (origin) => (origin && allowedOrigins.includes(origin) ? origin : ""),
  allowHeaders: ["Authorization", "Content-Type", "Accept-Language", "X-Upload-Token"],
  allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
  exposeHeaders: ["Retry-After"],
  credentials: true,
}));


// API answers without their own cache settings (data that depends on the signed-in user) must not
// end up in a shared cache: private cache only, revalidated on every use.
app.use("/api/*", async (c, next) => {
  await next();
  if (c.req.method === "GET" && !c.res.headers.has("Cache-Control")) {
    c.header("Cache-Control", "private, no-cache");
    c.header("Vary", "Authorization", { append: true });
  }
});


// Limits per address, before reading the body and the session (lib/limits.ts).
app.use("/api/*", addressLimits);
app.use("/media/*", publicMediaLimit);

// The request body goes into memory whole, so outside uploads (streamed, with their own limit) it has to be small.
const bodyTooLarge = (c: Context) => fail(c, 413, "BODY_TOO_LARGE", "Request body is too large (max 1 MB)");
const countedBody = bodyLimit({ maxSize: MAX_BODY_BYTES, onError: bodyTooLarge });
app.use("*", async (c, next) => {
  if (c.req.path.startsWith("/api/upload/")) return next();
  const headers = c.req.raw.headers;
  // Known length: refuse without touching the body.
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
// separate routers with their own role check; they must come before the general /api/admin
app.route("/api/admin/reports",      adminReportsRouter);
app.route("/api/admin/bug-reports",  adminBugReportsRouter);
app.route("/api/admin/build-models", adminBuildModelsRouter);
app.route("/api/admin",       adminOverviewRouter);
app.route("/api/admin",       adminRouter);
app.route("/api/account",     accountRouter);
app.route("/api/notifications", notificationsRouter);
app.route("/api/stats",       statsRouter);
app.route("/api/media",       mediaRouter);
app.route("/api/reports",     reportsRouter);
app.route("/api/bug-reports", bugReportsRouter);
app.route("/media",           publicMediaRouter);



// Address of the website (frontend). Opening the API domain outside /api in a browser (e.g. after an e-mail link
// with callbackURL "/" or "/account") redirects to the same path on the website instead of a 404.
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
    // the path always starts with "/" and the host is fixed, so this can't redirect to another domain
    return c.redirect(`${FRONTEND_URL}${path}${query}`, 302);
  }
  return fail(c, 404, "NOT_FOUND", "Not found");
});

app.onError((err, c) => {
  // the database changed under the request several times in a row (db/atomically.ts); nothing was saved
  if (err instanceof BusyError) {
    c.header("Retry-After", "1");
    return fail(c, 503, "BUSY", "The server is busy. Please try again.");
  }
  console.error("[error]", err);
  return fail(c, 500, "INTERNAL_ERROR", "Internal server error");
});
