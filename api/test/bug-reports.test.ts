import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { eq } from "drizzle-orm";
import { startApi } from "./helpers.js";

// Reports about Mobilens itself: anyone sends one, staff handle it, an administrator can turn it into a GitHub issue.
const api = await startApi();
after(() => api.close());
const { db, schema } = api;
const { signedUrl } = await import("../src/lib/storage.js");
const { signUploadToken } = await import("../src/lib/uploadToken.js");
const { runDailyMaintenance } = await import("../src/services/maintenance.js");

const MB = 1024 * 1024;
const REPORTS = "/api/bug-reports";
const ADMIN = "/api/admin/bug-reports";
const description = "The phone page stays empty";

const user = await api.createUser();
const moderator = await api.createUser({ role: "moderator" });
const admin = await api.createUser({ role: "admin" });
beforeEach(() => api.resetLimits());

type Opts = Parameters<typeof api.request>[2];
const send = (body: object = {}, opts: Opts = {}) =>
  api.request("POST", REPORTS, { ...opts, body: { source: "android", description, ...body } });
const rowOf = async (id: string) => (await db.select().from(schema.bugReport).where(eq(schema.bugReport.id, id)))[0];
const filesOf = (id: string) => db.select().from(schema.bugReportFile).where(eq(schema.bugReportFile.reportId, id));
async function sent(body: object = {}, opts: Opts = {}): Promise<{ id: string; uploadToken: string }> {
  const r = await send(body, opts);
  assert.equal(r.status, 201, r.text);
  return r.body;
}
const upload = (id: string, what: string, token: string | null, body: FormData, headers: Record<string, string> = {}) =>
  api.request("POST", `/api/upload/bug-reports/${id}/${what}`, { body, headers: { ...(token && { "X-Upload-Token": token }), ...headers } });
const text = (content: string | Uint8Array) => api.form(typeof content === "string" ? Buffer.from(content) : content, {}, "camera-report.txt");
const list = async (query = "") => (await api.request("GET", `${ADMIN}${query}`, { token: moderator.token })).body;
const inList = async (id: string, status = "open") =>
  (await list(`?status=${status}&limit=100`)).data.find((r: { id: string }) => r.id === id);
const local = (url: string) => url.replace("http://localhost:3000", "");
const storedFor = async (id: string) => (await api.storedFiles()).filter((f) => f.startsWith(`bug-reports/${id}/`));

// ── Sending ──────────────────────────────────────────────────────────────────

test("a guest sends a bug report with an address for contact", async () => {
  const r = await send({
    source: "web", contactEmail: " guest@example.com ", appVersion: "abc123", system: "Firefox 140", device: "PC", page: "/phones", crash: "TypeError: x",
  });
  assert.equal(r.status, 201);
  assert.deepEqual(Object.keys(r.body).sort(), ["id", "uploadToken"]);
  const row = (await rowOf(r.body.id))!;
  assert.deepEqual(
    [row.kind, row.reporterId, row.contactEmail, row.source, row.description, row.appVersion, row.system, row.device, row.page, row.crash, row.status],
    ["bug", null, "guest@example.com", "web", description, "abc123", "Firefox 140", "PC", "/phones", "TypeError: x", "open"]);
});

test("a signed-in user is the reporter, and an address sent with the report is ignored, even an invalid one", async () => {
  const { id } = await sent({ contactEmail: "not an address" }, { token: user.token });
  const row = (await rowOf(id))!;
  assert.deepEqual([row.reporterId, row.contactEmail], [user.id, null]);
});

test("a banned user and one with an invalid session count as guests", async () => {
  const banned = await api.createUser();
  await db.insert(schema.userBan).values({ id: randomUUID(), userId: banned.id, reason: "test", createdAt: new Date() });
  for (const token of [banned.token, "invalid"]) {
    const { id } = await sent({ contactEmail: "me@example.com" }, { token });
    const row = (await rowOf(id))!;
    assert.deepEqual([row.reporterId, row.contactEmail], [null, "me@example.com"]);
  }
});

