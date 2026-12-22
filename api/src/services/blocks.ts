import { and, desc, eq, notInArray, type SQL } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { db } from "../db/index.js";
import { review, reviewComment, user, userBlock } from "../db/schema.js";

/**
 * Warunek SQL: autor nie jest zablokowany przez oglądającego. Dla niezalogowanego undefined
 * (and() pomija takie warunki), więc publiczne listy się nie zmieniają.
 */
export function notBlockedBy(viewerId: string | null, author: AnySQLiteColumn): SQL | undefined {
  if (!viewerId) return undefined;
  return notInArray(author, db.select({ id: userBlock.blockedId }).from(userBlock).where(eq(userBlock.blockerId, viewerId)));
}

const pair = (blockerId: string, blockedId: string) =>
  and(eq(userBlock.blockerId, blockerId), eq(userBlock.blockedId, blockedId));

export function hasBlocked(blockerId: string, blockedId: string): boolean {
  return db.select({ id: userBlock.blockedId }).from(userBlock).where(pair(blockerId, blockedId)).all().length > 0;
}

/** Czy ktoś ma opublikowaną recenzję albo komentarz, czyli czy jego nazwa i tak jest publiczna. */
export function isPublicAuthor(userId: string): boolean {
  const published = eq(review.status, "published");
  return db.select({ id: review.id }).from(review).where(and(eq(review.authorId, userId), published)).limit(1).all().length > 0
    || db.select({ id: reviewComment.id }).from(reviewComment).innerJoin(review, eq(reviewComment.reviewId, review.id))
      .where(and(eq(reviewComment.authorId, userId), published)).limit(1).all().length > 0;
}

/** Ponowna blokada tej samej osoby niczego nie zmienia. */
export function blockUser(blockerId: string, blockedId: string): void {
  db.insert(userBlock).values({ blockerId, blockedId, createdAt: new Date() }).onConflictDoNothing().run();
}

export function unblockUser(blockerId: string, blockedId: string): void {
  db.delete(userBlock).where(pair(blockerId, blockedId)).run();
}

/** Osoby zablokowane przez użytkownika, ostatnio dodane na górze. */
export function blocksOf(blockerId: string) {
  return db.select({ userId: userBlock.blockedId, name: user.name, createdAt: userBlock.createdAt })
    .from(userBlock).innerJoin(user, eq(userBlock.blockedId, user.id))
    .where(eq(userBlock.blockerId, blockerId))
    .orderBy(desc(userBlock.createdAt), desc(userBlock.blockedId)).all();
}
