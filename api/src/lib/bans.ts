import { and, eq, gt, isNull, or } from "drizzle-orm";
import { db } from "../db/index.js";
import { userBan } from "../db/schema.js";

/** An active ban: not lifted and (without an end date or not yet expired). */
export async function getActiveBan(userId: string) {
  const rows = await db.select().from(userBan)
    .where(and(
      eq(userBan.userId, userId),
      isNull(userBan.revokedAt),
      or(isNull(userBan.expiresAt), gt(userBan.expiresAt, new Date())),
    ))
    .limit(1);
  return rows[0] ?? null;
}

/** Ban fields added to the USER_BANNED error. */
export function banDetails(ban: { reason: string; expiresAt: Date | null }) {
  return { reason: ban.reason, expiresAt: ban.expiresAt?.toISOString() ?? null };
}
