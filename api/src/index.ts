import { serve } from "@hono/node-server";
import type { Server } from "node:http";
import { app, allowedOrigins } from "./app.js";
import { closeDatabase } from "./db/index.js";
import { startAggregationScheduler } from "./services/cameraAggregation.js";
import { runDailyMaintenance } from "./services/maintenance.js";
import { startVariantBackfill } from "./services/mediaVariants.js";
import { flushViews } from "./services/phoneViews.js";
import { prepareData } from "./startup.js";

// Automatyczna agregacja zgłoszeń (konsensus) jest domyślnie WYŁĄCZONA: zgodnie z procesem z pracy
// (BPMN 2.4) każde zgłoszenie rozpatruje moderator. Włącz ją świadomie przez AUTO_AGGREGATION=true.
if (process.env["AUTO_AGGREGATION"] === "true") {
  startAggregationScheduler();
  console.log("[server] AUTO_AGGREGATION is on - consensus aggregation is running");
}

const PORT = parseInt(process.env["PORT"] ?? "3000", 10);

await prepareData();

// Miniatury dla zdjęć wgranych przed tą wersją (w tle, po jednym pliku).
startVariantBackfill(Number(process.env["VARIANT_BACKFILL_DELAY_MS"] ?? 15_000));

function saveViews(): void {
  try { flushViews(); } catch (err) { console.error("[views] could not save:", err); }
}
setInterval(saveViews, 5 * 60 * 1000).unref();

// Sprzątanie minutę po starcie i potem raz na dobę (częste wdrożenia nie mogą go w nieskończoność odkładać).
setTimeout(() => void runDailyMaintenance(), 60_000).unref();
setInterval(() => void runDailyMaintenance(), 24 * 3600 * 1000).unref();

const server = serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`[server] Mobilens API running on http://localhost:${info.port}`);
  console.log(`[server] NODE_ENV=${process.env["NODE_ENV"] ?? "development"}`);
  if (allowedOrigins.length === 0) {
    console.warn("[server] ALLOWED_ORIGINS is empty - no browser origin will be allowed cross-site");
  } else {
    console.log(`[server] ALLOWED_ORIGINS=${allowedOrigins.join(", ")}`);
  }
}) as Server;

// Zatrzymanie (docker stop, wdrożenie): nie przyjmujemy nowych połączeń, kończymy trwające żądania i zapisujemy
// wyświetlenia. Musi się zmieścić w stop_grace_period z docker-compose.yml.
const STOP_TIMEOUT_MS = 25_000;
let stopping = false;

function stop(signal: string): void {
  if (stopping) return;
  stopping = true;
  console.log(`[server] ${signal} - finishing current requests`);
  const finish = (clean: boolean) => {
    saveViews();
    closeDatabase();
    console.log(clean ? "[server] stopped" : "[server] stopped, some requests were cut off");
    process.exit(0);
  };
  server.close(() => finish(true));
  server.closeIdleConnections();
  // połączenia keep-alive, które skończyły żądanie już po wywołaniu close()
  setInterval(() => server.closeIdleConnections(), 500).unref();
  setTimeout(() => finish(false), STOP_TIMEOUT_MS).unref();
}
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
