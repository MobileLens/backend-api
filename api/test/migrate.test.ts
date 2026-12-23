import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, mock, test } from "node:test";
import assert from "node:assert/strict";
import { compare, exportSql, importSql, open, prepare, toSql } from "../scripts/migrate.js";

const dir = mkdtempSync(join(tmpdir(), "ml-migrate-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const DRIZZLE = join(import.meta.dirname, "../drizzle");
const { entries } = JSON.parse(readFileSync(join(DRIZZLE, "meta/_journal.json"), "utf8")) as { entries: { idx: number; when: number; tag: string }[] };
const migration = (tag: string) => readFileSync(join(DRIZZLE, `${tag}.sql`), "utf8");

const LONG = "Zażółć 'gęślą' jaźń 🙂\n; -- ".repeat(8000); // about 200 thousand characters, far over D1's limit for one query
let n = 0;

/** A database in the state from the VPS (migrations up to 0010) with a few rows. */
function oldDatabase(extra = "", upTo = 10): string {
  const path = join(dir, `old${++n}.sqlite`);
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric)");
  // migrations from the VPS may use natural_key(), which the old API added to SQLite
  db.function("natural_key", { deterministic: true }, (s) => String(s).toLowerCase());
  for (const e of entries.filter((x) => x.idx <= upTo)) {
    db.exec(migration(e.tag));
    db.prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('x', ?)").run(e.when);
  }
  if (upTo === 10) {
    db.exec(`
      INSERT INTO user (id, name, email) VALUES ('u1', 'O''Neil', 'a@example.com');
      INSERT INTO brand (id, name, name_key, logo_url) VALUES ('b1', 'Brand 9', 'brand 9', NULL);
      INSERT INTO smartphone (id, brand_id, added_by, model_name, sort_key, image_url)
        VALUES ('p1', 'b1', 'u1', 'S 9', 's 000000000009', 'https://mobilelens.duckdns.org/media/device-images/a.jpg'), ('p2', 'b1', 'u1', 'S 10', 's 000000000010', 'minio://device-images/b.jpg');
      INSERT INTO camera (id, smartphone_id, submitter_id, type, facing, aperture, focal_length_mm, crop_factor, pixel_pitch_um, resolution_mp, active_resolution_mp) VALUES ('c1', 'p1', 'u1', 'wide', 'back', 1.7000000000000002, 6.9, 3.5, 1.2, 50, 50);
      INSERT INTO photo (id, uploader_id, camera_id, storage_url, width_px, height_px) VALUES ('f1', 'u1', 'c1', 'minio://photos/c1/f1.jpg', 1, 1);
      `);
    db.prepare("INSERT INTO review (id, author_id, smartphone_id, title, content_markdown) VALUES ('r1', 'u1', 'p1', 'T', ?)").run(LONG);
    db.exec("INSERT INTO review_media (id, review_id, type, storage_url, display_order) VALUES ('m1', 'r1', 'photo', 'storage://review-media/used.jpg', 0);");
    db.exec(extra);
  }
  db.close();
  return path;
}

const FILES = ["files/device-images/b.jpg", "private/photos/c1/f1.jpg", "private/review-media/used.jpg", "private/review-media/used.w480.webp",
  "private/review-media/waiting.jpg", "private/review-media/waiting.w480.webp", ""];
/** An empty D1 database after migrations. */
function emptyTarget(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(DRIZZLE).filter((x) => x.endsWith(".sql")).sort()) db.exec(migration(f.replace(".sql", "")).replaceAll("--> statement-breakpoint", ""));
  return db;
}

test("the VPS database becomes a Cloudflare one, and its data arrives unchanged", () => {
  const source = oldDatabase(), before = readFileSync(source);
  const target = join(dir, "ready.sqlite");
  const notes = prepare(source, FILES, target);
  assert.ok(readFileSync(source).equals(before), "the original must stay as it was");
  assert.ok(notes.includes("missing files: 0"), notes.join("\n"));

  const ready = open(target);
  const get = (sql: string) => ready.prepare(sql).all().map((r) => Object.values(r));
  assert.deepEqual(get("SELECT sort_key FROM brand"), [["brand 000000000009"]]);
  assert.deepEqual(get("SELECT image_url FROM smartphone ORDER BY id"), [["https://api.mobilens.tech/media/device-images/a.jpg"], ["storage://device-images/b.jpg"]]);
  assert.deepEqual(get("SELECT storage_url FROM photo"), [["storage://photos/c1/f1.jpg"]]);
  assert.deepEqual(get("SELECT storage_url FROM review_upload"), [["storage://review-media/waiting.jpg"]]);

  const sql = toSql(ready);
  for (const s of sql.split(/;\n(?=INSERT|UPDATE)/)) assert.ok(Buffer.byteLength(s) < 100_000);
  const d1 = emptyTarget();
  d1.exec("PRAGMA foreign_keys = ON; BEGIN");
  d1.exec(sql);
  d1.exec("COMMIT");
  const same = compare(ready, d1);
  assert.deepEqual(same.differences, []);
  assert.ok(same.rows >= 9);
  assert.equal(d1.prepare("SELECT content_markdown AS c FROM review").get()!["c"], LONG);

  d1.exec("UPDATE camera SET aperture = 1.7; DELETE FROM review_upload");
  assert.deepEqual(compare(ready, d1).differences, ['camera ["c1"]: different content', "review_upload: 1 and 0 rows", 'review_upload ["storage://review-media/waiting.jpg"]: missing in the second']);
  ready.close();
});

