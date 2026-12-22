import { randomUUID } from "node:crypto";
import { backgroundDone, env as workerEnv } from "./cloudflare-workers.js";
import { startResources } from "./miniflare.js";

// Testy wysyłają żądania do prawdziwej aplikacji (z lokalnym D1, R2 i Images), więc sprawdzają zachowanie API, a nie
// jego budowę. Każdy plik testów działa w osobnym procesie i ma własną bazę. Kod działa tu w Node; zbudowany Worker
// w prawdziwym środowisku sprawdza worker.test.ts.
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
  ip?: string;                       // CF-Connecting-IP; bez niego limity na adres nie działają
};

/** Limity na minutę liczone dokładnie i w pamięci: te z Cloudflare są przybliżone. Nową minutę zaczyna resetLimits(). */
function fakeRateLimits() {
  const counts = new Map<string, number>();
  const limiter = (name: string, max: number) => ({
    limit: async ({ key, delta = 1 }: { key: string; delta?: number }) => {
      const id = `${name} ${key}`;
      const used = (counts.get(id) ?? 0) + delta;
      if (used > max) return { success: false };
      counts.set(id, used);
      return { success: true };
    },
  });
  return { limiter, reset: () => counts.clear() };
}

export async function startApi(env: Record<string, string> = {}) {
  Object.assign(process.env, {
    NODE_ENV: "test",
    BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret",
    API_BASE_URL: "http://localhost:3000",
    PUBLIC_MEDIA_URL: "http://localhost/media",
    ALLOWED_ORIGINS: "http://localhost:5173",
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

  const { bindings, dispose } = await startResources();
  const { PER_ADDRESS, PER_USER, STAFF_MULTIPLIER } = await import("../src/lib/limits.js");
  const { limiter, reset: resetMinute } = fakeRateLimits();
  const perUser = (name: keyof typeof PER_USER) => limiter(name, PER_USER[name] * STAFF_MULTIPLIER);
  Object.assign(workerEnv, bindings, {
    LIMIT_API: limiter("api", PER_ADDRESS.api),
    LIMIT_SIGNED_MEDIA: limiter("signedMedia", PER_ADDRESS.signedMedia),
    LIMIT_CATALOGUE: limiter("catalogue", PER_ADDRESS.catalogue),
    LIMIT_CAMERA_FILTERS: limiter("cameraFilters", PER_ADDRESS.cameraFilters),
    LIMIT_COUNTERS: limiter("counters", PER_ADDRESS.counters),
    LIMIT_COMMENTS: perUser("comments"),
    LIMIT_WRITES: perUser("writes"),
    LIMIT_FAVORITES: perUser("favorites"),
  });

  const { db } = await import("../src/db/index.js");
  const schema = await import("../src/db/schema.js");
  const { app } = await import("../src/app.js");
  const { resetLimitLog } = await import("../src/lib/rateLimit.js");
  const { brandKey, naturalKey } = await import("../src/lib/names.js");
  const { eq } = await import("drizzle-orm");

  async function request(method: string, path: string, opts: RequestOpts = {}) {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.token) headers["Authorization"] = `Bearer ${opts.token}`;
    if (opts.ip) headers["CF-Connecting-IP"] = opts.ip;
    let body: BodyInit | undefined;
    if (opts.body instanceof FormData || typeof opts.body === "string" || opts.body instanceof Uint8Array) {
      body = opts.body as BodyInit;
    } else if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers["Content-Type"] ??= "application/json";
    }
    const res = await app.request(path, { method, headers, body });
    const text = await res.text();
    if (path.startsWith("/api/auth/")) await backgroundDone(); // maile wychodzą po odpowiedzi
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
    if (opts.role) await db.update(schema.user).set({ role: opts.role }).where(eq(schema.user.id, id));
    return { id, email, name, password, token: r.body.token as string };
  }

  /** Telefon wstawiony wprost do bazy (z marką, jeśli jej nie ma). */
  async function createPhone(addedBy: string, opts: { modelName?: string; brandName?: string; verified?: boolean } = {}) {
    const { modelName = `Phone ${randomUUID().slice(0, 8)}`, brandName = "Samsung", verified = true } = opts;
    const key = brandKey(brandName);
    let brandId = (await db.select({ id: schema.brand.id }).from(schema.brand).where(eq(schema.brand.nameKey, key)))[0]?.id;
    if (!brandId) {
      brandId = randomUUID();
      await db.insert(schema.brand).values({ id: brandId, name: brandName, nameKey: key, sortKey: naturalKey(brandName), createdAt: new Date() });
    }
    const id = randomUUID();
    await db.insert(schema.smartphone).values({
      id, brandId, addedBy, modelName, sortKey: naturalKey(modelName), verifiedBy: verified ? addedBy : null, createdAt: new Date(),
    });
    return { id, brandId, modelName };
  }

  /** Aparat wstawiony wprost do bazy, domyślnie zatwierdzony. */
  async function createCamera(smartphoneId: string, submitterId: string, over: Partial<typeof schema.camera.$inferInsert> = {}) {
    const id = randomUUID();
    await db.insert(schema.camera).values({
      id, smartphoneId, submitterId, status: "approved", type: "wide", facing: "back",
      focalLengthMm: 6.9, aperture: 1.7, cropFactor: 3.5, pixelPitchUm: 1.2, resolutionMp: 50, activeResolutionMp: 50, ...over,
    });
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

  /** Obraz recenzji wysłany, ale jeszcze w żadnej nieużyty (jak po /review-media/upload); zwraca objectKey. */
  async function waitingImage(ext = "jpg", createdAt = new Date()): Promise<string> {
    const key = `${randomUUID()}.${ext}`;
    await bindings.MEDIA.put(`review-media/${key}`, "x");
    await db.insert(schema.reviewUpload).values({ storageUrl: `storage://review-media/${key}`, createdAt });
    return key;
  }

  /** Zeruje limity na minutę i liczniki okien (logowanie, rejestracja, wyświetlenia); dzienne zostają. */
  async function resetLimits(): Promise<void> {
    resetMinute();
    resetLimitLog();
    await db.delete(schema.counter);
  }

  /** Klucze wszystkich plików w R2, np. "review-media/x.jpg" albo "trash/photos/a/b.jpg". */
  async function storedFiles(): Promise<string[]> {
    const keys: string[] = [];
    for (let cursor: string | undefined; ;) {
      const page = await bindings.MEDIA.list({ cursor });
      keys.push(...page.objects.map((o) => o.key));
      if (!page.truncated) return keys.sort();
      cursor = page.cursor;
    }
  }

  async function close(): Promise<void> {
    await backgroundDone();
    await dispose();
  }

  return { app, db, schema, media: bindings.MEDIA, d1: bindings.DB, logs, resetLimits, backgroundDone, request, createUser, createPhone, createCamera, jpeg, form, waitingImage, storedFiles, close };
}
