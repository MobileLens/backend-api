import { Hono } from "hono";
import { etag } from "hono/etag";
import { db } from "../db/index.js";
import { brand } from "../db/schema.js";
import { eq, asc, sql } from "drizzle-orm";
import { requireRole } from "../middleware/requireAuth.js";
import { publicUrl } from "../lib/storage.js";
import { fail } from "../lib/errors.js";
import { brandKey, cleanName, RAW_NAME_MAX } from "../lib/names.js";
import { limitUser } from "../lib/rateLimit.js";
import { catalogueChanged } from "../services/catalogueCache.js";
import { addBrand, brandCounts, BRAND_NAME_MAX, deleteEmptyBrand, type BrandCounts } from "../services/brands.js";
import type { HonoVariables } from "../types/honoTypes.js";

const brandsRouter = new Hono<{ Variables: HonoVariables }>();

// Marki zmieniają się rzadko: klient może je trzymać 5 minut, a potem odświeżyć w tle (ETag -> 304).
const BRANDS_CACHE = "public, max-age=300, stale-while-revalidate=3600";

// Pola wymienione z nazwy: tabela ma też kolumny, których nie wolno pokazywać publicznie (added_by).
const PUBLIC_FIELDS = { id: brand.id, name: brand.name, logoUrl: brand.logoUrl };
const present = (r: { id: string; name: string; logoUrl: string | null }, counts: BrandCounts) =>
  ({ id: r.id, name: r.name, logoUrl: publicUrl(r.logoUrl), ...counts });

// Kolejność alfabetyczna bez rozróżniania wielkości liter ("realme" obok "Redmi", nie na końcu).
brandsRouter.get("/", etag({ weak: true }), async (c) => {
  const rows = await db.select(PUBLIC_FIELDS).from(brand).orderBy(sql`natural_key(${brand.name})`, asc(brand.id));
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

/** Treść POST i PATCH; pole pominięte albo puste (name) = undefined. Response = błąd walidacji. */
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

/** Naruszenie indeksu unikalnego SQLite (drizzle może opakować błąd bazy we własny). */
function isUniqueError(err: unknown): boolean {
  const code = (e: unknown) => (e as { code?: string } | null | undefined)?.code;
  return [code(err), code((err as Error | null)?.cause)].includes("SQLITE_CONSTRAINT_UNIQUE");
}

brandsRouter.post("/", requireRole("moderator"), limitUser("writes"), async (c) => {
  const input = await readBrand(c);
  if (input instanceof Response) return input;
  if (!input.name) return fail(c, 400, "NAME_REQUIRED", "name is required");
  const added = addBrand(db, input.name, input.logoUrl ?? null, c.get("user").id);
  if (!added) return brandExists(c);
  catalogueChanged();
  return c.json(present(added, { phoneCount: 0, verifiedPhoneCount: 0 }), 201);
});

brandsRouter.patch("/:id", requireRole("moderator"), limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  const input = await readBrand(c);
  if (input instanceof Response) return input;

  const updates: Partial<typeof brand.$inferInsert> = {};
  if (input.name) { updates.name = input.name; updates.nameKey = brandKey(input.name); }
  if (input.logoUrl !== undefined) updates.logoUrl = input.logoUrl;

  if (Object.keys(updates).length === 0) {
    return fail(c, 400, "NOTHING_TO_UPDATE", "Nothing to update - provide name and/or logoUrl");
  }

  let changed: number;
  try {
    changed = db.update(brand).set(updates).where(eq(brand.id, id)).run().changes;
  } catch (err) {
    if (isUniqueError(err)) return brandExists(c);
    throw err;
  }
  if (changed === 0) return fail(c, 404, "NOT_FOUND", "Not found");
  catalogueChanged();
  return c.json({ ok: true });
});

brandsRouter.delete("/:id", requireRole("admin"), limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  if (!deleteEmptyBrand(id) && db.select({ id: brand.id }).from(brand).where(eq(brand.id, id)).all()[0]) {
    return fail(c, 409, "BRAND_IN_USE", "This brand still has phones. Move or delete them first.");
  }
  catalogueChanged();
  return c.json({ ok: true });
});

export { brandsRouter };
