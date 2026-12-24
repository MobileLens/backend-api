import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startApi } from "./helpers.js";

const api = await startApi();
after(() => api.close());
const { eq, sql } = await import("drizzle-orm");
const { naturalKey } = await import("../src/lib/names.js");
const { hasCameraFilters, parseCatalogueBody, parseCatalogueQuery } = await import("../src/services/catalogue.js");
const { smartphone, camera, cameraVideoMode, smartphoneBuildModel } = api.schema;

const mod = await api.createUser({ role: "moderator" });

type Phone = { id: string; brandId: string; modelName: string };
const update = (p: Phone, set: Partial<typeof smartphone.$inferInsert>) => api.db.update(smartphone).set(set).where(eq(smartphone.id, p.id));
const addPhone = (brandName: string, modelName: string, verified = true): Promise<Phone> => api.createPhone(mod.id, { brandName, modelName, verified });
async function addCamera(p: Phone, over: Partial<typeof camera.$inferInsert>, modes: [number, number, number][] = []): Promise<string> {
  const id = await api.createCamera(p.id, mod.id, {
    equivalentFocalLengthSource: over.equivalentFocalLengthMm == null ? null : "manufacturer", ...over,
  });
  for (const [widthPx, heightPx, fpsMax] of modes) await api.db.insert(cameraVideoMode).values({ id: randomUUID(), cameraId: id, widthPx, heightPx, fpsMax });
  return id;
}

// ── data: three phones for the filters ──────────────────────────
const F1 = await addPhone("Filtry", "F1");
await update(F1, { releaseDate: "2023-05-10" });
await addCamera(F1, { type: "wide", focalLengthMm: 6, equivalentFocalLengthMm: 24, aperture: 1.5, resolutionMp: 50, ois: "optical", sensorDenominator: 1.28 }, [[3840, 2160, 60], [1920, 1080, 240]]);
await addCamera(F1, { type: "ultrawide", focalLengthMm: 2, equivalentFocalLengthMm: 13, aperture: 2.2, resolutionMp: 12, ois: "none", sensorDenominator: 2.5 }, [[2160, 3840, 30]]); // a mode saved in portrait
await addCamera(F1, { type: "wide", facing: "front", focalLengthMm: 3, equivalentFocalLengthMm: 24, aperture: 2, resolutionMp: 12, sensorDenominator: 3 }, [[1920, 1080, 60]]);
await api.db.insert(smartphoneBuildModel).values({ buildModelKey: "sm-f1x", buildModel: "SM-F1X", smartphoneId: F1.id });

const F2 = await addPhone("Filtry", "F2");
await update(F2, { releaseDate: "2025-01" });
await api.db.insert(api.schema.sensor).values({ id: "IMX858", model: "Sony IMX858" });
const f2wide = await addCamera(F2, { type: "wide", focalLengthMm: 5, equivalentFocalLengthMm: 25, aperture: 1.8, variableAperture: true, apertureNarrow: 4, resolutionMp: 200, ois: "sensor_shift", sensorDenominatorApprox: 1.5 }, [[7680, 4320, 30], [1920, 1080, 60]]);
await addCamera(F2, { type: "tele", focalLengthMm: 15, equivalentFocalLengthMm: 75, aperture: 2.8, opticalZoom: true, focalLengthMaxMm: 25, resolutionMp: 48, ois: "optical", sensorDenominator: 2, sensorId: "IMX858", sensorModel: "Sony IMX858" }, [[3840, 2160, 120]]);
await addCamera(F2, { type: "macro", focalLengthMm: 3, equivalentFocalLengthMm: 21, aperture: 2.4, resolutionMp: 5, sensorDenominator: 4, sensorModel: "Macro 5" });
await addCamera(F2, { type: "wide", facing: "front", focalLengthMm: 3, equivalentFocalLengthMm: 21, aperture: 2, resolutionMp: 12, sensorDenominator: 3 });
await addCamera(F2, { type: "ultrawide", facing: "front", focalLengthMm: 2, equivalentFocalLengthMm: 16, aperture: 2, resolutionMp: 12, sensorDenominator: 3 });

const F3 = await addPhone("Filtry", "F3", false);
await addCamera(F3, { type: "wide", focalLengthMm: 6, equivalentFocalLengthMm: 27, aperture: 1.9, resolutionMp: 12, sensorDenominator: 1.7 });
await addCamera(F3, { type: "tele", status: "pending", focalLengthMm: 15, equivalentFocalLengthMm: 75, resolutionMp: 48, sensorId: "IMX858", sensorModel: "Sony IMX858" }, [[7680, 4320, 960]]); // not approved: counts nowhere

