import { and, desc, eq, inArray, lt, notInArray } from "drizzle-orm";
import { count, inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import { bugReport, camera, photo, report, review, staffAction, user } from "../db/schema.js";
import { currentPhoneIds } from "./phoneRedirects.js";
import { phoneSummaries } from "./phones.js";

type Row = typeof staffAction.$inferSelect;
export type StaffAction = Row["action"];
export type StaffActionTarget = Row["targetType"];

const KEEP_DAYS = 90; // promised in the privacy policy (frontend-web/src/legal)

// like /admin/bans and /admin/role-log
const ADMIN_ONLY: StaffAction[] = ["user_banned", "user_unbanned", "role_changed", "account_deleted"];

/** Call it once the decision is saved, and not for people's own content. */
export async function logStaffAction(actorId: string, action: StaffAction, targetType: StaffActionTarget, targetId: string): Promise<void> {
  try {
    await db.insert(staffAction).values({ actorId, action, targetType, targetId, createdAt: new Date() });
  } catch (err) {
    // the list is a help for the staff; it must not block the decision itself
    console.error("[staff actions] failed:", err);
  }
}

type Target = { type: StaffActionTarget; id: string; label: string | null; about?: string; reviewId?: string; smartphoneId?: string };

const targetKey = (r: { targetType: string; targetId: string }) => `${r.targetType}:${r.targetId}`;

/** What the actions were about, a map `type:id` -> description. Things that no longer exist are not in it. */
async function targetsOf(rows: Row[]): Promise<Map<string, Target>> {
  const ids = (type: StaffActionTarget) => [...new Set(rows.filter((r) => r.targetType === type).map((r) => r.targetId))];
  const [reports, bugs, reviews, users, photos, cameras] = await Promise.all([
    db.select({ id: report.id, about: report.targetType }).from(report).where(inList(report.id, ids("report"))),
    db.select({ id: bugReport.id, about: bugReport.kind }).from(bugReport).where(inList(bugReport.id, ids("bug"))),
    db.select({ id: review.id, title: review.title }).from(review).where(inList(review.id, ids("review"))),
    db.select({ id: user.id, name: user.name }).from(user).where(and(inList(user.id, ids("user")), eq(user.isDeletedUser, false))),
    db.select({ id: photo.id, phoneId: camera.smartphoneId }).from(photo).innerJoin(camera, eq(photo.cameraId, camera.id))
      .where(inList(photo.id, ids("photo"))),
    db.select({ id: camera.id, phoneId: camera.smartphoneId }).from(camera).where(inList(camera.id, ids("camera"))),
  ]);

  const map = new Map<string, Target>();
  const add = (t: Target) => map.set(`${t.type}:${t.id}`, t);
  for (const r of reports) add({ type: "report", id: r.id, about: r.about, label: null });
  for (const r of bugs)    add({ type: "bug", id: r.id, about: r.about, label: null });
  for (const r of reviews) add({ type: "review", id: r.id, label: r.title, reviewId: r.id });
  for (const r of users)   add({ type: "user", id: r.id, label: r.name });

  // a phone merged after the action: show the one it went to
  const phoneIds = ids("phone");
  const current = await currentPhoneIds(phoneIds);
  const onPhones = [
    ...phoneIds.map((id, i) => ({ type: "phone" as const, id, phoneId: current[i]! })),
    ...photos.map((p) => ({ type: "photo" as const, ...p })),
    ...cameras.map((p) => ({ type: "camera" as const, ...p })),
  ];
  const phones = await phoneSummaries(onPhones.map((t) => t.phoneId));
  for (const { type, id, phoneId } of onPhones) {
    const phone = phones.get(phoneId);
    if (phone) add({ type, id, label: [phone.brandName, phone.modelName].filter(Boolean).join(" "), smartphoneId: phoneId });
  }
  return map;
}

/** Newest first. Bans, roles and deleted accounts only for administrators. */
export async function staffActions({ isAdmin, limit, offset }: { isAdmin: boolean; limit: number; offset: number }) {
  const where = isAdmin ? undefined : notInArray(staffAction.action, ADMIN_ONLY);
  // by id, because many decisions can share one second
  const rows = await db.select().from(staffAction).where(where).orderBy(desc(staffAction.id)).limit(limit).offset(offset);
  const total = await count(staffAction, where);

  const targets = await targetsOf(rows);
  const actorIds = [...new Set(rows.map((r) => r.actorId).filter((id) => id !== null))];
  const actors = new Map((await db.select({ id: user.id, name: user.name }).from(user).where(inList(user.id, actorIds))).map((u) => [u.id, u]));
  return {
    data: rows.map((r) => ({
      id: r.id, action: r.action, createdAt: r.createdAt,
      actor: r.actorId ? actors.get(r.actorId) ?? null : null,
      target: targets.get(targetKey(r)) ?? null,
    })),
    total,
  };
}

/** One batch of old entries; the caller repeats it until nothing is left. */
export function deleteOldStaffActions(now: number, batch: number) {
  return db.delete(staffAction).where(inArray(staffAction.id,
    db.select({ id: staffAction.id }).from(staffAction)
      .where(lt(staffAction.createdAt, new Date(now - KEEP_DAYS * 24 * 3600 * 1000))).limit(batch))).returning({ id: staffAction.id });
}
