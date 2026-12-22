import { sqliteTable, text, integer, real, index, uniqueIndex, primaryKey, check } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  image: text("image"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  username: text("username").unique(),
  role: text("role", { enum: ["user", "reviewer", "moderator", "admin"] }).notNull().default("user"),
  isDeletedUser: integer("is_deleted_user", { mode: "boolean" }).notNull().default(false),
  passwordResetToken: text("password_reset_token"),
  resetTokenExpiresAt: integer("reset_token_expires_at", { mode: "timestamp" }),
});

export const session = sqliteTable("session", {
  id: text("id").primaryKey(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  token: text("token").notNull().unique(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
}, (t) => [index("idx_session_user").on(t.userId)]);

export const account = sqliteTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp" }),
  refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp" }),
  scope: text("scope"),
  password: text("password"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => [
  uniqueIndex("idx_account_provider_account_id").on(t.providerId, t.accountId),
  index("idx_account_user").on(t.userId),
]);

export const verification = sqliteTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).default(sql`(unixepoch())`),
}, (t) => [index("idx_verification_identifier").on(t.identifier)]);

export const jwks = sqliteTable("jwks", {
  id: text("id").primaryKey(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  alg: text("alg"),
  crv: text("crv"),
  expiresAt: integer("expires_at", { mode: "timestamp" }),
});

export const roleChangeLog = sqliteTable("role_change_log", {
  id: text("id").primaryKey(),
  targetId: text("target_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  previousRole: text("previous_role", { enum: ["user", "reviewer", "moderator", "admin"] }).notNull(),
  newRole: text("new_role", { enum: ["user", "reviewer", "moderator", "admin"] }).notNull(),
  changedAt: integer("changed_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  changedBy: text("changed_by").references(() => user.id, { onDelete: "set null" }),
}, (t) => [index("idx_role_log_target").on(t.targetId)]);

export const brand = sqliteTable("brand", {
  id: text("id").primaryKey(),
  name: text("name", { length: 128 }).notNull().unique(),
  logoUrl: text("logo_url", { length: 512 }),
  // Klucz do porównywania nazw (lib/names.ts: brandKey): bez wielkości liter i niewidocznych znaków.
  // null = duplikat innej marki sprzed wprowadzenia klucza (do scalenia ręcznie).
  nameKey: text("name_key", { length: 128 }),
  // Kto i kiedy dodał markę (null = nieznane). Nie zwracać w publicznych odpowiedziach.
  addedBy: text("added_by").references(() => user.id, { onDelete: "set null" }),
  createdAt: integer("created_at", { mode: "timestamp" }),
  // naturalKey(name), zapisywany przy dodaniu i zmianie nazwy
  sortKey: text("sort_key"),
}, (t) => [uniqueIndex("idx_brand_name_key").on(t.nameKey)]);

export const smartphone = sqliteTable("smartphone", {
  id: text("id").primaryKey(),
  brandId: text("brand_id").notNull().references(() => brand.id, { onDelete: "restrict" }),
  addedBy: text("added_by").notNull().references(() => user.id, { onDelete: "restrict" }),
  verifiedBy: text("verified_by").references(() => user.id, { onDelete: "set null" }),
  modelName: text("model_name", { length: 128 }).notNull(),
  imageUrl: text("image_url", { length: 512 }),
  releaseDate: text("release_date"),
  viewCount: integer("view_count").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  // naturalKey(modelName) zapisany przy dodaniu i zmianie nazwy
  sortKey: text("sort_key"),
  // Skąd jest zdjęcie telefonu: adres źródła, autor i licencja (na wypadek zgłoszenia praw autorskich).
  imageSourceUrl: text("image_source_url", { length: 512 }),
  imageAuthor: text("image_author", { length: 256 }),
  imageLicence: text("image_licence", { length: 128 }),
}, (t) => [
  index("idx_smartphone_sort_key").on(t.sortKey, t.id),
  index("idx_smartphone_brand").on(t.brandId),
  index("idx_smartphone_added_by").on(t.addedBy),
  // sortowanie listy: nazwa bez rozróżniania wielkości liter / popularne / nowe
  index("idx_smartphone_name_nocase").on(sql`${t.modelName} COLLATE NOCASE`, t.id),
  index("idx_smartphone_trending").on(sql`${t.viewCount} DESC`, sql`${t.createdAt} DESC`, t.id),
  index("idx_smartphone_new").on(sql`${t.releaseDate} DESC`, sql`${t.createdAt} DESC`, t.id),
]);

// Kody modelu zgłaszane przez urządzenie (Android: Build.MODEL, np. "SM-S928B"; iOS: "iPhone16,1").
// Jeden telefon z katalogu ma zwykle kilka kodów (warianty regionalne), a każdy kod należy do jednego telefonu.
// build_model_key = kod małymi literami bez spacji na brzegach (unikalny, wyszukiwanie bez wielkości liter).
export const smartphoneBuildModel = sqliteTable("smartphone_build_model", {
  buildModelKey: text("build_model_key", { length: 128 }).primaryKey(),
  buildModel: text("build_model", { length: 128 }).notNull(),
  smartphoneId: text("smartphone_id").notNull().references(() => smartphone.id, { onDelete: "cascade" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  addedBy: text("added_by").references(() => user.id, { onDelete: "set null" }), // null = nieznane (sprzed tej kolumny)
}, (t) => [
  index("idx_build_model_smartphone").on(t.smartphoneId),
  index("idx_build_model_created").on(t.createdAt),
]);

// Telefony włączone do innych (scalanie duplikatów): stare id -> telefon, do którego trafiły.
export const smartphoneRedirect = sqliteTable("smartphone_redirect", {
  oldId: text("old_id").primaryKey(),
  smartphoneId: text("smartphone_id").notNull().references(() => smartphone.id, { onDelete: "cascade" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => [index("idx_smartphone_redirect_target").on(t.smartphoneId)]);

export const camera = sqliteTable("camera", {
  id: text("id").primaryKey(),
  smartphoneId: text("smartphone_id").notNull().references(() => smartphone.id, { onDelete: "cascade" }),
  submitterId: text("submitter_id").notNull().references(() => user.id, { onDelete: "restrict" }),
  reviewedBy: text("reviewed_by").references(() => user.id, { onDelete: "set null" }),
  status: text("status", { enum: ["pending", "approved", "rejected"] }).notNull().default("pending"),
  submittedAt: integer("submitted_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  reviewedAt: integer("reviewed_at", { mode: "timestamp" }),
  type: text("type", { enum: ["wide", "ultrawide", "tele", "macro", "other"] }).notNull(),
  facing: text("facing", { enum: ["back", "front", "other"] }).notNull().default("back"),
  focalLengthMm: real("focal_length_mm").notNull(),
  aperture: real("aperture").notNull(),
  cropFactor: real("crop_factor").notNull(),
  pixelPitchUm: real("pixel_pitch_um").notNull(),
  resolutionMp: real("resolution_mp").notNull(),
  // Wyliczane przez backend: max(photoResolutionsMp) albo resolutionMp, gdy lista jest pusta (zgodność wstecz).
  activeResolutionMp: real("active_resolution_mp").notNull(),
  // Rozdzielczości zdjęć oferowane przez aplikację aparatu (MP), malejąco, bez powtórzeń; [] = nieznane.
  photoResolutionsMp: text("photo_resolutions_mp", { mode: "json" }).$type<number[]>().notNull().default(sql`'[]'`),
  afZones: integer("af_zones"),                        // null = nieznane
  ois: text("ois", { enum: ["none", "optical", "sensor_shift"] }), // null = nieznane
  // Obiektyw ze zmienną przysłoną / zoomem optycznym: wymaga zdjęć przykładowych dla różnych wartości.
  variableAperture: integer("variable_aperture", { mode: "boolean" }).notNull().default(false),
  apertureNarrow: real("aperture_narrow"),            // największa liczba f (najbardziej przymknięta przysłona)
  opticalZoom: integer("optical_zoom", { mode: "boolean" }).notNull().default(false),
  focalLengthMaxMm: real("focal_length_max_mm"),      // koniec zakresu zoomu (focal_length_mm = początek)
  // Dodatkowe dane matrycy i zdjęcia (wszystkie opcjonalne).
  sensorFormat: text("sensor_format", { length: 16 }), // rozmiar matrycy bez znaku cala, np. "1/1.28" albo "1"
  photoWidthPx: integer("photo_width_px"),            // maksymalne wymiary zdjęcia, dłuższy bok jako szerokość
  photoHeightPx: integer("photo_height_px"),
  aspectRatio: text("aspect_ratio", { length: 16 }),  // proporcje matrycy, np. "4:3", "1:1"
  sensorModel: text("sensor_model", { length: 64 }),  // model matrycy, np. "Sony IMX989" (z urządzenia albo od moderatora)
  note: text("note", { length: 500 }),                // notatka moderatora o nietypowym aparacie (przypis pod specyfikacją)
  // mianownik rozmiaru matrycy wyliczany z sensorFormat ("1/1.28" -> 1.28, "1" -> 1) - do filtrowania
  sensorDenominator: real("sensor_denominator"),
  // Przybliżenie rozmiaru matrycy liczone przez backend (lib/sensorApprox.ts) z rozmiaru piksela i rozdzielczości
  // albo z crop factora; przeliczane przy każdym zapisie aparatu. sensorFormat zostaje wartością podaną przez człowieka.
  sensorDenominatorApprox: real("sensor_denominator_approx"),
  sensorFormatApprox: text("sensor_format_approx", { length: 16 }),
  // Kiedy moderator podał albo potwierdził sensorFormat (null = nie sprawdzony przez moderatora).
  sensorFormatReviewedAt: integer("sensor_format_reviewed_at", { mode: "timestamp" }),
  // Powód decyzji moderatora. Widzi go tylko zgłaszający i moderatorzy - nie zwracać w publicznych odpowiedziach.
  reviewReason: text("review_reason", { length: 500 }),
}, (t) => [
  index("idx_camera_smartphone").on(t.smartphoneId),
  index("idx_camera_submitter").on(t.submitterId),
  index("idx_camera_status").on(t.status),
  index("idx_camera_phone_status").on(t.smartphoneId, t.status),
]);

export const cameraVideoMode = sqliteTable("camera_video_mode", {
  id: text("id").primaryKey(),
  cameraId: text("camera_id").notNull().references(() => camera.id, { onDelete: "cascade" }),
  widthPx: integer("width_px").notNull(),
  heightPx: integer("height_px").notNull(),
  fpsMax: real("fps_max").notNull(),
  note: text("note", { length: 128 }),
}, (t) => [index("idx_video_mode_camera").on(t.cameraId)]);

export const photo = sqliteTable("photo", {
  id: text("id").primaryKey(),
  uploaderId: text("uploader_id").notNull().references(() => user.id, { onDelete: "restrict" }),
  cameraId: text("camera_id").notNull().references(() => camera.id, { onDelete: "restrict" }),
  storageUrl: text("storage_url", { length: 512 }).notNull(),
  exifFocalLength: real("exif_focal_length"),
  exifAperture: real("exif_aperture"),
  exifIso: integer("exif_iso"),
  exifShutterSpeed: real("exif_shutter_speed"),
  // zoom cyfrowy zapisanej klatki względem pola widzenia aparatu: 1 = bez zoomu, 2 = wycinek 2x, null = nieznany
  exifDigitalZoom: real("exif_digital_zoom"),
  widthPx: integer("width_px").notNull(),
  heightPx: integer("height_px").notNull(),
  uploadDate: integer("upload_date", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  status: text("status", { enum: ["pending", "verified", "deleted"] }).notNull().default("pending"),
  reviewReason: text("review_reason", { length: 500 }), // powód decyzji moderatora (jak w camera)
}, (t) => [
  index("idx_photo_status_date").on(t.status, t.uploadDate),
  index("idx_photo_camera").on(t.cameraId),
  index("idx_photo_uploader").on(t.uploaderId),
  index("idx_photo_storage_url").on(t.storageUrl), // GET /media: czy ten plik jest publiczny
  index("idx_photo_camera_status_date").on(t.cameraId, t.status, sql`${t.uploadDate} DESC`),
]);

export const review = sqliteTable("review", {
  id: text("id").primaryKey(),
  authorId: text("author_id").notNull().references(() => user.id, { onDelete: "restrict" }),
  smartphoneId: text("smartphone_id").notNull().references(() => smartphone.id, { onDelete: "cascade" }),
  title: text("title", { length: 256 }).notNull(),
  contentMarkdown: text("content_markdown").notNull(),
  status: text("status", { enum: ["draft", "pending", "published", "hidden"] }).notNull().default("draft"),
  // Powód ostatniej zmiany statusu przez moderację. Widzi go tylko autor i moderatorzy.
  statusReason: text("status_reason", { length: 500 }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => [
  index("idx_review_status_upd").on(t.status, t.updatedAt),
  index("idx_review_author").on(t.authorId),
  index("idx_review_smartphone").on(t.smartphoneId),
  index("idx_review_phone_status_upd").on(t.smartphoneId, t.status, sql`${t.updatedAt} DESC`),
  index("idx_review_author_upd").on(t.authorId, sql`${t.updatedAt} DESC`),
]);

// Telefony, których dotyczy recenzja (recenzja porównawcza ma ich kilka). position 0 = telefon główny,
// ten sam co review.smartphone_id; każda recenzja ma tu co najmniej jeden wiersz.
export const reviewSmartphone = sqliteTable("review_smartphone", {
  reviewId: text("review_id").notNull().references(() => review.id, { onDelete: "cascade" }),
  smartphoneId: text("smartphone_id").notNull().references(() => smartphone.id, { onDelete: "cascade" }),
  position: integer("position").notNull(),
}, (t) => [
  primaryKey({ columns: [t.reviewId, t.smartphoneId] }),
  index("idx_review_smartphone_phone").on(t.smartphoneId),
]);

export const reviewMedia = sqliteTable("review_media", {
  id: text("id").primaryKey(),
  reviewId: text("review_id").notNull().references(() => review.id, { onDelete: "cascade" }),
  type: text("type", { enum: ["photo"] }).notNull(),
  storageUrl: text("storage_url", { length: 512 }).notNull(),
  displayOrder: integer("display_order").notNull(),
}, (t) => [
  index("idx_review_media_review").on(t.reviewId),
  index("idx_review_media_url").on(t.storageUrl),
]);

export const favorite = sqliteTable("favorite", {
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  smartphoneId: text("smartphone_id").notNull().references(() => smartphone.id, { onDelete: "cascade" }),
  addedAt: integer("added_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => [primaryKey({ columns: [t.userId, t.smartphoneId] })]);

export const reviewComment = sqliteTable("review_comment", {
  id: text("id").primaryKey(),
  reviewId: text("review_id").notNull().references(() => review.id, { onDelete: "cascade" }),
  authorId: text("author_id").notNull().references(() => user.id, { onDelete: "restrict" }),
  content: text("content", { length: 2000 }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => [
  index("idx_review_comment_review").on(t.reviewId),
  index("idx_review_comment_author").on(t.authorId),
]);

export const reviewLike = sqliteTable("review_like", {
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  reviewId: text("review_id").notNull().references(() => review.id, { onDelete: "cascade" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => [
  primaryKey({ columns: [t.userId, t.reviewId] }),
  index("idx_review_like_review").on(t.reviewId),
]);

export const userBan = sqliteTable("user_ban", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  bannedBy: text("banned_by").references(() => user.id, { onDelete: "set null" }),
  reason: text("reason", { length: 500 }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  expiresAt: integer("expires_at", { mode: "timestamp" }),     // null = bezterminowo
  revokedAt: integer("revoked_at", { mode: "timestamp" }),
  revokedBy: text("revoked_by").references(() => user.id, { onDelete: "set null" }),
}, (t) => [
  index("idx_user_ban_user").on(t.userId),
  index("idx_user_ban_created").on(t.createdAt),
]);

export const notification = sqliteTable("notification", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  type: text("type", { length: 64 }).notNull(),
  payload: text("payload").notNull().default("{}"),             // JSON
  readAt: integer("read_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => [index("idx_notification_user").on(t.userId, t.createdAt)]);

// BPMN 2.3: administrator/moderator proponuje awans, użytkownik akceptuje lub odrzuca.
export const promotionOffer = sqliteTable("promotion_offer", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  offeredBy: text("offered_by").references(() => user.id, { onDelete: "set null" }),
  targetRole: text("target_role", { enum: ["reviewer"] }).notNull().default("reviewer"),
  status: text("status", { enum: ["pending", "accepted", "rejected", "cancelled"] }).notNull().default("pending"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  respondedAt: integer("responded_at", { mode: "timestamp" }),
}, (t) => [index("idx_promotion_user").on(t.userId, t.status)]);

// Wizyty do statystyk panelu (hash odwiedzającego, bez przechowywania IP).
export const visitLog = sqliteTable("visit_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  visitedAt: integer("visited_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  visitorHash: text("visitor_hash", { length: 32 }).notNull(),
}, (t) => [index("idx_visit_log_at").on(t.visitedAt)]);

// Dzienne limity na użytkownika (services/dailyUsage.ts). day = data UTC, np. "2026-12-22".
export const dailyUsage = sqliteTable("daily_usage", {
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  day: text("day").notNull(),
  action: text("action").notNull(),
  count: integer("count").notNull().default(0),
  bytes: integer("bytes").notNull().default(0),
}, (t) => [
  primaryKey({ columns: [t.userId, t.day, t.action] }),
  index("idx_daily_usage_day").on(t.day, t.action),
]);

export const REPORT_TARGETS = ["review", "comment", "photo", "phone"] as const;
export const REPORT_REASONS = ["spam", "offensive", "wrong_data", "copyright", "privacy", "other"] as const;

// Zgłoszenia treści przez użytkowników. target_id nie ma klucza obcego: zgłoszenie zostaje po usunięciu treści.
export const report = sqliteTable("report", {
  id: text("id").primaryKey(),
  reporterId: text("reporter_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  targetType: text("target_type", { enum: REPORT_TARGETS }).notNull(),
  targetId: text("target_id").notNull(),
  reason: text("reason", { enum: REPORT_REASONS }).notNull(),
  details: text("details", { length: 1000 }),
  status: text("status", { enum: ["open", "resolved", "dismissed"] }).notNull().default("open"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  resolvedBy: text("resolved_by").references(() => user.id, { onDelete: "set null" }),
  resolvedAt: integer("resolved_at", { mode: "timestamp" }),
}, (t) => [
  // jedno otwarte zgłoszenie tej samej rzeczy na użytkownika
  uniqueIndex("idx_report_open").on(t.reporterId, t.targetType, t.targetId).where(sql`status = 'open'`),
  index("idx_report_status_target").on(t.status, t.targetType, t.targetId),
]);

// blocker_id nie widzi recenzji i komentarzy blocked_id na listach.
export const userBlock = sqliteTable("user_block", {
  blockerId: text("blocker_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  blockedId: text("blocked_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => [
  primaryKey({ columns: [t.blockerId, t.blockedId] }),
  index("idx_user_block_blocked").on(t.blockedId),
]);

// ── Tabele techniczne (Cloudflare) ───────────────────────────────────────────

// Numery wersji grup tabel. Zwiększają je wyzwalacze z migracji 0012 (drizzle ich nie zna); opis w db/atomically.ts.
export const revision = sqliteTable("revision", {
  scope: text("scope").primaryKey(),
  n: integer("n").notNull().default(0),
});

// Zawsze pusta: próba wstawienia 0 łamie CHECK i cofa cały batch (db/atomically.ts).
export const writeGuard = sqliteTable("write_guard", {
  ok: integer("ok").notNull(),
}, () => [check("write_guard_ok", sql`ok = 1`)]);

// Liczniki okien czasowych (lib/counter.ts). key to skrót, bo zawiera adres IP albo e-mail.
export const counter = sqliteTable("counter", {
  key: text("key").primaryKey(),
  count: integer("count").notNull(),
  resetAt: integer("reset_at").notNull(), // ms
}, (t) => [index("idx_counter_reset").on(t.resetAt)]);

// Wyświetlenia czekające na dopisanie do smartphone.view_count (services/phoneViews.ts).
export const phoneViewPending = sqliteTable("phone_view_pending", {
  smartphoneId: text("smartphone_id").primaryKey().references(() => smartphone.id, { onDelete: "cascade" }),
  n: integer("n").notNull(),
});

// Obrazy wysłane do recenzji, ale w żadnej niezapisane. Zapis w recenzji usuwa wiersz, a wyjęcie z niej go przywraca;
// pliki starsze niż 7 dni usuwa services/reviewImageCleanup.ts.
export const reviewUpload = sqliteTable("review_upload", {
  storageUrl: text("storage_url").primaryKey(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
}, (t) => [index("idx_review_upload_created").on(t.createdAt)]);

// Miniatury, których nie udało się zrobić przy wysyłaniu (services/mediaVariants.ts).
export const variantJob = sqliteTable("variant_job", {
  storageUrl: text("storage_url").primaryKey(),
  kind: text("kind", { enum: ["photo", "review", "device"] }).notNull(),
  attempts: integer("attempts").notNull().default(0),
  nextAt: integer("next_at", { mode: "timestamp" }).notNull(),
}, (t) => [index("idx_variant_job_next").on(t.nextAt)]);
