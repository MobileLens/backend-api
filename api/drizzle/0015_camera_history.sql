-- One allowlist for submissions, legacy data and approved versions. Only public specification
-- fields belong here: the moderator's public footnote is distinct from the private review_reason.
-- Order modes by their content/position, never by a generated row id.
CREATE VIEW camera_history_spec AS
SELECT c.id AS camera_id, json_object(
  'smartphoneId', c.smartphone_id,
  'type', c.type,
  'facing', c.facing,
  'focalLengthMm', c.focal_length_mm,
  'focalLengthMaxMm', c.focal_length_max_mm,
  'opticalZoom', json(iif(c.optical_zoom, 'true', 'false')),
  'aperture', c.aperture,
  'apertureNarrow', c.aperture_narrow,
  'variableAperture', json(iif(c.variable_aperture, 'true', 'false')),
  'afZones', c.af_zones,
  'ois', c.ois,
  'cropFactor', c.crop_factor,
  'cropFactorReported', c.crop_factor_reported,
  'cropFactorSource', c.crop_factor_source,
  'sensorId', c.sensor_id,
  'sensorModel', c.sensor_model,
  'sensorWidthMm', c.sensor_width_mm,
  'sensorHeightMm', c.sensor_height_mm,
  'sensorFormat', c.sensor_format,
  'sensorDenominator', c.sensor_denominator,
  'sensorFormatApprox', c.sensor_format_approx,
  'sensorDenominatorApprox', c.sensor_denominator_approx,
  'pixelPitchUm', c.pixel_pitch_um,
  'resolutionMp', c.resolution_mp,
  'activeResolutionMp', c.active_resolution_mp,
  'photoResolutionsMp', json(c.photo_resolutions_mp),
  'photoWidthPx', c.photo_width_px,
  'photoHeightPx', c.photo_height_px,
  'aspectRatio', c.aspect_ratio,
  'note', c.note,
  'videoModes', json((
    SELECT json_group_array(json_object(
      'widthPx', width_px, 'heightPx', height_px, 'fpsMax', fps_max, 'note', note
    )) FROM (
      SELECT width_px, height_px, fps_max, note FROM camera_video_mode
      WHERE camera_id = c.id ORDER BY width_px, height_px, fps_max, note
    )
  )),
  'photoModes', json((
    SELECT json_group_array(json_object(
      'widthPx', width_px, 'heightPx', height_px, 'resolutionMp', resolution_mp,
      'binningFactor', binning_factor, 'isDefault', json(iif(is_default, 'true', 'false'))
    )) FROM (
      SELECT width_px, height_px, resolution_mp, binning_factor, is_default FROM camera_photo_mode
      WHERE camera_id = c.id ORDER BY position
    )
  ))
) AS spec FROM camera c;
--> statement-breakpoint
-- Only the current state is known for cameras predating this migration.
INSERT INTO camera_submission (id, camera_id, submitter_id, submitted_at, status, spec, legacy)
SELECT c.id, c.id, c.submitter_id, c.submitted_at, c.status, h.spec, 1
FROM camera c JOIN camera_history_spec h ON h.camera_id = c.id;
--> statement-breakpoint
INSERT INTO camera_revision (camera_id, reviewed_by, recorded_at, spec)
SELECT c.id, c.reviewed_by, coalesce(c.reviewed_at, c.submitted_at), s.spec
FROM camera c JOIN camera_submission s ON s.id = c.id WHERE c.status = 'approved';
--> statement-breakpoint
-- The atomic data import already contains the original submissions and revisions.
CREATE TRIGGER camera_history_insert AFTER INSERT ON camera
WHEN NOT EXISTS (SELECT 1 FROM revision WHERE scope = 'restore_camera_history') BEGIN
  INSERT INTO camera_submission (id, camera_id, submitter_id, submitted_at, status, spec)
  SELECT NEW.id, NEW.id, NEW.submitter_id, NEW.submitted_at, NEW.status, spec
  FROM camera_history_spec WHERE camera_id = NEW.id;

  INSERT INTO camera_revision (camera_id, reviewed_by, spec)
  SELECT NEW.id, NEW.reviewed_by, spec FROM camera_submission
  WHERE id = NEW.id AND NEW.status = 'approved';
END;
--> statement-breakpoint
-- The submitting batch inserts the parent first, then both sets of modes, then copies spec from
-- camera_history_spec once. No later correction to the camera can overwrite the submitted data.
CREATE TRIGGER camera_submission_immutable BEFORE UPDATE OF spec ON camera_submission
WHEN NEW.spec IS NOT OLD.spec AND NOT (
  OLD.legacy = 0 AND OLD.status = 'pending' AND OLD.camera_id = OLD.id
  AND json_extract(OLD.spec, '$.videoModes') IS '[]' AND json_extract(OLD.spec, '$.photoModes') IS '[]'
  AND json_remove(NEW.spec, '$.videoModes', '$.photoModes') IS json_remove(OLD.spec, '$.videoModes', '$.photoModes')
  AND NEW.spec IS (SELECT spec FROM camera_history_spec WHERE camera_id = OLD.id)
)
BEGIN SELECT RAISE(ABORT, 'immutable camera submission'); END;
--> statement-breakpoint
-- A merged submission is linked to the surviving camera explicitly before deleting its original.
CREATE TRIGGER camera_submission_status AFTER UPDATE OF status ON camera
WHEN NEW.status <> OLD.status BEGIN
  UPDATE camera_submission SET status = NEW.status
  WHERE id = NEW.id AND camera_id = NEW.id AND status <> 'merged';
END;
--> statement-breakpoint
-- In an edit/approval batch, replace modes BEFORE updating the parent (even a modes-only edit
-- must touch camera). This records the complete result, not one partial version per child write.
CREATE TRIGGER camera_history_update AFTER UPDATE ON camera
WHEN NEW.status = 'approved' BEGIN
  INSERT INTO camera_revision (camera_id, reviewed_by, spec)
  SELECT NEW.id, NEW.reviewed_by, h.spec FROM camera_history_spec h
  WHERE h.camera_id = NEW.id AND (OLD.status <> 'approved' OR h.spec IS NOT (
    SELECT spec FROM camera_revision WHERE camera_id = NEW.id ORDER BY id DESC LIMIT 1
  ));
END;