import { app } from "./app.js";
import { runAggregationPipeline } from "./services/cameraAggregation.js";
import { runDailyMaintenance } from "./services/maintenance.js";
import { retryVariants } from "./services/mediaVariants.js";
import { flushViews } from "./services/phoneViews.js";

export { DatabaseBackup } from "./backup.js";

/** An error in one job does not stop the others. */
async function attempt(name: string, job: () => Promise<unknown>): Promise<void> {
  try { await job(); } catch (err) { console.error(`[cron] ${name} failed:`, err); }
}

// Same as in cloudflare.config.ts (worker.test.ts checks). Not exported: workerd accepts only classes and handlers here.
const DAILY_CRON = "17 3 * * *";

export default {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),

  async scheduled(event) {
    if (event.cron === DAILY_CRON) { await attempt("maintenance", () => runDailyMaintenance()); return; }
    // every 5 minutes
    await attempt("views", () => flushViews());
    await attempt("variants", () => retryVariants());
    // Approval by agreement of several people, next to the moderators' review from the thesis (BPMN 2.4).
    // It never decides about a lens a moderator has dealt with. AUTO_AGGREGATION=false turns it off.
    if (process.env["AUTO_AGGREGATION"] === "true") await attempt("aggregation", runAggregationPipeline);
  },
} satisfies ExportedHandler<Cloudflare.Env>;
