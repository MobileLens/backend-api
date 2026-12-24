import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startApi } from "./helpers.js";

// The privacy policy: closed reports, ended bans and role changes are kept for 3 years.
const api = await startApi();
after(() => api.close());
const { db, schema } = api;
const { runDailyMaintenance } = await import("../src/services/maintenance.js");

const NOW = Date.parse("2030-06-15T03:17:00Z");
const JUST_OVER = new Date("2027-06-15T03:16:00Z");
const JUST_UNDER = new Date("2027-06-15T03:18:00Z");
const LONG_AGO = new Date("2020-01-01T00:00:00Z");
const FUTURE = new Date("2031-01-01T00:00:00Z");

const admin = await api.createUser({ role: "admin" });
const user = await api.createUser();

async function addReport(values: Partial<typeof schema.report.$inferInsert>) {
  const id = randomUUID();
  await db.insert(schema.report).values({
    id, reporterId: user.id, targetType: "phone", targetId: id, reason: "spam", createdAt: LONG_AGO, ...values,
  });
  return id;
}
async function addBan(values: Partial<typeof schema.userBan.$inferInsert>) {
  const id = randomUUID();
  await db.insert(schema.userBan).values({ id, userId: user.id, reason: "test", createdAt: LONG_AGO, ...values });
  return id;
}
async function addRoleChange(changedAt: Date) {
  const id = randomUUID();
  await db.insert(schema.roleChangeLog).values({ id, targetId: user.id, previousRole: "user", newRole: "reviewer", changedAt });
  return id;
}
const idsIn = async (table: typeof schema.report | typeof schema.userBan | typeof schema.roleChangeLog) =>
  (await db.select({ id: table.id }).from(table)).map((r) => r.id).sort();

test("closed reports go 3 years after they were closed; open ones stay however old", async () => {
  await addReport({ status: "resolved", resolvedAt: JUST_OVER });
  await addReport({ status: "dismissed", resolvedAt: JUST_OVER });
  const kept = [
    await addReport({ status: "resolved", resolvedAt: JUST_UNDER }),
    await addReport({ status: "dismissed", resolvedAt: JUST_UNDER }),
    await addReport({ status: "open" }),
  ];
  assert.equal((await runDailyMaintenance(NOW))["reports"], 2);
  assert.deepEqual(await idsIn(schema.report), kept.sort());
});

test("bans go 3 years after they ended, by expiry or revocation, whichever came first; bans in force stay", async () => {
  await addBan({ expiresAt: JUST_OVER });
  await addBan({ revokedAt: JUST_OVER });                          // was permanent
  await addBan({ revokedAt: JUST_OVER, expiresAt: FUTURE });       // revoked early
  await addBan({ expiresAt: JUST_OVER, revokedAt: JUST_UNDER });   // had already expired when it was revoked
  const kept = [
    await addBan({ expiresAt: JUST_UNDER }),
    await addBan({ revokedAt: JUST_UNDER }),
    await addBan({ revokedAt: JUST_UNDER, expiresAt: FUTURE }),
    await addBan({}),                                              // permanent
    await addBan({ expiresAt: FUTURE }),
  ];
  assert.equal((await runDailyMaintenance(NOW))["bans"], 4);
  assert.deepEqual(await idsIn(schema.userBan), kept.sort());
});

test("role changes go after 3 years, and the user's role stays", async () => {
  await addRoleChange(JUST_OVER);
  const kept = [await addRoleChange(JUST_UNDER)];
  assert.equal((await runDailyMaintenance(NOW))["roleChanges"], 1);
  assert.deepEqual(await idsIn(schema.roleChangeLog), kept);
  assert.equal((await db.select().from(schema.user)).find((u) => u.id === admin.id)!.role, "admin");
});

test("years are calendar years: on 29 February nothing goes a day early", async () => {
  const leapDay = Date.parse("2032-02-29T03:17:00Z");
  await db.delete(schema.roleChangeLog);
  await addRoleChange(new Date("2029-02-28T03:16:00Z"));
  const kept = [await addRoleChange(new Date("2029-02-28T03:18:00Z")), await addRoleChange(new Date("2029-03-01T00:00:00Z"))];
  assert.equal((await runDailyMaintenance(leapDay))["roleChanges"], 1);
  assert.deepEqual(await idsIn(schema.roleChangeLog), kept.sort());
});

test("what the API itself records is deleted after 3 years, and not before", async () => {
  for (const table of [schema.report, schema.userBan, schema.roleChangeLog]) await db.delete(table);
  const mod = await api.createUser({ role: "admin" }), target = await api.createUser(), phone = await api.createPhone(mod.id);
  const ok = async (method: string, path: string, token: string, body?: object) => {
    const r = await api.request(method, path, { token, body });
    assert.ok(r.status < 300, `${method} ${path}: ${r.status} ${r.text}`);
    return r.body;
  };
  const { id } = await ok("POST", "/api/reports", target.token, { targetType: "phone", targetId: phone.id, reason: "spam" });
  await ok("PATCH", `/api/admin/reports/${id}`, mod.token, { status: "resolved" });
  await ok("PATCH", `/api/admin/users/${target.id}/role`, mod.token, { role: "moderator" }); // reviewer would only be offered
  await ok("POST", `/api/admin/users/${target.id}/ban`, mod.token, { reason: "test" });
  await ok("DELETE", `/api/admin/users/${target.id}/ban`, mod.token);

  const counts = async () => [(await idsIn(schema.report)).length, (await idsIn(schema.userBan)).length, (await idsIn(schema.roleChangeLog)).length];
  const inThreeYears = (days: number) => { const d = new Date(); d.setUTCFullYear(d.getUTCFullYear() + 3); return d.getTime() + days * 24 * 3600 * 1000; };
  await runDailyMaintenance(inThreeYears(-2));
  assert.deepEqual(await counts(), [1, 1, 1]);
  await runDailyMaintenance(inThreeYears(2));
  assert.deepEqual(await counts(), [0, 0, 0]);
});
