# Mobilens Android: migrating camera data

For the Android app using Kotlin, Camera2 and AndroidX ExifInterface. See the
[API contract](MOBILENS_API_FOR_FRONTEND.md#21-camera-geometry-and-modes) for the full field list.
Use the existing authenticated API client (`https://api.mobilens.tech` in production). The app never writes
directly to Cloudflare D1 or R2.

**Rollout order:** first make camera lists, details, comparison, submissions, uploads and local storage tolerate
missing keys and explicit `null`. Then enable new requests once the Worker supports them. Older cached objects may
have only the old names. A missing crop, pitch or MP value must not become zero or a default multiplier of one.

## 1. Update response models and local storage

Merge these fields into the existing DTOs. The example uses Kotlin serialization and the **old measurement names
returned by both API versions**. Use the explicit aliases in section 21 for new requests. Do not serialize a response
object back as a submission or moderator edit.

```kotlin
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

val apiJson = Json { ignoreUnknownKeys = true }

@Serializable
data class PhotoModeDto(
    val resolutionMp: Double,
    val widthPx: Int? = null, val heightPx: Int? = null,
    val binningFactor: Int? = null, val isDefault: Boolean = false
)

@Serializable
data class SensorDto(
    val id: String, val model: String,
    val manufacturer: String? = null, val nativeAspectRatio: String? = null,
    val opticalFormat: String? = null, val nativePixelPitchUm: Double? = null,
    val nativeWidthPx: Int? = null, val nativeHeightPx: Int? = null,
    val widthMm: Double? = null, val heightMm: Double? = null
)

@Serializable
data class CameraDto(
    val id: String, val focalLengthMm: Double, val aperture: Double,
    val focalLengthMaxMm: Double? = null, val apertureNarrow: Double? = null,
    val pixelPitchUm: Double? = null, val resolutionMp: Double? = null,
    val activeResolutionMp: Double? = null,
    val sensorWidthMm: Double? = null, val sensorHeightMm: Double? = null,
    val cropFactor: Double? = null, val cropFactorReported: Double? = null,
    val cropFactorSource: String? = null,
    val equivalentFocalLengthMm: Double? = null, val equivalentFocalLengthMaxMm: Double? = null,
    val equivalentFocalLengthSource: String? = null, val equivalenceMultiplier: Double? = null,
    val equivalentAperture: Double? = null, val equivalentApertureNarrow: Double? = null,
    val equivalenceIsApproximate: Boolean? = null,
    val sensorId: String? = null, val sensorModel: String? = null,
    val sensor: SensorDto? = null,
    val sensorFormat: String? = null, val sensorFormatApprox: String? = null,
    val photoModes: List<PhotoModeDto>? = null,
    val photoResolutionsMp: List<Double>? = null
) {
    val equivalentMinMm get() = equivalentFocalLengthMm ?: cropFactor?.let { focalLengthMm * it }
    val outputMp get() = photoModes?.map { it.resolutionMp }?.distinct()?.sortedDescending()
        ?: photoResolutionsMp ?: listOfNotNull(activeResolutionMp)
}
```

- Keep `equivalentFocalLengthSource` forward-compatible. `sensor_dimensions` and `sensor_estimate` are
  approximations; `unknown` has no multiplier. On older responses treat `calculated` and `estimated` as estimates.
- With Room, make the corresponding columns nullable and migrate cached rows. Keep drafts and pending upload IDs.
  Never promote an old client estimate or a cached effective `cropFactor` to `cropFactorReported`.
- `photoModes == null` permits the legacy fallback; `[]` means no known output modes. Render full modes individually
  even when their MP totals match. `outputMp` is a compact summary, not evidence of native resolution.

## 2. Read the correct physical Camera2 sensor

For API 28+, check `REQUEST_AVAILABLE_CAPABILITIES_LOGICAL_MULTI_CAMERA` and `physicalCameraIds`.
Read each accessible physical camera's own `CameraCharacteristics` via `CameraManager`. Avoid submitting both a
logical camera and its constituent lenses. Some manufacturers hide physical cameras or restrict their metadata.
When a field is unavailable, leave it unknown. Camera2 IDs are local to the device, not Mobilens `cameraId` or `sensorId`.

- `LENS_INFO_AVAILABLE_FOCAL_LENGTHS` is physical mm, `LENS_INFO_AVAILABLE_APERTURES` is f-numbers. For a verified
  fixed lens, use its actual values. Do not report multiple fixed cameras as one optical zoom lens. For a genuine
  variable lens send the minimum, the maximum and the corresponding `opticalZoom` or `variableAperture` flag.
- `SENSOR_INFO_PHYSICAL_SIZE` describes the full pixel array in mm. `SENSOR_INFO_ACTIVE_ARRAY_SIZE` is a rectangle
  **in pixels**. Where both arrays refer to the same physical sensor and coordinate system, scale each physical
  dimension by the active/full pixel count on that axis. If already given active-area mm by a verified source, use
  those directly; don't scale twice.
- Never use `SCALER_CROP_REGION`, `CONTROL_ZOOM_RATIO`, CameraX `ZoomState`, viewfinder size or an EXIF focal-length
  ratio for sensor dimensions or `cropFactorReported`. Standard Camera2 zoom is not a full-frame crop factor.

```kotlin
import android.hardware.camera2.CameraCharacteristics as CC
import android.os.Build

data class ActiveArea(val widthMm: Double, val heightMm: Double)

// Only call for a physical lens with trustworthy, matching sensor metadata.
fun activeArea(c: CC): ActiveArea? {
    val mm = c.get(CC.SENSOR_INFO_PHYSICAL_SIZE) ?: return null
    val useMax = Build.VERSION.SDK_INT >= 31 &&
        c.get(CC.REQUEST_AVAILABLE_CAPABILITIES)
            ?.contains(CC.REQUEST_AVAILABLE_CAPABILITIES_ULTRA_HIGH_RESOLUTION_SENSOR) == true
    val full = if (useMax && Build.VERSION.SDK_INT >= 31)
        c.get(CC.SENSOR_INFO_PIXEL_ARRAY_SIZE_MAXIMUM_RESOLUTION)
    else c.get(CC.SENSOR_INFO_PIXEL_ARRAY_SIZE)
    val active = if (useMax && Build.VERSION.SDK_INT >= 31)
        c.get(CC.SENSOR_INFO_ACTIVE_ARRAY_SIZE_MAXIMUM_RESOLUTION)
    else c.get(CC.SENSOR_INFO_ACTIVE_ARRAY_SIZE)
    if (full == null || active == null ||
        active.width() !in 1..full.width || active.height() !in 1..full.height) return null
    val w = mm.width.toDouble() * active.width() / full.width
    val h = mm.height.toDouble() * active.height() / full.height
    if (!w.isFinite() || !h.isFinite() || w <= 0 || h <= 0) return null
    return ActiveArea(maxOf(w, h), minOf(w, h))
}
```

This snippet needs `compileSdk` 31 or newer. Never mix maximum-resolution and default arrays. If only binned
dimensions are exposed, don't use them as native MP or to infer native pixel pitch. With a verified native array,
pitch in µm is `1000 × fullWidthMm / fullWidthPx`; check the height axis agrees. Use the native active pixel count
for `sensorResolutionMp` only when confirmed. If you only know the JPEG output, send a photo mode instead.

## 3. Build the submission

`POST /api/cameras` (JSON). Replace `example-phone` with the catalogue ID. This synthetic fixture has a 48 MP
sensor, 12 MP default output and a known 2×2 binning mode. Expect `201`, a pending camera `id`,
`equivalentFocalLengthSource: "sensor_dimensions"`, multiplier ≈3.606 and `photoResolutionsMp: [48,12]`.

```json
{
  "smartphoneId": "example-phone",
  "type": "wide",
  "facing": "back",
  "focalLengthMinMm": 6.7,
  "apertureMinFNumber": 1.8,
  "sensorWidthMm": 9.6,
  "sensorHeightMm": 7.2,
  "nativePixelPitchUm": 1.2,
  "sensorResolutionMp": 48,
  "sensorAspectRatio": "4:3",
  "photoModes": [
    { "widthPx": 8000, "heightPx": 6000 },
    { "widthPx": 4000, "heightPx": 3000, "binningFactor": 2, "isDefault": true }
  ]
}
```

- `SCALER_STREAM_CONFIGURATION_MAP.getOutputSizes(ImageFormat.JPEG)` gives supported candidates, not the user's
  photo-mode menu. Send only confirmed still modes for that lens. Normalize orientation, deduplicate, and send at
  most eight. Include dimensions or MP; if both are given they must agree within 2%. Use at most one default.
  Omit binning if unknown. Never infer it just from a 4:1 ratio of MP counts.
- A verified `sensorModel` links the shared record. Don't put `Build.MODEL` there. `sensor.widthMm` describes
  native silicon; `sensorWidthMm` describes the camera's active area. A supplied `opticalFormat`, e.g. `"1/1.28"`,
  must come from a person or specification, never `sensorFormatApprox`.
- Send both active dimensions or neither. For a known base view, send `equivalentFocalLengthMm` with
  `equivalentFocalLengthSource: "manufacturer"` or `"exif"` (same physical lens, no digital zoom or extra crop).
  Otherwise omit both. Never send an estimate, `cropFactorReported` or an arbitrary gallery frame's equivalent.

## 4. Extract and upload EXIF

Use AndroidX ExifInterface on the original content URI or file before resizing, stripping metadata or re-encoding.
Read it off the UI thread and close the stream with `use`. Missing tags should not block uploading.

```kotlin
import androidx.exifinterface.media.ExifInterface

fun focalFields(exif: ExifInterface): Map<String, String> = buildMap {
    fun positive(tag: String) = exif.getAttributeDouble(tag, Double.NaN)
        .takeIf { it.isFinite() && it > 0.0 }

    positive(ExifInterface.TAG_FOCAL_LENGTH)?.let { put("exifFocalLength", it.toString()) }
    positive(ExifInterface.TAG_FOCAL_LENGTH_IN_35MM_FILM)?.let {
        put("exifFocalLength35mm", it.toString())
    }
    positive(ExifInterface.TAG_DIGITAL_ZOOM_RATIO)?.takeIf { it in 1.0..100.0 }?.let {
        put("exifDigitalZoom", it.toString())
    }
}
```

For `POST /api/upload/photo/upload`, add `cameraId`, the uploaded file's `widthPx`, `heightPx`, and optional
EXIF fields as multipart text **before** the `file` part. Keep existing aperture, ISO and shutter fields. Use
`Double.toString()` for a decimal point regardless of locale. Don't send a calculated equivalent as EXIF.

Decode `exifFocalLength35mm: Double?` in gallery, personal uploads and moderator models. Display it as-is.
Only when absent, estimate `exifFocalLength × camera.equivalenceMultiplier × exifDigitalZoom` if all three are known for
the linked lens. Otherwise show `—`. Never multiply a 35 mm EXIF value by crop or zoom again.

## 5. Screens, edits and retries

- **Details and comparison:** keep physical mm and aperture. Use the API's equivalent endpoints;
  distinguish equivalent aperture from the exposure f-number. Show `≈` if `equivalenceIsApproximate`, `—` if unknown.
  Display `sensorFormat` first, then `≈` plus `sensorFormatApprox`. Never compare unknown sensor sizes as zero.
- **Search:** encode `sensor_id` or `sensor_model` as query parameters on `GET /api/smartphones`. POST search
  uses `cameras: [{sensorId: …}]` or `cameras: [{sensorModel: …}]`. Matches are exact and case-insensitive.
  Do not re-filter a zoom lens using only its minimum focal length; the server checks range overlap.
- **Moderator edits:** build a `JsonObject` of changed keys for `PATCH /api/cameras/:id`. To clear active dimensions,
  put `JsonNull` under **both** names. Omitting `photoModes` preserves them; `[]` clears them; a list replaces all.
  Shared native fields use `PATCH /api/cameras/sensors/:id` and affect other phones too.
- **Submissions:** use the pending `id` for samples. On `409 DUPLICATE_SUBMISSION` or `CAMERA_EXISTS`, refresh using
  `cameraId` instead of posting again. On approval use `mergedInto ?: camera.id`; refresh phone details, comparison
  and `/api/cameras/mine`. A merged submission may no longer have its own camera row.

## 6. Acceptance checks

- Decode a legacy camera without `photoModes`, and a new one with `cropFactor`, pitch and sensor MP all `null`.
- For a 10 × 7.5 mm full array, 8000 × 6000 full pixels and 7680 × 5760 active pixels, expect 9.6 × 7.2 mm.
  A missing matching maximum-resolution pair must not produce invented measurements.
- Add `equivalentFocalLengthMm: 24` and `equivalentFocalLengthSource: "manufacturer"` to the fixture.
  Expect 24 mm without `≈`, multiplier `24 / 6.7` despite the supplied dimensions.
- Verify two telephotos with different physical focal lengths remain distinct. An unrelated PATCH must preserve rich modes.
- Check an image with 48 mm equivalent and 2× digital zoom displays **48 mm**, not 96. Test a stripped image and a
  decimal-comma device locale as well.

Platform references: [CameraCharacteristics](https://developer.android.com/reference/android/hardware/camera2/CameraCharacteristics),
[multi-camera API](https://developer.android.com/media/camera/camera2/multi-camera),
[AndroidX ExifInterface](https://developer.android.com/reference/androidx/exifinterface/media/ExifInterface).
