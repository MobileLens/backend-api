import { app } from "./app.js";
import { runAggregationPipeline } from "./services/cameraAggregation.js";
import { runDailyMaintenance } from "./services/maintenance.js";
import { retryVariants } from "./services/mediaVariants.js";
import { flushViews } from "./services/phoneViews.js";

export { DatabaseBackup } from "./backup.js";

/** Błąd jednego zadania nie zatrzymuje pozostałych. */
async function attempt(name: string, job: () => Promise<unknown>): Promise<void> {
  try { await job(); } catch (err) { console.error(`[cron] ${name} failed:`, err); }
}

// Jak w cloudflare.config.ts (pilnuje worker.test.ts). Bez export: workerd przyjmuje tu tylko klasy i handlery.
const DAILY_CRON = "17 3 * * *";

export default {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),

  async scheduled(event) {
    if (event.cron === DAILY_CRON) { await attempt("maintenance", () => runDailyMaintenance()); return; }
    // co 5 minut
    await attempt("views", flushViews);
    await attempt("variants", () => retryVariants());
    // Automatyczna agregacja zgłoszeń (konsensus) jest domyślnie WYŁĄCZONA: zgodnie z procesem z pracy
    // (BPMN 2.4) każde zgłoszenie rozpatruje moderator. Włącz ją świadomie przez AUTO_AGGREGATION=true.
    if (process.env["AUTO_AGGREGATION"] === "true") await attempt("aggregation", runAggregationPipeline);
  },
} satisfies ExportedHandler<Cloudflare.Env>;
