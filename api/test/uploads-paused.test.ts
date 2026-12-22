import { after, test } from "node:test";
import assert from "node:assert/strict";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { startApi } from "./helpers.js";

const api = await startApi({ MIN_FREE_DISK_GB: "1000000000" }); // żaden dysk nie ma tyle wolnego miejsca
after(() => api.close());

const user = await api.createUser({ role: "moderator" });
const phone = api.createPhone(user.id);
const cameraId = api.createCamera(phone.id, user.id);
const upload = async (path: string, fields = {}, lang = "en") =>
  api.request("POST", `/api/upload/${path}/upload`, { token: user.token, body: api.form(await api.jpeg(), fields), headers: { "Accept-Language": lang } });

test("when the free space can't be read, uploads still work", async () => {
  const storage = join(api.dir, "storage");
  renameSync(storage, `${storage}-away`);
  try {
    assert.equal((await upload("review-media")).status, 201);
    assert.ok(api.logs.some((l) => l.includes("could not read free disk space")));
  } finally {
    // upload utworzył katalog na nowo; zostaje, a wraca tylko stary obok niego
    renameSync(`${storage}-away`, `${storage}-old`);
  }
});

test("every upload gets 503 UPLOADS_PAUSED while the disk is almost full, and nothing is stored or counted", async () => {
  const before = { files: api.storedFiles(), usage: api.db.select().from(api.schema.dailyUsage).all() };
  for (const [path, fields] of [["photo", { cameraId, widthPx: 64, heightPx: 48 }], ["review-media", {}], ["device-image", {}]] as const) {
    const r = await upload(path, fields);
    assert.equal(r.status, 503, path);
    assert.equal(r.body.code, "UPLOADS_PAUSED");
  }
  assert.match((await upload("photo", {}, "pl")).body.error, /wstrzymane/);
  assert.deepEqual({ files: api.storedFiles(), usage: api.db.select().from(api.schema.dailyUsage).all() }, before);
});

test("without an account the answer is still 401, and the rest of the API works", async () => {
  assert.equal((await api.request("POST", "/api/upload/review-media/upload", { body: api.form(await api.jpeg()) })).status, 401);
  assert.equal((await api.request("GET", "/api/upload/photos/mine", { token: user.token })).status, 200);
});
