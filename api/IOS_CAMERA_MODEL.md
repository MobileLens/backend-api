# Mobilens iOS: migrating camera data

[Notatka dla iOS: ekwiwalent obiektywu bez wymiarów matrycy](IOS_LENS_EQUIVALENCE.md)

For the iOS app using Swift, AVFoundation and Image I/O. The [API contract](MOBILENS_API_FOR_FRONTEND.md#21-camera-geometry-and-modes)
defines the wire fields. Use your existing API client and Bearer token. Production is `https://api.mobilens.tech`;
do not connect the app directly to Cloudflare D1 or R2.

**Ship tolerant readers first.** Update the camera list, phone details, comparison, submissions, gallery and stored drafts
before enabling new writes. Older responses lack the new keys; newer responses can contain explicit `null` where the
old app expected a number. Enable the new request fields only after the Worker supports them.

## 1. Decode old and new cameras

Use separate `Decodable` response and `Encodable` request types. Decoding a response and sending it back would turn
the server's computed `cropFactor` into a device report and could replace an entire mode list.

The example uses the **existing keys returned by both versions** for renamed measurements. Add these fields to the
app's existing DTOs, keeping its other fields. Use the explicit names from section 21 for new writes.

```swift
struct PhotoModeDTO: Decodable {
    let widthPx, heightPx, binningFactor: Int?
    let resolutionMp: Double
    let isDefault: Bool
}

struct SensorDTO: Decodable {
    let id, model: String
    let manufacturer, nativeAspectRatio, opticalFormat: String?
    let nativeWidthPx, nativeHeightPx: Int?
    let nativePixelPitchUm, widthMm, heightMm: Double?
}

struct CameraDTO: Decodable {
    let id: String
    let focalLengthMm, aperture: Double
    let focalLengthMaxMm, apertureNarrow: Double?
    let pixelPitchUm, resolutionMp, activeResolutionMp: Double?
    let sensorWidthMm, sensorHeightMm, cropFactor: Double?
    let equivalentFocalLengthMm, equivalentFocalLengthMaxMm, equivalenceMultiplier: Double?
    let equivalentAperture, equivalentApertureNarrow: Double?
    let equivalentFocalLengthSource: String?
    let equivalenceIsApproximate: Bool?
    let cropFactorSource, sensorId, sensorModel, sensorFormat, sensorFormatApprox: String?
    let sensor: SensorDTO?
    let photoModes: [PhotoModeDTO]?
    let photoResolutionsMp: [Double]?

    var outputMP: [Double] {
        if let modes = photoModes {
            return Set(modes.map(\.resolutionMp)).sorted(by: >)
        }
        return photoResolutionsMp ?? activeResolutionMp.map { [$0] } ?? []
    }

    var equivalentMinMm: Double? {
        equivalentFocalLengthMm ?? cropFactor.map { focalLengthMm * $0 }
    }
    var showApproximation: Bool {
        equivalenceIsApproximate ?? (cropFactorSource == "calculated" || cropFactorSource == "estimated")
    }
}
```

- Use `equivalentFocalLengthSource` for provenance. Only `sensor_dimensions` and `sensor_estimate` are
  approximations. Keep the old crop keys for older responses only. Never substitute `1` for an unknown multiplier.
- If using SwiftData/Core Data, migrate stored measurements to optional values and add the new fields or refresh the
  cached DTOs. Preserve offline drafts. Don't copy a cached effective crop into `cropFactorReported`.
- Distinguish missing `photoModes` from `[]`. The latter means no known modes, even when `activeResolutionMp`
  falls back to sensor MP. Render individual modes from `photoModes`; `outputMP` is only a compact summary.

## 2. Collect one physical lens at a time

1. For a virtual `AVCaptureDevice`, inspect `constituentDevices`. A triple camera is not one lens with a continuous
   zoom range. Keep wide, ultrawide and each telephoto separate. Never use `videoZoomFactor`, switch-over factors or
   the Camera app's “0.5× / 1× / 3×” labels as sensor crop. Don't identify a catalogue lens by its array position.
2. Use a known physical lens specification or a matching capture's EXIF focal length **in mm** and f-number.
   Only use a capture as the lens minimum for a known fixed lens. `activeFormat.videoFieldOfView` is not focal length.
   If either required value is unavailable, ask for it or save a draft. Never insert a 35 mm equivalent instead.
3. AVFoundation does not generally provide verified active sensor dimensions in millimetres or native pixel pitch.
   Omit both dimensions unless independently known for this lens. Do not reverse-engineer them from a field of view,
   a 48 MP label, a 12 MP photo, or the ratio of two EXIF focal lengths. A lens equivalent needs no sensor measurements.
4. On iOS 16+, `device.activeFormat.supportedMaxPhotoDimensions` gives candidate output dimensions for that format.
   Include only still sizes your capture pipeline actually offers for this lens. The selected `maxPhotoDimensions`
   is a ceiling, not a complete list. On older systems use confirmed output sizes or omit `photoModes`.
   Do not infer binning, native MP or the default mode from the largest size.

### Example: a fixed lens with one known output size

`POST /api/cameras` (JSON). Replace the example phone ID with the catalogue ID. The example intentionally omits
sensor measurements. Expect `201`, a pending camera `id`, a 24 mm equivalent, equivalent f/6.23 without `≈`
and a mode of about 12.19 MP. This is an example, not a device specification.

```json
{
  "smartphoneId": "example-phone",
  "type": "wide",
  "facing": "back",
  "focalLengthMinMm": 6.86,
  "equivalentFocalLengthMm": 24,
  "equivalentFocalLengthSource": "exif",
  "apertureMinFNumber": 1.78,
  "photoModes": [{ "widthPx": 4032, "heightPx": 3024 }]
}
```

When the user supplies a verified optical format, send `opticalFormat: "1/1.28"` without an inch sign. Never send
the approximation. Send `sensorModel` only for a known sensor, not the iPhone model or `AVCaptureDevice.uniqueID`.
The server assigns `sensorId`. A shared `sensor.widthMm` is not the active `sensorWidthMm` of this camera.

## 3. Read EXIF before editing or re-encoding

Use the original `AVCapturePhoto` file data or original image data from the picker. A `UIImage` round trip may
drop the metadata. Extract the fields before removing metadata from the upload. Absence is normal.

For the **lens**, prefer a documented base equivalent (`manufacturer`). Otherwise use the two positive EXIF
focal lengths from the same verified physical lens at its base setting, in a 4:3 capture without digital zoom
or extra cropping (`exif`). Aspect ratio or a virtual device's 1× label alone is not proof. If unsure, omit
the equivalent and source. The following helper returns **photo upload** fields, not a camera payload.

```swift
import Foundation
import ImageIO

func focalFields(from data: Data) -> [String: String] {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
          let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any],
          let exif = props[kCGImagePropertyExifDictionary as String] as? [String: Any]
    else { return [:] }

    func positive(_ key: CFString) -> Double? {
        guard let n = (exif[key as String] as? NSNumber)?.doubleValue,
              n.isFinite, n > 0 else { return nil }
        return n
    }
    var fields: [String: String] = [:]
    if let mm = positive(kCGImagePropertyExifFocalLength) {
        fields["exifFocalLength"] = String(mm)
    }
    if let eq = positive(kCGImagePropertyExifFocalLenIn35mmFilm) {
        fields["exifFocalLength35mm"] = String(eq)
    }
    if let z = positive(kCGImagePropertyExifDigitalZoomRatio), (1.0...100.0).contains(z) {
        fields["exifDigitalZoom"] = String(z)
    }
    return fields
}
```

For `POST /api/upload/photo/upload`, put `cameraId`, the **uploaded file's** `widthPx` and `heightPx`, and the
optional EXIF text fields before the `file` part in the multipart body. Keep existing aperture, ISO and shutter fields.
Use `String(Double)` for wire values, not a localized formatter. Do not upload a calculated fallback as EXIF.

For the gallery, decode `exifFocalLength35mm: Double?`. Display it directly when present. Otherwise estimate
`exifFocalLength × camera.equivalenceMultiplier × exifDigitalZoom` only if all three are known and the correct camera is linked.
Show `—` otherwise. Never apply crop or zoom to the already-equivalent EXIF value.

## 4. Update screens and mutations

- **Camera card and comparison:** show physical mm and aperture separately. Read the equivalent endpoints from
  the API. Mark estimates `≈` using `showApproximation`. Equivalent aperture is a depth-of-field comparison, not
  the exposure f-number. Use `sensorFormat` first, otherwise `≈` plus `sensorFormatApprox`, otherwise `—`.
- **Search:** use `URLComponents` and `URLQueryItem` for `sensor_id` or `sensor_model` on `GET /api/smartphones`.
  In `POST /api/smartphones/search`, put `sensorId` or `sensorModel` inside the relevant `cameras` item.
  A focal interval inside an optical zoom range matches even when the minimum focal length is outside the filter.
- **Moderator edits:** send only changed fields to `PATCH /api/cameras/:id`. `encodeIfPresent` omits `nil`; to
  clear dimensions call `encodeNil(forKey:)` for **both** keys. Omitting `photoModes` preserves them; `[]` clears
  them. A nonempty list replaces all modes. See section 21 for limits. Edit shared sensor facts only through
  `PATCH /api/cameras/sensors/:id` after confirming the change applies across phones.
- **Submission state:** keep the `201` camera ID for sample uploads. On `409 DUPLICATE_SUBMISSION` or `CAMERA_EXISTS`,
  use the returned `cameraId` to refresh the existing entry. On approval use `mergedInto ?? camera.id`, invalidate
  stale detail and comparison entries, and refresh `/api/cameras/mine`. Do not assume the submitted ID survives.

## 5. Acceptance checks

- Decode an old cached camera without new fields, then the example above. Neither should fail or show `0 MP` as a sensor fact.
- Add `sensorWidthMm: 9.6`, `sensorHeightMm: 7.2` to the example: expect `exif` and **24 mm**.
  Clear `equivalentFocalLengthMm` with an explicit `null`: expect `sensor_dimensions` and multiplier ≈3.606.
- Test a HEIC with EXIF equivalent 48 mm and zoom 2: show **48 mm**, not 96. Test a stripped image with no EXIF.
- Confirm a virtual camera does not generate an extra lens; an aperture-only edit preserves existing rich modes.
- Verify a request with one dimension missing on creation shows the server's `400 INVALID_FIELD` beside the field.

Platform references: [AVCaptureDevice](https://developer.apple.com/documentation/avfoundation/avcapturedevice),
[supportedMaxPhotoDimensions](https://developer.apple.com/documentation/avfoundation/avcapturedevice/format/supportedmaxphotodimensions),
[Image I/O](https://developer.apple.com/documentation/imageio).
