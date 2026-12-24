import { Hono, type Context } from "hono";
import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db } from "../db/index.js";
import {
  camera, photo, report, review, reviewComment, smartphone, user, REPORT_REASONS, REPORT_TARGETS,
} from "../db/schema.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { fail } from "../lib/errors.js";
import { limitUser } from "../lib/rateLimit.js";
import { isPublicAuthor } from "../services/blocks.js";
import { currentPhoneId } from "../services/phoneRedirects.js";
import type { HonoVariables } from "../types/honoTypes.js";

const reportsRouter = new Hono<{ Variables: HonoVariables }>();

const DETAILS_MAX = 1000;
type TargetType = (typeof REPORT_TARGETS)[number];
type Reason = (typeof REPORT_REASONS)[number];

const TARGET_NOT_FOUND = {
  review:  ["REVIEW_NOT_FOUND", "Review not found"],
  comment: ["COMMENT_NOT_FOUND", "Comment not found"],
  photo:   ["NOT_FOUND", "Photo not found"],
  phone:   ["SMARTPHONE_NOT_FOUND", "Smartphone not found"],
  user:    ["USER_NOT_FOUND", "User not found"],
} as const satisfies Record<TargetType, readonly [string, string]>;

/** Only public things can be reported; otherwise the answer would reveal that unpublished content exists. */
async function isVisible(type: TargetType, id: string): Promise<boolean> {
  switch (type) {
    case "review":
      return (await db.select({ id: review.id }).from(review)
        .where(and(eq(review.id, id), eq(review.status, "published")))).length > 0;
    case "comment":
      return (await db.select({ id: reviewComment.id }).from(reviewComment)
        .innerJoin(review, eq(reviewComment.reviewId, review.id))
        .where(and(eq(reviewComment.id, id), eq(review.status, "published")))).length > 0;
    case "photo":
      return (await db.select({ id: photo.id }).from(photo)
        .where(and(eq(photo.id, id), eq(photo.status, "verified")))).length > 0;
    case "phone":
      return (await db.select({ id: smartphone.id }).from(smartphone).where(eq(smartphone.id, id))).length > 0;
    case "user":
      return (await db.select({ id: user.id }).from(user).where(and(eq(user.id, id), eq(user.isDeletedUser, false)))).length > 0
        && await isPublicAuthor(id);
  }
}

/** Whether the phone's page shows this lens. */
async function isLensOf(cameraId: string, phoneId: string): Promise<boolean> {
  return (await db.select({ id: camera.id }).from(camera)
    .where(and(eq(camera.id, cameraId), eq(camera.smartphoneId, phoneId), eq(camera.status, "approved")))).length > 0;
}

const invalid = (c: Context, field: string, message: string) => fail(c, 400, "INVALID_FIELD", message, { field });

// Reporting content to moderation: { targetType, targetId, reason, details?, cameraId? }.
// cameraId: which lens of a phone it is about.
reportsRouter.post("/", requireAuth, limitUser("writes"), async (c) => {
  const body = await c.req.json<{ targetType?: unknown; targetId?: unknown; reason?: unknown; details?: unknown; cameraId?: unknown }>().catch(() => null);
  if (!body || typeof body !== "object") return fail(c, 400, "INVALID_BODY", "Request body must be valid JSON");

  if (!(REPORT_TARGETS as readonly unknown[]).includes(body.targetType)) {
    return invalid(c, "targetType", `targetType must be one of: ${REPORT_TARGETS.join(", ")}`);
  }
  if (typeof body.targetId !== "string" || !body.targetId || body.targetId.length > 64) {
    return invalid(c, "targetId", "targetId is required");
  }
  if (!(REPORT_REASONS as readonly unknown[]).includes(body.reason)) {
    return invalid(c, "reason", `reason must be one of: ${REPORT_REASONS.join(", ")}`);
  }
  if (body.details !== undefined && body.details !== null && typeof body.details !== "string") {
    return invalid(c, "details", "details must be a string");
  }
  const details = body.details?.trim() || null;
  if (details && details.length > DETAILS_MAX) {
    return invalid(c, "details", `details can have at most ${DETAILS_MAX} characters`);
  }

  const targetType = body.targetType as TargetType;
  const cameraId = body.cameraId ?? null;
  if (cameraId !== null) {
    if (typeof cameraId !== "string" || !cameraId || cameraId.length > 64) return invalid(c, "cameraId", "cameraId must be a camera's id");
    if (targetType !== "phone") return invalid(c, "cameraId", "cameraId is only for reports of a phone");
  }
  if (targetType === "user" && body.targetId === c.get("user").id) return invalid(c, "targetId", "You cannot report yourself");

  const targetId = targetType === "phone" ? await currentPhoneId(body.targetId) : body.targetId;
  if (!(await isVisible(targetType, targetId))) {
    const [code, message] = TARGET_NOT_FOUND[targetType];
    return fail(c, 404, code, message);
  }
  if (cameraId !== null && !(await isLensOf(cameraId, targetId))) return fail(c, 404, "CAMERA_NOT_FOUND", "Camera not found");

  // the unique index decides what is a repeat (one open report of the same thing, or the same lens, per person)
  const saved = (await db.insert(report).values({
    id: randomUUID(), reporterId: c.get("user").id, targetType, targetId, cameraId,
    reason: body.reason as Reason, details, createdAt: new Date(),
  }).onConflictDoNothing().returning({ id: report.id, status: report.status }))[0];
  if (!saved) return fail(c, 409, "ALREADY_REPORTED", "You have already reported this");
  return c.json(saved, 201);
});

export { reportsRouter };
