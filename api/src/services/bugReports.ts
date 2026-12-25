import { and, asc, eq, inArray, lt, ne } from "drizzle-orm";
import { inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import { bugReport, bugReportFile } from "../db/schema.js";
import { signedUrl } from "../lib/storage.js";
import { deleteFiles } from "./cameraDeletion.js";

const BATCH = 100; // each file is several operations on R2

export const filesOfReports = (ids: string[]) =>
  db.select().from(bugReportFile).where(inList(bugReportFile.reportId, ids)).orderBy(asc(bugReportFile.position));

/** Signed links to the files of reports, a map report id -> links. Only for staff and the report's author. */
export async function attachmentsOf(ids: string[]) {
  const files = await filesOfReports(ids);
  return new Map(ids.map((id) => {
    const own = files.filter((f) => f.reportId === id);
    return [id, {
      screenshots: own.filter((f) => f.kind === "screenshot").map((f) => ({ position: f.position, url: signedUrl(f.storageUrl) })),
      cameraReportUrl: signedUrl(own.find((f) => f.kind === "camera_report")?.storageUrl ?? null),
    }];
  }));
}

/** A user's own reports for their data export; without who handled them and where. */
export async function bugReportsOf(userId: string) {
  const rows = await db.select().from(bugReport).where(eq(bugReport.reporterId, userId)).orderBy(asc(bugReport.createdAt));
  const attachments = await attachmentsOf(rows.map((r) => r.id));
  return rows.map(({ reporterId: _, contactEmail: __, resolvedBy: ___, issueUrl: ____, ...r }) => ({ ...r, ...attachments.get(r.id)! }));
}

/** Deletes reports closed before `cutoff`, with their files. Open ones are still waiting for someone, so they stay. */
export async function deleteOldBugReports(cutoff: Date): Promise<number> {
  let removed = 0;
  for (;;) {
    const ids = (await db.select({ id: bugReport.id }).from(bugReport)
      .where(and(ne(bugReport.status, "open"), lt(bugReport.resolvedAt, cutoff))).limit(BATCH)).map((r) => r.id);
    if (ids.length === 0) return removed;
    const files = await filesOfReports(ids);
    await db.delete(bugReport).where(inArray(bugReport.id, ids));
    await deleteFiles(files.map((f) => f.storageUrl));
    removed += ids.length;
  }
}