// ── data for the order, inserted in a different order than expected ───────────────────────────────
const NATURAL = ["9", "12", "Galaxy S8", "galaxy s9", "Galaxy S20", "Galaxy S20 Ultra", "iPhone 15", "Pixel 9", "PIXEL 10", "realme GT", "Zenfone 10", "Łoś 2", "łoś 10", "Żuk 1"];
const ordered: Phone[] = [];
for (const i of [7, 2, 13, 0, 10, 4, 12, 6, 1, 9, 3, 11, 5, 8]) ordered.push(await addPhone("Ordering", NATURAL[i]!));
const orderBrand = ordered[0]!.brandId;

const search = (body: object) => api.request("POST", "/api/smartphones/search", { body });
const names = (r: { body: any }): string[] => r.body.data.map((p: any) => p.modelName);
const fail400 = (r: { status: number; body: any }, field: string) => {
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "INVALID_FILTER");
  assert.equal(r.body.field, field);
};

test("q is limited to 100 characters after trimming, in GET and POST", async () => {
  for (const q of ["x".repeat(100), `  ${"x".repeat(100)}  `]) {
    assert.equal((await api.request("GET", `/api/smartphones?q=${encodeURIComponent(q)}`)).status, 200);
    assert.equal((await search({ q })).status, 200);
  }
  fail400(await api.request("GET", `/api/smartphones?q=${"x".repeat(101)}`), "q");
  fail400(await search({ q: "x".repeat(101) }), "q");
});

test("other inputs are bounded too, with an error and never a 500", async () => {
  fail400(await search({ brandIds: ["x".repeat(65)] }), "brand_id");
  fail400(await api.request("GET", `/api/smartphones?brand_id=${"x".repeat(65)}`), "brand_id");
  fail400(await search({ brandIds: Array.from({ length: 21 }, () => randomUUID()) }), "brand_id");
  assert.equal((await search({ brandIds: Array.from({ length: 20 }, () => randomUUID()) })).status, 200);
  fail400(await search({ cameras: Array.from({ length: 11 }, () => ({ type: "wide" })) }), "cameras");
  assert.equal((await search({ cameras: Array.from({ length: 10 }, () => ({ type: "wide" })) })).status, 200);
  fail400(await search({ cameras: [{ sensorId: 858 }] }), "cameras[0].sensorId");
  fail400(await search({ cameras: [{ sensorModel: ["IMX858"] }] }), "cameras[0].sensorModel");
  fail400(await api.request("GET", `/api/smartphones?sensor_id=${"x".repeat(65)}`), "sensor_id");
  fail400(await api.request("GET", `/api/smartphones?sensor_model=${"x".repeat(65)}`), "sensor_model");

  // a page number larger than SQLite can hold, and a nested list instead of a number
  const far = await search({ page: 1e300 });
  assert.equal(far.status, 200);
  assert.deepEqual(far.body.data, []);
  assert.equal((await api.request("GET", "/api/smartphones?page=1e300")).status, 200);
  const nested = await api.request("POST", "/api/smartphones/search", { body: `{"page":${"[".repeat(20_000)}${"]".repeat(20_000)}}` });
  assert.equal(nested.status, 200);
  assert.equal(nested.body.page, 1);
});

test("hasCameraFilters goes by content, in both parsers", () => {
  const post = (b: object) => { const r = parseCatalogueBody(b); assert.ok(r.ok); return hasCameraFilters(r.value); };
  const get = (s: string) => {
    const p = new URLSearchParams(s);
    const r = parseCatalogueQuery((n) => p.get(n) ?? undefined, (n) => p.getAll(n));
    assert.ok(r.ok);
    return hasCameraFilters(r.value);
  };
  assert.equal(post({ q: "a", brandIds: ["b"], verified: true, releaseFrom: "2024" }), false);
  assert.equal(post({ cameras: [], allBackCamerasVideo: {}, frontCameraCountMin: null }), false);
  assert.equal(post({ cameras: [{}] }), false);
  assert.equal(post({ cameras: [{ sensorId: "  ", sensorModel: null }] }), false);
  assert.equal(post({ cameras: [{ sensorModel: "Sony IMX858" }] }), true);
  assert.equal(get("sensor_id=IMX858"), true);
  assert.equal(post({ cameras: [{ facing: "back" }] }), true);
  assert.equal(post({ allBackCamerasVideo: { minFps: 60 } }), true);
  assert.equal(post({ frontCameraCountMin: 1 }), true);
  assert.equal(get("q=a&brand_id=b&verified=true&sort=brand"), false);
  assert.equal(get("video_min_fps=60"), true);
});

