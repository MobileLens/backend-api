import assert from "node:assert/strict";
import { test } from "node:test";
import * as camera from "../src/lib/cameraSpec.js";
import { sensorApprox, sensorDiagonalMm } from "../src/lib/sensorApprox.js";

const base = {
  type: "wide", facing: "back", aperture: 1.8, focalLengthMm: 5,
  pixelPitchUm: 1, resolutionMp: 48,
};
const fullFrame = Math.hypot(36, 24);

function spec(overrides: Record<string, unknown> = {}) {
  const result = camera.validateCameraSpec({ ...base, ...overrides });
  assert.ok(result.ok, JSON.stringify(result));
  return result.data;
}

test("explicit names override old inputs, survive a PATCH merge and round-trip as response aliases", () => {
  const aliases = {
    sensorResolutionMp: 50, maxPhotoResolutionMp: 12.5, apertureMinFNumber: 1.7, apertureMaxFNumber: 4,
    focalLengthMinMm: 6.9, sensorAspectRatio: "3:2", nativePixelPitchUm: 1.2, opticalFormat: "1/1.28",
  };
  const patch = camera.normalizeCameraFields({
    ...aliases, resolutionMp: 12, variableAperture: true, cropFactor: 3.5, cropFactorSource: "legacy",
  });
  assert.deepEqual(patch, {
    resolutionMp: 50, activeResolutionMp: 12.5, aperture: 1.7, apertureNarrow: 4, variableAperture: true,
    focalLengthMm: 6.9, aspectRatio: "3:2", pixelPitchUm: 1.2, sensorFormat: "1/1.28", cropFactorReported: 3.5,
  });
  const saved = spec(patch);
  assert.deepEqual(camera.cameraAliases(saved), aliases);
  assert.deepEqual(saved.photoResolutionsMp, [12.5]);
  assert.deepEqual(camera.cameraAliases(spec({ ...aliases, variableAperture: true })), aliases);
  assert.deepEqual(camera.normalizeCameraFields({ opticalFormat: null, cropFactor: 4, cropFactorReported: null }),
    { sensorFormat: null, cropFactorReported: null });
});

test("active sensor dimensions take precedence over the reported crop, pitch and photo dimensions", () => {
  const dimensions = { sensorWidthMm: 9.6, sensorHeightMm: 7.2 };
  const saved = spec({ ...dimensions, cropFactor: 4, cropFactorReported: 3.8, cropFactorSource: "reported" });
  assert.equal(saved.cropFactorSource, "calculated");
  assert.equal(saved.cropFactorReported, 3.8);
  assert.equal(saved.cropFactor, fullFrame / Math.hypot(9.6, 7.2));
  assert.equal(saved.sensorFormatApprox, "1/1.33");
  assert.equal(sensorDiagonalMm({ ...saved, photoWidthPx: 8000, photoHeightPx: 6000 }), 12);
  assert.equal(sensorApprox(dimensions)?.denominator, 1.33);
  const cleared = spec({ ...saved, sensorWidthMm: null, sensorHeightMm: null });
  assert.equal(cleared.cropFactorSource, "reported");
  assert.equal(cleared.cropFactor, 3.8);
});

test("estimate uses native pixels and sensor aspect, never a cropped photo or an old effective value", () => {
  const saved = spec({
    cropFactor: 7, cropFactorReported: null, cropFactorSource: "calculated",
    sensorAspectRatio: "3:2", resolutionMp: 54, photoWidthPx: 4000, photoHeightPx: 2250,
  });
  assert.equal(saved.cropFactorSource, "estimated");
  assert.equal(saved.cropFactorReported, null);
  assert.ok(saved.cropFactor !== null && Math.abs(saved.cropFactor - fullFrame / Math.hypot(9, 6)) < 1e-12);
  assert.equal(spec().cropFactor, fullFrame / 10); // default 4:3, 8000 x 6000
  assert.equal(spec({ ...spec(), pixelPitchUm: 2 }).cropFactor, fullFrame / 20);
});

test("only an unchanged migrated report keeps legacy provenance", () => {
  const old = { cropFactor: 4, cropFactorReported: 4, cropFactorSource: "legacy" };
  assert.equal(spec({ ...old, note: "patch" }).cropFactorSource, "legacy");
  const edited = spec({ ...old, ...camera.normalizeCameraFields({ cropFactor: 5 }) });
  assert.equal(edited.cropFactor, 5);
  assert.equal(edited.cropFactorSource, "reported");
  assert.equal(spec({ cropFactor: 4, cropFactorSource: "legacy" }).cropFactorSource, "reported");
  assert.equal(spec({ cropFactorReported: 4, cropFactorSource: "estimated" }).cropFactorSource, "reported");
});

test("incomplete or invalid geometry and invalid reports do not fall back silently", () => {
  for (const invalid of [
    { sensorWidthMm: 8 }, { sensorHeightMm: 6, sensorWidthMm: null },
    { sensorWidthMm: -8, sensorHeightMm: 6 }, { sensorWidthMm: 8, sensorHeightMm: 0 },
    { sensorWidthMm: "8", sensorHeightMm: 6 }, { sensorWidthMm: 8, sensorHeightMm: Infinity },
    { cropFactor: 0 }, { cropFactorReported: 21 }, { cropFactorReported: "4" },
    { sensorWidthMm: 8, sensorHeightMm: 6, cropFactorReported: -1 },
  ]) {
    assert.equal(camera.validateCameraSpec({ ...base, cropFactor: 4, ...invalid }).ok, false, JSON.stringify(invalid));
  }
});

test("missing native specifications are not manufactured from the camera app's output", () => {
  const missing = { pixelPitchUm: null, resolutionMp: null };
  const saved = spec({ ...missing, photoResolutionsMp: [12] });
  assert.deepEqual([saved.cropFactor, saved.cropFactorSource, saved.pixelPitchUm, saved.resolutionMp, saved.activeResolutionMp],
    [null, "unknown", null, null, 12]);
  assert.equal(spec(missing).activeResolutionMp, null);
  assert.equal(spec({ ...missing, sensorWidthMm: 8, sensorHeightMm: 6 }).cropFactor, fullFrame / 10);
});

test("video uniqueness ignores orientation and notes but not frame rate", () => {
  const mode = { widthPx: 3840, heightPx: 2160, fpsMax: 60 };
  const rotated = { widthPx: 2160, heightPx: 3840, fpsMax: 60 };
  for (const other of [mode, rotated]) {
    const result = camera.validateVideoModes([mode, { ...other, note: "same" }]);
    assert.ok(!result.ok);
    assert.equal(result.field, "videoModes");
  }
  assert.ok(camera.validateVideoModes([mode, { ...rotated, fpsMax: 30 }]).ok);
});
