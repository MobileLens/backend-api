import { and, desc, eq, isNull } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { atomically } from "../db/atomically.js";
import { db } from "../db/index.js";
import { notification } from "../db/schema.js";

/**
 * Notification types (the client builds the text from `type` and `payload`):
 *  - promotion_offer    -> the user was offered a promotion to reviewer {offerId, offeredBy}
 *  - promotion_decision -> the person who offered it gets the user's decision {offerId, userId, decision}
 *  - camera_reviewed    -> a moderator, or agreement of several people, decided about a camera submission {cameraId, smartphoneId, status, reason?}
 *  - review_status      -> moderation changed a review's status {reviewId, status, reason?}
 *  - role_changed       -> an administrator changed the role {previousRole, newRole}
 * Grouped (NEW_TYPES), sent only with NEW_NOTIFICATION_TYPES=true, because older apps don't know them:
 *  - photo_reviewed     -> a moderator approved or deleted photos {smartphoneId, status, count, reason?}
 *  - review_comment     -> someone commented on a review {reviewId, commentId, authorName, count}
 */
export type NotificationType =
  | "promotion_offer" | "promotion_decision" | "camera_reviewed" | "review_status" | "role_changed";
export type GroupedNotificationType = "photo_reviewed" | "review_comment";

export async function notify(userId: string, type: NotificationType, payload: Record<string, unknown>) {
  try {
    await db.insert(notification).values({
      id: randomUUID(), userId, type, payload: JSON.stringify(payload), createdAt: new Date(),
    });
  } catch (err) {
    // a notification must not block the actual operation
    console.error("[notify] failed:", err);
  }
}

const newTypesOn = () => process.env["NEW_NOTIFICATION_TYPES"] === "true";

function parsePayload(text: string): Record<string, unknown> {
  try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; }
}

/**
 * Grouped notification: if the user has an unread one of the same type with the same values of the `groupBy` fields,
 * its `count` grows (the other fields and the date come from the latest event) instead of adding another.
 */
export async function notifyGrouped(
  userId: string, type: GroupedNotificationType, payload: Record<string, unknown>, groupBy: string[],
): Promise<void> {
  if (!newTypesOn()) return;
  try {
    await atomically(["notifications"], async (w) => {
      const same = (await db.select().from(notification)
        .where(and(eq(notification.userId, userId), eq(notification.type, type), isNull(notification.readAt)))
        .orderBy(desc(notification.createdAt)))
        .map((n) => ({ id: n.id, payload: parsePayload(n.payload) }))
        .find((n) => groupBy.every((k) => n.payload[k] === payload[k]));
      if (!same) {
        w.add(db.insert(notification).values({
          id: randomUUID(), userId, type, payload: JSON.stringify({ ...payload, count: 1 }), createdAt: new Date(),
        }));
        return;
      }
      const count = (typeof same.payload["count"] === "number" ? same.payload["count"] : 1) + 1;
      w.add(db.update(notification)
        .set({ payload: JSON.stringify({ ...payload, count }), createdAt: new Date() })
        .where(eq(notification.id, same.id)));
    });
  } catch (err) {
    console.error("[notify] failed:", err);
  }
}
