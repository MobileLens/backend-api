import { Hono, type Context } from "hono";
import { atomically } from "../db/atomically.js";
import { db } from "../db/index.js";
import {
  user, favorite, review, photo, camera, reviewComment, reviewLike, notification, promotionOffer, report, roleChangeLog,
} from "../db/schema.js";
import { eq, and, desc } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { requireAuth } from "../middleware/requireAuth.js";
import { mediaUrl } from "../lib/storage.js";
import { fail } from "../lib/errors.js";
import { notify } from "../lib/notifications.js";
import { limitUser } from "../lib/rateLimit.js";
import { blockUser, blocksOf, isPublicAuthor, unblockUser } from "../services/blocks.js";
import { bugReportsOf } from "../services/bugReports.js";
import { blockUploader, galleryUploader, photoBlocksOf, removePhotoBlock } from "../services/photoBlocks.js";
import { deleteUserAccount } from "../services/userDeletion.js";
import type { HonoVariables } from "../types/honoTypes.js";

const accountRouter = new Hono<{ Variables: HonoVariables }>();

// Deleting one's own account. The client's UI does the confirmation ("Are you sure?").
// Sessions are deleted, so the token stops working after this call.
accountRouter.delete("/", requireAuth, async (c) => {
  const current = c.get("user");
  await deleteUserAccount(current.id, "self");
  return c.json({ ok: true });
});

// ── Promotion to reviewer (BPMN 2.3): the user accepts or declines the offer ─────────────

// My pending promotion offer (or null).
accountRouter.get("/promotion", requireAuth, async (c) => {
  const current = c.get("user");
  const offer = (await db.select().from(promotionOffer)
    .where(and(eq(promotionOffer.userId, current.id), eq(promotionOffer.status, "pending")))
    .orderBy(desc(promotionOffer.createdAt)).limit(1))[0];
  return c.json(offer ?? null);
});

async function answerOffer(c: Context<{ Variables: HonoVariables }>, decision: "accepted" | "rejected") {
  const current = c.get("user");
  const id = c.req.param("id") as string;

  const offer = await atomically(["accounts"], async (w) => {
    const found = (await db.select().from(promotionOffer)
      .where(and(eq(promotionOffer.id, id), eq(promotionOffer.userId, current.id))))[0];
    if (!found) return fail(c, 404, "OFFER_NOT_FOUND", "Promotion offer not found");
    if (found.status !== "pending") return fail(c, 409, "OFFER_ALREADY_ANSWERED", "This offer has already been answered");

    w.add(db.update(promotionOffer).set({ status: decision, respondedAt: new Date() }).where(eq(promotionOffer.id, id)));
    const previousRole = (await db.select({ role: user.role }).from(user).where(eq(user.id, current.id)))[0]?.role ?? "user";
    if (decision === "accepted" && previousRole === "user") {
      w.add(
        db.update(user).set({ role: "reviewer" }).where(eq(user.id, current.id)),
        db.insert(roleChangeLog).values({
          id: randomUUID(), targetId: current.id, previousRole, newRole: "reviewer",
          changedAt: new Date(), changedBy: found.offeredBy,
        }),
      );
    }
    return found;
  });
  if (offer instanceof Response) return offer;

  // notification for the person who offered the promotion ("Receive notification about user's decision")
  if (offer.offeredBy) {
    await notify(offer.offeredBy, "promotion_decision", { offerId: id, userId: current.id, decision });
  }
  return c.json({ ok: true, status: decision });
}

accountRouter.post("/promotion/:id/accept", requireAuth, (c) => answerOffer(c, "accepted"));
accountRouter.post("/promotion/:id/reject", requireAuth, (c) => answerOffer(c, "rejected"));

// ── Blocked people: their reviews and comments are missing from this user's lists ────────

accountRouter.get("/blocks", requireAuth, async (c) => c.json(await blocksOf(c.get("user").id)));

