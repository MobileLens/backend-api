# Mobilens API: guide for the frontend (for AI/developers)

Base URL: `https://api.mobilens.tech` · all endpoints under `/api/...` · JSON (except uploads) · `GET /health` → `{status:"ok"}`.
Website (web frontend): `https://mobilens.tech`. Document version: 2026-12-23. Section 20 covers Cloudflare; [section 21](#21-camera-geometry-and-modes) covers the camera model, [section 22](#22-bug-and-wrong-specs-reports) bug reports.

Mobile implementation guides: [iOS (Swift)](IOS_CAMERA_MODEL.md) · [Android (Kotlin)](ANDROID_CAMERA_MODEL.md).

## 1. General rules
- **Auth:** Bearer token. After sign-in/sign-up the response has `token`; send `Authorization: Bearer <token>`. Keep the token in memory/storage and don't rely on cookies.
- **CORS/Origin:** the backend accepts only origins from `ALLOWED_ORIGINS` on the server, matched exactly (scheme + host, no path and no trailing `/`). In production that is now only `https://mobilens.tech`; on staging also `http://localhost:5173` and the staging website, whose address is not public (the secret `EXTRA_ORIGINS`, see `DEPLOY.md`). Any other origin (e.g. `127.0.0.1`, another port) → no CORS headers / `403 INVALID_ORIGIN` on auth. A new origin is added in the API configuration and deployed. Mobile apps don't send `Origin`, so this doesn't concern them.
- **Errors:** always `{ "error": "<message>", "code": "<CONSTANT_CODE>", ...extra }` (e.g. `field`). The frontend should base its logic on `code`, not on the text.
- **Message language:** the header `Accept-Language: pl` or `en` (or `?lang=pl|en`).
- **Roles:** `user < reviewer < moderator < admin`. The role is in `user.role` on sign-in. It can't be set at sign-up.
- **Banned:** a ban deletes sessions, so an old token gets `401 UNAUTHORIZED`, and signing in gets `403 USER_BANNED` (reason and end date: section 19).
- **Pagination:** `?page=1&limit=20` → `{data:[...], page, limit}`.
- **Statistics:** when the app starts, call `POST /api/stats/visit` once (no auth, returns `{counted}`).
- **Limits:** every endpoint can answer `429 RATE_LIMITED` with a `Retry-After` header (seconds). JSON body max 1 MB (`413 BODY_TOO_LARGE`). Details in section 19.
- **EXIF:** the frontend strips EXIF before uploading, but send the values for the `exif*` fields explicitly (see upload).

## 2. Auth (`/api/auth`, better-auth)
- `POST /api/auth/sign-up/email` `{email, password, name, username?, callbackURL}` → `{token: null, user}`: **e-mail verification is ON**: the account is created, but the token is `null` and an e-mail with a link goes to the address. `callbackURL` = the **full address** of the page the user returns to after clicking (e.g. `https://mobilens.tech/login?verified=1`), details in section 14. Password: min. 8 characters, a lowercase and an uppercase letter, a digit, a special character (`PASSWORD_TOO_WEAK`).
- `POST /api/auth/sign-in/email` `{email, password}` → `{token, user:{id,email,name,role,emailVerified,...}}`. Unconfirmed address → `403 EMAIL_NOT_VERIFIED`.
- `GET /api/auth/get-session` (Bearer) · `POST /api/auth/sign-out`.
- Password reset, resending the e-mail, changing the e-mail address: section 14.
- Account: `GET /api/account/export` (data export), `DELETE /api/account` (delete the account), `GET /api/account/promotion` (promotion offer), `POST /api/account/promotion/:id/accept|reject`.

## 3. Public data (no auth)
- `GET /api/brands`, `GET /api/brands/:id` → `Brand` with the number of phones (`phoneCount`, `verifiedPhoneCount`)
- `GET /api/smartphones?q=&brand_id=&sort=&page=&limit=` (+ filters: `verified`, `variable_aperture`, `optical_zoom`, `video_min_width`, `video_min_fps`; full list in section 11) → a list with `brandName`, `verified`. `sort`: `name` (default, model name) | `brand` (brand, then model) | `trending` (most views in the last 30 days, then all-time views) | `new`; any other value → `400 INVALID_SORT`
- `GET /api/smartphones/facets[?verified=true|false]` → filter ranges from values in the catalogue (type `Facets` in section 10); `Cache-Control: public, max-age=300` + `ETag`
- `GET /api/smartphones/names` → `{names: string[]}`: names of brands (only those with at least one phone) and models of all phones (unverified ones too), each once, exactly as saved, sorted ascending. A dictionary for correcting typos in the search ("smasnug" → "Samsung"). `Cache-Control: public, max-age=300` + a weak `ETag` (`If-None-Match` → `304`).
- `GET /api/smartphones/:id` (details + approved cameras with `videoModes`). The id of a phone merged into another keeps working: the target phone comes back, with the **new** `id` in the response.
- `GET /api/smartphones/compare?ids=a,b,c` (2–4 ids; more → `TOO_MANY_IDS`)
- `GET /api/smartphones/:id/photos` (verified only), `POST /api/smartphones/:id/view`
- `GET /api/cameras?smartphone_id=<id>` (required; approved cameras)
- `GET /api/reviews?smartphone_id=<id>` (published), `GET /api/reviews/:id`, `GET /api/reviews/:id/comments`

## 3a. Equivalent values (35 mm)

Use the camera's `equivalentFocalLengthMm` and `equivalentAperture`, plus `equivalentFocalLengthMaxMm`
and `equivalentApertureNarrow` for optical zoom / variable aperture. Show `≈` only when `equivalenceIsApproximate`
is true; show `—` for missing values. For individual photos prefer `exifFocalLength35mm`. See section 21 for provenance.

The API filters by these values: `eq_focal_min`, `eq_focal_max`, `eq_aperture_max` in `GET /api/smartphones`.

## 4. Signed-in user
- **Favourites:** `GET /api/favorites`, `POST|DELETE /api/favorites/:smartphoneId`
- **Submitting a camera (to any phone in the catalogue, unverified ones too):** `POST /api/cameras` (any signed-in user; status `pending`):
  ```json
  {"smartphoneId":"…","type":"wide|ultrawide|tele|macro|other","facing":"back|front|other",
   "focalLengthMm":6.9,"aperture":1.7,"sensorWidthMm":9.792,"sensorHeightMm":7.3728,"pixelPitchUm":1.2,
   "resolutionMp":50,"photoResolutionsMp":[50,12.5],"afZones":0,"ois":"optical",
   "variableAperture":false,"apertureNarrow":null,"opticalZoom":false,"focalLengthMaxMm":null,
   "sensorFormat":"1/1.28","photoWidthPx":8160,"photoHeightPx":6144,"aspectRatio":"4:3","note":null,
   "videoModes":[{"widthPx":3840,"heightPx":2160,"fpsMax":60,"note":null}]}
  ```
  Ranges: focal length 0.5–100, aperture 0.5–32, equivalent 1–20 times the physical focal length, pixel pitch 0.1–10, MP 0.1–500. `photoResolutionsMp`: an optional list of photo resolutions (section 17); a value may be larger than `resolutionMp`, because some camera apps upscale, but at most 3 times; the old `activeResolutionMp` is still accepted and turned into a list. Variable aperture requires `apertureNarrow > aperture`; optical zoom requires `focalLengthMaxMm > focalLengthMm`. Validation error: `400 INVALID_FIELD` + `field`.
  Optional fields (may be left out or sent as `null`; `""` = `null`): `sensorFormat`: the sensor size without the inch sign, with a decimal point: `"1/1.28"`, `"1/2.55"`, `"1"`; `photoWidthPx`/`photoHeightPx`: max photo dimensions (integers 1–30000; the longer side always goes to `photoWidthPx`; if you send portrait dimensions, the backend swaps them itself); `aspectRatio`: sensor proportions `"4:3"`, `"3:2"`, `"1:1"`, `"16:9"`; `note`: a moderator's note (≤500 characters), shown as a footnote under the specification; only a moderator sets it (from an ordinary user it is ignored). `PATCH /api/cameras/:id` and `PATCH /api/cameras/:id/review` accept the same fields.
  The response contains `samples` (sample photo coverage for variable aperture/zoom).
- **Adding a phone to the catalogue (the "My phone" → "Submit to database" screen):** `POST /api/smartphones` (any signed-in user) `{brandName | brandId, modelName, releaseDate?}`. The mobile app only knows text (e.g. `Build.MANUFACTURER`/`Build.MODEL`), so send `brandName`: the brand is matched ignoring letter case and created when missing. Response: `201` a new entry (`verified:false` until a moderator confirms it) or `200` with `existing:true` when this model of this brand already exists (use the returned `id`). Then submit the camera: `POST /api/cameras` with that `id`. Limit: 10 new phones per day (`429 PHONE_LIMIT_REACHED`; no limit for moderators). Errors: `MISSING_FIELDS`, `BRAND_NOT_FOUND` (404), `INVALID_FIELD` (`field`).
- `GET /api/cameras/mine`: your own submissions with their status.
- **Upload (multipart/form-data, one file field named `file`; send text fields BEFORE `file`):**
  - `POST /api/upload/photo/upload`: fields `cameraId`, `widthPx`, `heightPx`, optionally `exifFocalLength`, `exifFocalLength35mm`, `exifAperture`, `exifIso`, `exifShutterSpeed`, `exifDigitalZoom` (digital zoom of the frame: a number 1–100, `1` = no zoom, `2` = 2× crop; any other/empty value is saved as `null` and doesn't stop the upload) → `{id, status:"pending", objectKey, thumbUrl, mediumUrl}`. Send all fields before the `file` part. The photo is private until a moderator verifies it.
  - `POST /api/upload/review-media/upload`: only `file`, images only → `{objectKey, storageUrl, url}`; `url` is a signed link valid for 1 h (a preview for the author).
  - `POST /api/upload/device-image/upload` (moderator+): only `file`.
  - Send clean files (file too large → `413 FILE_TOO_LARGE`).
- **Reviews:** `POST /api/reviews` `{smartphoneId,title,contentMarkdown,mediaItems?:[{objectKey,type?:"photo",displayOrder}]}` (first upload the review media, then give the `objectKey` here). `reviewer`+ publishes at once, an ordinary user's review goes to `pending`. `GET /api/reviews/mine`, `PATCH /api/reviews/:id` `{title?,contentMarkdown?,status?}` (status: `draft|pending|published|hidden`), `DELETE /api/reviews/:id`. Title max 256 characters, text max 200,000.
- **Likes/comments (published reviews only):** `POST|DELETE /api/reviews/:id/like`, `POST /api/reviews/:id/comments` `{content}`, `DELETE /api/reviews/comments/:commentId` (author or moderator+). Reviews return `likeCount`, `commentCount`, `likedByMe`, `authorName`.
- **Notifications:** `GET /api/notifications?unread=1&page=&limit=`, `GET /api/notifications/unread-count`, `POST /api/notifications/read-all`, `PATCH /api/notifications/:id/read`. Types and payload: section 10. Each also has `phone` and `review`, to show the name.
- **Reporting content and blocking users:** `POST /api/reports`, `/api/account/blocks`: section 19.
- **Reporting a bug or wrong specs of this phone** (also without an account): `POST /api/bug-reports`: section 22.

## 5. Moderator (`moderator`+)
- `POST|PATCH /api/brands`, `PATCH /api/smartphones/:id` (edit a phone; `PATCH` marks the phone as verified). A phone added by a moderator (`POST`) is verified at once, and only a moderator may set its `imageUrl` (max 512 characters, otherwise `400 INVALID_FIELD` + `field`).
- `GET /api/cameras/pending` (each submission has `videoModes`, `samples`, `phone`), `DELETE /api/cameras/:id` (deletes the camera together with its photos and video modes → `{ok, deletedPhotos}`; `404 CAMERA_NOT_FOUND`).
- `PATCH /api/cameras/:id`: edit the specification without changing the status; `PATCH /api/cameras/:id/review` `{status:"approved"|"rejected", reason?, ...corrections}`: handle a `pending` submission (otherwise `409 ALREADY_REVIEWED`). Sample photos are not required; `samples` is only information.
  Both return `{ok:true, camera: Camera & {videoModes: VideoMode[]}}`. Review also returns `mergedInto: string | null`; use the surviving camera ID after a merge.
- **Video modes** (e.g. adding 4K 60 fps or 1080p 960 fps that the phone didn't report): the optional field `videoModes: [{widthPx, heightPx, fpsMax, note?}]` in both PATCH requests.
  - It is the **full target list**: no field = no change, `[]` deletes all modes. `videoModes` alone is enough (no `NOTHING_TO_UPDATE`).
  - In `/review` it works only with `approved`; with `rejected` it is ignored.
  - Validation: max 30 modes, `widthPx`/`heightPx` 1–16384, `fpsMax` 1–2000 (e.g. 960 fps, 1920 fps in Huawei phones with a Cine lens; interpolated values, e.g. 7680 fps, are not modes: a moderator writes them in the `note` of the 1920 fps mode), `note` ≤ 128 characters; the same mode twice (resolution regardless of orientation + `fpsMax`) → `400 INVALID_FIELD` (`field: "videoModes"` or `"videoModes.fpsMax"` etc.). After an error nothing is saved (neither the modes, nor the other changes, nor the status).
  - The camera, status and modes are saved in one transaction.
  - Panel: in the submission / camera card, a `videoModes` list with width × height × fps fields + a note, "Add mode", "×" next to a mode; "Save" → `PATCH /api/cameras/:id {videoModes:[...]}`, "Approve" → `PATCH /api/cameras/:id/review {status:"approved", videoModes:[...]}`. Send the whole list, unchanged modes included.
- Cleaning up `sensorFormat` (values once computed by the app): `GET /api/cameras/sensor-format-review`, `POST /api/cameras/:id/sensor-format-review`: section 16.
- `GET /api/reviews/pending`; approving reviews: `PATCH /api/reviews/:id` `{status:"published"|"draft", reason?}` (only from `pending`).
- Media: `GET /api/admin/media/pending`, `PATCH /api/admin/media/photos/:id` `{status:"verified"|"deleted", reason?}`, `PATCH …/:id/metadata`.
- Reports from users: `GET /api/admin/reports`, `PATCH /api/admin/reports/:id`; model codes: `GET /api/admin/build-models`, `DELETE /api/admin/build-models/:key`: section 19. Bug reports: section 22.
- Statistics: `GET /api/admin/stats`, `GET /api/admin/dashboard`.
- The panel's first page: `GET /api/admin/queues` (what is waiting), `GET /api/admin/actions` (recent decisions of the staff): section 23.

## 6. Admin (`admin`)
- `GET /api/admin/users`, `PATCH /api/admin/users/:id/role` `{role}` (promotion to `reviewer` = an offer, `202 pending`; the user accepts it in `/api/account/promotion`), `GET|DELETE /api/admin/promotions…`, `DELETE /api/admin/users/:id`, `GET /api/admin/role-log`.
- Bans: `POST /api/admin/users/:id/ban` `{reason (≤500), expiresAt?: ISO future date}`, `DELETE /api/admin/users/:id/ban`, `GET /api/admin/bans`.
- Hidden reviews: `GET /api/reviews/hidden`; deleting: `DELETE /api/reviews/:id`, brands/phones: `DELETE /api/brands|smartphones/:id` (deleting a phone also deletes its cameras, photos and picture; `404 SMARTPHONE_NOT_FOUND`; a brand with phones → `409 BRAND_IN_USE`).

## 7. Media
- Public files (device pictures, verified photos, media of published reviews) are under `https://api.mobilens.tech/media/...`. Use the `url`/`imageUrl` field from the API response; don't build addresses by hand.
- Private files (before verification) have signed links `/api/media/private/...?exp&sig` (valid 1–2 h). After they expire, fetch the resource from the API again.

## 8. Most common error codes
`RATE_LIMITED`(429, `Retry-After`) · `BODY_TOO_LARGE`(413) · `BUSY`(503, `Retry-After`) · `PHONE_LIMIT_REACHED`(429) · `BRAND_EXISTS`/`BRAND_IN_USE`(409) · `ALREADY_REPORTED`/`REPORT_ALREADY_CLOSED`(409) · `CANNOT_BLOCK`(400) · `UNSUPPORTED_MEDIA_TYPE`(400) · `INVALID_IMAGE`(400) · `BUILD_MODEL_TAKEN`(409) · `MERGE_SAME_PHONE`(400) · `INVALID_ORIGIN`(403) · `USER_BANNED`(403) · `FORBIDDEN`(403) · `UNAUTHORIZED`(401) · `MISSING_FIELDS`/`INVALID_FIELD`(400, `field`) · `INVALID_BODY`(400) · `NOT_FOUND`/`SMARTPHONE_NOT_FOUND`/`REVIEW_NOT_FOUND`(404) · `REVIEW_NOT_PUBLISHED`(409) · `ALREADY_REVIEWED`/`CAMERA_EXISTS`/`DUPLICATE_SUBMISSION`(409) · `UPLOAD_NOT_FOUND`(409) · `MEDIA_ALREADY_DELETED`(409) · `STATUS_NOT_ALLOWED`(403) · `INVALID_STATUS`/`NAME_REQUIRED`/`NOTHING_TO_UPDATE`(400) · `USERNAME_TAKEN`(409) · `COMMENT_NOT_FOUND`/`REPORT_NOT_FOUND`/`BUILD_MODEL_NOT_FOUND`/`USER_NOT_FOUND`(404) · `TOO_FEW_IDS`(400) · `TOO_MANY_IDS`(400) · `INVALID_FILTER`/`INVALID_SORT`/`INVALID_PAGE`(400) · auth: `SIGN_UP_NOT_ALLOWED`(403, only on staging: the address is not on the list of testers), `EMAIL_NOT_VERIFIED`(403), `INVALID_EMAIL_OR_PASSWORD`(401), `PASSWORD_TOO_WEAK`(400), `INVALID_TOKEN`(400), `INVALID_CALLBACK_URL`/`INVALID_REDIRECT_URL`(403, a page address outside `ALLOWED_ORIGINS`), `USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL`(422).

## 9. Test account (dev only)
`admin@test.com` / `Test1234!Admin` (role admin). Change/delete it before handing the project over.

## 10. Response shapes (TypeScript): no need to call the endpoints to learn the types
Dates (`Date`) arrive as an ISO string (`"2026-10-09T15:59:20.000Z"`). `null` = no value. All `*Url`/`url` in responses are ready https addresses for `<img>`/`<video>`.

```ts
type Role = "user" | "reviewer" | "moderator" | "admin";
type Paged<T> = { data: T[]; page: number; limit: number };

// ── catalogue ──
type Brand = { id: string; name: string; logoUrl: string | null;
  phoneCount: number; verifiedPhoneCount: number };   // all phones of the brand / only verified ones
type PhoneListItem = {              // GET /api/smartphones -> Paged<PhoneListItem> & {total:number; sort:string}
  id: string; modelName: string; imageUrl: string | null; releaseDate: string | null; // "YYYY-MM-DD"
  viewCount: number;                // all-time views
  recentViewCount: number;          // views in the last 30 days (what sort=trending uses); only in this list and in search
  brandId: string; brandName: string | null; createdAt: string; verified: boolean;
  imageThumbUrl: string | null;     // 512 px thumbnail (WebP) for cards/lists; null -> use imageUrl
  imageMediumUrl: string | null;    // 1024 px (WebP) for large views (details header); null -> imageUrl
};
type FacetRange = {                 // one camera type in GET /api/smartphones/facets
  count: number;                    // number of approved rear cameras of this type; 0 -> other fields null, fpsValues []
  eqFocalMin: number | null; eqFocalMax: number | null;       // equivalent focal length (mm); max includes optical zoom
  eqApertureMin: number | null; eqApertureMax: number | null; // f-number × equivalenceMultiplier; max includes variable aperture
  sensorDenominatorMin: number | null; sensorDenominatorMax: number | null; // "1/1.28" -> 1.28 (without sensorFormat: sensorDenominatorApprox)
  resolutionMpMin: number | null; resolutionMpMax: number | null; // from resolutionMp (the sensor), not from photos
  fpsValues: number[];              // unique fpsMax of video modes, ascending
  videoMaxFpsByWidth: { "854": number | null; "1280": number | null; "1920": number | null; "3840": number | null; "7680": number | null };
                                    // highest fpsMax of a mode with the longer side >= threshold (portrait modes count by their longer side); null = none
};                                  // numbers rounded to 2 decimal places
type Facets = {
  types: Record<"wide" | "ultrawide" | "tele" | "macro" | "other", FacetRange>; // rear cameras only
  front: FacetRange;                // all approved front cameras (any type) together
};
type CameraSamples = {              // sample coverage (variable aperture / zoom)
  required: number; needsApertureSamples: boolean; needsZoomSamples: boolean;
  apertureValues: number; focalLengthValues: number; satisfied: boolean;
};
type VideoMode = { id: string; cameraId: string; widthPx: number; heightPx: number; fpsMax: number; note: string | null };
type Camera = {                     // GET /api/cameras?smartphone_id, items in phone details, /pending, /mine
  id: string; smartphoneId: string; submitterId: string; reviewedBy: string | null;
  status: "pending" | "approved" | "rejected"; submittedAt: string; reviewedAt: string | null;
  type: "wide" | "ultrawide" | "tele" | "macro" | "other"; facing: "back" | "front" | "other";
  focalLengthMm: number; aperture: number; cropFactor: number | null; pixelPitchUm: number | null;
  equivalentFocalLengthMm: number | null; equivalentFocalLengthMaxMm: number | null;
  equivalentFocalLengthSource: "moderator" | "manufacturer" | "exif" | "sensor_dimensions" | "sensor_estimate" | "unknown";
  equivalentAperture: number | null; equivalentApertureNarrow: number | null;
  equivalenceMultiplier: number | null; equivalenceIsApproximate: boolean;
  sensorWidthMm: number | null; sensorHeightMm: number | null; // physical active area
  cropFactorReported: number | null;
  cropFactorSource: "reported" | "estimated" | "unknown";
  sensorId: string | null; sensor: Sensor | null; // section 21
  photoModes: PhotoMode[];
  resolutionMp: number | null;      // physical number of sensor pixels (MP), e.g. 48, 50, 200
  photoResolutionsMp: number[];     // photo resolutions in the camera app, descending, e.g. [48, 24, 12]; [] = unknown; may exceed resolutionMp (section 17)
  activeResolutionMp: number | null; // backward compatibility: max(photoResolutionsMp), or resolutionMp when the list is empty
  afZones: number | null; ois: "none" | "optical" | "sensor_shift" | null; // null = unknown
  variableAperture: boolean; apertureNarrow: number | null; opticalZoom: boolean; focalLengthMaxMm: number | null;
  sensorFormat: string | null;      // "1/1.28" (no inch sign; the frontend appends ″): ONLY a value given by a person, never computed
  sensorDenominator: number | null; // from sensorFormat ("1/1.28" -> 1.28), read-only
  sensorFormatApprox: string | null;      // approximation computed by the backend ("1/2.55", "1"), read-only; null = no data to compute it from
  sensorDenominatorApprox: number | null; // the same as a number (2.55), read-only
  // DISPLAY: sensorFormat ? `${sensorFormat}″` : sensorFormatApprox ? `≈${sensorFormatApprox}″` : "—"
  sensorModel: string | null;       // sensor model, e.g. "Sony IMX989" (max 64 characters; from the device or a moderator)
  photoWidthPx: number | null; photoHeightPx: number | null; // max photo dimensions, always width ≥ height
  aspectRatio: string | null;       // "4:3" | "3:2" | "1:1" | ...
  note: string | null;              // moderator's note (only a moderator sets it) -> footnote under the specification
  reviewReason?: string | null;     // reason for the moderator's decision; only in /cameras/mine, /cameras/pending and PATCH responses
  videoModes?: VideoMode[];         // present in GET /cameras?smartphone_id, phone details, /cameras/pending, /cameras/mine and PATCH responses
  samples?: CameraSamples;          // present in POST /cameras, GET /cameras/mine, GET /cameras/pending
};
type PhoneDetail = {                // GET /api/smartphones/:id ; /compare?ids= returns PhoneDetail[]
  id: string; brandId: string; addedBy: string; verifiedBy: string | null; modelName: string;
  imageUrl: string | null; releaseDate: string | null; viewCount: number; createdAt: string;
  verified: boolean; brandName: string | null; brandLogoUrl: string | null;
  imageThumbUrl: string | null;     // 512 px thumbnail
  imageMediumUrl: string | null;    // 1024 px
  buildModels: string[];            // model codes from devices, e.g. ["SM-S928B","SM-S928U"]
  imageSourceUrl: string | null; imageAuthor: string | null; imageLicence: string | null; // where the phone picture comes from
  cameras: Camera[];                // status "approved" only, with videoModes
};
type PhotoItem = {                  // GET /api/smartphones/:id/photos -> Paged<PhotoItem> (verified only)
  id: string; cameraId: string; cameraType: Camera["type"]; facing: Camera["facing"];
  isMine: boolean;                  // uploaded by the signed-in user; always false without a token
  widthPx: number; heightPx: number; uploadDate: string; url: string | null;
  thumbUrl: string | null;          // 480 px WebP (gallery grid); null -> url
  mediumUrl: string | null;         // 1280 px WebP (preview); null -> url
  exifFocalLength: number | null;   // actual focal length, mm (values from the upload form fields)
  exifFocalLength35mm: number | null; // already equivalent; never multiply by crop or zoom again
  exifAperture: number | null;      // f-number
  exifIso: number | null;           // ISO (integer)
  exifShutterSpeed: number | null;  // exposure time in seconds, e.g. 0.00136799 = 1/731 s
  exifDigitalZoom: number | null;   // digital zoom of the saved frame relative to the camera's field of view: 1 = no zoom, 2 = 2x crop, null = unknown
                                    // fallback only if all known: exifFocalLength * camera.equivalenceMultiplier * exifDigitalZoom
};   // response: { data, page, limit, total }

// ── reviews ──
type ReviewMedia = { id: string; reviewId: string; type: "photo"; storageUrl: string; displayOrder: number; url: string | null;
  thumbUrl: string | null;          // 480 px WebP (grid); null -> url
  mediumUrl: string | null };       // 1280 px WebP (inside the review text); url = the original in full resolution with the camera's EXIF
type PhoneSummary = { id: string; modelName: string; brandName: string | null; imageUrl: string | null;
  imageThumbUrl: string | null; imageMediumUrl: string | null };
type Review = {                     // GET /reviews?smartphone_id (array), /reviews/:id, /mine, /pending, /hidden
  id: string; authorId: string; smartphoneId: string; title: string; contentMarkdown: string;
  status: "draft" | "pending" | "published" | "hidden"; createdAt: string; updatedAt: string;
  authorName: string | null; authorDeleted: boolean; likeCount: number; commentCount: number; likedByMe: boolean; media: ReviewMedia[];
  phone: PhoneSummary | null;       // the review's main phone (= smartphoneId)
  smartphoneIds: string[];          // all phones of the review, the main one first (ordinary review: 1 item)
  phones: PhoneSummary[];           // the same with names and pictures, in the same order
  isComparison: boolean;            // smartphoneIds.length > 1
  statusReason?: string | null;     // reason for the moderator's last decision; only the author and moderators get this field
  approvalRequired?: boolean;       // hidden by an administrator: only moderation can publish it again; the same people get this field
};   // lists: an array Review[]; with ?page/&limit -> { data, page, limit, total }
type ReviewSummary = Omit<Review, "contentMarkdown" | "media"> & {   // lists with ?summary=1
  excerpt: string; coverUrl: string | null; mediaCount: number;
};
type Comment = { id: string; reviewId: string; authorId: string; authorName: string; authorDeleted: boolean; content: string; createdAt: string };
// GET /reviews/:id/comments -> Paged<Comment> ; POST /reviews/:id/comments -> 201 Comment ;
// POST|DELETE /reviews/:id/like -> {liked:boolean; likeCount:number}
// POST /reviews -> 201 (review row + smartphoneIds, isComparison); PATCH /reviews/:id -> {ok:true; status; review: Review}

// ── user ──
type Favorite = { smartphoneId: string; addedAt: string; modelName: string | null; imageUrl: string | null; brandName: string | null;
  brandId: string | null; releaseDate: string | null; verified: boolean; imageThumbUrl: string | null; imageMediumUrl: string | null };
// GET /api/favorites -> Favorite[] (newest first)
type Notification = {               // GET /api/notifications -> Paged<Notification> ; /unread-count -> {unread:number}
  id: string; type: "camera_reviewed" | "promotion_offer" | "promotion_decision" | "review_status" | "role_changed"
    | "photo_reviewed" | "review_comment";   // the last two are off until the apps support them; skip an unknown type
  payload: Record<string, unknown>; read: boolean; createdAt: string;
  phone: PhoneSummary | null;       // the phone it concerns (current name); null = doesn't concern one, or it no longer exists
  review: { id: string; title: string } | null; // the same for a review
};
// payload: camera_reviewed {cameraId,smartphoneId,status,reason?} · review_status {reviewId,status,reason?} ·
//          promotion_offer {offerId,offeredBy} · promotion_decision {offerId,userId,decision:"accepted"|"rejected"} · role_changed {previousRole,newRole} ·
//          photo_reviewed {smartphoneId,status:"verified"|"deleted",count,reason?} · review_comment {reviewId,commentId,authorId,authorName,count}
type PromotionOffer = { id: string; userId: string; offeredBy: string | null; status: "pending" | "accepted" | "rejected" | "cancelled"; createdAt: string; respondedAt: string | null };
// GET /api/account/promotion -> (PromotionOffer & {targetRole}) | null ; POST .../accept|reject -> {ok:true; status:"accepted"|"rejected"}

// ── upload ──
// POST /upload/photo/upload   -> 201 {id; status:"pending"; objectKey; thumbUrl; mediumUrl}
// GET  /upload/photos/mine    -> {data: MyPhoto[]; page; limit; total}   (section 12)
// POST /upload/review-media/upload -> 201 {objectKey; storageUrl; url; type:"photo"; widthPx; heightPx; thumbUrl; mediumUrl}
//      (put objectKey into the review's mediaItems; widthPx/heightPx of the original after applying orientation)
// POST /upload/device-image/upload -> 201 {objectKey; storageUrl; url; imageThumbUrl; imageMediumUrl}   (use storageUrl as the phone's imageUrl or the brand's logoUrl)

// ── moderator / admin ──
// GET /admin/media/pending -> {photos: (PhotoRow & {url; thumbUrl})[]}   (?page/&limit: section 19)
//   PhotoRow = {id,uploaderId,cameraId,storageUrl,exifFocalLength,exifAperture,exifIso,exifShutterSpeed,exifDigitalZoom,widthPx,heightPx,uploadDate,status,reviewReason}  ; url = signed link, 1 h
// PATCH /admin/media/photos/:id -> {ok:true} ; .../metadata body: {cameraId?,exifFocalLength?,exifAperture?,exifIso?,exifShutterSpeed?,exifDigitalZoom? (1–100 or null, otherwise 400),widthPx?,heightPx?}
type AdminUser = { id: string; name: string; email: string; username: string | null; role: Role; createdAt: string; isDeleted: boolean };
// GET /admin/users -> AdminUser[] ; with ?page, ?limit, ?q, ?role or ?deleted=0 -> Paged<AdminUser> & {total:number}   (section 19)
// PATCH /admin/users/:id/role {role} -> 200 {ok;previousRole;newRole}  OR 202 {ok;status:"pending";offerId} (promotion user->reviewer = an offer)
// GET /admin/promotions -> (PromotionOffer & {userName:string})[] ; DELETE /admin/promotions/:id -> {ok:true}
type Ban = { id: string; userId: string; userName?: string; reason: string; bannedBy: string; createdAt: string; expiresAt: string | null; revokedAt?: string | null; active?: boolean };
// POST /admin/users/:id/ban -> 201 Ban ; DELETE .../ban -> {ok:true} ; GET /admin/bans?limit= -> Ban[] (with userName, revokedAt, active)
type Stats = { visitsLast24h: number; visitsLastWeek: number; activeUsers: number; registrationsLast30Days: number;
  activeBans: number; totalBans: number; publishedReviews: number; pendingReviews: number;
  databaseSubmissions: number; pendingSubmissions: number; phonesInDatabase: number };
// GET /admin/stats -> Stats ; GET /admin/dashboard -> {reviewSubmissions: Review-like[]; recentBans: Ban[]; hiddenReviews: Review-like[]; stats: Stats}
// GET /admin/role-log -> {id,targetId,previousRole,newRole,changedAt,changedBy}[]
// GET /api/account/export -> {exportedAt, profile, favorites, reviews, cameraSubmissions, comments, likes, notifications, photos, reports, bugReports, blocks, photoBlocks}
// simple confirmations: {ok:true}   (DELETEs, PATCH /smartphones/:id, PATCH /brands/:id)
// POST /brands -> 201 Brand ; POST /smartphones -> 201|200 {id,brandId,addedBy,verifiedBy,modelName,imageUrl,imageThumbUrl,imageMediumUrl,imageSourceUrl,imageAuthor,imageLicence,buildModels,releaseDate,viewCount,createdAt,verified:boolean,existing:boolean}
```

Notes:
- `GET /api/smartphones/:id` does **not** count views. `POST /api/smartphones/:id/view` does (once, on entering the details screen) → `{counted:boolean}`. Without it "Trending" doesn't change. `viewCount` and `recentViewCount` grow with a delay of up to 5 minutes. Next to phones sorted by `trending` show `recentViewCount`, because `viewCount` doesn't follow that order. Views are counted per day from the first version with this field, so right after it goes live the order is still mostly by all-time views.
- An error always has the shape `{error:string; code:string; field?:string}` (section 1). Camera validation: `code:"INVALID_FIELD"` + `field`.
- A phone's `verified` field = `verifiedBy !== null` (a moderator calls `PATCH /smartphones/:id`).


## 11. Changes of 2026-10-29 (performance, model codes, merging): all additive
Old fields and parameters work as before. New:

**Catalogue**
- `release_from` / `release_to` (POST: `releaseFrom` / `releaseTo`): `YYYY`, `YYYY-MM` or `YYYY-MM-DD`. `release_to` includes the whole year or month: `release_to=2024` finds a phone released on 2024-05-10. A phone without a date never matches.
- `GET /api/smartphones`: `brand_id=a,b,c` (or a repeated parameter, max 20), `ois=optical,sensor_shift` (a list), `eq_aperture_min` (the camera's aperture range must intersect `[min,max]`), `sensor_den_min` / `sensor_den_max` (sensor size as a denominator: `1/1.28"` → 1.28; a smaller number = a larger sensor; a camera without `sensorFormat` → `sensorDenominatorApprox`, see section 16). `q` also searches model codes.
- Sorting by `name` ignores letter case (iPhone, realme in the right place). So does `GET /api/brands`.
- `sort=brand` (GET and `POST /search`): first the brand name, then the model name, both ignoring letter case. "Xiaomi 12" (model "12") goes to Xiaomi, not to the top of the list as with `sort=name`.
- Sorting by names (`name`, `brand`, the brand list) is **natural**: numbers are compared as numbers: "Galaxy S8, S9, S10, S20 FE", "Pixel 9, 9a, 10", "iPhone 11, 13, 16" (rather than "S20" before "S8").
- `POST /api/smartphones/search`: the same as the list, but JSON and **several cameras at once** (AND):
  ```json
  {"q":"","brandIds":["a","b"],"sort":"name","verified":true,"page":1,"limit":50,
   "cameras":[{"type":"tele","facing":"back","ois":["optical","sensor_shift"],"eqFocalMin":70,"eqApertureMax":3.5,
               "sensorDenominatorMin":null,"sensorDenominatorMax":null,"eqApertureMin":null,"opticalZoom":false},
              {"type":"wide"}]}
  ```
  Response: `{data,page,limit,total,sort}`. `false` in `variableAperture`/`opticalZoom` = no filter.
- **Video modes in the search** (`POST /search`):
  - in an item of `cameras[]`: `videoMinWidth` (int 1–16384) and `videoMinFps` (1–2000): the camera has **one** video mode in which both the longer side (`MAX(widthPx, heightPx)`, so portrait modes count too) ≥ `videoMinWidth` and `fpsMax` ≥ `videoMinFps`. 4K 30 + 1080p 120 as separate modes do **not** meet `{videoMinWidth:3840, videoMinFps:120}`. One field without the other = no condition on the other; `null` = no condition. An item without `type` = any camera, e.g. `{"facing":"back","videoMinFps":960}`.
  - at the top level: `"allBackCamerasVideo": {"minWidth":3840, "minFps":60}`: **every** approved rear `wide`/`ultrawide`/`tele` camera has such a mode (macro and `other` are skipped); the phone must have at least one such camera. `null`, missing or `{}` = no filter.
  - `GET /api/smartphones`: the same for one camera as `video_min_width` and `video_min_fps` (combined with `camera_type`, `facing` etc.).
  - Errors: `400 INVALID_FILTER` + `field` (e.g. `cameras[0].videoMinFps`, `allBackCamerasVideo.minWidth`, `video_min_width`).
- **`frontCameraCountMin`** (`POST /search`, int 1–5, optional): the phone has at least this many approved front cameras. Error → `400 INVALID_FILTER`, `field: "frontCameraCountMin"`. Conditions for the front camera itself: an item of `cameras[]` with `"facing":"front"` (without `type`).
- **`GET /api/smartphones/facets`**: ranges for the picker wheels from values actually present in the database (instead of fixed ranges). Approved rear cameras only, `?verified=` as in the list. Response `Facets` (section 10), e.g.
  `{"types":{"wide":{"count":12,"eqFocalMin":22,"eqFocalMax":28,"eqApertureMin":4.1,"eqApertureMax":8.9,"sensorDenominatorMin":1,"sensorDenominatorMax":2.8,"resolutionMpMin":12,"resolutionMpMax":200,"fpsValues":[24,30,60,120,240,960]},"ultrawide":{...},"tele":{...},"macro":{...},"other":{"count":0,...,"fpsValues":[]}},"front":{"count":20,...}}`.
  - `videoMaxFpsByWidth` in each type and in `front`: e.g. `{"854":960,"1280":960,"1920":960,"3840":120,"7680":30}` (thresholds: 854 = 480p, 1280 = 720p, 1920 = 1080p, 3840 = 4K, 7680 = 8K): after a resolution is chosen, show in the fps wheel only values ≤ this number (`null` = no modes in this resolution).
  - `front` has the same shape as a single type and is computed from front cameras; `types` still only from rear ones.
- List, details, favourites: `imageThumbUrl` (512 px WebP; `null` → use `imageUrl`).
- Details and comparison: `buildModels: string[]`.
- The camera field `sensorDenominator` (computed by the backend from `sensorFormat`, read-only). Sensor filters and facets use `sensorDenominator ?? sensorDenominatorApprox` (section 16).

**Model codes from the device (`buildModels`)**
- Android: `Build.MODEL` (e.g. `SM-S928B`), iOS: the identifier (e.g. `iPhone16,1`). One phone can have many codes; a code belongs to one phone.
- `POST /api/smartphones` accepts `buildModels: string[]` (max 20). If any code is in the catalogue → it returns that phone (`200, existing:true`), even when `modelName` differs; new codes are added. `modelName` = the marketing name.
- `POST /api/smartphones?include=cameras` → a response in the shape of `GET /:id` (with cameras, brand, codes) + `existing`.
- `GET /api/smartphones/by-model?model=SM-S928B[&brand=samsung]` → an exact match (first the code, then the model name, ignoring letter case) → phone details or `404 NOT_FOUND`.
- Moderator: `PATCH /api/smartphones/:id {buildModels:[...]}` replaces the list; another phone's code → `409 BUILD_MODEL_TAKEN` (+ `buildModel`, `smartphoneId`).
- Moderator: `POST /api/smartphones/:id/merge {sourceId}`: merges the duplicate `sourceId` into the phone `:id` (cameras with photos, reviews, favourites, codes, views; the duplicate's name goes to the codes) and deletes the duplicate → `{ok, moved:{cameras,reviews,favorites,buildModels}, smartphone: PhoneDetail}`.

**Gallery**
- `GET /api/smartphones/:id/photos`: `total`, filters `camera_id`, `facing`; only photos of approved cameras. Photos have `thumbUrl` (480 px) and `mediumUrl` (1280 px), `null` → `url`.

**Upload**
- The file type is recognised from the content (not from the header). Photos: JPEG, PNG, WebP, GIF, HEIC, AVIF; others (videos too, since section 19) → `400 UNSUPPORTED_MEDIA_TYPE`.
- The backend itself removes metadata from photos losslessly; orientation stays. Still send the `exif*` values in the form fields. (Since the version in section 12 the camera data in EXIF stays, only private data goes.)
- HEIC is accepted (thumbnails: section 20), but without removing metadata; iOS: best to send JPEG.
- A JPEG, PNG or WebP too damaged for its metadata to be removed is refused: `400 INVALID_IMAGE` (it used to be saved with its metadata). Sending the same file again won't help; ask the user for another photo or re-encode it.
- ~~Images in reviews: max 15 MB, scaled down to 2048 px.~~ (changed in section 12: full resolution, max 60 MB). Phone picture: scaled down to 1600 px, HEIC and AVIF rejected.

**Reviews**
- Each review has `phone {id, modelName, brandName, imageUrl, imageThumbUrl}`; photo media have `thumbUrl`.
- Lists (`?smartphone_id`, `/mine`, `/pending`, `/hidden`): `summary=1` → without `contentMarkdown` and `media`, with `excerpt` (~200 characters), `coverUrl`, `mediaCount`. `page`/`limit` (max 50) → `{data,page,limit,total}`; without them a plain array.
- Comments: `total`. `GET /api/reviews/:id?include=comments&comment_limit=20` → the field `comments: {data,page,limit,total}`.

**Favourites**
- `POST /api/favorites/:id` for a phone that doesn't exist → `404 SMARTPHONE_NOT_FOUND` (was 500).
- `POST /api/favorites/bulk {smartphoneIds:[...]}` (max 200) → `{added, alreadyFavorite, missing:[...]}`.
- `POST /api/favorites/bulk-delete {smartphoneIds:[...]}` → `{removed}`.

**Cameras**: `GET /api/cameras/mine` and `/pending` have `phone {id, modelName, brandName, imageUrl, imageThumbUrl}`.

**Cache**
- Catalogue (`/api/smartphones`, `/:id`, `/compare`, galleries): `Cache-Control: public, max-age=30, stale-while-revalidate=120` + `ETag`. Brands: `max-age=300`. Send `If-None-Match` → `304`.
- User data (reviews, favourites, notifications, panel): `private, no-cache` + `ETag` (reviews): the client may keep it but must revalidate.
- Signed links to private files stay the same for 1–2 h (`exp` rounded to the full hour) and can be cached until they expire.
- JSON responses are compressed (gzip/zstd) by the server.


## 12. Changes of 2026-10-29 (second update: iOS): comparison reviews, full resolution, EXIF
Additive, with one exception: **a camera's `ois` and `afZones` may be `null`** (Android: the DTO fields must be nullable).

**Comparison reviews**
- `POST /api/reviews` accepts `smartphoneIds: string[]` (1–5 different phones, **the first = the main one**). The old `smartphoneId` works as before; when both are given, `smartphoneId` is the main one and the rest of the list follows it.
  Errors: `400 INVALID_SMARTPHONES` (empty list, > 5, wrong type), `404 SMARTPHONE_NOT_FOUND` + `missing: string[]`.
- Each review has `smartphoneIds`, `phones: PhoneSummary[]` (in that order) and `isComparison`. `phone`/`smartphoneId` = the main phone.
- `GET /api/reviews?smartphone_id=X` also returns comparison reviews in which X is one of the phones. Optionally `&comparison=only` (comparisons only) or `&comparison=exclude` (without them).
- `PATCH /api/reviews/:id {smartphoneIds:[...]}`: the full new list (author).
- Merging phones also moves them in comparisons (without duplicates). Deleting a phone: a comparison stays with the next phone as the main one; a review only about that phone goes together with its files.

**Editing review media: `PATCH /api/reviews/:id {mediaItems:[...]}`** (author only)
- `mediaItems` is the **full target list** (adding, removing and ordering in one request). An item:
  - an existing medium: `{ "id": "<id from media[]>" }` or `{ "objectKey": "<key of a file already attached>" }`,
  - a new file from `/api/upload/review-media/upload`: `{ "objectKey": "...", "type"?: "photo" }` (`"video"` → `400 INVALID_MEDIA`),
  - optionally `displayOrder` (a number): sorting; without it, the array order. The backend numbers from 0.
- Media not in the list are deleted (their files too). `[]` deletes everything. Without the `mediaItems` field the media don't change.
- Max 30 items. Errors: `400 INVALID_MEDIA` (bad item, someone else's `id`, duplicate, bad `objectKey`), `409 UPLOAD_NOT_FOUND`, `409 INVALID_MEDIA` (the file belongs to another review).
- A review hidden by an administrator can be submitted again by its author (`pending`), but only moderation can publish it, also when the author is a `reviewer` or higher: `published` → `403 STATUS_NOT_ALLOWED`. This holds through every status in between, until moderation publishes it. While it does, `approvalRequired: true` is in the review (the author and moderators get this field): show "Submit for approval" instead of "Publish".
- When an ordinary user changes the text, phones or media of a published review → it goes back to `pending` (for reviewer+ it stays `published`).
- PATCH response: `{ok:true, status, review: Review}`: the updated review with media (no GET needed).

**Full-resolution photos with EXIF**
- `POST /api/upload/review-media/upload`: the image is **not scaled down and not re-encoded**, max **60 MB**. `widthPx/heightPx` of the original (with orientation).
- The response and `media[]`: `url` = the original, `mediumUrl` = 1280 px WebP, `thumbUrl` = 480 px WebP.
- EXIF (reviews and camera galleries): **kept**: make, model, software, date, time zone, orientation, exposure time, aperture, ISO, exposure compensation, mode/metering/flash/white balance, focal length and 35 mm equivalent, digital zoom, lens make/model/specification.
  **Removed**: GPS, camera and lens serial numbers, owner (`CameraOwnerName`, `Artist`, `Copyright`), `HostComputer`, `ImageUniqueID`, `UserComment`, `MakerNote`, XMP, IPTC, the EXIF thumbnail, data appended after the image (motion photo). Pixels unchanged (JPEG, PNG, WebP).
- Phone pictures in the catalogue (moderator) still have no EXIF.

**Larger thumbnails (no more pixelation)**
- Phones: the new `imageMediumUrl` (1024 px) wherever there is `imageThumbUrl` (list, details, favourites, `phone`/`phones` in reviews and cameras).
- Reviews: `mediumUrl` (1280 px) in media.
- Which to use (3x screen): a card/cell up to ~170 pt → `imageThumbUrl`/`thumbUrl`; a full-width image → `imageMediumUrl`/`mediumUrl`; full screen with zoom → `url`. Always `null` → the next larger one.

**Cameras**
- `ois` and `afZones`: a missing field or `null` = **unknown**; `"none"` / `0` = certainly none. Old data keeps its previous values. The `ois=` filter skips `null`.
- `POST /api/cameras`: a second **pending** submission by the same user for the same phone, `type`, `facing` and physical focal length (within 5% of the larger value) → `409 DUPLICATE_SUBMISSION` + `cameraId` (the existing submission). Distinct telephotos can be submitted separately.

**My photos: `GET /api/upload/photos/mine`**
- Parameters: `status=pending|verified`, `cameraId`, `smartphoneId`, `page` (from 1), `limit` (1–100, default 30). Newest first, without deleted ones.
- ```ts
  type MyPhoto = { id: string; cameraId: string; smartphoneId: string; cameraType: Camera["type"]; facing: Camera["facing"];
    status: "pending" | "verified"; widthPx: number; heightPx: number; uploadDate: string;
    exifFocalLength: number | null; exifAperture: number | null; exifIso: number | null; exifShutterSpeed: number | null; exifDigitalZoom: number | null;
    phone: PhoneSummary | null; url: string | null; thumbUrl: string | null; mediumUrl: string | null };
  // -> { data: MyPhoto[]; page; limit; total }   (pending: signed links 1-2 h, verified: public)
  ```

**Moderators working at the same time (no cloned cameras)**
- Manual approval (`PATCH /api/cameras/:id/review`) doesn't require sample photos; `samples` is only information.
- Only a `pending` submission can be handled. When someone has already done it → `409 ALREADY_REVIEWED` + `status` (the current one). UI: refresh the queue and show "Someone has already handled this submission".
- A camera identical to one already approved (the same phone, `type`, `facing`, focal length, aperture, resolution):
  `POST /api/cameras` → `409 CAMERA_EXISTS` + `cameraId` if nothing changes. Approving an update returns `mergedInto` with the surviving camera ID.
  Different lenses of the same type (e.g. two teles) differ in focal length and go through normally.


## 13. Camera sensor model (2026-10-31)
- A new optional camera field `sensorModel: string | null` (e.g. `"Sony IMX989"`, `"Samsung ISOCELL HP2"`), max 64 characters.
- Anyone sends it in `POST /api/cameras` (Android, when the model can be read from the device); a moderator corrects it in `PATCH /api/cameras/:id` and `/review`. A missing field, `null` or `""` = unknown.
- The backend trims spaces at the ends and merges repeated ones. Too long or not text → `400 INVALID_FIELD`, `field: "sensorModel"`.
- Returned wherever there is a camera: phone details, `/compare`, `GET /api/cameras`, `/cameras/mine`, `/cameras/pending`, POST/PATCH responses.
- An additive field: apps that don't know it work unchanged (DTO: `String? = null`).


## 14. E-mail: verification, password reset, changing the address (2026-11-04 to 2026-11-06)
The server sends the e-mails (sender `Mobilens <no-reply@mobilens.tech>`), text in PL + EN. Links in e-mails lead to the API first (`api.mobilens.tech/api/auth/...`); the API checks the token and **redirects to the address given by the client**. That address must be **full** (`https://...`) and have a domain from `ALLOWED_ORIGINS`; on the website the simplest is `` `${window.location.origin}/...` ``. A relative address (`"/login"`) or no address (default `"/"`) ends up on the API's domain; since 2026-11-06 the API then redirects once more to `https://mobilens.tech` + the same path, but without a message for the user, so give the full address.

**Sign-up and verification**
1. `POST /api/auth/sign-up/email` `{email, password, name, username?, callbackURL: "https://mobilens.tech/login?verified=1"}` → `{token: null, user: {emailVerified: false, ...}}`. Show "Check your inbox and click the link".
2. The link from the e-mail (valid 24 h) → the API confirms the address → redirect to `callbackURL`. On an error: `callbackURL?error=TOKEN_EXPIRED` or `?error=INVALID_TOKEN`: show "The link has expired, send it again".
3. Signing in before confirming → `403 EMAIL_NOT_VERIFIED`. A "Send again" button: `POST /api/auth/send-verification-email` `{email, callbackURL}` → `{status: true}`.
4. After confirming, the user signs in normally (`sign-in/email` → token). The API also sets a session cookie for its own domain, but the website and apps use the token, so they don't use that cookie.

**Password reset**
1. "Forgot password": `POST /api/auth/request-password-reset` `{email, redirectTo: "https://mobilens.tech/reset-password"}` → always `{status: true, message}` (also when there is no such account: it can't be used to check whether an address is registered).
2. The link from the e-mail (valid 1 h, single use) → redirect to `redirectTo?token=XYZ`; with a bad/expired link `redirectTo?error=INVALID_TOKEN`.
3. The `/reset-password` page reads `token` from the address and sends `POST /api/auth/reset-password` `{newPassword, token}` → `{status: true}`. Errors: `INVALID_TOKEN` (400), `PASSWORD_TOO_WEAK` (400). Then an ordinary sign-in.
- Changing a known password (signed in): `POST /api/auth/change-password` `{currentPassword, newPassword, revokeOtherSessions?}`.

**Changing the e-mail address (signed in)**
- `POST /api/auth/change-email` `{newEmail, callbackURL: "https://mobilens.tech/account"}`. The confirmation e-mail goes to the **current** address; the address changes after the link is clicked (redirect to `callbackURL`).

**Mobile apps**: links from e-mails open in the browser on `mobilens.tech` (the reset form, the message after verification); the app doesn't have to handle tokens from e-mails. It is enough to have: a "Forgot password" button (`request-password-reset` with `redirectTo` pointing to the website), handling of `EMAIL_NOT_VERIFIED` with "Send again", and `callbackURL` pointing to the website at sign-up. (Opening links in the app, App Links / Universal Links, is not configured.)

**Website on GitHub Pages**: `BrowserRouter` routing needs a `404.html` (a copy of `index.html`, e.g. `"build": "vite build && cp dist/index.html dist/404.html"`), otherwise a redirect to `/login` or `/reset-password` gives GitHub's 404.

## 15. Other changes, 2026-10-31 to 2026-11-06 (summary; details in sections 3, 5, 10, 11)
- `sort=brand` (brand, then model) and natural sorting of names (`S8, S9, S20`, `Pixel 9, 10`) in the list, `/search` and `/api/brands`.
- Search: `videoMinWidth`/`videoMinFps` in `cameras[]`, `allBackCamerasVideo`, `frontCameraCountMin`; `GET /api/smartphones/facets` with `videoMaxFpsByWidth` (thresholds 854/1280/1920/3840/7680) and `front`.
- Cameras: `sensorModel`, `videoModes` editable by a moderator (PATCH), `fpsMax` limit 2000, `ois`/`afZones` may be `null`.
- Photos in the gallery and `/upload/photos/mine`: `exifFocalLength`, `exifFocalLength35mm`, `exifAperture`, `exifIso`, `exifShutterSpeed`, `exifDigitalZoom` (1–100 or `null`). See section 21 for the frame's equivalent.
- Numbers without float32 noise (6 significant digits; 2.4000000953 → 2.4).
- Opening the API's domain in a browser outside `/api` (e.g. `https://api.mobilens.tech/account`) → `302` to `https://mobilens.tech/account`.


## 16. Sensor size: given value vs approximation (2026-11-08)
**Rule:** `sensorFormat` = only a value given by a person (the manufacturer's specification, a moderator). Never send a computed value there. The backend computes the approximation, with one formula, and returns it separately.

**New camera fields (read-only, wherever there is a camera:** phone details, `/compare`, `GET /api/cameras*`, `/mine`, `/pending`, POST/PATCH responses):
- `sensorFormatApprox: string | null`, e.g. `"1/2.55"`, `"1/1.59"`, `"1"`, `"1.4"`.
- `sensorDenominatorApprox: number | null`, e.g. `2.55`.
- Recomputed at every save of a camera (POST/PATCH `/cameras`, `/review`, merging submissions). Values sent by the client are ignored.

**Display (web, Android, iOS):**
```ts
const sensorLabel = (c: Camera) =>
  c.sensorFormat ? `${c.sensorFormat}″`
  : c.sensorFormatApprox ? `≈${c.sensorFormatApprox}″`
  : "—";
```
The `≈` sign only with an approximation. Optionally a tooltip "Approximated from pixel size and resolution".

**Formula (for information; don't compute it on the client):**
1. Sensor diagonal:
   - first, if provided, `hypot(sensorWidthMm, sensorHeightMm)` in mm;
   - with `pixelPitchUm` and `resolutionMp`: pixels = `photoWidthPx × photoHeightPx` if their product differs from `resolutionMp × 10⁶` by ≤ 5%; otherwise (e.g. a binned 12.5 MP photo from a 50 MP sensor) width = `√(MP·10⁶·r)`, height = width / r, where r = the photo's proportions → `aspectRatio` → 4:3. Diagonal [mm] = `hypot(width, height) × pixelPitchUm / 1000`;
   - otherwise: `null`. A lens equivalent is not a sensor measurement.
2. Denominator = `(diagonal < 8 mm ? 18 : 16) / diagonal`, rounded to 0.01.
3. Format: denominator ≥ 1.05 → `"1/" + denominator` (no unnecessary zeros, `"1/3.6"`); otherwise inches = 1/denominator with 1 decimal place (`"1"`, `"1.4"`).

Examples: pixel 1.0 µm, 48.77 MP, 8064×6048 → `1/1.59`; 13.2×8.8 mm → `1`.

**Filters and facets:** `SENSOR_DEN = sensorDenominator ?? sensorDenominatorApprox` in `sensor_den_min/max` (`GET /api/smartphones`), `sensorDenominatorMin/Max` in `POST /api/smartphones/search` and in `GET /api/smartphones/facets`. A given value always wins.

**Clean-up (moderator)**: nothing is cleared automatically:
- `GET /api/cameras/sensor-format-review` → `{data: Candidate[], total}`: approved cameras whose `sensorFormat` matches one of the old formulas (a value that looks computed) and which a moderator hasn't checked yet.
  ```ts
  type Candidate = { id; smartphoneId; type; facing; sensorFormat: string; sensorFormatApprox: string | null;
    sensorDenominator: number | null; sensorDenominatorApprox: number | null; cropFactor; pixelPitchUm; resolutionMp;
    photoWidthPx; photoHeightPx; aspectRatio; matchedFormula: string; // e.g. "cropFactor / 2.7"
    phone: { id; modelName; brandName; ... } };
  ```
- `POST /api/cameras/:id/sensor-format-review` `{action: "confirm" | "clear"}` → `{ok: true, camera}`.
  - `confirm`: the value is real (it agrees with the specification) and stays; the camera leaves the list.
  - `clear`: `sensorFormat` and `sensorDenominator` = `null`; from now on `≈sensorFormatApprox` is shown.
  - Errors: `400 INVALID_FIELD` (`field: "action"`), `404 CAMERA_NOT_FOUND`, `403` for a non-moderator.
- A camera also leaves the list when a moderator sets `sensorFormat` in `POST /api/cameras`, `PATCH /api/cameras/:id` or `/review` (approved).
- Panel: a table phone / type / saved `sensorFormat` / `≈sensorFormatApprox` / `matchedFormula` + buttons "Confirm" and "Clear".

**Forms (web, Android, iOS):**
- Send the "Sensor size" field only when the user typed it (from the specification). Don't fill it with a value computed from crop/pixel size.
- The moderator's panel may show `≈sensorFormatApprox` as a hint next to the field, but **don't insert** it into the field.


## 17. Photo resolutions: `photoResolutionsMp` instead of `activeResolutionMp` (2026-11-09)
**Camera model:**
- `resolutionMp`: unchanged: the physical number of sensor pixels (iPhone 16 main 48, Pixel 8 main 50, Galaxy S24 Ultra main 200).
- **New** `photoResolutionsMp: number[]`: the resolutions the camera app actually offers: iPhone 16 main `[48, 24, 12]`, Pixel 8 main `[12.5]`, S24 Ultra main `[200, 50, 12]`. We don't call this "binned": some modes (e.g. 24 MP on the iPhone) are computational, not binning.
- `pixelPitchUm`: unchanged: the physical pixel size. The backend doesn't save the pixel size after binning.
- `activeResolutionMp`: stays in responses for old clients, **read-only**: `max(photoResolutionsMp)`, and `resolutionMp` when the list is empty. Existing cameras got the list `[previous activeResolutionMp]` in a migration.
- **A photo size may be larger than the sensor's** (since 2026-12-23), because some camera apps upscale: the Galaxy S20 FE telephoto has an 8 MP sensor and saves 12 MP photos → `resolutionMp: 8`, `photoResolutionsMp: [12]`. So `activeResolutionMp` / `maxPhotoResolutionMp` can be larger than `resolutionMp` too. `resolutionMp` is always the sensor's: never fill it in from a photo's size, and don't raise it to match the list.

**Writing** (`POST /api/cameras`, `PATCH /api/cameras/:id`, `PATCH /api/cameras/:id/review`):
- `photoResolutionsMp: [48, 24, 12]`: the full list replaces the previous one; `[]` or `null` = unknown (clears the list). No field in PATCH = no change; in POST = `[]`.
- The backend sorts descending, removes repeats (`[12, 48, 24, 12]` → `[48, 24, 12]`) and cleans up float32 noise.
- Validation → `400 INVALID_FIELD`, `field: "photoResolutionsMp"`: not an array, a non-numeric value, a value outside 0.1–500, a value > `resolutionMp × 3` (probably swapped or mistyped; not checked when `resolutionMp` is unknown), more than 8 different values. It also applies to a PATCH that lowers `resolutionMp` below a third of a value in the list, and to approving a submission that is merged into an existing lens.
- **Transition period:** the old `activeResolutionMp: X` (without `photoResolutionsMp`) → the list `[X]`. When both fields arrive, `photoResolutionsMp` wins. Error in the old field: `field: "activeResolutionMp"`. Eventually `activeResolutionMp` will stop being accepted, so move to the list.
- Merging submissions (consensus): one submission is chosen as a whole, with its own list.
  - On since 2026-12-23: every 5 minutes, at least 3 pending submissions of the same lens by different people who agree are decided without a moderator: one becomes `approved`, the others `rejected`, all with `reviewedBy: null`. They disappear from `/cameras/pending`, so a review of one of them may get `409 ALREADY_REVIEWED`.
  - Every submitter gets a `camera_reviewed` notification. For people whose data agreed it has `status: "approved"` and the `cameraId` of the approved camera, which may be someone else's submission (as after a merge by a moderator), even though their own submission is `rejected` in `/cameras/mine`. For a submission that differed too much: `status: "rejected"` and its own `cameraId`. There is no `reason`.
  - Moderators come first: a lens that a moderator or administrator has submitted, corrected, reviewed or deleted always waits in `/cameras/pending`. They can still edit or delete a camera approved this way.

**Reading:** `photoResolutionsMp` is wherever there is a camera: phone details, `/compare`, `GET /api/cameras?smartphone_id`, `/cameras/mine`, `/cameras/pending`, POST/PATCH responses.

**Display (web, Android, iOS):**
- Main value: `resolutionMp` ("50 MP").
- Second line:
  - the list has ≥ 2 values → "Photos: 48 · 24 · 12 MP";
  - the list has 1 value smaller than `resolutionMp` → "Photos: 12.5 MP only";
  - the list has 1 value equal to `resolutionMp` (within 2%) → nothing or "Photos: 48 MP";
  - the list has 1 value larger than `resolutionMp` (by more than 2%) → "Photos: 12 MP (upscaled)";
  - empty list → nothing.
- **The client computes the effective pixel size after binning; the backend doesn't save it.** For each value `v` in the list smaller than `resolutionMp`: `k = resolutionMp / v`; if `k` is within 3% of `n²` for an integer `n ≥ 2`, the pixel size = `pixelPitchUm × n`. Show the largest such size, e.g. "2.4 µm binned (12.5 MP)". When no value fits (e.g. 48 → 24 MP, k = 2, a computational mode), show nothing. **Never compute a binned pixel size from a value larger than `resolutionMp`**: the photo was upscaled, not binned, and its pixels say nothing about the sensor's.

```ts
function binnedPitch(c: Camera): { pitchUm: number; mp: number } | null {
  let best: { pitchUm: number; mp: number } | null = null;
  for (const v of c.photoResolutionsMp) {
    if (v >= c.resolutionMp) continue;
    const k = c.resolutionMp / v, n = Math.round(Math.sqrt(k));
    if (n >= 2 && Math.abs(k - n * n) / (n * n) <= 0.03) {
      const p = { pitchUm: Math.round(c.pixelPitchUm * n * 100) / 100, mp: v };
      if (!best || p.pitchUm > best.pitchUm) best = p;
    }
  }
  return best;
}
```
Examples:
- iPhone 16 main (48 MP, 1.0 µm, `[48, 24, 12]`): 48/24 = 2 (not a square, a computational mode), 48/12 = 4 = 2² → "2.0 µm binned (12 MP)".
- Pixel 8 main (50 MP, 1.2 µm, `[12.5]`): 50/12.5 = 4 → "2.4 µm binned (12.5 MP)".
- S24 Ultra main (200 MP, 0.6 µm, `[200, 50, 12]`): 200/50 = 4 → 1.2 µm; 200/12 = 16.7, 4% away from 16 (> 3%) → skipped; result "1.2 µm binned (50 MP)".
- Galaxy S20 FE telephoto (8 MP, `[12]`): 12 > 8, upscaled → nothing.

**Filters and facets:** `resolution_min`/`resolution_max` (`GET /api/smartphones`), `resolutionMin`/`resolutionMax` in `POST /api/smartphones/search` and `resolutionMpMin/Max` in `/facets` concern **`resolutionMp` (the sensor)**, not photo resolutions. Pixel 8 (50 MP sensor, 12.5 MP photos) passes `resolution_min=50`.

**Sensor approximation (section 16):** unchanged: computed from `resolutionMp` and the physical `pixelPitchUm`; the photo dimensions are used only when their product is within 5% of `resolutionMp`.

**Apps (Android/iOS): what to change:**
- DTO: `photoResolutionsMp: List<Double> = emptyList()`; keep `activeResolutionMp` read-only.
- Submission form: instead of one "active resolution" field, a list of resolutions (chips "+ add"), prefilled from the photo sizes the device's camera actually offers (Android: `StreamConfigurationMap.getOutputSizes(ImageFormat.JPEG)` → MP, rounded to 0.1, without repeats; only the camera app's modes, not every stream size). Send `photoResolutionsMp`, not `activeResolutionMp`. If you don't know → don't send the field.
- Specification: main value `resolutionMp` + the second line and the pixel size after binning by the rules above.


## 18. Changes of 2026-11-11
- **`GET /api/smartphones/names`** (new, public) → `{"names": ["Galaxy S24 Ultra", "Google", "Pixel 9 Pro", "Samsung"]}`. Replaces going through the whole phone list when correcting typos. Described in section 3.
- The gallery `GET /api/smartphones/:id/photos` has returned photo data (`exifFocalLength`: actual focal length in mm, `exifAperture`, `exifIso`, `exifShutterSpeed` in seconds, `exifDigitalZoom`) since 2026-11-06 (section 15); `null` = unknown.
- Upload to the gallery (`/api/upload/photo/upload`): the numeric `exif*` fields also accept a fraction, e.g. `exifShutterSpeed=1/731` → `0.00137`. Before, such a value was saved as `null`.


## 19. Changes of 2026-12-22: limits, reports and blocking, decision reasons, no more video uploads
Old fields and response shapes work as before, apart from the removed video endpoints. Camera video modes (`videoModes`) and video filters are unchanged.

**No more video uploads**
- Removed (→ `404`): `POST /api/upload/video/upload`, `GET /api/smartphones/:id/videos`, `PATCH /api/admin/media/videos/:id` and `…/metadata`.
- `POST /api/upload/review-media/upload` accepts only images (JPEG, PNG, WebP, GIF, HEIC, AVIF, max 60 MB); a video → `400 UNSUPPORTED_MEDIA_TYPE`. `type` in the response is always `"photo"`.
- `mediaItems` with `type: "video"` or a video's key → `400 INVALID_MEDIA`.
- `GET /api/admin/media/pending` no longer has `videos`, and `DELETE /api/cameras/:id` no longer has `deletedVideos`.

**Images**
- File max 60 MB (whole request 61 MB) → `413 FILE_TOO_LARGE`.
- ~~`thumbUrl` and `mediumUrl` are `null` for HEIC and very large images.~~ (changed in section 20)
- An image uploaded for a review but not saved in one for 7 days is deleted. Using it later → `409 UPLOAD_NOT_FOUND`: upload it again (important for drafts kept in the app).
- Signed links still support `Range` (e.g. reading only the EXIF from the start of the file).

**Limits**: `429 RATE_LIMITED` + a `Retry-After` header (seconds, also available to the website through CORS). Show "Too many requests, try again in …" and don't retry earlier.

| Per IP address | Limit |
|---|---|
| Phone lists, search and pages, brands | 300 per minute |
| Search with camera filters | 60 per minute |
| Counting views and visits | 60 per minute |
| New accounts | 20 per hour |
| Bug reports without an account | 5 per hour |
| Everything under `/api` together (without signed file links) | 600 per minute |
| Public files under `/media` (files the app or browser has in its cache don't count) | 3000 per minute |

| Per user (moderator and admin: 10× more) | Limit |
|---|---|
| Photos for galleries and reviews together | 100 files and 2 GB per day (failed ones count too) |
| New reviews | 10 per day |
| Comments | 5 per minute and 100 per day |
| Camera submissions | 30 per day |
| New model codes on existing phones | 5 per day (further ones are skipped, without an error) |
| Likes, edits, content reports and blocks together | 60 per minute |
| Bug reports | 20 per day |
| Favourites (adding and removing) | 300 per minute |

- The 10× larger limits for moderators and admins concern only the second table.
- Several favourites at once: `POST /api/favorites/bulk` and `/bulk-delete` (up to 200 ids) are one request and one use of the limit. After a `429`, wait for `Retry-After` and retry instead of undoing the change.
- A day is counted in UTC. New phones: 10 per 24 h as before; there is now also a limit on new **brands** (2 per day per user, and a shared limit for everyone). Both → `429 PHONE_LIMIT_REACHED`. A phone already in the catalogue returns `200` even after the limit.
- Request body outside `/api/upload`: max 1 MB → `413 BODY_TOO_LARGE`.
- `q` in the catalogue: max 100 characters, brand id max 64 → `400 INVALID_FILTER` (`field: "q"` / `"brand_id"`). **Set a limit of 100 characters on the search field.** At most 10 items in `cameras[]`, counting empty ones.
- Review: `title` max 256, `contentMarkdown` max 200,000 characters → `400 INVALID_FIELD` + `field`.

**Reporting content**
- `POST /api/reports` (signed in) → `201 {id, status: "open"}`:
  ```ts
  { targetType: "review" | "comment" | "photo" | "phone" | "user"; targetId: string;
    cameraId?: string | null;       // only with "phone": the lens it is about
    reason: "spam" | "offensive" | "wrong_data" | "copyright" | "privacy" | "other"; details?: string }
  ```
  Errors: `400 INVALID_FIELD` + `field`, `409 ALREADY_REPORTED` (this person already has an open report of this item), `404` `CAMERA_NOT_FOUND` / `USER_NOT_FOUND` / `REVIEW_NOT_FOUND` / `COMMENT_NOT_FOUND` / `SMARTPHONE_NOT_FOUND` / `NOT_FOUND` (photo).
- **A phone's lens** (2026-12-24): `cameraId` is the `id` of one of the phone's approved cameras. One person can have one open report per lens, and one about the phone without a lens. Another phone's camera → `404 CAMERA_NOT_FOUND`; `cameraId` with another `targetType` → `400 INVALID_FIELD`.
- **A user** (2026-12-24): `targetType: "user"` with the `authorId` of a review or comment. `404 USER_NOT_FOUND` when the person has no published review or comment (the same rule as for blocking) or deleted their account, so hide it when `authorDeleted`. Reporting yourself → `400 INVALID_FIELD` (`field: "targetId"`). Never offer it for a gallery photo's uploader, who is not public: report the photo.
- Moderator: `GET /api/admin/reports?status=open|resolved|dismissed&page=&limit=` (default `open`, limit 20, more than 100 works as 100) → `Paged<Report> & {total}`; most reported first, reports of the same item next to each other.
  ```ts
  type Report = { id: string; targetType: "review" | "comment" | "photo" | "phone" | "user"; targetId: string; cameraId: string | null; reason: string; details: string | null;
    status: "open" | "resolved" | "dismissed"; createdAt: string; resolvedAt: string | null;
    reportCount: number;            // how many open reports this item has; for a phone, all its lenses together
    reporter: { id: string; name: string }; resolvedBy: { id: string; name: string } | null;
    target:                         // null = no longer exists
      | { id; title; status; smartphoneId; author: { id; name } }                          // review
      | { id; content; createdAt; reviewId; author: { id; name } }                         // comment
      | { id; status; cameraId; smartphoneId; uploader: { id; name }; url; thumbUrl; mediumUrl } // photo
      | PhoneSummary                                                                       // phone
      | { id; name; role; banned: boolean }                                                // user; null once the account is deleted
      | null;
    // the lens a phone report is about; null = none given (cameraId null) or deleted since
    camera: { id; type; facing; focalLengthMm; equivalentFocalLengthMm; aperture; resolutionMp } | null };
  ```
- `PATCH /api/admin/reports/:id {status: "resolved" | "dismissed"}` → `{ok, status}`; `404 REPORT_NOT_FOUND`, `409 REPORT_ALREADY_CLOSED`. Closes one report, not all reports of the item.
- A moderator can now delete a comment too (before: the author or an admin): show them the button.
- Closed reports, ended bans and role changes are deleted after 3 years, so they disappear from the panel's lists and closed reports from the data export.

**Blocking users**
- `GET /api/account/blocks` → `{userId, name, createdAt}[]` (newest first), `POST` / `DELETE /api/account/blocks/:userId` → `{ok: true}`. Errors: `400 CANNOT_BLOCK` (e.g. yourself), `404 USER_NOT_FOUND` (there is no such person, or they have no published review or comment, so there is nothing to hide).
- Reviews and comments of blocked people disappear from this user's lists, so **send the token also** in `GET /api/reviews?smartphone_id=` and `GET /api/reviews/:id/comments`. A direct link to a review keeps working.
- Reviews and comments have `authorDeleted`: `true` when the author deleted their account. Don't offer to block them, and don't tell it from the name "Deleted Account", which anyone can use.

**Gallery photos: your own and blocked uploaders** (2026-12-24)
- **Send the token in `GET /api/smartphones/:id/photos`**: `isMine` marks the user's own photos (don't offer to report or block them), and photos of uploaders they blocked are left out, also from `total`. With a token the answer is `private, no-cache`; without one it is cached publicly as before.
- Who uploaded a photo is not public, so the API never says it. Block through the photo: `POST /api/account/photo-blocks {photoId}` → `{ok: true, id}` hides all photos by the same person. Errors: `400 INVALID_FIELD` (`field: "photoId"`), `400 CANNOT_BLOCK` (your own photo), `404 NOT_FOUND` (not in the gallery).
- `GET /api/account/photo-blocks` → `{id, createdAt, photo: {id, url, thumbUrl, mediumUrl} | null}[]` (newest first; `photo` = the one the block came from, `null` once it is gone). `DELETE /api/account/photo-blocks/:id` → `{ok: true}`.
- Photo blocks don't hide reviews or comments, and blocks of authors don't hide photos. This is deliberate: otherwise what disappears would reveal whose photos they are. Say so in the interface.

**Decision reasons**
- A moderator can add `reason` (max 500 characters) in `PATCH /api/cameras/:id/review`, `PATCH /api/reviews/:id` and `PATCH /api/admin/media/photos/:id`. Too long → `400 INVALID_FIELD`, `field: "reason"`.
- The user gets it in the notification's `payload.reason` and in `reviewReason` (`GET /api/cameras/mine`) and `statusReason` (their reviews). When a review is published, the reason is only in the notification.
- When someone else handled the same thing earlier, or the author changed the review while it was being approved: `409 ALREADY_REVIEWED` (cameras, photos and reviews): refresh. A photo already deleted → `409 MEDIA_ALREADY_DELETED`; approving an approved one again → `200`.

**Notifications**
- New fields `phone` and `review` in `GET /api/notifications`: show the name, e.g. "Your camera in Pixel 9 has been approved".
- We will turn on the new types `photo_reviewed` and `review_comment` when the apps support them. `count` = how many events are collected in one notification.
- Read ones disappear after 90 days, unread ones after a year.

**Catalogue and brands**
- `GET /api/brands`: `phoneCount` and `verifiedPhoneCount`: brand lists with counters no longer need to fetch all phones.
- Brands are recognised regardless of letter case, extra spaces and invisible characters. `POST` / `PATCH /api/brands` with a taken name → `409 BRAND_EXISTS` (`field: "name"`); `DELETE` of a brand with phones → `409 BRAND_IN_USE`. A brand without a logo disappears together with its last phone.
- The id of a merged phone keeps working in details, comparison, gallery, favourites, reviews and cameras. The response already has the new `id`: remember it.
- A phone picture has a source: `imageSourceUrl` (http(s), max 512), `imageAuthor` (256), `imageLicence` (128) in `POST` / `PATCH /api/smartphones` (moderator) and in phone details. A new picture needs all three (`REQUIRE_IMAGE_SOURCE`, on everywhere), otherwise → `400 MISSING_FIELDS` + `field`.

**Panel: pages and model codes**
- `GET /api/admin/users?page=&limit=&q=&role=&deleted=0` (`q`: name, e-mail or username, max 100 characters; `role`: only that role; `deleted=0`: without deleted accounts; a bad value of the last two → `400 INVALID_FILTER` + `field`) and `GET /api/cameras/pending?page=&limit=` → `{data, page, limit, total}`; `GET /api/admin/media/pending?page=&limit=` → `{photos, page, limit, total}`. Limit 1–100, default 50; a bad value → `400 INVALID_PAGE`. Without parameters, the old shape (the whole list).
- Who did it, so a panel needs no list of all users: `offeredByUser` in `GET /api/admin/promotions`, `bannedByUser` in `GET /api/admin/bans`, `targetUser` and `changedByUser` in `GET /api/admin/role-log`: `{id, name, username} | null`. (2026-12-24)
- `GET /api/admin/build-models?page=&limit=` (moderator): recently added codes: `{data: {key, buildModel, createdAt, phone: PhoneSummary | null, addedBy: {id, name} | null}[], page, limit, total}`. `DELETE /api/admin/build-models/:key` (with `encodeURIComponent(key)`) → `{ok: true}` or `404 BUILD_MODEL_NOT_FOUND`.

**Sign-in and e-mails**
- Sign-up and `update-user`: `name` and `username` max 200 characters, `image` 512, e-mail 320 → `400 INVALID_FIELD` + `field`. A taken name in `update-user` → `409 USERNAME_TAKEN`.
- Ban: `POST /api/auth/sign-in/email` with the right password → `403 USER_BANNED` + `reason` and `expiresAt` (ISO or `null` = no end date). Show the reason and the date. With a wrong password the ordinary `INVALID_EMAIL_OR_PASSWORD` comes back.
- After 10 wrong passwords for one address within 15 minutes, signing in to that address is stopped until the end of that time (`429 RATE_LIMITED`). Open sessions and password reset work, and a successful reset unlocks signing in.
- At most 3 reset e-mails and 3 confirmation e-mails per hour per address. The response is then the same as usual, so it is worth adding "No e-mail? Check your spam folder or try again in an hour" to the interface.
- Every `429` from `/api/auth/*` now has `code: "RATE_LIMITED"` and `Retry-After`.
- The link from a confirmation e-mail may come back with `?error=USER_BANNED`.

## 20. The move to Cloudflare

**Addresses**
- API: `https://api.mobilens.tech`, photos: `https://api.mobilens.tech/media/...`, website: `https://mobilens.tech`. On the switch day **the old address `mobilelens.duckdns.org` stops working**, without a redirect, so app versions with the old address stop too.
- Cloudflare starts with an empty database: accounts, phones, photos and reviews from the old server are not carried over. Tokens and ids saved from the old address don't work: users create an account again, and apps should drop old sessions, drafts and guest favourites.
- App links (phone, comparison, review) should use the website's domain, not the API's.

**Thumbnails**
- `thumbUrl`, `mediumUrl`, `imageThumbUrl` and `imageMediumUrl` are given for every JPEG, PNG, WebP, GIF and HEIC, right after the upload. Until the thumbnail is made (usually a few seconds), or when it can't be made (a file over 20 MB or 100 megapixels), **that address serves the original**: it can be large and have a type other than WebP. Read the type from `Content-Type`, not from the end of the address.
- A HEIC original at a thumbnail's address opens on iOS, but not in every browser and not on every Android: handle the image loading error.
- `null` now appears only for users' AVIF photos. The rule is unchanged: `null` → the next larger one.
- A phone's picture (`imageUrl`) or a brand's logo (`logoUrl`) is deleted from storage when it is replaced or cleared, or when its phone or brand is deleted, unless another phone or brand uses the same file. To use a removed picture again, upload it again.
- Phone picture and brand logo (moderator): JPEG, PNG, WebP or GIF. AVIF → `400 UNSUPPORTED_MEDIA_TYPE`.

**Errors and limits**
- A new code `503 BUSY` with `Retry-After: 1`: several people were changing the same thing at once and nothing was saved. The same request can be repeated.
- `503 UPLOADS_PAUSED` no longer occurs.
- Per-minute limits are approximate, and their `Retry-After` is always 60. Daily, sign-in and e-mail limits are exact, as before.

## 21. Camera geometry and modes

**Lens input:** keep `focalLengthMm` physical. On `POST /api/cameras`, optionally send `equivalentFocalLengthMm`
and `equivalentFocalLengthSource` together (`manufacturer` or `exif`). The equivalent must be 1–20 times
the physical focal length. Use a verified base view of the same physical lens, at the short end for optical zoom.
Do not copy arbitrary gallery EXIF. See the [iOS note](IOS_LENS_EQUIVALENCE.md).

**Moderation:** an explicit equivalent without a source on moderator PATCH/approval defaults to `moderator`.
Omit both fields to preserve the existing value, or send `equivalentFocalLengthMm: null` to clear it.
When merging submissions the priority is `moderator` > `manufacturer` > `exif`. Send millimetres, not a ratio.
The API ignores `cropFactor` and `cropFactorReported` on writes.

**Read:** the API returns effective values. A supplied equivalent always wins. `equivalenceMultiplier` is
`equivalentFocalLengthMm / focalLengthMm`; `equivalentAperture` is `aperture × equivalenceMultiplier`.
For example, physical 6.86 mm, f/1.78, EXIF 24 mm → 24 mm, f/6.23 without `≈`. Round only for display.
The multiplier also applies to the optional far and narrow endpoints. Never submit computed response fields.

**Sensor:** send both active dimensions in mm or neither; clear both with `null`. A cropped photo or optical-format
label is not a measurement. Only when no lens equivalent is available does the API estimate it, in this order:

- `sensor_dimensions`: `hypot(36,24) / hypot(sensorWidthMm,sensorHeightMm)` as multiplier.
- `sensor_estimate`: native pitch, sensor MP and sensor aspect (default 4:3), never a photo mode.
- `unknown`: no multiplier or equivalents (`null`). Allow nullable pitch, sensor MP and maximum output MP too.

Only the first two fallbacks set `equivalenceIsApproximate: true`. Compatibility `cropFactor` is the effective
multiplier, not sensor geometry. `cropFactorSource` is `estimated` for either fallback, `reported` for supplied
data, `unknown` if missing. Older servers could return `calculated`.

Use the following explicit aliases in new clients. Old names are still returned and accepted. Explicit names take precedence:
`sensorResolutionMp` (`resolutionMp`), `nativePixelPitchUm` (`pixelPitchUm`), `maxPhotoResolutionMp` (`activeResolutionMp`),
`apertureMinFNumber` (`aperture`), `apertureMaxFNumber` (`apertureNarrow`), `focalLengthMinMm` (`focalLengthMm`),
`sensorAspectRatio` (`aspectRatio`), `opticalFormat` (`sensorFormat`). Send only changed fields on PATCH.

```ts
type PhotoMode = {
  widthPx: number | null; heightPx: number | null; resolutionMp: number;
  binningFactor: number | null; isDefault: boolean;
};
type Sensor = {
  id: string; model: string; manufacturer: string | null;
  nativeWidthPx: number | null; nativeHeightPx: number | null; nativePixelPitchUm: number | null;
  widthMm: number | null; heightMm: number | null; nativeAspectRatio: string | null; opticalFormat: string | null;
};
```

- `photoModes` replaces the complete list (up to eight; `[]` clears it). Give a pair of pixel dimensions, MP, or both
  within 2%. Optional `binningFactor` is per side (2 means 2×2); at most one `isDefault: true`. The server also returns
  the descending unique `photoResolutionsMp` for older clients. Rich modes take priority over the older lists.
- A mode may be larger than the sensor, up to 3 × `sensorResolutionMp`, because some camera apps upscale (section 17); above that
  → `400 INVALID_FIELD`, `field: "photoResolutionsMp"`. Don't compute a binned pixel pitch from such a mode, and leave its
  `binningFactor` out. It never changes `sensorResolutionMp`, the resolution filters or the estimated sensor size.
- `sensorModel` identifies the shared sensor (case-insensitive). Moderators can `PATCH /api/cameras/sensors/:id`
  with any native fields except `id` and `model`. This changes shared metadata, never a phone's active area or crop.
- `GET /api/smartphones`: `sensor_id` or `sensor_model` (exact, case-insensitive); POST search camera filters
  `sensorId` and `sensorModel`. Equivalent focal ranges match any overlap with the lens's optical range.
- Photo uploads and moderator metadata accept `exifFocalLength35mm`, separate from physical `exifFocalLength`.
  This is a frame value, never automatically promoted to a lens specification. Do not multiply it again.
  If absent, estimate only when `exifFocalLength`, `equivalenceMultiplier` and `exifDigitalZoom` are all known.

## 22. Bug and wrong-specs reports

Reports about Mobilens itself (2026-12-25). They are separate from content reports (section 19): when **another** phone's page is wrong,
use `POST /api/reports` with `wrong_data`; when an app reads **this** phone's cameras wrongly, use `kind: "wrong_specs"` here.

**Sending, with or without an account**
- First the text: `POST /api/bug-reports` → `201 {id, uploadToken}`:
  ```ts
  { source: "web" | "android" | "ios";
    description: string;            // 10-2000 characters
    kind?: "bug" | "wrong_specs";   // default "bug"; "wrong_specs" only from the apps
    contactEmail?: string | null;   // only from guests; ignored for a signed-in user
    appVersion?: string | null;     // max 100
    system?: string | null;         // operating system or browser, max 300
    device?: string | null;         // max 200
    page?: string | null;           // where it happened, max 300
    crash?: string | null;          // max 20,000: shorten it before sending
    phoneId?: string | null;        // wrong specs: the catalogue phone the app matched
    lens?: string | null }          // wrong specs: the lens as the app shows it, max 200
  ```
  Errors: `400 INVALID_FIELD` + `field`, `429 RATE_LIMITED`. An expired session or a banned account counts as a guest.
  The API removes the parameters of addresses from `page` and `crash`, but don't send them in the first place.
- Then the files, one request each (multipart, one field `file`), with the header `X-Upload-Token: <uploadToken>`; no session is needed:
  - `POST /api/upload/bug-reports/:id/screenshots/:position`: `position` 1–3, JPEG, PNG or WebP, max 10 MB. All metadata except the orientation is removed.
  - `POST /api/upload/bug-reports/:id/camera-report`: UTF-8 text, max 2 MB.
  - `201 {ok: true}`, or `200 {ok: true}` when this place already has a file, which stays. So a request without an answer can be repeated.
  - Errors: `403 INVALID_UPLOAD_TOKEN` (the token works for an hour and one report), `404 REPORT_NOT_FOUND`, `400 UNSUPPORTED_MEDIA_TYPE` / `INVALID_IMAGE`, `413 FILE_TOO_LARGE`.
- When a file fails, the report is already saved: offer to send the file again, not the whole report.

**Moderator**
- `GET /api/admin/bug-reports?status=open|resolved|dismissed&kind=bug|wrong_specs&page=&limit=` (default `open`, both kinds, limit 20, max 100) → `Paged<BugReport> & {total}`, oldest first.
  ```ts
  type BugReport = { id: string; kind: "bug" | "wrong_specs"; source: "web" | "android" | "ios"; description: string;
    appVersion; system; device; page; crash; phoneId; lens; contactEmail: string | null;   // each may be null
    status: "open" | "resolved" | "dismissed"; issueUrl: string | null; createdAt: string; resolvedAt: string | null;
    reporter: { id: string; name: string; email: string | null } | null;  // null = guest; email null = deleted account
    resolvedBy: { id: string; name: string } | null;
    phone: PhoneSummary | null;                                           // null = none given, or no longer exists
    screenshots: { position: number; url: string }[]; cameraReportUrl: string | null };  // signed links, valid 1-2 h
  ```
- `PATCH /api/admin/bug-reports/:id {status: "resolved" | "dismissed"}` → `{ok, status}`; `404 REPORT_NOT_FOUND`, `409 REPORT_ALREADY_CLOSED`.

**Admin**
- `POST /api/admin/bug-reports/:id/issue {repo: "backend-api" | "frontend-web" | "android-app" | "ios-app", title, body?}` → `201 {issueUrl}`. Creates a GitHub issue
  with exactly this title (max 256) and body (max 30,000). **`backend-api` and `frontend-web` are public**, so never put the reporter's words, address or files in it by default.
  Errors: `400 INVALID_FIELD`, `404 REPORT_NOT_FOUND`, `409 ISSUE_EXISTS` + `issueUrl`, `502 GITHUB_FAILED`, `503 GITHUB_NOT_CONFIGURED`.

Closed reports and their files are deleted after a year. The data export has the user's own reports in `bugReports`.

## 23. The admin panel's first page

For moderators and administrators.

- `GET /api/admin/queues` → `{reports, bugReports, reviews, cameras, photos, phones}`, each `{count: number, oldestAt: string | null}`: how many things
  wait for a decision and since when the longest (`null` when none). They count the same things as the lists of open reports and bug reports,
  pending reviews, cameras and photos, and unverified phones (`GET /api/smartphones?verified=false`).
- `GET /api/admin/actions?page=&limit=` (limit 20, max 100) → `Paged<StaffAction> & {total}`, newest first:

```ts
type StaffAction = {
  id: number;
  action: "report_resolved" | "report_dismissed" | "bug_resolved" | "bug_dismissed"
    | "review_published" | "review_returned" | "review_hidden" | "review_deleted" | "comment_deleted"
    | "photo_verified" | "photo_deleted" | "camera_approved" | "camera_rejected" | "camera_deleted"
    | "phone_verified" | "phone_deleted" | "user_banned" | "user_unbanned" | "role_changed" | "account_deleted"; // more may come
  createdAt: string;
  actor: { id: string; name: string } | null;
  target: {                         // null once it no longer exists
    type: "report" | "bug" | "review" | "photo" | "camera" | "phone" | "user"; id: string;
    label: string | null;           // review title, user name or phone name (also for a photo and a camera); null for reports
    about?: string;                 // report: the reported type ("comment", ...); bug: its kind
    reviewId?: string; smartphoneId?: string;
  } | null;
};
```

  - `user_banned`, `user_unbanned`, `role_changed` and `account_deleted` are only for administrators.
  - `comment_deleted` points to the review and `camera_deleted` to the phone. `phone_verified` is only the first verification.
  - What people do with their own reviews and comments is not here. Entries are recorded from the first version with this endpoint and deleted after 90 days.