test("a wrong-specs report has the phone and lens, and comes only from the apps", async () => {
  for (const source of ["android", "ios"]) {
    const { id } = await sent({ source, kind: "wrong_specs", phoneId: "some-phone", lens: "Ultrawide 0.6x" });
    const row = (await rowOf(id))!;
    assert.deepEqual([row.kind, row.phoneId, row.lens], ["wrong_specs", "some-phone", "Ultrawide 0.6x"]);
  }
  const web = await send({ source: "web", kind: "wrong_specs" });
  assert.deepEqual([web.status, web.body.code, web.body.field], [400, "INVALID_FIELD", "kind"]);
});

test("invalid fields are refused by name, and limits of length are exact", async () => {
  const limits = { crash: 20_000, system: 300, page: 300, device: 200, lens: 200, appVersion: 100, phoneId: 64 };
  const bad: [string, unknown][] = [
    ["kind", "idea"], ["source", undefined], ["source", "windows"], ["description", undefined], ["description", 5], ["description", "  too short  "],
    ["description", "x".repeat(2001)], ["contactEmail", "nobody"], ["contactEmail", "a b@example.com"], ["contactEmail", `${"a".repeat(250)}@example.com`],
    ...Object.entries(limits).flatMap(([field, max]): [string, unknown][] => [[field, "x".repeat(max + 1)], [field, 7]]),
  ];
  for (const [field, value] of bad) {
    const r = await send({ [field]: value });
    assert.deepEqual([r.status, r.body.code, r.body.field], [400, "INVALID_FIELD", field], `${field}: ${String(value).slice(0, 30)}`);
  }
  await sent({ description: "x".repeat(2000), ...Object.fromEntries(Object.entries(limits).map(([field, max]) => [field, "x".repeat(max)])) });
  const { id } = await sent({ description: "x".repeat(10), contactEmail: "", page: null, crash: "  " });
  const row = (await rowOf(id))!;
  assert.deepEqual([row.contactEmail, row.page, row.crash], [null, null, null]);

  for (const body of ["{", "null", "[]"]) {
    assert.equal((await api.request("POST", REPORTS, { body })).body.code, "INVALID_BODY", body);
  }
});

test("query strings are cut from the page and the crash details, and line numbers stay", async () => {
  const { id } = await sent({
    page: "/reset-password?token=secret-1",
    crash: [
      "Error: GET https://api.mobilens.tech/api/media/private/photos/a.jpg?exp=1&sig=secret-2 failed",
      "    at f (https://mobilens.tech/assets/index-a1b2.js?v=secret-3:12:345)",
      "    at g (https://mobilens.tech/assets/index-a1b2.js:7:8)",
      '    path "/api/auth/verify-email?token=secret-4", page https://mobilens.tech/#access_token=secret-5',
      "    is it null? yes",
    ].join("\n"),
  });
  const row = (await rowOf(id))!;
  assert.equal(row.page, "/reset-password");
  assert.doesNotMatch(row.crash!, /secret/);
  assert.equal(row.crash, [
    "Error: GET https://api.mobilens.tech/api/media/private/photos/a.jpg failed",
    "    at f (https://mobilens.tech/assets/index-a1b2.js:12:345)",
    "    at g (https://mobilens.tech/assets/index-a1b2.js:7:8)",
    '    path "/api/auth/verify-email", page https://mobilens.tech/',
    "    is it null? yes",
  ].join("\n"));
});

// ── Limits ───────────────────────────────────────────────────────────────────

