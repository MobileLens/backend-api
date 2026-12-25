import { sqliteTable, sqliteView, text, integer, real, index, uniqueIndex, primaryKey, check } from "drizzle-orm/sqlite-core";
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
  // Key for comparing names (lib/names.ts: brandKey): ignores letter case and invisible characters.
  // null = a duplicate of another brand from before the key existed (to be merged by hand).
  nameKey: text("name_key", { length: 128 }),
  // Who added the brand and when (null = unknown). Don't return it in public answers.
  addedBy: text("added_by").references(() => user.id, { onDelete: "set null" }),
  createdAt: integer("created_at", { mode: "timestamp" }),
  // naturalKey(name), saved when the brand is added or renamed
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
  // naturalKey(modelName), saved when the phone is added or renamed
  sortKey: text("sort_key"),
  // Where the phone picture comes from: source address, author and licence (in case of a copyright claim).
  imageSourceUrl: text("image_source_url", { length: 512 }),
  imageAuthor: text("image_author", { length: 256 }),
  imageLicence: text("image_licence", { length: 128 }),
}, (t) => [
  index("idx_smartphone_sort_key").on(t.sortKey, t.id),
  index("idx_smartphone_brand").on(t.brandId),
  index("idx_smartphone_added_by").on(t.addedBy),
  // list sorting: name ignoring letter case / new
  index("idx_smartphone_name_nocase").on(sql`${t.modelName} COLLATE NOCASE`, t.id),
  index("idx_smartphone_new").on(sql`${t.releaseDate} DESC`, sql`${t.createdAt} DESC`, t.id),
]);

