import assert from "node:assert/strict";
import { test } from "node:test";
import * as camera from "../src/lib/cameraSpec.js";
import { sensorApprox, sensorDiagonalMm } from "../src/lib/sensorApprox.js";

const base = {
  type: "wide", facing: "back", aperture: 1.8, focalLengthMm: 5,
  pixelPitchUm: 1, resolutionMp: 48,
};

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
    ...aliases, resolutionMp: 12, variableAperture: true, cropFactor: 3.5, cropFactorSource: "reported",
  });
  assert.deepEqual(patch, {
    resolutionMp: 50, activeResolutionMp: 12.5, aperture: 1.7, apertureNarrow: 4, variableAperture: true,
    focalLengthMm: 6.9, aspectRatio: "3:2", pixelPitchUm: 1.2, sensorFormat: "1/1.28",
  });
  const saved = spec(patch);
  assert.deepEqual(camera.cameraAliases(saved), aliases);
  assert.deepEqual(saved.photoResolutionsMp, [12.5]);
  assert.deepEqual(camera.cameraAliases(spec({ ...aliases, variableAperture: true })), aliases);
  assert.deepEqual(camera.normalizeCameraFields({ opticalFormat: null, cropFactor: 4, cropFactorReported: null }),
    { sensorFormat: null });
});

test("a supplied lens equivalent stays separate from the active dimensions", () => {
  const dimensions = { sensorWidthMm: 9.6, sensorHeightMm: 7.2 };
  const saved = spec({ ...dimensions, equivalentFocalLengthMm: 19, equivalentFocalLengthSource: "manufacturer" });
  assert.equal(saved.equivalentFocalLengthSource, "manufacturer");
  assert.equal(saved.equivalentFocalLengthMm, 19);
  assert.equal(saved.cropFactorReported, null);
  assert.equal(saved.cropFactor, null);
  assert.equal(saved.sensorFormatApprox, "1/1.33");
  assert.equal(sensorDiagonalMm({ ...saved, photoWidthPx: 8000, photoHeightPx: 6000 }), 12);
  assert.equal(sensorApprox(dimensions)?.denominator, 1.33);
  const cleared = spec({ ...saved, sensorWidthMm: null, sensorHeightMm: null });
  assert.equal(cleared.equivalentFocalLengthMm, 19);
});

test("derived geometry and old effective values are never saved as supplied lens facts", () => {
  const saved = spec({
    cropFactor: 7, cropFactorReported: null, cropFactorSource: "calculated",
    sensorAspectRatio: "3:2", resolutionMp: 54, photoWidthPx: 4000, photoHeightPx: 2250,
  });
  assert.equal(saved.equivalentFocalLengthSource, null);
  assert.equal(saved.cropFactorReported, null);
  assert.equal(saved.equivalentFocalLengthMm, null);
  assert.equal(saved.cropFactor, null);
  assert.equal(spec({ ...spec(), pixelPitchUm: 2 }).cropFactor, null);
});

test("incomplete or invalid geometry and invalid equivalents do not fall back silently", () => {
  for (const invalid of [
    { sensorWidthMm: 8 }, { sensorHeightMm: 6, sensorWidthMm: null },
    { sensorWidthMm: -8, sensorHeightMm: 6 }, { sensorWidthMm: 8, sensorHeightMm: 0 },
    { sensorWidthMm: "8", sensorHeightMm: 6 }, { sensorWidthMm: 8, sensorHeightMm: Infinity },
    { equivalentFocalLengthMm: 4, equivalentFocalLengthSource: "exif" },
    { equivalentFocalLengthMm: 101, equivalentFocalLengthSource: "manufacturer" },
    { equivalentFocalLengthMm: 24, equivalentFocalLengthSource: "legacy" },
  ]) {
    assert.equal(camera.validateCameraSpec({ ...base, ...invalid }).ok, false, JSON.stringify(invalid));
  }
});

test("missing native specifications are not manufactured from the camera app's output", () => {
  const missing = { pixelPitchUm: null, resolutionMp: null };
  const saved = spec({ ...missing, photoResolutionsMp: [12] });
  assert.deepEqual([saved.cropFactor, saved.cropFactorSource, saved.pixelPitchUm, saved.resolutionMp, saved.activeResolutionMp],
    [null, "unknown", null, null, 12]);
  assert.equal(spec(missing).activeResolutionMp, null);
  assert.equal(spec({ ...missing, sensorWidthMm: 8, sensorHeightMm: 6 }).cropFactor, null);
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