test("a guest can send 5 reports an hour from one address; refused ones and other addresses don't count", async () => {
  const ip = "203.0.113.7";
  for (let i = 0; i < 6; i++) assert.equal((await send({ description: "" }, { ip })).status, 400);
  const all = await Promise.all(Array.from({ length: 7 }, () => send({}, { ip })));
  assert.deepEqual(all.map((r) => r.status).sort(), [201, 201, 201, 201, 201, 429, 429]);
  const refused = all.find((r) => r.status === 429)!;
  assert.equal(refused.body.code, "RATE_LIMITED");
  assert.ok(Number(refused.headers.get("Retry-After")) > 60);
  assert.equal((await send({}, { ip: "203.0.113.8" })).status, 201);
  assert.equal((await send({}, { ip, token: user.token })).status, 201); // signed in: the limit per user
});

test("a user can send 20 reports a day; refused ones don't count", async () => {
  const someone = await api.createUser();
  await send({ description: "" }, { token: someone.token });
  for (let i = 0; i < 20; i++) assert.equal((await send({}, { token: someone.token })).status, 201);
  assert.equal((await send({}, { token: someone.token })).status, 429);
});

// ── Attachments ──────────────────────────────────────────────────────────────

test("screenshots are saved without metadata, and only staff get links to them", async () => {
  const { id, uploadToken } = await sent();
  const withExif = await sharp({ create: { width: 40, height: 30, channels: 3, background: "#336699" } })
    .withExif({ IFD0: { Make: "SecretMake", Artist: "Jan Kowalski" } }).jpeg().toBuffer();
  assert.ok(withExif.includes("SecretMake"));
  const r = await upload(id, "screenshots/1", uploadToken, api.form(withExif));
  assert.deepEqual([r.status, r.body], [201, { ok: true }]);
  const png = await sharp({ create: { width: 40, height: 30, channels: 3, background: "#336699" } }).png().toBuffer();
  assert.equal((await upload(id, "screenshots/3", uploadToken, api.form(png))).status, 201);

  const report = await inList(id);
  assert.deepEqual(report.screenshots.map((s: { position: number }) => s.position), [1, 3]);
  const file = await api.request("GET", local(report.screenshots[0].url));
  assert.deepEqual([file.status, file.headers.get("Content-Type")], [200, "image/jpeg"]);
  assert.doesNotMatch(file.text, /SecretMake|Kowalski/);

  for (const key of await storedFor(id)) assert.equal((await api.request("GET", `/media/${key}`)).status, 404, key);
});

test("a camera report is saved as text that a browser shows but doesn't run", async () => {
  const { id, uploadToken } = await sent({ kind: "wrong_specs" });
  const content = "Ogniskowa: 6,9 mm – zażółć\n<script>alert(1)</script>\n";
  assert.equal((await upload(id, "camera-report", uploadToken, text(content))).status, 201);
  const report = await inList(id);
  const file = await api.request("GET", local(report.cameraReportUrl));
  assert.deepEqual([file.status, file.text, file.headers.get("Content-Type"), file.headers.get("X-Content-Type-Options")],
    [200, content, "text/plain; charset=utf-8", "nosniff"]);
  assert.equal((await api.request("GET", `/media/${(await storedFor(id))[0]}`)).status, 404);
});

test("the upload token is needed, for this report only and for an hour", async () => {
  const a = await sent(), b = await sent();
  const now = Date.now();
  const valid = a.uploadToken.split(".");
  const mediaLink = new URL(signedUrl(`storage://photos/${a.id}`)!);
  const bad: [string, string | null][] = [
    ["none", null], ["empty", ""], ["another report's", b.uploadToken], ["expired", signUploadToken(a.id, now - 61 * 60_000)],
    ["later expiry", `${Number(valid[0]) + 60}.${valid[1]}`], ["forged", `${valid[0]}.${"0".repeat(64)}`], ["not a token", "abc"],
    ["a media link's signature", `${mediaLink.searchParams.get("exp")}.${mediaLink.searchParams.get("sig")}`],
  ];
  for (const [what, token] of bad) {
    for (const [path, body] of [["screenshots/1", api.form(await api.jpeg())], ["camera-report", text("x")]] as const) {
      const r = await upload(a.id, path, token, body);
      assert.deepEqual([r.status, r.body.code], [403, "INVALID_UPLOAD_TOKEN"], `${what}, ${path}`);
    }
  }
  assert.equal((await upload(a.id, "camera-report", signUploadToken(a.id, now - 59 * 60_000), text("x"))).status, 201);
  // signed in or not makes no difference
  assert.equal((await api.request("POST", `/api/upload/bug-reports/${a.id}/screenshots/1`, { token: admin.token, body: api.form(await api.jpeg()) })).status, 403);
});