test("names sort naturally: numbers by value, no letter case, Polish letters after z", async () => {
  assert.deepEqual(names(await search({ brandIds: [orderBrand] })), NATURAL);
  assert.deepEqual(names(await api.request("GET", `/api/smartphones?brand_id=${orderBrand}&sort=name`)), NATURAL);
});

test("the stored key gives the natural order of names", async () => {
  const all = await api.db.select({ id: smartphone.id, name: smartphone.modelName }).from(smartphone);
  const key = (p: { id: string; name: string }) => `${naturalKey(p.name)} ${p.id}`;
  all.sort((a, b) => (key(a) < key(b) ? -1 : 1));
  assert.deepEqual((await search({ limit: 50 })).body.data.map((p: any) => p.id), all.map((p) => p.id));
});

test("sort=brand: brand first, then the model", async () => {
  const r = await search({ sort: "brand", limit: 50 });
  assert.deepEqual(names(r), ["F1", "F2", "F3", ...NATURAL]);
  assert.equal(r.body.sort, "brand");
});

test("sort=trending and sort=new", async () => {
  const [a, b, c] = [await addPhone("Popularne", "T1"), await addPhone("Popularne", "T2"), await addPhone("Popularne", "T3")];
  await update(a, { viewCount: 5, releaseDate: "2024-03", createdAt: new Date(1000) });
  await update(b, { viewCount: 90, releaseDate: null, createdAt: new Date(2000) });
  await update(c, { viewCount: 5, releaseDate: "2025", createdAt: new Date(3000) });
  assert.deepEqual(names(await search({ brandIds: [a.brandId], sort: "trending" })), ["T2", "T3", "T1"]); // equal views: the newer entry
  assert.deepEqual(names(await search({ brandIds: [a.brandId], sort: "new" })), ["T3", "T1", "T2"]);     // without a date at the end
});

