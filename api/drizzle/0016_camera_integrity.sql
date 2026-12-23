-- Legacy submissions have been snapshotted. Keep the annotated mode in preference to a duplicate.
DELETE FROM camera_video_mode WHERE id IN (
  SELECT id FROM (
    SELECT id, row_number() OVER (PARTITION BY camera_id,max(width_px,height_px),min(width_px,height_px),fps_max
      ORDER BY note IS NULL, length(note) DESC, id) AS rn FROM camera_video_mode
  ) WHERE rn > 1
);
--> statement-breakpoint
CREATE UNIQUE INDEX idx_video_mode_unique ON camera_video_mode(camera_id,max(width_px,height_px),min(width_px,height_px),fps_max);
--> statement-breakpoint
DROP INDEX idx_video_mode_camera;
--> statement-breakpoint
-- Don't rebuild camera on D1: dropping the parent would cascade to modes and break photo references.
CREATE TRIGGER camera_validate_insert BEFORE INSERT ON camera BEGIN
  SELECT RAISE(ABORT, 'invalid camera specification') WHERE
    NEW.status NOT IN ('pending','approved','rejected') OR NEW.focal_length_mm <= 0 OR NEW.aperture <= 0
    OR NEW.pixel_pitch_um <= 0 OR NEW.resolution_mp <= 0 OR NEW.active_resolution_mp <= 0 OR NEW.crop_factor <= 0
    OR (NEW.crop_factor_source = 'unknown') <> (NEW.crop_factor IS NULL)
    OR (NEW.sensor_width_mm IS NULL) <> (NEW.sensor_height_mm IS NULL)
    OR NEW.sensor_width_mm < NEW.sensor_height_mm
    OR (NEW.crop_factor_source = 'calculated') <> (NEW.sensor_width_mm IS NOT NULL)
    OR (NEW.crop_factor_source = 'reported' AND NEW.crop_factor_reported IS NOT NEW.crop_factor)
    OR NEW.optical_zoom <> (NEW.focal_length_max_mm IS NOT NULL) OR NEW.focal_length_max_mm <= NEW.focal_length_mm
    OR NEW.variable_aperture <> (NEW.aperture_narrow IS NOT NULL) OR NEW.aperture_narrow <= NEW.aperture;
END;
--> statement-breakpoint
CREATE TRIGGER camera_validate_update BEFORE UPDATE OF status,focal_length_mm,aperture,pixel_pitch_um,resolution_mp,
  active_resolution_mp,crop_factor,crop_factor_reported,crop_factor_source,sensor_width_mm,sensor_height_mm,
  optical_zoom,focal_length_max_mm,variable_aperture,aperture_narrow ON camera BEGIN
  SELECT RAISE(ABORT, 'invalid camera specification') WHERE
    NEW.status NOT IN ('pending','approved','rejected') OR NEW.focal_length_mm <= 0 OR NEW.aperture <= 0
    OR NEW.pixel_pitch_um <= 0 OR NEW.resolution_mp <= 0 OR NEW.active_resolution_mp <= 0 OR NEW.crop_factor <= 0
    OR (NEW.crop_factor_source = 'unknown') <> (NEW.crop_factor IS NULL)
    OR (NEW.sensor_width_mm IS NULL) <> (NEW.sensor_height_mm IS NULL)
    OR NEW.sensor_width_mm < NEW.sensor_height_mm
    OR (NEW.crop_factor_source = 'calculated') <> (NEW.sensor_width_mm IS NOT NULL)
    OR (NEW.crop_factor_source = 'reported' AND NEW.crop_factor_reported IS NOT NEW.crop_factor)
    OR NEW.optical_zoom <> (NEW.focal_length_max_mm IS NOT NULL) OR NEW.focal_length_max_mm <= NEW.focal_length_mm
    OR NEW.variable_aperture <> (NEW.aperture_narrow IS NOT NULL) OR NEW.aperture_narrow <= NEW.aperture;
END;
--> statement-breakpoint
CREATE TRIGGER video_mode_validate_insert BEFORE INSERT ON camera_video_mode
WHEN NEW.width_px <= 0 OR NEW.height_px <= 0 OR NEW.fps_max <= 0
BEGIN SELECT RAISE(ABORT, 'invalid video mode'); END;
--> statement-breakpoint
CREATE TRIGGER video_mode_validate_update BEFORE UPDATE ON camera_video_mode
WHEN NEW.width_px <= 0 OR NEW.height_px <= 0 OR NEW.fps_max <= 0
BEGIN SELECT RAISE(ABORT, 'invalid video mode'); END;
--> statement-breakpoint
-- Canonical, approved-only SQL interface. The old column names and staging rows stay available
-- to the previous Worker and to uploads targeting a pending submission.
CREATE VIEW camera_catalogue AS
SELECT id, smartphone_id, type, facing, sensor_id, sensor_model, sensor_width_mm, sensor_height_mm,
  crop_factor, crop_factor_reported, crop_factor_source, pixel_pitch_um AS native_pixel_pitch_um,
  resolution_mp AS sensor_resolution_mp, active_resolution_mp AS max_photo_resolution_mp,
  focal_length_mm AS focal_length_min_mm, focal_length_max_mm, aperture AS aperture_min_f_number,
  aperture_narrow AS aperture_max_f_number, aspect_ratio AS sensor_aspect_ratio, sensor_format AS optical_format,
  af_zones, ois, optical_zoom, variable_aperture, photo_width_px, photo_height_px, note
FROM camera WHERE status = 'approved';