test("the browser may send the upload token from the website", async () => {
  const r = await api.request("OPTIONS", `/api/upload/bug-reports/x/screenshots/1`, {
    headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-upload-token" },
  });
  assert.match(r.headers.get("Access-Control-Allow-Headers") ?? "", /X-Upload-Token/i);
});

test("a report that is gone answers 404 and leaves no file", async () => {
  const id = randomUUID();
  const r = await upload(id, "screenshots/1", signUploadToken(id), api.form(await api.jpeg()));
  assert.deepEqual([r.status, r.body.code], [404, "REPORT_NOT_FOUND"]);
  assert.deepEqual(await storedFor(id), []);
});

test("there are 3 places for screenshots and one for a camera report", async () => {
  const { id, uploadToken } = await sent();
  for (const position of ["0", "4", "1.5", "-1", "x", "01"]) {
    const r = await upload(id, `screenshots/${position}`, uploadToken, api.form(await api.jpeg()));
    assert.deepEqual([r.status, r.body.code, r.body.field], [400, "INVALID_FIELD", "position"], position);
  }
  // a retry after a lost answer succeeds and keeps the first file
  assert.equal((await upload(id, "camera-report", uploadToken, text("first"))).status, 201);
  assert.equal((await upload(id, "camera-report", uploadToken, text("second"))).status, 200);
  assert.equal((await api.request("GET", local((await inList(id)).cameraReportUrl))).text, "first");
  assert.equal((await storedFor(id)).length, 1);
});

test("the same place filled twice at once keeps one file", async () => {
  const { id, uploadToken } = await sent();
  const file = await api.jpeg();
  const both = await Promise.all([1, 2].map(() => upload(id, "screenshots/2", uploadToken, api.form(file))));
  assert.ok(both.every((r) => r.status === 200 || r.status === 201), both.map((r) => r.text).join());
  assert.equal((await filesOf(id)).length, 1);
  assert.equal((await storedFor(id)).length, 1);
});

test("only JPEG, PNG and WebP screenshots, undamaged and up to 10 MB", async () => {
  const { id, uploadToken } = await sent();
  const gif = await sharp({ create: { width: 4, height: 4, channels: 3, background: "red" } }).gif().toBuffer();
  const heic = Buffer.alloc(64); heic.writeUInt32BE(24, 0); heic.write("ftypheic", 4, "ascii");
  for (const file of [gif, heic, Buffer.from("text")]) {
    const r = await upload(id, "screenshots/1", uploadToken, api.form(file));
    assert.deepEqual([r.status, r.body.code], [400, "UNSUPPORTED_MEDIA_TYPE"]);
  }
  const damaged = await upload(id, "screenshots/1", uploadToken, api.form((await api.jpeg()).subarray(0, 100)));
  assert.deepEqual([damaged.status, damaged.body.code], [400, "INVALID_IMAGE"]);

  const jpeg = await api.jpeg();
  const padded = (bytes: number) => { const f = Buffer.alloc(bytes); jpeg.copy(f); return f; };
  const large = await upload(id, "screenshots/1", uploadToken, api.form(padded(10 * MB + 1)));
  assert.deepEqual([large.status, large.body.code], [413, "FILE_TOO_LARGE"]);
  const announced = await upload(id, "screenshots/1", uploadToken, api.form(jpeg), { "Content-Length": String(12 * MB) });
  assert.deepEqual([announced.status, announced.body.code], [413, "FILE_TOO_LARGE"]);
  assert.deepEqual(await storedFor(id), []);
  assert.equal((await upload(id, "screenshots/1", uploadToken, api.form(padded(10 * MB)))).status, 201);
});

