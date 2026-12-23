import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { startResources } from "./miniflare.js";

const seed = [
  `INSERT INTO user (id, name, email) VALUES
    ('author-id', 'Author', 'author@example.com'), ('staff-id', 'Staff', 'staff@example.com')`,
  `INSERT INTO brand (id, name, name_key, sort_key) VALUES ('brand', 'Brand', 'brand', 'brand')`,
  `INSERT INTO smartphone (id, brand_id, added_by, model_name, sort_key) VALUES ('phone', 'brand', 'author-id', 'Phone', 'phone')`,
];
const insert = `INSERT INTO camera (
  id, status, smartphone_id, submitter_id, submitted_at, type, facing, focal_length_mm, aperture, crop_factor,
  pixel_pitch_um, resolution_mp, active_resolution_mp, photo_resolutions_mp, variable_aperture, aperture_narrow, review_reason
) VALUES (?, ?, 'phone', 'author-id', 100, 'wide', 'back', 6.9, 1.7, 3.5, 1.2, 50, 50, '[50,12.5]', 1, 4, 'private reason')`;
const video = `INSERT INTO camera_video_mode (id, camera_id, width_px, height_px, fps_max) VALUES (?, ?, 1920, 1080, ?)`;
const photo = `INSERT INTO camera_photo_mode (camera_id, position, width_px, height_px, resolution_mp, binning_factor, is_default)
  VALUES (?, 0, 4000, 3000, 12, 2, 1)`;

const { bindings: { DB }, dispose } = await startResources();
after(dispose);
const query = (sql: string, ...args: (string | number)[]) => DB.prepare(sql).bind(...args);
await DB.batch(seed.map((s) => query(s)));

test("the migration marks existing submissions as legacy and backfills only approved revisions", () => {
  const dir = join(import.meta.dirname, "../drizzle");
  const db = new DatabaseSync(":memory:");
  try {
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql") && f < "0015").sort()) {
      db.exec(readFileSync(join(dir, file), "utf8"));
    }
    for (const s of seed) db.exec(s);
    for (const status of ["pending", "approved", "rejected"]) db.prepare(insert).run(status, status);
    db.exec("UPDATE camera SET reviewed_at = 200, reviewed_by = 'staff-id' WHERE status = 'approved'");
    db.prepare(video).run("v1", "approved", 60);
    db.prepare(photo).run("approved");
    db.exec(readFileSync(join(dir, "0015_camera_history.sql"), "utf8"));

    const submissions = db.prepare("SELECT id, camera_id, status, legacy, submitted_at FROM camera_submission ORDER BY id").all();
    assert.deepEqual(submissions.map((r) => Object.values(r)), [
      ["approved", "approved", "approved", 1, 100], ["pending", "pending", "pending", 1, 100], ["rejected", "rejected", "rejected", 1, 100],
    ]);
    const rows = db.prepare(`SELECT r.camera_id, r.reviewed_by, r.recorded_at, r.spec = s.spec,
      json_extract(r.spec, '$.videoModes[0].fpsMax'), json_extract(r.spec, '$.photoModes[0].resolutionMp')
      FROM camera_revision r JOIN camera_submission s ON s.id = r.camera_id`).all();
    assert.deepEqual(rows.map((r) => Object.values(r)), [["approved", "staff-id", 200, 1, 60, 12]]);
  } finally {
    db.close();
  }
});

const submission = async (id: string) => {
  const row = await query("SELECT * FROM camera_submission WHERE id = ?", id).first<{
    camera_id: string | null; submitter_id: string | null; submitted_at: number; status: string; spec: string; legacy: number;
  }>();
  assert.ok(row);
  return row;
};
const revisions = async (id: string) => (await query(
  "SELECT reviewed_by, recorded_at, spec FROM camera_revision WHERE camera_id = ? ORDER BY id", id,
).all<{ reviewed_by: string | null; recorded_at: number; spec: string }>()).results;