const POST_CASES: [string, object, string[]][] = [
  ["no filter", {}, ["F1", "F2", "F3"]],
  ["verified", { verified: true }, ["F1", "F2"]],
  ["unverified", { verified: false }, ["F3"]],
  ["released from", { releaseFrom: "2024" }, ["F2"]],
  ["released to", { releaseTo: "2023-12" }, ["F1"]],
  ["released to a year: the whole year counts", { releaseTo: "2023" }, ["F1"]],
  ["released to a month: the whole month counts", { releaseTo: "2023-05" }, ["F1"]],
  ["released to the very day", { releaseTo: "2023-05-10" }, ["F1"]],
  ["released to the day before", { releaseTo: "2023-05-09" }, []],
  ["released to the month before", { releaseTo: "2023-04" }, []],
  ["released to: a phone dated only to the month", { releaseTo: "2025" }, ["F1", "F2"]],
  ["q: model", { q: "f2" }, ["F2"]],
  ["q: model code", { q: "sm-f1" }, ["F1"]],
  ["q: every word", { q: "FILTRY f3" }, ["F3"]],
  ["q: one word misses", { q: "filtry zzz" }, []],
  ["type, a pending camera does not count", { cameras: [{ type: "tele" }] }, ["F2"]],
  ["facing", { cameras: [{ facing: "front" }] }, ["F1", "F2"]],
  ["one ois", { cameras: [{ ois: ["none"] }] }, ["F1"]],
  ["several ois", { cameras: [{ ois: ["none", "sensor_shift"] }] }, ["F1", "F2"]],
  ["eqFocalMin", { cameras: [{ type: "wide", facing: "back", eqFocalMin: 26 }] }, ["F3"]],
  ["eqFocalMax", { cameras: [{ facing: "back", eqFocalMax: 13 }] }, ["F1"]],
  ["range inside optical zoom", { cameras: [{ eqFocalMin: 90, eqFocalMax: 105 }] }, ["F2"]],
  ["range beyond optical zoom", { cameras: [{ eqFocalMin: 126 }] }, []],
  ["sensor ID ignores case and pending cameras", { cameras: [{ sensorId: " imx858 " }] }, ["F2"]],
  ["sensor model ignores case", { cameras: [{ sensorModel: "SONY imx858" }] }, ["F2"]],
  ["sensor ID and model must match one camera", { cameras: [{ sensorId: "IMX858", sensorModel: "Macro 5" }] }, []],
  ["separate sensor filters can match different cameras", { cameras: [{ sensorId: "IMX858" }, { sensorModel: "Macro 5" }] }, ["F2"]],
  ["eqApertureMax", { cameras: [{ eqApertureMax: 8.6 }] }, ["F1", "F3"]],
  ["eqApertureMin uses the narrow end", { cameras: [{ type: "wide", facing: "back", eqApertureMin: 15 }] }, ["F2"]],
  ["resolutionMin", { cameras: [{ resolutionMin: 200 }] }, ["F2"]],
  ["resolutionMax", { cameras: [{ resolutionMax: 5 }] }, ["F2"]],
  ["sensorDenominatorMax", { cameras: [{ sensorDenominatorMax: 1.3 }] }, ["F1"]],
  ["sensor size falls back to the approximation", { cameras: [{ sensorDenominatorMin: 1.4, sensorDenominatorMax: 1.6 }] }, ["F2"]],
  ["variableAperture", { cameras: [{ variableAperture: true }] }, ["F2"]],
  ["opticalZoom", { cameras: [{ opticalZoom: true }] }, ["F2"]],
  ["false is no filter", { cameras: [{ opticalZoom: false, variableAperture: false }] }, ["F1", "F2", "F3"]],
  ["videoMinWidth", { cameras: [{ videoMinWidth: 7680 }] }, ["F2"]],
  ["videoMinFps", { cameras: [{ videoMinFps: 240 }] }, ["F1"]],
  ["width and fps in one mode", { cameras: [{ videoMinWidth: 3840, videoMinFps: 120 }] }, ["F2"]],
  ["width and fps from two modes do not add up", { cameras: [{ type: "wide", videoMinWidth: 3840, videoMinFps: 61 }] }, []],
  ["a portrait mode counts by its longer side", { cameras: [{ type: "ultrawide", videoMinWidth: 3840 }] }, ["F1"]],
  ["all conditions on one camera", { cameras: [{ resolutionMin: 200, ois: ["optical"] }] }, []],
  ["conditions on two cameras", { cameras: [{ resolutionMin: 200 }, { ois: ["optical"] }] }, ["F2"]],
  ["three cameras", { cameras: [{ type: "wide" }, { type: "ultrawide", facing: "back" }, { facing: "front" }] }, ["F1"]],
  ["allBackCamerasVideo width, macro left out", { allBackCamerasVideo: { minWidth: 3840 } }, ["F1", "F2"]],
  ["allBackCamerasVideo fps", { allBackCamerasVideo: { minFps: 60 } }, ["F2"]],
  ["allBackCamerasVideo both in one mode", { allBackCamerasVideo: { minWidth: 3840, minFps: 60 } }, []],
  ["one front camera", { frontCameraCountMin: 1 }, ["F1", "F2"]],
  ["two front cameras", { frontCameraCountMin: 2 }, ["F2"]],
];
for (const [name, body, expected] of POST_CASES) {
  test(`POST filter: ${name}`, async () => {
    const r = await search({ brandIds: [F1.brandId], ...body });
    assert.equal(r.status, 200);
    assert.deepEqual(names(r), expected);
    assert.equal(r.body.total, expected.length);
  });
}

const GET_CASES: [string, string[]][] = [
  ["camera_type=tele", ["F2"]],
  ["facing=front&resolution_max=12", ["F1", "F2"]],
  ["ois=none,sensor_shift", ["F1", "F2"]],
  ["ois=none&ois=sensor_shift", ["F1", "F2"]],
  ["camera_type=wide&facing=back&eq_focal_min=26&eq_focal_max=28", ["F3"]],
  ["eq_focal_min=125", ["F2"]],
  ["camera_type=tele&eq_focal_max=74", []],
  ["sensor_id=imx858", ["F2"]],
  ["sensor_id=imx85", []],
  ["sensor_model=sony%20IMX858", ["F2"]],
  ["sensor_model=Sony%20%25", []],
  ["sensor_id=IMX858&camera_type=wide", []],
  ["eq_aperture_max=8.6", ["F1", "F3"]],
  ["camera_type=wide&facing=back&eq_aperture_min=15", ["F2"]],
  ["resolution_min=200", ["F2"]],
  ["sensor_den_min=1.4&sensor_den_max=1.6", ["F2"]],
  ["variable_aperture=true", ["F2"]],
  ["optical_zoom=true", ["F2"]],
  ["video_min_width=3840&video_min_fps=120", ["F2"]],
  ["verified=false", ["F3"]],
  ["release_from=2023&release_to=2023-12", ["F1"]],
  ["release_from=2023&release_to=2023", ["F1"]],
  ["release_from=2025&release_to=2025", ["F2"]],
];
for (const [query, expected] of GET_CASES) {
  test(`GET filter: ${query}`, async () => {
    const r = await api.request("GET", `/api/smartphones?brand_id=${F1.brandId}&${query}`);
    assert.equal(r.status, 200);
    assert.deepEqual(names(r), expected);
  });
}