test("a camera report must be text of at most 2 MB", async () => {
  const { id, uploadToken } = await sent();
  for (const file of [await api.jpeg(), Buffer.from([0x61, 0xff, 0x62]), Buffer.from("a\0b")]) {
    const r = await upload(id, "camera-report", uploadToken, text(file));
    assert.deepEqual([r.status, r.body.code], [400, "UNSUPPORTED_MEDIA_TYPE"]);
  }
  assert.equal((await upload(id, "camera-report", uploadToken, text(""))).body.code, "FILE_REQUIRED");
  const large = await upload(id, "camera-report", uploadToken, text("x".repeat(2 * MB + 1)));
  assert.deepEqual([large.status, large.body.code], [413, "FILE_TOO_LARGE"]);
  assert.deepEqual(await storedFor(id), []);
  assert.equal((await upload(id, "camera-report", uploadToken, text("x".repeat(2 * MB)))).status, 201);
  assert.deepEqual((await api.storedFiles()).filter((f) => f.startsWith("tmp/")), []);
});

// ── Staff ────────────────────────────────────────────────────────────────────

test("the list is for moderators; issues are for administrators", async () => {
  const { id } = await sent();
  for (const [token, status] of [[undefined, 401], [user.token, 403], [moderator.token, 200], [admin.token, 200]] as const) {
    assert.equal((await api.request("GET", ADMIN, { token })).status, status);
  }
  assert.equal((await api.request("PATCH", `${ADMIN}/${id}`, { token: user.token, body: { status: "resolved" } })).status, 403);
  const issue = { repo: "android-app", title: "T", body: "B" };
  assert.equal((await api.request("POST", `${ADMIN}/${id}/issue`, { token: moderator.token, body: issue })).status, 403);
});

test("the list shows the oldest first, with the reporter, and filters by status and kind", async () => {
  await db.delete(schema.bugReport);
  const phone = await api.createPhone(admin.id, { modelName: "Galaxy S25" });
  const first = await sent({ kind: "wrong_specs", phoneId: phone.id, lens: "Main" }, { token: user.token });
  const second = await sent({ contactEmail: "guest@example.com" });
  const third = await sent({ phoneId: "gone" });
  for (const [i, { id }] of [first, second, third].entries()) {
    await db.update(schema.bugReport).set({ createdAt: new Date(1_700_000_000_000 + i * 1000) }).where(eq(schema.bugReport.id, id));
  }
  const all = await list();
  assert.deepEqual([all.data.map((r: { id: string }) => r.id), all.total, all.page], [[first.id, second.id, third.id], 3, 1]);
  const [a, b, c] = all.data;
  assert.deepEqual(a.reporter, { id: user.id, name: user.name, email: user.email });
  assert.deepEqual([a.phone.id, a.phone.modelName, a.lens, a.kind, a.screenshots, a.cameraReportUrl], [phone.id, "Galaxy S25", "Main", "wrong_specs", [], null]);
  assert.deepEqual([b.reporter, b.contactEmail, b.phone], [null, "guest@example.com", null]);
  assert.equal(c.phone, null);
  assert.deepEqual((await list("?kind=wrong_specs")).data.map((r: { id: string }) => r.id), [first.id]);
  assert.deepEqual([(await list("?kind=bug")).total, (await list("?status=resolved")).total, (await list("?limit=1&page=2")).data[0].id], [2, 0, second.id]);
  assert.equal((await list("?status=new")).code, "INVALID_STATUS");
  assert.deepEqual([(await list("?kind=idea")).code, (await list("?kind=idea")).field], ["INVALID_FIELD", "kind"]);
});

