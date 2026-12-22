import { and, desc, eq, isNull } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { atomically } from "../db/atomically.js";
import { db } from "../db/index.js";
import { notification } from "../db/schema.js";

/**
 * Typy powiadomień (klient wyświetla treść na podstawie `type` i `payload`):
 *  - promotion_offer    -> użytkownik dostał propozycję awansu na reviewera {offerId, offeredBy}
 *  - promotion_decision -> proponujący dostaje decyzję użytkownika {offerId, userId, decision}
 *  - camera_reviewed    -> moderator rozpatrzył zgłoszenie aparatu {cameraId, smartphoneId, status, reason?}
 *  - review_status      -> zmiana statusu recenzji przez moderację {reviewId, status, reason?}
 *  - role_changed       -> administrator zmienił rolę {previousRole, newRole}
 * Grupowane (NEW_TYPES), wysyłane dopiero przy NEW_NOTIFICATION_TYPES=true, bo starsze aplikacje ich nie znają:
 *  - photo_reviewed     -> moderator zatwierdził albo usunął zdjęcia {smartphoneId, status, count, reason?}
 *  - review_comment     -> ktoś skomentował recenzję {reviewId, commentId, authorName, count}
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
    // powiadomienie nie może zablokować właściwej operacji
    console.error("[notify] failed:", err);
  }
}

const newTypesOn = () => process.env["NEW_NOTIFICATION_TYPES"] === "true";

function parsePayload(text: string): Record<string, unknown> {
  try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; }
}

/**
 * Powiadomienie grupowane: jeśli użytkownik ma nieprzeczytane tego samego typu z tymi samymi wartościami pól `groupBy`,
 * rośnie w nim `count` (reszta pól i data pochodzą z najnowszego zdarzenia), zamiast dodawać kolejne.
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
