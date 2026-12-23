# Mobilens Android: sensor size (2026-11-08)

For the Cloudflare camera migration, start with the [Android camera model guide](ANDROID_CAMERA_MODEL.md).
This older note covers optical-format display and moderator cleanup.

Instructions for an AI agent working on the Android app. Full description: `MOBILENS_API_FOR_FRONTEND.md`, section 16.

## What changed in the backend
- `sensorFormat` = **only** a value given by a person (the manufacturer's specification / a moderator).
- The backend computes the approximation itself and returns it in new camera fields (read-only):
  `sensorFormatApprox: String?` (e.g. `"1/2.55"`) and `sensorDenominatorApprox: Double?` (e.g. `2.55`).
- Filters and facets use `sensorDenominator ?: sensorDenominatorApprox`; the app changes nothing here.

## 1. REQUIRED: don't send a computed `sensorFormat`
Remove the code that computes the sensor size (from crop, pixel size, resolution, `cropFactor / 2.7` etc.)
and puts the result into `sensorFormat` in `POST /api/cameras`.

```kotlin
// before (example)
sensorFormat = sensorFormat ?: estimateSensorFormat(cropFactor, pixelPitchUm, ...)
// should be
sensorFormat = userTypedSensorFormat?.trim()?.takeIf { it.isNotEmpty() }   // otherwise null / no field
```

- For the Cloudflare API (section 21), send `sensorWidthMm` and `sensorHeightMm` **together** if the
  physical active area is known. Do not use digitally cropped output, zoom ratio or the optical-format denominator.
  Send a verified lens equivalent as `equivalentFocalLengthMm` and `equivalentFocalLengthSource`
  (`manufacturer` or `exif`), not a multiplier. See [the camera guide](ANDROID_CAMERA_MODEL.md).
- Send native `pixelPitchUm`, `resolutionMp`, `aspectRatio` and output `photoWidthPx`, `photoHeightPx`
  when known. Don't report a binned pixel pitch as native. Missing measurements may be `null`.
- Don't send `sensorFormatApprox` / `sensorDenominatorApprox` (the backend ignores them).

## 2. DTO
```kotlin
data class Camera(
    // ...existing fields...
    val sensorWidthMm: Double? = null,
    val sensorHeightMm: Double? = null,
    val cropFactor: Double? = null,
    val cropFactorReported: Double? = null,
    val cropFactorSource: String? = null,
    val sensorFormat: String? = null,
    val sensorDenominator: Double? = null,
    val sensorFormatApprox: String? = null,        // NEW
    val sensorDenominatorApprox: Double? = null,   // NEW
)
```

## 3. Display (specification, comparison, camera card)
```kotlin
fun Camera.sensorLabel(): String = when {
    !sensorFormat.isNullOrBlank() -> "$sensorFormat″"
    !sensorFormatApprox.isNullOrBlank() -> "≈$sensorFormatApprox″"
    else -> "—"
}
```
- `≈` only with an approximation. Optionally a caption/tooltip "approximation".
- Show `—` for unknown equivalents; never substitute crop 1. A photo's `exifFocalLength35mm` already
  includes its equivalent field of view. Do not multiply that value by crop or zoom again.
- Comparison: for "larger sensor" use `sensorDenominator ?: sensorDenominatorApprox` (a smaller number = a larger sensor).

## 4. Camera submission form
- The field "Sensor size (optional, from the specification)": empty by default, **without** automatic filling.
- Format: `1/1.28`, `1/2.55`, `1` (no inch sign, a decimal point). Empty = don't send the field.

## 5. Moderator's panel (if the app has one)
- Next to the `sensorFormat` field you can show the hint `≈ {sensorFormatApprox}″`, but **don't insert** it into the field.
- A new screen (optional) "Clean-up: sensor size":
  - `GET /api/cameras/sensor-format-review` → `{data: [...], total}`: cameras whose `sensorFormat` looks computed with an old formula.
    Show: the phone (`phone.modelName`), `type`, the saved `sensorFormat`, `≈sensorFormatApprox`, `matchedFormula`.
  - Buttons: "Confirm" → `POST /api/cameras/{id}/sensor-format-review {"action":"confirm"}`,
    "Clear" → `{"action":"clear"}`. Response `{ok, camera}` → remove the row from the list.

## 6. Checklist
- [ ] Computing `sensorFormat` before sending removed
- [ ] `Camera.sensorFormatApprox`, `Camera.sensorDenominatorApprox` in the DTO (`= null`)
- [ ] `sensorLabel()` with `≈` in the specification and comparison
- [ ] Form: sensor field empty by default
- [ ] (moderator) hint without inserting; clean-up screen
- [ ] Test: camera JSON with `"sensorFormat": null, "sensorFormatApprox": "1/2.55"` → "≈1/2.55″"