// Model codes reported by the device (Android: Build.MODEL, e.g. "SM-S928B"; iOS: "iPhone16,1").
// One phone in the catalogue usually has several codes (regional variants), and each code belongs to one phone.
// build_model_key = the code in lower case without surrounding spaces (unique, case-insensitive search).
export const smartphoneBuildModel = sqliteTable("smartphone_build_model", {
  buildModelKey: text("build_model_key", { length: 128 }).primaryKey(),
  buildModel: text("build_model", { length: 128 }).notNull(),
  smartphoneId: text("smartphone_id").notNull().references(() => smartphone.id, { onDelete: "cascade" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  addedBy: text("added_by").references(() => user.id, { onDelete: "set null" }), // null = unknown (from before this column)
}, (t) => [
  index("idx_build_model_smartphone").on(t.smartphoneId),
  index("idx_build_model_created").on(t.createdAt),
]);

// Phones merged into others (duplicates): old id -> the phone it went to.
export const smartphoneRedirect = sqliteTable("smartphone_redirect", {
  oldId: text("old_id").primaryKey(),
  smartphoneId: text("smartphone_id").notNull().references(() => smartphone.id, { onDelete: "cascade" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => [index("idx_smartphone_redirect_target").on(t.smartphoneId)]);

// Native silicon specifications, not the active area or photo output of a particular phone.
export const sensor = sqliteTable("sensor", {
  id: text("id").primaryKey(),
  manufacturer: text("manufacturer"),
  model: text("model").notNull(),
  nativeWidthPx: integer("native_width_px"),
  nativeHeightPx: integer("native_height_px"),
  nativePixelPitchUm: real("native_pixel_pitch_um"),
  widthMm: real("width_mm"),
  heightMm: real("height_mm"),
  nativeAspectRatio: text("native_aspect_ratio"),
  opticalFormat: text("optical_format"),
}, (t) => [
  uniqueIndex("idx_sensor_model").on(sql`${t.model} COLLATE NOCASE`),
  check("sensor_pixels", sql`(native_width_px IS NULL AND native_height_px IS NULL) OR
    (native_width_px IS NOT NULL AND native_height_px IS NOT NULL AND native_width_px >= native_height_px AND native_height_px > 0)`),
  check("sensor_dimensions", sql`(width_mm IS NULL AND height_mm IS NULL) OR
    (width_mm IS NOT NULL AND height_mm IS NOT NULL AND width_mm >= height_mm AND height_mm > 0)`),
  check("sensor_pitch", sql`native_pixel_pitch_um > 0`),
]);

export const EQUIVALENT_SOURCES = ["exif", "manufacturer", "moderator"] as const;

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
  // Only a supplied 35 mm equivalent at the short end. Geometry is a read-time fallback.
  equivalentFocalLengthMm: real("equivalent_focal_length_mm"),
  equivalentFocalLengthSource: text("equivalent_focal_length_source", { enum: EQUIVALENT_SOURCES }),
  aperture: real("aperture").notNull(),
  sensorId: text("sensor_id").references(() => sensor.id, { onDelete: "set null" }),
  sensorWidthMm: real("sensor_width_mm"), // active area, not the full silicon or a digitally cropped frame
  sensorHeightMm: real("sensor_height_mm"),
  // Retained for the previous Worker during rollout. These columns do not participate in equivalence.
  cropFactorReported: real("crop_factor_reported"),
  cropFactorSource: text("crop_factor_source", { enum: ["calculated", "reported", "estimated", "legacy", "unknown"] }).notNull().default("legacy"),
  cropFactor: real("crop_factor"),
  pixelPitchUm: real("pixel_pitch_um"),
  resolutionMp: real("resolution_mp"),
  // Computed by the backend: max(photoResolutionsMp), or resolutionMp when the list is empty (backward compatibility).
  activeResolutionMp: real("active_resolution_mp"),
  // Photo resolutions offered by the camera app (MP), descending, no repeats; [] = unknown.
  photoResolutionsMp: text("photo_resolutions_mp", { mode: "json" }).$type<number[]>().notNull().default(sql`'[]'`),
  afZones: integer("af_zones"),                        // null = unknown
  ois: text("ois", { enum: ["none", "optical", "sensor_shift"] }), // null = unknown
  // Lens with variable aperture / optical zoom: needs sample photos for different values.
  variableAperture: integer("variable_aperture", { mode: "boolean" }).notNull().default(false),
  apertureNarrow: real("aperture_narrow"),            // the largest f-number (the most closed aperture)
  opticalZoom: integer("optical_zoom", { mode: "boolean" }).notNull().default(false),
  focalLengthMaxMm: real("focal_length_max_mm"),      // end of the zoom range (focal_length_mm = start)
  // Additional sensor and photo data (all optional).
  sensorFormat: text("sensor_format", { length: 16 }), // sensor size without the inch sign, e.g. "1/1.28" or "1"
  photoWidthPx: integer("photo_width_px"),            // maximum photo dimensions, the longer side as width
  photoHeightPx: integer("photo_height_px"),
  aspectRatio: text("aspect_ratio", { length: 16 }),  // sensor aspect ratio, e.g. "4:3", "1:1"
  sensorModel: text("sensor_model", { length: 64 }),  // sensor model, e.g. "Sony IMX989" (from the device or a moderator)
  note: text("note", { length: 500 }),                // moderator's note about an unusual camera (footnote under the specification)
  // sensor size denominator computed from sensorFormat ("1/1.28" -> 1.28, "1" -> 1), for filtering
  sensorDenominator: real("sensor_denominator"),
  // Sensor approximation is independent of the field of view reported for the lens.
  sensorDenominatorApprox: real("sensor_denominator_approx"),
  sensorFormatApprox: text("sensor_format_approx", { length: 16 }),
  // When a moderator gave or confirmed sensorFormat (null = not checked by a moderator).
  sensorFormatReviewedAt: integer("sensor_format_reviewed_at", { mode: "timestamp" }),
  // Reason for the moderator's decision. Only the submitter and moderators see it; don't return it in public answers.
  reviewReason: text("review_reason", { length: 500 }),
}, (t) => [
  index("idx_camera_sensor").on(t.sensorId),
  index("idx_camera_submitter").on(t.submitterId),
  index("idx_camera_status").on(t.status),
  index("idx_camera_phone_lens").on(t.smartphoneId, t.status, t.facing, t.type),
]);

// Defined in 0018. The API, search, facets and aggregation all read the same D1 calculation.
export const cameraEquivalence = sqliteView("camera_equivalence", {
  cameraId: text("camera_id").notNull(),
  multiplier: real("equivalence_multiplier"),
  focal: real("effective_mm"),
  source: text("effective_source", { enum: [...EQUIVALENT_SOURCES, "sensor_dimensions", "sensor_estimate", "unknown"] }).notNull(),
}).existing();

// The immutable submitted specification survives changes to the moderation queue and merging into a lens.
export const cameraSubmission = sqliteTable("camera_submission", {
  id: text("id").primaryKey(),
  cameraId: text("camera_id").references(() => camera.id, { onDelete: "set null" }),
  submitterId: text("submitter_id").references(() => user.id, { onDelete: "set null" }),
  submittedAt: integer("submitted_at", { mode: "timestamp" }).notNull(),
  spec: text("spec", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  status: text("status", { enum: ["pending", "approved", "rejected", "merged"] }).notNull().default("pending"),
  legacy: integer("legacy", { mode: "boolean" }).notNull().default(false),
}, (t) => [
  index("idx_submission_camera").on(t.cameraId),
  index("idx_submission_author").on(t.submitterId, t.submittedAt),
  check("submission_status", sql`status IN ('pending','approved','rejected','merged')`),
  check("submission_spec", sql`json_valid(spec)`),
]);

export const cameraRevision = sqliteTable("camera_revision", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  cameraId: text("camera_id").notNull().references(() => camera.id, { onDelete: "cascade" }),
  reviewedBy: text("reviewed_by").references(() => user.id, { onDelete: "set null" }),
  recordedAt: integer("recorded_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  spec: text("spec", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
}, (t) => [
  index("idx_camera_revision").on(t.cameraId, t.id),
  check("revision_spec", sql`json_valid(spec)`),
]);

export const cameraPhotoMode = sqliteTable("camera_photo_mode", {
  cameraId: text("camera_id").notNull().references(() => camera.id, { onDelete: "cascade" }),
  position: integer("position").notNull(),
  widthPx: integer("width_px"),
  heightPx: integer("height_px"),
  resolutionMp: real("resolution_mp").notNull(),
  binningFactor: integer("binning_factor"),
  isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
}, (t) => [
  primaryKey({ columns: [t.cameraId, t.position] }),
  uniqueIndex("idx_photo_mode_default").on(t.cameraId).where(sql`is_default = 1`),
  check("mode_values", sql`position >= 0 AND resolution_mp > 0 AND is_default IN (0,1) AND (binning_factor IS NULL OR binning_factor >= 1)`),
  check("mode_dimensions", sql`(width_px IS NULL AND height_px IS NULL) OR
    (width_px IS NOT NULL AND height_px IS NOT NULL AND width_px >= height_px AND height_px > 0)`),
]);

export const cameraVideoMode = sqliteTable("camera_video_mode", {
  id: text("id").primaryKey(),
  cameraId: text("camera_id").notNull().references(() => camera.id, { onDelete: "cascade" }),
  widthPx: integer("width_px").notNull(),
  heightPx: integer("height_px").notNull(),
  fpsMax: real("fps_max").notNull(),
  note: text("note", { length: 128 }),
}, (t) => [uniqueIndex("idx_video_mode_unique").on(t.cameraId, sql`max(width_px,height_px)`, sql`min(width_px,height_px)`, t.fpsMax)]);

export const photo = sqliteTable("photo", {
  id: text("id").primaryKey(),
  uploaderId: text("uploader_id").notNull().references(() => user.id, { onDelete: "restrict" }),
  cameraId: text("camera_id").notNull().references(() => camera.id, { onDelete: "restrict" }),
  storageUrl: text("storage_url", { length: 512 }).notNull(),
  exifFocalLength: real("exif_focal_length"),
  exifFocalLength35mm: real("exif_focal_length_35mm"),
  exifAperture: real("exif_aperture"),
  exifIso: integer("exif_iso"),
  exifShutterSpeed: real("exif_shutter_speed"),
  // digital zoom of the saved frame relative to the camera's field of view: 1 = no zoom, 2 = 2x crop, null = unknown
  exifDigitalZoom: real("exif_digital_zoom"),
  widthPx: integer("width_px").notNull(),
  heightPx: integer("height_px").notNull(),
  uploadDate: integer("upload_date", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  status: text("status", { enum: ["pending", "verified", "deleted"] }).notNull().default("pending"),
  reviewReason: text("review_reason", { length: 500 }), // reason for the moderator's decision (as in camera)
}, (t) => [
  index("idx_photo_status_date").on(t.status, t.uploadDate),
  index("idx_photo_uploader").on(t.uploaderId),
  index("idx_photo_storage_url").on(t.storageUrl), // GET /media: whether this file is public
  index("idx_photo_camera_status_date").on(t.cameraId, t.status, sql`${t.uploadDate} DESC`),
]);

export const review = sqliteTable("review", {
  id: text("id").primaryKey(),
  authorId: text("author_id").notNull().references(() => user.id, { onDelete: "restrict" }),
  smartphoneId: text("smartphone_id").notNull().references(() => smartphone.id, { onDelete: "cascade" }),
  title: text("title", { length: 256 }).notNull(),
  contentMarkdown: text("content_markdown").notNull(),
  status: text("status", { enum: ["draft", "pending", "published", "hidden"] }).notNull().default("draft"),
  // Reason for the last status change by moderation. Only the author and moderators see it.
  statusReason: text("status_reason", { length: 500 }),
  // The administrator has hidden the review and moderation hasn't published it since, so the author can't publish it alone.
  approvalRequired: integer("approval_required", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => [
  index("idx_review_status_upd").on(t.status, t.updatedAt),
  index("idx_review_author").on(t.authorId),
  index("idx_review_smartphone").on(t.smartphoneId),
  index("idx_review_phone_status_upd").on(t.smartphoneId, t.status, sql`${t.updatedAt} DESC`),
  index("idx_review_author_upd").on(t.authorId, sql`${t.updatedAt} DESC`),
]);

// Phones a review is about (a comparison review has several). position 0 = the main phone,
// the same as review.smartphone_id; every review has at least one row here.
export const reviewSmartphone = sqliteTable("review_smartphone", {
  reviewId: text("review_id").notNull().references(() => review.id, { onDelete: "cascade" }),
  smartphoneId: text("smartphone_id").notNull().references(() => smartphone.id, { onDelete: "cascade" }),
  position: integer("position").notNull(),
}, (t) => [
  primaryKey({ columns: [t.reviewId, t.smartphoneId] }),
  uniqueIndex("idx_review_phone_position").on(t.reviewId, t.position),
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
}, (t) => [
  primaryKey({ columns: [t.userId, t.smartphoneId] }),
  index("idx_favorite_phone").on(t.smartphoneId),
]);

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
  expiresAt: integer("expires_at", { mode: "timestamp" }),     // null = no end date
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

// BPMN 2.3: an administrator/moderator offers a promotion, the user accepts or declines.
export const promotionOffer = sqliteTable("promotion_offer", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  offeredBy: text("offered_by").references(() => user.id, { onDelete: "set null" }),
  targetRole: text("target_role", { enum: ["reviewer"] }).notNull().default("reviewer"),
  status: text("status", { enum: ["pending", "accepted", "rejected", "cancelled"] }).notNull().default("pending"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  respondedAt: integer("responded_at", { mode: "timestamp" }),
}, (t) => [index("idx_promotion_user").on(t.userId, t.status)]);

// Visits for the panel's statistics (visitor hash, the IP is not stored).
export const visitLog = sqliteTable("visit_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  visitedAt: integer("visited_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  visitorHash: text("visitor_hash", { length: 32 }).notNull(),
}, (t) => [index("idx_visit_log_at").on(t.visitedAt)]);

// Daily limits per user (services/dailyUsage.ts). day = UTC date, e.g. "2026-12-22".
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

export const REPORT_TARGETS = ["review", "comment", "photo", "phone", "user"] as const;
export const REPORT_REASONS = ["spam", "offensive", "wrong_data", "copyright", "privacy", "other"] as const;

// Content reports by users. target_id has no foreign key: the report stays after the content is deleted.
export const report = sqliteTable("report", {
  id: text("id").primaryKey(),
  reporterId: text("reporter_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  targetType: text("target_type", { enum: REPORT_TARGETS }).notNull(),
  targetId: text("target_id").notNull(),
  cameraId: text("camera_id"), // the lens a phone report is about; no foreign key either
  reason: text("reason", { enum: REPORT_REASONS }).notNull(),
  details: text("details", { length: 1000 }),
  status: text("status", { enum: ["open", "resolved", "dismissed"] }).notNull().default("open"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  resolvedBy: text("resolved_by").references(() => user.id, { onDelete: "set null" }),
  resolvedAt: integer("resolved_at", { mode: "timestamp" }),
}, (t) => [
  // one open report of the same thing per user, and one of each lens (two indexes, because NULLs are never equal)
  uniqueIndex("idx_report_open").on(t.reporterId, t.targetType, t.targetId).where(sql`status = 'open' AND camera_id IS NULL`),
  uniqueIndex("idx_report_open_camera").on(t.reporterId, t.targetType, t.targetId, t.cameraId)
    .where(sql`status = 'open' AND camera_id IS NOT NULL`),
  index("idx_report_status_target").on(t.status, t.targetType, t.targetId),
]);

export const BUG_REPORT_KINDS = ["bug", "wrong_specs"] as const;
export const BUG_REPORT_SOURCES = ["web", "android", "ios"] as const;

// Reports about Mobilens itself, also from people without an account (then reporter_id is null).
export const bugReport = sqliteTable("bug_report", {
  id: text("id").primaryKey(),
  kind: text("kind", { enum: BUG_REPORT_KINDS }).notNull(),
  reporterId: text("reporter_id").references(() => user.id, { onDelete: "set null" }),
  contactEmail: text("contact_email", { length: 254 }), // only from guests
  source: text("source", { enum: BUG_REPORT_SOURCES }).notNull(),
  description: text("description", { length: 2000 }).notNull(),
  appVersion: text("app_version", { length: 100 }),
  system: text("system", { length: 300 }),   // operating system or browser
  device: text("device", { length: 200 }),
  page: text("page", { length: 300 }),       // where in the app or on the site
  crash: text("crash", { length: 20_000 }),
  phoneId: text("phone_id"),                 // the catalogue phone the app matched; no foreign key: the report stays after the phone is deleted
  lens: text("lens", { length: 200 }),       // as the app showed it
  status: text("status", { enum: ["open", "resolved", "dismissed"] }).notNull().default("open"),
  issueUrl: text("issue_url"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  resolvedBy: text("resolved_by").references(() => user.id, { onDelete: "set null" }),
  resolvedAt: integer("resolved_at", { mode: "timestamp" }),
}, (t) => [
  index("idx_bug_report_status").on(t.status, t.createdAt),
  index("idx_bug_report_reporter").on(t.reporterId),
]);

// The key gives each report a fixed number of places for files, also when two uploads run at once.
export const bugReportFile = sqliteTable("bug_report_file", {
  reportId: text("report_id").notNull().references(() => bugReport.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: ["screenshot", "camera_report"] }).notNull(),
  position: integer("position").notNull(), // screenshots: 1-3; camera report: 1
  storageUrl: text("storage_url").notNull(),
}, (t) => [primaryKey({ columns: [t.reportId, t.kind, t.position] })]);

export const STAFF_ACTIONS = [
  "report_resolved", "report_dismissed", "bug_resolved", "bug_dismissed",
  "review_published", "review_returned", "review_hidden", "review_deleted", "comment_deleted",
  "photo_verified", "photo_deleted", "camera_approved", "camera_rejected", "camera_deleted",
  "phone_verified", "phone_deleted", "user_banned", "user_unbanned", "role_changed", "account_deleted",
] as const;

// Recent decisions of moderators and administrators, for the panel's first page (services/staffActions.ts). Only ids:
// no content, names or reasons. target_id has no foreign key: the entry stays after the thing is deleted.
export const staffAction = sqliteTable("staff_action", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  actorId: text("actor_id").references(() => user.id, { onDelete: "set null" }),
  action: text("action", { enum: STAFF_ACTIONS }).notNull(),
  targetType: text("target_type", { enum: ["report", "bug", "review", "photo", "camera", "phone", "user"] }).notNull(),
  targetId: text("target_id").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
}, (t) => [index("idx_staff_action_created").on(t.createdAt)]);

// blocker_id does not see reviews and comments by blocked_id in lists.
export const userBlock = sqliteTable("user_block", {
  blockerId: text("blocker_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  blockedId: text("blocked_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => [
  primaryKey({ columns: [t.blockerId, t.blockedId] }),
  index("idx_user_block_blocked").on(t.blockedId),
]);

// blocker_id does not see gallery photos by uploader_id. Separate from user_block, because who uploaded a photo is not
// public: the user gets only `id` and the photo they used, never the uploader (services/photoBlocks.ts).
export const photoBlock = sqliteTable("photo_block", {
  id: text("id").primaryKey(),
  blockerId: text("blocker_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  uploaderId: text("uploader_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  photoId: text("photo_id").references(() => photo.id, { onDelete: "set null" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => [
  uniqueIndex("idx_photo_block_pair").on(t.blockerId, t.uploaderId),
  index("idx_photo_block_uploader").on(t.uploaderId),
  index("idx_photo_block_photo").on(t.photoId),
]);

// ── Technical tables (Cloudflare) ────────────────────────────────────────────

// Version numbers of table groups. Triggers from migration 0012 increase them (drizzle doesn't know them); see db/atomically.ts.
export const revision = sqliteTable("revision", {
  scope: text("scope").primaryKey(),
  n: integer("n").notNull().default(0),
});

// Always empty: trying to insert 0 breaks the CHECK and rolls back the whole batch (db/atomically.ts).
export const writeGuard = sqliteTable("write_guard", {
  ok: integer("ok").notNull(),
}, () => [check("write_guard_ok", sql`ok = 1`)]);

// Time window counters (lib/counter.ts). key is a hash, because it holds an IP address or an e-mail.
export const counter = sqliteTable("counter", {
  key: text("key").primaryKey(),
  count: integer("count").notNull(),
  resetAt: integer("reset_at").notNull(), // ms
}, (t) => [index("idx_counter_reset").on(t.resetAt)]);

// Views waiting to be added to smartphone.view_count (services/phoneViews.ts).
export const phoneViewPending = sqliteTable("phone_view_pending", {
  smartphoneId: text("smartphone_id").primaryKey().references(() => smartphone.id, { onDelete: "cascade" }),
  n: integer("n").notNull(),
});

// Views per phone and day (UTC, "2026-12-24"), for sort=trending (services/phoneViews.ts).
// WITHOUT ROWID (added by hand in migration 0020): a row is read and written once, not in the table and its index.
export const phoneViewDay = sqliteTable("phone_view_day", {
  smartphoneId: text("smartphone_id").notNull().references(() => smartphone.id, { onDelete: "cascade" }),
  day: text("day").notNull(),
  n: integer("n").notNull(),
}, (t) => [primaryKey({ columns: [t.smartphoneId, t.day] })]);

// Images uploaded for reviews but not saved in any. Saving one in a review deletes the row, taking it out brings the row back;
// files older than 7 days are deleted by services/reviewImageCleanup.ts.
export const reviewUpload = sqliteTable("review_upload", {
  storageUrl: text("storage_url").primaryKey(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
}, (t) => [index("idx_review_upload_created").on(t.createdAt)]);

// Thumbnails that couldn't be made during upload (services/mediaVariants.ts).
export const variantJob = sqliteTable("variant_job", {
  storageUrl: text("storage_url").primaryKey(),
  kind: text("kind", { enum: ["photo", "review", "device"] }).notNull(),
  attempts: integer("attempts").notNull().default(0),
  nextAt: integer("next_at", { mode: "timestamp" }).notNull(),
}, (t) => [index("idx_variant_job_next").on(t.nextAt)]);