test("facets: ranges of approved back cameras by type, and of all front ones", async () => {
  const { types, front } = (await api.request("GET", "/api/smartphones/facets")).body;
  assert.deepEqual(types.wide, {
    count: 3, eqFocalMin: 24, eqFocalMax: 27, eqApertureMin: 6, eqApertureMax: 20,
    sensorDenominatorMin: 1.28, sensorDenominatorMax: 1.7, resolutionMpMin: 12, resolutionMpMax: 200,
    fpsValues: [30, 60, 240], videoMaxFpsByWidth: { 854: 240, 1280: 240, 1920: 240, 3840: 60, 7680: 30 },
  });
  assert.equal(types.tele.count, 1);
  assert.equal(types.tele.eqFocalMax, 125); // with optical zoom
  assert.deepEqual(types.tele.videoMaxFpsByWidth, { 854: 120, 1280: 120, 1920: 120, 3840: 120, 7680: null });
  assert.equal(types.ultrawide.videoMaxFpsByWidth["3840"], 30);
  assert.deepEqual([types.other.count, types.other.eqFocalMin, types.other.fpsValues], [0, null, []]);
  assert.equal(front.count, 3);

  const unverified = (await api.request("GET", "/api/smartphones/facets?verified=false")).body;
  assert.deepEqual([unverified.types.wide.count, unverified.types.tele.count, unverified.front.count], [1, 0, 0]);
  assert.equal((await api.request("GET", "/api/smartphones/facets?verified=true")).body.types.wide.count, 2);
  fail400(await api.request("GET", "/api/smartphones/facets?verified=maybe"), "verified");
});

test("paging: totals, no phone twice or missing, limits of page and limit", async () => {
  const seen: string[] = [];
  for (let page = 1; page <= 5; page++) {
    const r = await search({ brandIds: [orderBrand], page, limit: 3 });
    assert.deepEqual([r.body.page, r.body.limit, r.body.total], [page, 3, NATURAL.length]);
    seen.push(...names(r));
  }
  assert.deepEqual(seen, NATURAL);
  const past = await search({ brandIds: [orderBrand], page: 6, limit: 3 });
  assert.deepEqual([past.body.data, past.body.total], [[], NATURAL.length]);
  assert.equal((await search({ limit: 1000 })).body.limit, 50);
  assert.deepEqual([(await search({ page: 0, limit: 0 })).body.page, (await search({ page: -5, limit: 0 })).body.limit], [1, 1]);
});

test("a search using every filter at its limit works (D1 allows 100 parameters)", async () => {
  const p = await addPhone("Everything", "Phone One");
  await update(p, { releaseDate: "2024-05-10" });
  await addCamera(p, {
    type: "wide", focalLengthMm: 6, focalLengthMaxMm: 12, opticalZoom: true, equivalentFocalLengthMm: 24, aperture: 1.5, variableAperture: true, apertureNarrow: 4,
    resolutionMp: 50, ois: "optical", sensorDenominator: 1.28, sensorId: "IMX858", sensorModel: "Sony IMX858",
  }, [[3840, 2160, 60]]);
  await addCamera(p, { type: "wide", facing: "front" });
  const lens = {
    type: "wide", facing: "back", ois: ["none", "optical", "sensor_shift"], sensorId: "imx858", sensorModel: "sony imx858",
    variableAperture: true, opticalZoom: true, eqFocalMin: 20.5, eqFocalMax: 30, eqApertureMin: 2, eqApertureMax: 20,
    resolutionMin: 40, resolutionMax: 60, sensorDenominatorMin: 1, sensorDenominatorMax: 1.5, videoMinWidth: 3840, videoMinFps: 60,
  };
  const body = {
    q: "every phone one thing on", brandIds: [p.brandId, ...Array.from({ length: 19 }, () => randomUUID())], verified: true,
    releaseFrom: "2024", releaseTo: "2024", cameras: Array(10).fill(lens), allBackCamerasVideo: { minWidth: 3840, minFps: 60 }, frontCameraCountMin: 1,
  };
  for (const sort of ["name", "brand", "trending", "new"]) {
    const r = await search({ ...body, sort });
    assert.equal(r.status, 200, sort);
    assert.deepEqual([names(r), r.body.total], [["Phone One"], 1], sort);
  }
  // the last of the ten filters still counts
  assert.deepEqual(names(await search({ ...body, cameras: [...Array(9).fill(lens), { ...lens, videoMinFps: 61 }] })), []);
});