test("approval and edits snapshot the final modes once, without changing the original submission", async () => {
  const id = "edited";
  await DB.batch([
    query(insert, id, "pending"),
    query(video, "v60", id, 60), query(video, "v30", id, 30), query(photo, id),
    query("UPDATE camera_submission SET spec = (SELECT spec FROM camera_history_spec WHERE camera_id = ?) WHERE id = ?", id, id),
  ]);
  const initial = await submission(id);
  assert.deepEqual([initial.camera_id, initial.submitter_id, initial.submitted_at, initial.legacy, initial.status],
    [id, "author-id", 100, 0, "pending"]);
  const spec = JSON.parse(initial.spec);
  assert.equal(spec.smartphoneId, "phone");
  assert.equal(spec.aperture, 1.7);
  assert.equal(spec.variableAperture, true);
  assert.equal(spec.opticalZoom, false);
  assert.deepEqual(spec.photoResolutionsMp, [50, 12.5]);
  assert.deepEqual(spec.photoModes, [{ widthPx: 4000, heightPx: 3000, resolutionMp: 12, binningFactor: 2, isDefault: true }]);
  assert.deepEqual(spec.videoModes, [30, 60].map((fpsMax) => ({ widthPx: 1920, heightPx: 1080, fpsMax, note: null })));
  assert.doesNotMatch(initial.spec, /author-id|private reason|reviewReason|submitterId|reviewedBy/);

  await query("UPDATE camera SET aperture = 1.8 WHERE id = ?", id).run();
  assert.deepEqual(await revisions(id), []);
  await DB.batch([
    query("DELETE FROM camera_video_mode WHERE camera_id = ?", id),
    query(video, "new60", id, 60), query(video, "new120", id, 120),
    query(`UPDATE camera SET status = 'approved', reviewed_by = 'staff-id', reviewed_at = 200,
      sensor_width_mm = 8, sensor_height_mm = 6, crop_factor_source = 'calculated', crop_factor_reported = 4.3 WHERE id = ?`, id),
  ]);
  const [first] = await revisions(id);
  assert.equal(first?.reviewed_by, "staff-id");
  assert.doesNotMatch(first!.spec, /staff-id|author-id|private reason|reviewReason|submitterId|reviewedBy/);
  assert.deepEqual(JSON.parse(first!.spec), {
    ...spec, aperture: 1.8, sensorWidthMm: 8, sensorHeightMm: 6, cropFactorSource: "calculated", cropFactorReported: 4.3,
    videoModes: [60, 120].map((fpsMax) => ({ widthPx: 1920, heightPx: 1080, fpsMax, note: null })),
  });

  await DB.batch([
    query("UPDATE camera SET review_reason = 'another private reason' WHERE id = ?", id),
    query("DELETE FROM camera_video_mode WHERE camera_id = ?", id),
    query(video, "again120", id, 120), query(video, "again60", id, 60),
    query("UPDATE camera SET aperture = aperture WHERE id = ?", id),
    query("DELETE FROM camera_photo_mode WHERE camera_id = ?", id),
    query("UPDATE camera SET aperture = aperture WHERE id = ?", id),
    query("UPDATE camera SET aperture = 2 WHERE id = ?", id),
  ]);
  const history = await revisions(id);
  assert.equal(history.length, 3);
  assert.deepEqual(history[0], first);
  assert.deepEqual(JSON.parse(history[1]!.spec).photoModes, []);
  assert.equal(JSON.parse(history[2]!.spec).aperture, 2);
  assert.deepEqual(await submission(id), { ...initial, status: "approved" });
  await assert.rejects(query("UPDATE camera_submission SET spec = '{}' WHERE id = ?", id).run(), /immutable/i);
});

test("direct approval, rejection, merge and deletion preserve submission identity and status", async () => {
  await DB.batch([
    query(insert, "lens", "approved"),
    query(insert, "duplicate", "pending"),
    query(insert, "bad", "pending"),
    query("UPDATE camera SET status = 'rejected' WHERE id = 'bad'"),
    query("UPDATE camera_submission SET camera_id = 'lens', status = 'merged' WHERE id = 'duplicate'"),
    query("DELETE FROM camera WHERE id IN ('duplicate', 'bad')"),
  ]);
  assert.equal((await revisions("lens")).length, 1);
  const merged = await submission("duplicate");
  assert.equal(merged.camera_id, "lens");
  assert.equal(merged.status, "merged");
  const rejected = await submission("bad");
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.camera_id, null);
  await query("DELETE FROM camera WHERE id = 'lens'").run();
  assert.deepEqual(await revisions("lens"), []);
  assert.deepEqual(await submission("duplicate"), { ...merged, camera_id: null });
  assert.equal((await submission("lens")).camera_id, null);
});
