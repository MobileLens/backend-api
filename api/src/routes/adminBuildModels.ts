import { Hono } from "hono";
import { asc, desc, eq, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { smartphoneBuildModel, user } from "../db/schema.js";
import { requireRole } from "../middleware/requireAuth.js";
import { fail } from "../lib/errors.js";
import { limitUser } from "../lib/rateLimit.js";
import { clampPage } from "../lib/requests.js";
import { buildModelKey, phoneSummaries } from "../services/phones.js";
import type { HonoVariables } from "../types/honoTypes.js";

const adminBuildModelsRouter = new Hono<{ Variables: HonoVariables }>();

/**
 * Recently added model codes (newest first): any signed-in user can add a code to a phone, and then
 * all owners of such a device are matched to it, so a moderator must be able to find and remove a wrong code.
 * addedBy = null: unknown who added it (a code from before the author was saved). ?page= & limit= (default 50, max 100).
 */
adminBuildModelsRouter.get("/", requireRole("moderator"), async (c) => {
  const { page, limit, offset } = clampPage(c, 50, 100);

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
    .limit(limit).offset(offset);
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

/** Removes a code from a phone. The code may contain "/" and "," (hence the pattern), encoded in the URL with encodeURIComponent. */
adminBuildModelsRouter.delete("/:key{.+}", requireRole("moderator"), limitUser("writes"), async (c) => {
  const key = buildModelKey(c.req.param("key") as string);
  const removed = await db.delete(smartphoneBuildModel).where(eq(smartphoneBuildModel.buildModelKey, key))
    .returning({ key: smartphoneBuildModel.buildModelKey });
  if (removed.length === 0) return fail(c, 404, "BUILD_MODEL_NOT_FOUND", "Build model not found");
  return c.json({ ok: true });
});

export { adminBuildModelsRouter };
