import { eq, and, or, sql } from "drizzle-orm";
import { atomically } from "../db/atomically.js";
import { inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import {
  user, session, account, verification, favorite, review, reviewMedia, reviewComment, notification, promotionOffer,
  report, userBlock,
} from "../db/schema.js";
import { deleteFiles } from "./cameraDeletion.js";

const DELETED_NAME = "Deleted Account";

/**
 * "self"  - użytkownik usuwa własne konto: profil jest anonimizowany, a jego
 *           recenzje, komentarze i polubienia zostają przypisane do konta "Deleted Account".
 * "admin" - administrator usuwa konto za naruszenie regulaminu: dodatkowo
 *           kasowane są recenzje i komentarze użytkownika (razem z mediami recenzji)
 *           oraz jego zgłoszenia treści; polubienia i wpisy katalogowe zostają.
 *
 * W obu trybach: sesje, konta logowania (hash hasła, tokeny), tokeny weryfikacyjne
 * i ulubione oraz lista osób, które zablokował, są usuwane. Wpisy katalogowe, zdjęcia/wideo i log zmian ról zostają.
 * Dzienne liczniki (daily_usage) nie zawierają treści i same znikają po tygodniu.
 *
 * Blokady założone na to konto przez innych: w trybie "self" zostają, bo zostają też jego recenzje i komentarze -
 * inaczej usunięcie konta pokazałoby je z powrotem osobom, które ich nie chciały widzieć. W trybie "admin" treści już nie ma.
 * Zgłoszenia w trybie "self" też zostają (zgłaszający to odtąd "Deleted Account"), żeby moderatorzy mogli je rozpatrzyć.
 *
 * Zwraca false, gdy użytkownik nie istnieje.
 */
export async function deleteUserAccount(userId: string, mode: "self" | "admin"): Promise<boolean> {
  // null = nie ma takiego użytkownika
  const files = await atomically(["accounts", "reviews"], async (w): Promise<string[] | null> => {
    const target = (await db.select({ email: user.email }).from(user).where(eq(user.id, userId)))[0];
    if (!target) return null;

    let media: string[] = [];
    if (mode === "admin") {
      const reviews = await db.select({ id: review.id }).from(review).where(eq(review.authorId, userId));
      media = (await db.select({ url: reviewMedia.storageUrl }).from(reviewMedia)
        .where(inList(reviewMedia.reviewId, reviews.map((r) => r.id)))).map((m) => m.url);
      w.add(
        db.delete(review).where(eq(review.authorId, userId)), // review_media znika kaskadowo
        db.delete(reviewComment).where(eq(reviewComment.authorId, userId)),
        db.delete(report).where(eq(report.reporterId, userId)),
        db.delete(userBlock).where(eq(userBlock.blockedId, userId)),
      );
    }

    w.add(
      db.delete(userBlock).where(eq(userBlock.blockerId, userId)),
      // nazwa użytkownika zapisana w cudzych powiadomieniach o komentarzach
      db.update(notification)
        .set({ payload: sql`json_set(${notification.payload}, '$.authorName', ${DELETED_NAME})` })
        .where(and(eq(notification.type, "review_comment"), sql`json_extract(${notification.payload}, '$.authorId') = ${userId}`)),
      db.delete(favorite).where(eq(favorite.userId, userId)),
      db.delete(notification).where(eq(notification.userId, userId)),
      db.update(promotionOffer).set({ status: "cancelled", respondedAt: new Date() })
        .where(and(eq(promotionOffer.userId, userId), eq(promotionOffer.status, "pending"))),
      db.delete(session).where(eq(session.userId, userId)),
      db.delete(account).where(eq(account.userId, userId)),
      db.delete(verification).where(or(eq(verification.identifier, target.email), eq(verification.value, userId))),
      db.update(user).set({
        name:                DELETED_NAME,
        // kolumna email jest NOT NULL + UNIQUE, więc zamiast null dajemy unikalny placeholder
        email:               `deleted+${userId}@mobilens.invalid`,
        emailVerified:       false,
        image:               null,
        username:            null,
        isDeletedUser:       true,
        passwordResetToken:  null,
        resetTokenExpiresAt: null,
        updatedAt:           new Date(),
      }).where(eq(user.id, userId)),
    );
    return media;
  });
  if (!files) return false;

  await deleteFiles(files); // błąd nie cofa usunięcia konta
  return true;
}