test("a report about a phone merged later shows the phone it went to", async () => {
  const from = await api.createPhone(admin.id), to = await api.createPhone(admin.id);
  const { id } = await sent({ phoneId: from.id });
  await db.insert(schema.smartphoneRedirect).values({ oldId: from.id, smartphoneId: to.id, createdAt: new Date() });
  assert.equal((await inList(id)).phone.id, to.id);
});

test("a report is closed once", async () => {
  const { id } = await sent();
  const close = (status: unknown, target = id) => api.request("PATCH", `${ADMIN}/${target}`, { token: moderator.token, body: { status } });
  for (const status of ["open", "other", undefined]) assert.equal((await close(status)).body.code, "INVALID_STATUS");
  const both = await Promise.all([close("resolved"), close("resolved")]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await close("dismissed")).body.code, "REPORT_ALREADY_CLOSED");
  assert.equal((await close("resolved", randomUUID())).body.code, "REPORT_NOT_FOUND");
  const closed = await inList(id, "resolved");
  assert.deepEqual([closed.status, closed.resolvedBy], ["resolved", { id: moderator.id, name: moderator.name }]);
  assert.ok(closed.resolvedAt);
});

// ── GitHub ───────────────────────────────────────────────────────────────────

/** Runs `run` with GitHub answering `answer`, and returns the requests it got. */
async function withGitHub(answer: () => Response | Promise<Response>, run: () => Promise<void>) {
  const calls: { url: string; headers: Headers; body: unknown }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    return answer();
  }) as typeof fetch;
  process.env["GITHUB_TOKEN"] = "github-secret";
  try { await run(); }
  finally { globalThis.fetch = real; delete process.env["GITHUB_TOKEN"]; }
  return calls;
}
const export_ = (id: string, body: object = {}) => api.request("POST", `${ADMIN}/${id}/issue`, {
  token: admin.token, body: { repo: "android-app", title: " Empty phone page ", body: "Steps…", ...body },
});
const ISSUE_URL = "https://github.com/MobileLens/android-app/issues/12";
const created = () => Response.json({ html_url: ISSUE_URL }, { status: 201 });