test("restore the original submission and all revisions without deriving lens data from old multipliers", () => {
  const source = oldDatabase(`
    UPDATE camera SET status='approved', sensor_model='Sony IMX989', photo_resolutions_mp='[50,12]';
    INSERT INTO camera_video_mode (id,camera_id,width_px,height_px,fps_max)
      VALUES ('v1','c1',3840,2160,60), ('v2','c1',2160,3840,60);
  `);
  const path = join(dir, "history.sqlite");
  prepare(source, FILES, path);
  const ready = new DatabaseSync(path);
  const target = emptyTarget();
  try {
    assert.deepEqual(Object.values(ready.prepare("SELECT equivalent_focal_length_mm, equivalent_focal_length_source FROM camera").get()!), [null, null]);
    assert.equal(ready.prepare("SELECT effective_source FROM camera_equivalence").get()!["effective_source"], "sensor_estimate");
    assert.throws(() => ready.exec("UPDATE camera SET equivalent_focal_length_mm=24, equivalent_focal_length_source='legacy'"), /CHECK constraint/);
    assert.equal(ready.prepare("SELECT count(*) AS n FROM camera_video_mode").get()!["n"], 1);
    assert.equal(ready.prepare("SELECT count(*) AS n FROM camera_photo_mode").get()!["n"], 2);
    ready.exec("UPDATE camera SET aperture=2");
    target.exec(toSql(ready));
    assert.deepEqual(compare(ready, target).differences, []);
    assert.equal(target.prepare("SELECT count(*) AS n FROM camera_revision").get()!["n"], 2);
    target.exec("UPDATE camera SET aperture=2.5");
    assert.equal(target.prepare("SELECT count(*) AS n FROM camera_revision").get()!["n"], 3);
    assert.throws(() => target.exec("UPDATE camera SET optical_zoom=1"), /invalid camera/);
  } finally {
    ready.close();
    target.close();
  }
});

test("missing files are listed; videos and a database that is too old stop the move", () => {
  const notes = prepare(oldDatabase(), FILES.slice(2), join(dir, "a.sqlite"));
  assert.ok(notes.includes("missing files: 2"));
  assert.ok(notes.includes("  photo f1: photos/c1/f1.jpg"));
  const video = "INSERT INTO review_media (id, review_id, type, storage_url, display_order) VALUES ('m2', 'r1', 'video', 'storage://review-media/x.mp4', 1);";
  assert.throws(() => prepare(oldDatabase(video), FILES, join(dir, "b.sqlite")), /videos \(1\)/);
  assert.ok(prepare(oldDatabase(video), FILES, join(dir, "d.sqlite"), true).includes("skipped videos: 1"));
  assert.throws(() => prepare(oldDatabase("", 9), FILES, join(dir, "c.sqlite")), /0010_mobilens_hosts/);
  assert.deepEqual(readdirSync(dir).filter((f) => /^[bc]\.sqlite/.test(f)), [], "a failed run leaves no half-made file");
});

test("import and export talk to the D1 API: upload with a checksum, then wait until it is done", async () => {
  Object.assign(process.env, { CLOUDFLARE_ACCOUNT_ID: "acc", CLOUDFLARE_API_TOKEN: "test-token" });
  const calls: unknown[] = [];
  const answers: object[] = [
    { upload_url: "https://upload.example/f", filename: "f.sql" }, { at_bookmark: "b" }, { at_bookmark: "b" }, { status: "complete", result: { num_queries: 7 } },
    { at_bookmark: "e" }, { status: "complete", at_bookmark: "e", result: { signed_url: "https://dump.example/d" } },
    { status: "error", error: "no such table: x" },
  ];
  mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "https://upload.example/f") { calls.push(["PUT", String(init!.body)]); return new Response(); }
    if (url === "https://dump.example/d") return new Response("DUMP");
    calls.push([url.replace("https://api.cloudflare.com/client/v4/accounts/acc/d1/database/", ""), (JSON.parse(init!.body as string) as { action?: string }).action]);
    return Response.json({ success: true, result: answers.shift() });
  });
  try {
    assert.equal(await importSql("db", "SELECT 1;"), 7);
    assert.deepEqual(calls, [["db/import", "init"], ["PUT", "SELECT 1;"], ["db/import", "ingest"], ["db/import", "poll"], ["db/import", "poll"]]);
    assert.equal(await exportSql("db"), "DUMP");
    await assert.rejects(importSql("db", "x"), /no such table/);
  } finally { mock.restoreAll(); }
});
