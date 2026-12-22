import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// Testy wysyłają żądania do prawdziwej aplikacji (z bazą i plikami w katalogu tymczasowym), więc sprawdzają
// zachowanie API, a nie jego budowę. Każdy plik testów działa w osobnym procesie i ma własną bazę.
//
//   const api = await startApi();              // w pliku testów, na górze; opcjonalnie zmienne środowiskowe
//   after(() => api.close());
//   const u = await api.createUser();          // { id, email, name, token, password }
//   const r = await api.request("GET", "/api/brands", { token: u.token });

export type Role = "user" | "reviewer" | "moderator" | "admin";
type RequestOpts = {
  token?: string;
  body?: unknown;                    // obiekt -> JSON; FormData, string i Buffer bez zmian
  headers?: Record<string, string>;
  ip?: string;                       // X-Real-IP; bez niego limity na adres nie działają
};

export async function startApi(env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ml-test-"));
  mkdirSync(join(dir, "storage"));
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_PATH: join(dir, "db.sqlite"),
    STORAGE_DIR: join(dir, "storage"),
    BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret",
    API_BASE_URL: "http://localhost:3000",
    PUBLIC_MEDIA_URL: "http://localhost/media",
    ALLOWED_ORIGINS: "http://localhost:5173",
    MIN_FREE_DISK_GB: "0",
    ...env,
  });

  // logi serwera tylko na życzenie: TEST_LOG=1 npm test
  const logs: string[] = [];
  for (const level of ["log", "warn", "error"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      logs.push(args.map((a) => (a instanceof Error ? a.stack : String(a))).join(" "));
      if (process.env["TEST_LOG"]) original(...args);
    };
  }

  const { db, closeDatabase } = await import("../src/db/index.js");
  const schema = await import("../src/db/schema.js");
  const { migrate } = await import("drizzle-orm/better-sqlite3/migrator");
  migrate(db, { migrationsFolder: join(import.meta.dirname, "../drizzle") });
  const { prepareData } = await import("../src/startup.js");
  await prepareData();
  const { app } = await import("../src/app.js");
  const { naturalKey } = await import("../src/db/index.js");
  const { brandKey } = await import("../src/lib/names.js");
  const { eq } = await import("drizzle-orm");

  async function request(method: string, path: string, opts: RequestOpts = {}) {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.token) headers["Authorization"] = `Bearer ${opts.token}`;
    if (opts.ip) headers["X-Real-IP"] = opts.ip;
    let body: BodyInit | undefined;
    if (opts.body instanceof FormData || typeof opts.body === "string" || opts.body instanceof Uint8Array) {
      body = opts.body as BodyInit;
    } else if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers["Content-Type"] ??= "application/json";
    }
    const res = await app.request(path, { method, headers, body });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* nie-JSON: patrz text */ }
    return { status: res.status, headers: res.headers, text, body: json };
  }

  let n = 0;
  /** Konto założone przez API; rola ustawiana wprost w bazie. */
  async function createUser(opts: { role?: Role; name?: string; email?: string; password?: string } = {}) {
    n++;
    const email = opts.email ?? `user${n}@example.com`;
    const name = opts.name ?? `User ${n}`;
    const password = opts.password ?? "Test1234!pass";
    const r = await request("POST", "/api/auth/sign-up/email", { body: { email, password, name } });
    if (r.status !== 200) throw new Error(`sign-up failed: ${r.status} ${r.text}`);
    const id = r.body.user.id as string;
    if (opts.role) db.update(schema.user).set({ role: opts.role }).where(eq(schema.user.id, id)).run();
    return { id, email, name, password, token: r.body.token as string };
  }

  /** Telefon wstawiony wprost do bazy (z marką, jeśli jej nie ma). */
  function createPhone(addedBy: string, opts: { modelName?: string; brandName?: string; verified?: boolean } = {}) {
    const { modelName = `Phone ${randomUUID().slice(0, 8)}`, brandName = "Samsung", verified = true } = opts;
    const key = brandKey(brandName);
    let brandId = db.select({ id: schema.brand.id }).from(schema.brand).where(eq(schema.brand.nameKey, key)).all()[0]?.id;
    if (!brandId) {
      brandId = randomUUID();
      db.insert(schema.brand).values({ id: brandId, name: brandName, nameKey: key, createdAt: new Date() }).run();
    }
    const id = randomUUID();
    db.insert(schema.smartphone).values({
      id, brandId, addedBy, modelName, sortKey: naturalKey(modelName), verifiedBy: verified ? addedBy : null, createdAt: new Date(),
    }).run();
    return { id, brandId, modelName };
  }

  /** Aparat wstawiony wprost do bazy, domyślnie zatwierdzony. */
  function createCamera(smartphoneId: string, submitterId: string, over: Partial<typeof schema.camera.$inferInsert> = {}) {
    const id = randomUUID();
    db.insert(schema.camera).values({
      id, smartphoneId, submitterId, status: "approved", type: "wide", facing: "back",
      focalLengthMm: 6.9, aperture: 1.7, cropFactor: 3.5, pixelPitchUm: 1.2, resolutionMp: 50, activeResolutionMp: 50, ...over,
    }).run();
    return id;
  }

  /** Mały prawdziwy JPEG. */
  async function jpeg(width = 64, height = 48): Promise<Buffer> {
    const { default: sharp } = await import("sharp");
    return sharp({ create: { width, height, channels: 3, background: { r: 200, g: 30, b: 60 } } }).jpeg().toBuffer();
  }

  /** Formularz uploadu: pola przed plikiem. */
  function form(file: Uint8Array, fields: Record<string, string | number> = {}, filename = "photo.jpg"): FormData {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.append(k, String(v));
    f.append("file", new Blob([new Uint8Array(file)]), filename);
    return f;
  }

  /** Ścieżki plików w magazynie, np. "private/review-media/x.jpg". */
  const storedFiles = () => readdirSync(join(dir, "storage"), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(join(dir, "storage").length + 1).replaceAll("\\", "/"));

  function close() {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  return { app, db, schema, dir, logs, request, createUser, createPhone, createCamera, jpeg, form, storedFiles, close };
}