test("an administrator makes a GitHub issue once, with only the text they wrote", async () => {
  const { id } = await sent({ contactEmail: "guest@example.com", crash: "SecretCrash" });
  const calls = await withGitHub(created, async () => {
    const r = await export_(id);
    assert.deepEqual([r.status, r.body], [201, { issueUrl: ISSUE_URL }]);
    const again = await export_(id);
    assert.deepEqual([again.status, again.body.code, again.body.issueUrl], [409, "ISSUE_EXISTS", ISSUE_URL]);
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://api.github.com/repos/MobileLens/android-app/issues");
  assert.deepEqual(calls[0]!.body, { title: "Empty phone page", body: "Steps…" });
  assert.equal(calls[0]!.headers.get("Authorization"), "Bearer github-secret");
  assert.ok(calls[0]!.headers.get("User-Agent"));
  const report = await inList(id);
  assert.deepEqual([report.issueUrl, report.status], [ISSUE_URL, "open"]);
});

test("a wrong issue is refused before GitHub is asked", async () => {
  const { id } = await sent();
  const calls = await withGitHub(created, async () => {
    for (const [field, value] of [["repo", "other"], ["repo", "../x"], ["repo", undefined], ["title", " "], ["title", "x".repeat(257)], ["body", 5], ["body", "x".repeat(30_001)]] as const) {
      const r = await export_(id, { [field]: value });
      assert.deepEqual([r.status, r.body.code, r.body.field], [400, "INVALID_FIELD", field]);
    }
    assert.equal((await export_(randomUUID())).body.code, "REPORT_NOT_FOUND");
  });
  assert.equal(calls.length, 0);
});

test("a GitHub failure or a missing token saves nothing, and the token never gets into the log", async () => {
  const { id } = await sent();
  const failures = [
    () => new Response("no", { status: 403 }), () => { throw new Error("network"); },
    () => new Response("not json", { status: 201 }), () => Response.json({ html_url: "https://evil.example/1" }, { status: 201 }),
  ];
  for (const failure of failures) {
    await withGitHub(failure, async () => {
      const r = await export_(id);
      assert.deepEqual([r.status, r.body.code], [502, "GITHUB_FAILED"]);
    });
  }
  const unset = await export_(id);
  assert.deepEqual([unset.status, unset.body.code], [503, "GITHUB_NOT_CONFIGURED"]);
  assert.equal((await rowOf(id))!.issueUrl, null);
  assert.ok(!api.logs.some((l) => l.includes("github-secret")));
});

// ── Users' data ──────────────────────────────────────────────────────────────

test("the data export has the user's bug reports with their files, without who handled them", async () => {
  const someone = await api.createUser();
  const { id, uploadToken } = await sent({ kind: "wrong_specs", lens: "Main" }, { token: someone.token });
  await upload(id, "camera-report", uploadToken, text("cameras"));
  await sent({}, { token: user.token });
  await api.request("PATCH", `${ADMIN}/${id}`, { token: moderator.token, body: { status: "resolved" } });
  const { bugReports } = (await api.request("GET", "/api/account/export", { token: someone.token })).body;
  assert.equal(bugReports.length, 1);
  const [r] = bugReports;
  assert.deepEqual([r.id, r.kind, r.description, r.lens, r.status], [id, "wrong_specs", description, "Main", "resolved"]);
  assert.ok(!("resolvedBy" in r) && !("issueUrl" in r));
  assert.equal((await api.request("GET", local(r.cameraReportUrl))).text, "cameras");
});

test("reports stay when their author deletes the account, without a name or address", async () => {
  const someone = await api.createUser();
  const { id } = await sent({}, { token: someone.token });
  assert.equal((await api.request("DELETE", "/api/account", { token: someone.token })).status, 200);
  assert.deepEqual((await inList(id)).reporter, { id: someone.id, name: "Deleted Account", email: null });
});

test("reports and their files go with an account deleted by an administrator", async () => {
  const someone = await api.createUser();
  const { id, uploadToken } = await sent({}, { token: someone.token });
  await upload(id, "screenshots/1", uploadToken, api.form(await api.jpeg()));
  const other = await sent();
  assert.equal((await api.request("DELETE", `/api/admin/users/${someone.id}`, { token: admin.token })).status, 200);
  assert.equal(await rowOf(id), undefined);
  assert.deepEqual(await storedFor(id), []);
  assert.ok(await rowOf(other.id));
});

test("closed reports go with their files a year after they were closed; open ones stay", async () => {
  await db.delete(schema.bugReport);
  const now = Date.parse("2030-06-15T03:17:00Z");
  const old = await sent(), recent = await sent(), open = await sent();
  for (const r of [old, recent, open]) assert.equal((await upload(r.id, "camera-report", r.uploadToken, text("x"))).status, 201);
  const at = (id: string, values: object) => db.update(schema.bugReport).set(values).where(eq(schema.bugReport.id, id));
  await at(old.id, { status: "dismissed", resolvedAt: new Date("2029-06-15T03:16:00Z") });
  await at(recent.id, { status: "resolved", resolvedAt: new Date("2029-06-15T03:18:00Z") });
  await at(open.id, { createdAt: new Date("2020-01-01T00:00:00Z") });
  assert.equal((await runDailyMaintenance(now))["bugReports"], 1);
  assert.deepEqual((await db.select({ id: schema.bugReport.id }).from(schema.bugReport)).map((r) => r.id).sort(), [recent.id, open.id].sort());
  assert.deepEqual([(await storedFor(old.id)).length, (await storedFor(recent.id)).length, (await storedFor(open.id)).length], [0, 1, 1]);
});
