import { Hono } from "hono";
import { asc, desc, eq, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { smartphoneBuildModel, user } from "../db/schema.js";
import { requireRole } from "../middleware/requireAuth.js";
import { fail } from "../lib/errors.js";
import { limitUser } from "../lib/rateLimit.js";
import { catalogueChanged } from "../services/catalogueCache.js";
import { buildModelKey, phoneSummaries } from "../services/phones.js";
import type { HonoVariables } from "../types/honoTypes.js";

const adminBuildModelsRouter = new Hono<{ Variables: HonoVariables }>();

/**
 * Ostatnio dopisane kody modelu (najnowsze pierwsze): każdy zalogowany może dopisać kod do telefonu, a wtedy
 * wszyscy właściciele takiego urządzenia są z nim łączeni, więc moderator musi móc znaleźć i usunąć zły kod.
 * addedBy = null: nie wiadomo, kto dodał (kod sprzed zapisywania autora). ?page= & limit= (domyślnie 50, maks. 100).
 */
adminBuildModelsRouter.get("/", requireRole("moderator"), async (c) => {
  const page  = Math.max(1, parseInt(c.req.query("page") ?? "1", 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(c.req.query("limit") ?? "50", 10) || 50));

  const rows = await db.select({
    key:          smartphoneBuildModel.buildModelKey,
    buildModel:   smartphoneBuildModel.buildModel,
    createdAt:    smartphoneBuildModel.createdAt,
    smartphoneId: smartphoneBuildModel.smartphoneId,
    userId:       user.id,
    userName:     user.name,
  }).from(smartphoneBuildModel)
    .leftJoin(user, eq(smartphoneBuildModel.addedBy, user.id))
    .orderBy(desc(smartphoneBuildModel.createdAt), asc(smartphoneBuildModel.buildModelKey))
    .limit(limit).offset((page - 1) * limit);
  const total = (await db.select({ n: sql<number>`count(*)` }).from(smartphoneBuildModel))[0]?.n ?? 0;
  const phones = await phoneSummaries(rows.map((r) => r.smartphoneId));

  return c.json({
    data: rows.map(({ userId, userName, smartphoneId, ...r }) => ({
      ...r,
      phone: phones.get(smartphoneId) ?? null,
      addedBy: userId === null ? null : { id: userId, name: userName },
    })),
    page, limit, total,
  });
});

/** Usuwa kod z telefonu. Kod może zawierać "/" i "," (stąd wzorzec), w adresie zakodowany przez encodeURIComponent. */
adminBuildModelsRouter.delete("/:key{.+}", requireRole("moderator"), limitUser("writes"), async (c) => {
  const key = buildModelKey(c.req.param("key") as string);
  const removed = db.delete(smartphoneBuildModel).where(eq(smartphoneBuildModel.buildModelKey, key)).run().changes;
  if (removed === 0) return fail(c, 404, "BUILD_MODEL_NOT_FOUND", "Build model not found");
  catalogueChanged();
  return c.json({ ok: true });
});

export { adminBuildModelsRouter };
