import { Hono } from "hono";
import { etag } from "hono/etag";
import { atomically } from "../db/atomically.js";
import { isUniqueError } from "../db/helpers.js";
import { db } from "../db/index.js";
import { brand } from "../db/schema.js";
import { eq, asc } from "drizzle-orm";
import { requireRole } from "../middleware/requireAuth.js";
import { publicUrl } from "../lib/storage.js";
import { fail } from "../lib/errors.js";
import { brandKey, cleanName, RAW_NAME_MAX, naturalKey } from "../lib/names.js";
import { limitUser } from "../lib/rateLimit.js";
import { addBrand, brandCounts, BRAND_NAME_MAX, deleteEmptyBrand, type BrandCounts } from "../services/brands.js";
import { deleteFiles } from "../services/cameraDeletion.js";
import { abandonedPicture } from "../services/pictures.js";
import type { HonoVariables } from "../types/honoTypes.js";

const brandsRouter = new Hono<{ Variables: HonoVariables }>();

// Brands change rarely: a client may keep them for 5 minutes and then refresh in the background (ETag -> 304).
const BRANDS_CACHE = "public, max-age=300, stale-while-revalidate=3600";

// Fields listed by name: the table also has columns that must not be shown publicly (added_by).
const PUBLIC_FIELDS = { id: brand.id, name: brand.name, logoUrl: brand.logoUrl };
const present = (r: { id: string; name: string; logoUrl: string | null }, counts: BrandCounts) =>
  ({ id: r.id, name: r.name, logoUrl: publicUrl(r.logoUrl), ...counts });

// Alphabetical order ignoring letter case ("realme" next to "Redmi", not at the end).
brandsRouter.get("/", etag({ weak: true }), async (c) => {
  const rows = await db.select(PUBLIC_FIELDS).from(brand).orderBy(asc(brand.sortKey), asc(brand.id));
  const countsOf = await brandCounts();
  c.header("Cache-Control", BRANDS_CACHE);
  return c.json(rows.map((r) => present(r, countsOf(r.id))));
});

brandsRouter.get("/:id", etag({ weak: true }), async (c) => {
  const id = c.req.param("id") as string;
  const row = (await db.select(PUBLIC_FIELDS).from(brand).where(eq(brand.id, id)))[0];
  if (!row) return fail(c, 404, "NOT_FOUND", "Not found");
  const countsOf = await brandCounts();
  c.header("Cache-Control", BRANDS_CACHE);
  return c.json(present(row, countsOf(id)));
});

type BrandInput = { name?: string; logoUrl?: string | null };

const tooLongName = (c: Parameters<typeof fail>[0]) =>
  fail(c, 400, "INVALID_FIELD", `name can be at most ${BRAND_NAME_MAX} characters`, { field: "name" });

/** Body of POST and PATCH; a field left out or empty (name) = undefined. Response = validation error. */
async function readBrand(c: Parameters<typeof fail>[0]): Promise<BrandInput | Response> {
  const body = await c.req.json<{ name?: unknown; logoUrl?: unknown }>().catch(() => null);
  if (!body || typeof body !== "object") return fail(c, 400, "INVALID_BODY", "Request body must be valid JSON");
  const { name, logoUrl } = body;
  const input: BrandInput = {};
  if (name !== undefined && name !== null && name !== "") {
    if (typeof name !== "string") return fail(c, 400, "INVALID_FIELD", "name must be a string", { field: "name" });
    if (name.length > RAW_NAME_MAX) return tooLongName(c);
    input.name = cleanName(name);
    if (!input.name) return fail(c, 400, "NAME_REQUIRED", "name is required");
    if (input.name.length > BRAND_NAME_MAX) return tooLongName(c);
  }
  if (logoUrl !== undefined) {
    if (logoUrl !== null && (typeof logoUrl !== "string" || logoUrl.length > 512)) {
      return fail(c, 400, "INVALID_FIELD", "logoUrl must be a string of at most 512 characters", { field: "logoUrl" });
    }
    input.logoUrl = logoUrl || null;
  }
  return input;
}

const brandExists = (c: Parameters<typeof fail>[0]) =>
  fail(c, 409, "BRAND_EXISTS", "A brand with this name already exists", { field: "name" });

brandsRouter.post("/", requireRole("moderator"), limitUser("writes"), async (c) => {
  const input = await readBrand(c);
  if (input instanceof Response) return input;
  if (!input.name) return fail(c, 400, "NAME_REQUIRED", "name is required");
  const added = await addBrand(input.name, input.logoUrl ?? null, c.get("user").id);
  if (!added) return brandExists(c);
  return c.json(present(added, { phoneCount: 0, verifiedPhoneCount: 0 }), 201);
});

brandsRouter.patch("/:id", requireRole("moderator"), limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  const input = await readBrand(c);
  if (input instanceof Response) return input;

  const updates: Partial<typeof brand.$inferInsert> = {};
  if (input.name) { updates.name = input.name; updates.nameKey = brandKey(input.name); updates.sortKey = naturalKey(input.name); }
  if (input.logoUrl !== undefined) updates.logoUrl = input.logoUrl;

  if (Object.keys(updates).length === 0) {
    return fail(c, 400, "NOTHING_TO_UPDATE", "Nothing to update - provide name and/or logoUrl");
  }

  try {
    // result: a refusal, or the file of the previous logo
    const oldFiles = await atomically(["catalogue"], async (w): Promise<Response | string[]> => {
      const existing = (await db.select({ logoUrl: brand.logoUrl }).from(brand).where(eq(brand.id, id)))[0];
      if (!existing) return fail(c, 404, "NOT_FOUND", "Not found");
      w.add(db.update(brand).set(updates).where(eq(brand.id, id)));
      return updates.logoUrl === undefined ? [] : abandonedPicture(existing.logoUrl, id, updates.logoUrl);
    });
    if (oldFiles instanceof Response) return oldFiles;
    await deleteFiles(oldFiles); // a cleanup error doesn't undo the change
  } catch (err) {
    if (isUniqueError(err)) return brandExists(c);
    throw err;
  }
  return c.json({ ok: true });
});

brandsRouter.delete("/:id", requireRole("admin"), limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  if (!(await deleteEmptyBrand(id)) && (await db.select({ id: brand.id }).from(brand).where(eq(brand.id, id)))[0]) {
    return fail(c, 409, "BRAND_IN_USE", "This brand still has phones. Move or delete them first.");
  }
  return c.json({ ok: true });
});

export { brandsRouter };
