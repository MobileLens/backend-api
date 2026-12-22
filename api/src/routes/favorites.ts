import { Hono } from "hono";
import { inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import { favorite, smartphone, brand } from "../db/schema.js";
import { eq, and, desc, sql } from "drizzle-orm";
import { requireAuth } from "../middleware/requireAuth.js";
import { publicUrl, variantUrl } from "../lib/storage.js";
import { fail } from "../lib/errors.js";
import { limitUser } from "../lib/rateLimit.js";
import { currentPhoneId, currentPhoneIds } from "../services/phoneRedirects.js";
import type { HonoVariables } from "../types/honoTypes.js";

const favoritesRouter = new Hono<{ Variables: HonoVariables }>();

const BULK_MAX = 200;

// Telefon mógł zostać scalony z innym, a aplikacja (np. ulubione gościa) pamięta jeszcze stare id. Dlatego
// dodawanie i usuwanie działa na aktualnym id (currentPhoneId).

// Dane prywatne: klient może je trzymać, ale musi je potwierdzić przy każdym użyciu.
favoritesRouter.use("*", async (c, next) => {
  await next();
  c.header("Cache-Control", "private, no-cache");
  c.header("Vary", "Authorization", { append: true });
});

// Najnowsze na górze; rowid rozstrzyga remisy (added_at ma dokładność do sekundy).
favoritesRouter.get("/", requireAuth, async (c) => {
  const user = c.get("user");

  const rows = await db
    .select({
      smartphoneId: favorite.smartphoneId,
      addedAt:      favorite.addedAt,
      modelName:    smartphone.modelName,
      imageUrl:     smartphone.imageUrl,
      brandId:      smartphone.brandId,
      brandName:    brand.name,
      releaseDate:  smartphone.releaseDate,
      verifiedBy:   smartphone.verifiedBy,
    })
    .from(favorite)
    .leftJoin(smartphone, eq(favorite.smartphoneId, smartphone.id))
    .leftJoin(brand, eq(smartphone.brandId, brand.id))
    .where(eq(favorite.userId, user.id))
    .orderBy(desc(favorite.addedAt), desc(sql`${favorite}.rowid`));

  return c.json(rows.map(({ verifiedBy, ...r }) => ({
    ...r,
    verified: verifiedBy !== null,
    imageUrl: publicUrl(r.imageUrl),
    imageThumbUrl: variantUrl(r.imageUrl, "w512", true), imageMediumUrl: variantUrl(r.imageUrl, "w1024", true),
  })));
});

function parseIds(body: unknown): string[] | null {
  const ids = (body as { smartphoneIds?: unknown } | null)?.smartphoneIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > BULK_MAX) return null;
  if (!ids.every((x) => typeof x === "string" && x.length > 0 && x.length <= 64)) return null;
  return [...new Set(ids as string[])];
}

/**
 * Dodanie wielu ulubionych naraz (np. przeniesienie ulubionych gościa na konto po zalogowaniu).
 * Nieistniejące telefony nie przerywają operacji - są zwracane w `missing` (id takie, jak przysłane).
 */
favoritesRouter.post("/bulk", requireAuth, limitUser("favorites"), async (c) => {
  const user = c.get("user");
  const ids = parseIds(await c.req.json().catch(() => null));
  if (!ids) return fail(c, 400, "INVALID_FIELD", `smartphoneIds must be a list of 1-${BULK_MAX} ids`, { field: "smartphoneIds" });

  const current = await currentPhoneIds(ids); // ta sama kolejność co ids
  const existing = new Set((await db.select({ id: smartphone.id }).from(smartphone).where(inList(smartphone.id, current))).map((r) => r.id));
  const missing = ids.filter((_, i) => !existing.has(current[i]!));
  // Telefon usunięty przed chwilą nie zatrzymuje reszty: SELECT bierze tylko te, które nadal są. Kolejność z żądania (rowid).
  const added = existing.size === 0 ? [] : await db.insert(favorite).select(sql`
    SELECT ${user.id}, p.id, unixepoch() FROM json_each(${JSON.stringify([...new Set(current)])}) j
    JOIN ${smartphone} p ON p.id = j.value WHERE true ORDER BY j.key`).onConflictDoNothing().returning({ id: favorite.smartphoneId });
  const result = { added: added.length, alreadyFavorite: ids.length - missing.length - added.length, missing };
  return c.json(result);
});

/** Usunięcie wielu ulubionych naraz. */
favoritesRouter.post("/bulk-delete", requireAuth, limitUser("favorites"), async (c) => {
  const user = c.get("user");
  const ids = parseIds(await c.req.json().catch(() => null));
  if (!ids) return fail(c, 400, "INVALID_FIELD", `smartphoneIds must be a list of 1-${BULK_MAX} ids`, { field: "smartphoneIds" });
  const removed = (await db.delete(favorite)
    .where(and(eq(favorite.userId, user.id), inList(favorite.smartphoneId, await currentPhoneIds(ids))))
    .returning({ id: favorite.smartphoneId })).length;
  return c.json({ removed });
});

favoritesRouter.post("/:smartphoneId", requireAuth, limitUser("favorites"), async (c) => {
  const user = c.get("user");
  const smartphoneId = await currentPhoneId(c.req.param("smartphoneId") as string);

  const phone = await db.select({ id: smartphone.id }).from(smartphone).where(eq(smartphone.id, smartphoneId));
  if (!phone[0]) return fail(c, 404, "SMARTPHONE_NOT_FOUND", "Smartphone not found");

  await db.insert(favorite)
    .values({ userId: user.id, smartphoneId, addedAt: new Date() })
    .onConflictDoNothing();

  return c.json({ ok: true }, 201);
});

favoritesRouter.delete("/:smartphoneId", requireAuth, limitUser("favorites"), async (c) => {
  const user = c.get("user");

  await db.delete(favorite).where(
    and(
      eq(favorite.userId, user.id),
      eq(favorite.smartphoneId, await currentPhoneId(c.req.param("smartphoneId") as string))
    )
  );

  return c.json({ ok: true });
});

export { favoritesRouter };