accountRouter.post("/blocks/:userId", requireAuth, limitUser("writes"), async (c) => {
  const current = c.get("user");
  const blockedId = c.req.param("userId") as string;
  if (blockedId === current.id) return fail(c, 400, "CANNOT_BLOCK", "You cannot block yourself");
  // only authors of what the block hides; a deleted account too, because its reviews and comments stay on the site
  if (!(await isPublicAuthor(blockedId))) return fail(c, 404, "USER_NOT_FOUND", "User not found");
  await blockUser(current.id, blockedId);
  return c.json({ ok: true });
});

accountRouter.delete("/blocks/:userId", requireAuth, limitUser("writes"), async (c) => {
  await unblockUser(c.get("user").id, c.req.param("userId") as string);
  return c.json({ ok: true });
});

// ── Blocked photo uploaders: their photos are missing from the galleries this user sees. The answers never say who they are ──

accountRouter.get("/photo-blocks", requireAuth, async (c) => c.json(await photoBlocksOf(c.get("user").id)));

accountRouter.post("/photo-blocks", requireAuth, limitUser("writes"), async (c) => {
  const current = c.get("user");
  const photoId = (await c.req.json<{ photoId?: unknown } | null>().catch(() => null))?.photoId;
  if (typeof photoId !== "string" || !photoId) return fail(c, 400, "INVALID_FIELD", "photoId is required", { field: "photoId" });
  const uploaderId = await galleryUploader(photoId);
  if (!uploaderId) return fail(c, 404, "NOT_FOUND", "Not found");
  if (uploaderId === current.id) return fail(c, 400, "CANNOT_BLOCK", "You cannot block yourself");
  return c.json({ ok: true, id: await blockUploader(current.id, uploaderId, photoId) });
});

accountRouter.delete("/photo-blocks/:id", requireAuth, limitUser("writes"), async (c) => {
  await removePhotoBlock(c.get("user").id, c.req.param("id") as string);
  return c.json({ ok: true });
});

// Export of the user's personal data (right of access, GDPR).
accountRouter.get("/export", requireAuth, async (c) => {
  const current = c.get("user");

  const profile = (await db.select({
    id:            user.id,
    name:          user.name,
    email:         user.email,
    username:      user.username,
    role:          user.role,
    emailVerified: user.emailVerified,
    createdAt:     user.createdAt,
  }).from(user).where(eq(user.id, current.id)))[0];

  const favorites = await db.select().from(favorite).where(eq(favorite.userId, current.id));
  const reviews   = await db.select().from(review).where(eq(review.authorId, current.id));
  const cameras   = await db.select().from(camera).where(eq(camera.submitterId, current.id));
  const photos    = await db.select().from(photo).where(eq(photo.uploaderId, current.id));
  const comments  = await db.select().from(reviewComment).where(eq(reviewComment.authorId, current.id));
  const likes     = await db.select().from(reviewLike).where(eq(reviewLike.userId, current.id));
  const notifications = await db.select().from(notification).where(eq(notification.userId, current.id));

  // without resolvedBy: the user doesn't learn who handled the report
  const reports = await db.select({
    id: report.id, targetType: report.targetType, targetId: report.targetId, cameraId: report.cameraId, reason: report.reason, details: report.details,
    status: report.status, createdAt: report.createdAt, resolvedAt: report.resolvedAt,
  }).from(report).where(eq(report.reporterId, current.id));

  c.header("Content-Disposition", 'attachment; filename="mobilens-my-data.json"');
  return c.json({
    exportedAt: new Date().toISOString(),
    profile,
    favorites,
    reviews,
    cameraSubmissions: cameras,
    comments,
    likes,
    notifications,
    reports,
    bugReports: await bugReportsOf(current.id),
    blocks: await blocksOf(current.id),
    photoBlocks: await photoBlocksOf(current.id),
    photos: photos.map(({ storageUrl, ...p }) => ({ ...p, url: p.status === "deleted" ? null : mediaUrl(storageUrl, p.status === "verified") })),
  });
});

export { accountRouter };