test("numbers in filters may be very small, fractional or given as text", async () => {
  const f = (cam: object) => search({ brandIds: [F1.brandId], cameras: [{ type: "wide", facing: "back", ...cam }] });
  assert.deepEqual(names(await f({ resolutionMin: 0.0000001 })), ["F1", "F2", "F3"]);
  assert.deepEqual(names(await f({ sensorDenominatorMin: 1.28, sensorDenominatorMax: 1.28 })), ["F1"]);
  assert.deepEqual(names(await f({ sensorDenominatorMin: "1.28", sensorDenominatorMax: "1.5" })), ["F1", "F2"]);
  fail400(await f({ resolutionMin: "1 OR 1=1" }), "cameras[0].resolutionMin");
});

test("results kept in memory follow every change of the database, also one made outside the API", async () => {
  const p = await addPhone("Cache", "Old model");
  const read = async () => [
    names(await search({ brandIds: [p.brandId] }))[0],
    (await api.request("GET", "/api/smartphones/names")).body.names.find((n: string) => n.endsWith("model")),
    (await api.request("GET", "/api/smartphones/facets")).body.types.other.count,
  ];
  assert.deepEqual(await read(), ["Old model", "Old model", 0]);
  await update(p, { modelName: "New model" }); // bypassing the API
  await addCamera(p, { type: "other" });
  assert.deepEqual(await read(), ["New model", "New model", 1]);
});

test("a moderator's change of a camera shows at once in searches and facets", async () => {
  const body = { brandIds: [F1.brandId], cameras: [{ videoMinFps: 480 }] };
  assert.deepEqual(names(await search(body)), []);
  assert.equal((await api.request("GET", "/api/smartphones/facets")).body.types.wide.videoMaxFpsByWidth["1920"], 240);
  const r = await api.request("PATCH", `/api/cameras/${f2wide}`, { token: mod.token, body: { videoModes: [{ widthPx: 1920, heightPx: 1080, fpsMax: 480 }] } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(names(await search(body)), ["F2"]);
  assert.equal((await api.request("GET", "/api/smartphones/facets")).body.types.wide.videoMaxFpsByWidth["1920"], 480);
});

test("a renamed phone moves in the list, and is in /names, at once", async () => {
  const p = ordered.find((o) => o.modelName === "12")!;
  assert.deepEqual(names(await search({ brandIds: [orderBrand] })), NATURAL);
  assert.ok((await api.request("GET", "/api/smartphones/names")).body.names.includes("12"));
  const r = await api.request("PATCH", `/api/smartphones/${p.id}`, { token: mod.token, body: { modelName: "Galaxy S10" } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(names(await search({ brandIds: [orderBrand] })),
    ["9", "Galaxy S8", "galaxy s9", "Galaxy S10", ...NATURAL.slice(4)]);
  const all = (await api.request("GET", "/api/smartphones/names")).body.names as string[];
  assert.ok(all.includes("Galaxy S10") && !all.includes("12"));
});

test("a renamed brand is in the list and /names at once", async () => {
  await search({ brandIds: [orderBrand] });
  const r = await api.request("PATCH", `/api/brands/${orderBrand}`, { token: mod.token, body: { name: "Renamed" } });
  assert.equal(r.status, 200, r.text);
  assert.equal((await search({ brandIds: [orderBrand] })).body.data[0].brandName, "Renamed");
  const all = (await api.request("GET", "/api/smartphones/names")).body.names as string[];
  assert.ok(all.includes("Renamed") && !all.includes("Ordering"));
});

test("the list does not show the sort key or who verified a phone", async () => {
  const p = (await search({ brandIds: [F1.brandId] })).body.data[0];
  assert.deepEqual(Object.keys(p).sort(), ["brandId", "brandName", "createdAt", "id", "imageMediumUrl", "imageThumbUrl", "imageUrl", "modelName", "recentViewCount", "releaseDate", "verified", "viewCount"]);
});
