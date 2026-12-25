import { eq, and, or, sql } from "drizzle-orm";
import { atomically } from "../db/atomically.js";
import { inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import {
  user, session, account, verification, favorite, review, reviewMedia, reviewComment, notification, promotionOffer,
  photoBlock, report, userBlock, bugReport,
} from "../db/schema.js";
import { filesOfReports } from "./bugReports.js";
import { deleteFiles } from "./cameraDeletion.js";

const DELETED_NAME = "Deleted Account";

/**
 * "self"  - the user deletes their own account: the profile is anonymised, and their
 *           reviews, comments and likes stay assigned to the account "Deleted Account".
 * "admin" - an administrator deletes the account for breaking the rules: additionally,
 *           the user's reviews and comments (with the reviews' media), their content
 *           reports and bug reports (with files) are deleted; likes and catalogue entries stay.
 *
 * In both modes: sessions, sign-in accounts (password hash, tokens), verification tokens,
 * favourites and the lists of people and photo uploaders they blocked are deleted. Catalogue entries, photos and the role change log stay.
 * Daily counters (daily_usage) hold no content and disappear by themselves after a week.
 *
 * Blocks others put on this account: in "self" mode they stay, because its reviews and comments stay too;
 * otherwise deleting the account would show them again to people who didn't want to see them. In "admin" mode the content is gone.
 * Blocks of this account's gallery photos stay in both modes, as the photos do.
 * Reports also stay in "self" mode (the reporter is then "Deleted Account"), so that moderators can handle them.
 *
 * Returns false when the user doesn't exist.
 */
export async function deleteUserAccount(userId: string, mode: "self" | "admin"): Promise<boolean> {
  // null = there is no such user
  const files = await atomically(["accounts", "reviews"], async (w): Promise<string[] | null> => {
    const target = (await db.select({ email: user.email }).from(user).where(eq(user.id, userId)))[0];
    if (!target) return null;

    let media: string[] = [];
    if (mode === "admin") {
      const reviews = await db.select({ id: review.id }).from(review).where(eq(review.authorId, userId));
      media = (await db.select({ url: reviewMedia.storageUrl }).from(reviewMedia)
        .where(inList(reviewMedia.reviewId, reviews.map((r) => r.id)))).map((m) => m.url);
      const bugReports = await db.select({ id: bugReport.id }).from(bugReport).where(eq(bugReport.reporterId, userId));
      media.push(...(await filesOfReports(bugReports.map((r) => r.id))).map((f) => f.storageUrl));
      w.add(
        db.delete(review).where(eq(review.authorId, userId)), // review_media is deleted by cascade
        db.delete(reviewComment).where(eq(reviewComment.authorId, userId)),
        db.delete(report).where(eq(report.reporterId, userId)),
        db.delete(bugReport).where(eq(bugReport.reporterId, userId)), // bug_report_file is deleted by cascade
        db.delete(userBlock).where(eq(userBlock.blockedId, userId)),
      );
    }

    w.add(
      db.delete(userBlock).where(eq(userBlock.blockerId, userId)),
      db.delete(photoBlock).where(eq(photoBlock.blockerId, userId)),
      // the user's name saved in other people's notifications about comments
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
        // the email column is NOT NULL + UNIQUE, so instead of null we use a unique placeholder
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

  await deleteFiles(files); // an error doesn't undo the deletion of the account
  return true;
}
