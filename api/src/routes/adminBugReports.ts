import { Hono } from "hono";
import { and, asc, eq, isNull } from "drizzle-orm";
import { count, inList } from "../db/helpers.js";
import { db } from "../db/index.js";
import { bugReport, BUG_REPORT_KINDS, user } from "../db/schema.js";
import { requireRole } from "../middleware/requireAuth.js";
import { fail } from "../lib/errors.js";
import { createIssue, ISSUE_REPOS, type IssueRepo } from "../lib/github.js";
import { limitUser } from "../lib/rateLimit.js";
import { clampPage } from "../lib/requests.js";
import { attachmentsOf } from "../services/bugReports.js";
import { currentPhoneIds } from "../services/phoneRedirects.js";
import { phoneSummaries } from "../services/phones.js";
import { logStaffAction } from "../services/staffActions.js";
import type { HonoVariables } from "../types/honoTypes.js";

const adminBugReportsRouter = new Hono<{ Variables: HonoVariables }>();
adminBugReportsRouter.use("/*", requireRole("moderator"));

const STATUSES = ["open", "resolved", "dismissed"] as const;
const TITLE_MAX = 256; // GitHub's limit
const BODY_MAX = 30_000;

// ?status=open (default) | resolved | dismissed, ?kind=bug | wrong_specs, ?page=, ?limit= (default 20, max 100). Oldest first.
adminBugReportsRouter.get("/", async (c) => {
  const status = (c.req.query("status") ?? "open") as (typeof STATUSES)[number];
  if (!STATUSES.includes(status)) return fail(c, 400, "INVALID_STATUS", `status must be one of: ${STATUSES.join(", ")}`);
  const kind = c.req.query("kind") as (typeof BUG_REPORT_KINDS)[number] | undefined;
  if (kind !== undefined && !BUG_REPORT_KINDS.includes(kind)) {
    return fail(c, 400, "INVALID_FIELD", `kind must be one of: ${BUG_REPORT_KINDS.join(", ")}`, { field: "kind" });
  }
  const { page, limit, offset } = clampPage(c, 20, 100);

  const where = and(eq(bugReport.status, status), kind && eq(bugReport.kind, kind));
  const rows = await db.select().from(bugReport).where(where)
    .orderBy(asc(bugReport.createdAt), asc(bugReport.id)).limit(limit).offset(offset);
  const total = await count(bugReport, where);

  const attachments = await attachmentsOf(rows.map((r) => r.id));
  const people = [...new Set(rows.flatMap((r) => [r.reporterId, r.resolvedBy]).filter((id) => id !== null))];
  const users = new Map((await db.select({ id: user.id, name: user.name, email: user.email, deleted: user.isDeletedUser })
    .from(user).where(inList(user.id, people))).map((u) => [u.id, u]));
  // a phone merged after the report: show the one it went to
  const phoneIds = [...new Set(rows.map((r) => r.phoneId).filter((id) => id !== null))];
  const current = await currentPhoneIds(phoneIds);
  const phones = await phoneSummaries(current);
  const phoneOf = new Map(phoneIds.map((id, i) => [id, phones.get(current[i]!) ?? null]));

  return c.json({
    data: rows.map(({ reporterId, resolvedBy, ...r }) => {
      const reporter = reporterId ? users.get(reporterId) : undefined;
      const closer = resolvedBy ? users.get(resolvedBy) : undefined;
      return {
        ...r,
        reporter: reporter ? { id: reporter.id, name: reporter.name, email: reporter.deleted ? null : reporter.email } : null,
        resolvedBy: closer ? { id: closer.id, name: closer.name } : null,
        phone: r.phoneId ? phoneOf.get(r.phoneId) ?? null : null,
        ...attachments.get(r.id)!,
      };
    }),
    page, limit, total,
  });
});

// Closing a report: { status: "resolved" | "dismissed" }.
adminBugReportsRouter.patch("/:id", limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  const status = (await c.req.json<{ status?: unknown } | null>().catch(() => null))?.status;
  if (status !== "resolved" && status !== "dismissed") {
    return fail(c, 400, "INVALID_STATUS", "status must be resolved or dismissed");
  }
  // the status condition is in the write itself: of two moderators at once only the first closes it
  const closed = await db.update(bugReport).set({ status, resolvedBy: c.get("user").id, resolvedAt: new Date() })
    .where(and(eq(bugReport.id, id), eq(bugReport.status, "open"))).returning({ id: bugReport.id });
  if (closed.length === 0) {
    const exists = (await db.select({ id: bugReport.id }).from(bugReport).where(eq(bugReport.id, id))).length > 0;
    return exists
      ? fail(c, 409, "REPORT_ALREADY_CLOSED", "This report has already been closed")
      : fail(c, 404, "REPORT_NOT_FOUND", "Report not found");
  }
  await logStaffAction(c.get("user").id, `bug_${status}`, "bug", id);
  return c.json({ ok: true, status });
});

// A GitHub issue from a report: { repo, title, body }. Only administrators, because the text leaves Mobilens and may become
// public. Only what the administrator wrote is sent, never the report itself.
adminBugReportsRouter.post("/:id/issue", requireRole("admin"), limitUser("writes"), async (c) => {
  const id = c.req.param("id") as string;
  const input = await c.req.json<{ repo?: unknown; title?: unknown; body?: unknown } | null>().catch(() => null);
  if (!input || typeof input !== "object") return fail(c, 400, "INVALID_BODY", "Request body must be valid JSON");
  const repo = input.repo as IssueRepo;
  if (!ISSUE_REPOS.includes(repo)) return fail(c, 400, "INVALID_FIELD", `repo must be one of: ${ISSUE_REPOS.join(", ")}`, { field: "repo" });
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title || title.length > TITLE_MAX) {
    return fail(c, 400, "INVALID_FIELD", `title must have 1 to ${TITLE_MAX} characters`, { field: "title" });
  }
  const body = input.body ?? "";
  if (typeof body !== "string" || body.length > BODY_MAX) {
    return fail(c, 400, "INVALID_FIELD", `body must be a string of at most ${BODY_MAX} characters`, { field: "body" });
  }

  const report = (await db.select({ issueUrl: bugReport.issueUrl }).from(bugReport).where(eq(bugReport.id, id)))[0];
  if (!report) return fail(c, 404, "REPORT_NOT_FOUND", "Report not found");
  if (report.issueUrl) return fail(c, 409, "ISSUE_EXISTS", "This report already has a GitHub issue", { issueUrl: report.issueUrl });
  const token = process.env["GITHUB_TOKEN"];
  if (!token) return fail(c, 503, "GITHUB_NOT_CONFIGURED", "The connection to GitHub is not configured");

  const issueUrl = await createIssue(token, repo, { title, body });
  if (!issueUrl) return fail(c, 502, "GITHUB_FAILED", "GitHub did not accept the issue. Please try again later.");
  await db.update(bugReport).set({ issueUrl }).where(and(eq(bugReport.id, id), isNull(bugReport.issueUrl)));
  return c.json({ issueUrl }, 201);
});

export { adminBugReportsRouter };
