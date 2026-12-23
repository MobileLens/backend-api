ALTER TABLE camera ADD equivalent_focal_length_mm REAL CHECK (equivalent_focal_length_mm > 0);
--> statement-breakpoint
ALTER TABLE camera ADD equivalent_focal_length_source TEXT CHECK (
  (equivalent_focal_length_mm IS NULL) = (equivalent_focal_length_source IS NULL)
  AND equivalent_focal_length_source IN ('moderator','manufacturer','exif')
);
--> statement-breakpoint
DROP TRIGGER camera_validate_insert;
--> statement-breakpoint
DROP TRIGGER camera_validate_update;
--> statement-breakpoint
-- As in 0016, but dimensions no longer require persisting a calculated crop. Old Workers can still write it.
CREATE TRIGGER camera_validate_insert BEFORE INSERT ON camera BEGIN
  SELECT RAISE(ABORT, 'invalid camera specification') WHERE
    NEW.status NOT IN ('pending','approved','rejected') OR NEW.focal_length_mm <= 0 OR NEW.aperture <= 0
    OR NEW.pixel_pitch_um <= 0 OR NEW.resolution_mp <= 0 OR NEW.active_resolution_mp <= 0 OR NEW.crop_factor <= 0
    OR (NEW.crop_factor_source = 'unknown') <> (NEW.crop_factor IS NULL)
    OR (NEW.sensor_width_mm IS NULL) <> (NEW.sensor_height_mm IS NULL)
    OR NEW.sensor_width_mm < NEW.sensor_height_mm
    OR (NEW.crop_factor_source = 'calculated' AND NEW.sensor_width_mm IS NULL)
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
    OR (NEW.crop_factor_source = 'calculated' AND NEW.sensor_width_mm IS NULL)
    OR (NEW.crop_factor_source = 'reported' AND NEW.crop_factor_reported IS NOT NEW.crop_factor)
    OR NEW.optical_zoom <> (NEW.focal_length_max_mm IS NOT NULL) OR NEW.focal_length_max_mm <= NEW.focal_length_mm
    OR NEW.variable_aperture <> (NEW.aperture_narrow IS NOT NULL) OR NEW.aperture_narrow <= NEW.aperture;
END;
--> statement-breakpoint
-- Shared by camera responses, filters and facets. Native pitch in µm and MP cancel the 10^6
-- scale in diagonal² = pitch² × MP × (aspect + 1/aspect). Never use output pixels or digital zoom.
CREATE VIEW camera_equivalence AS
WITH inputs AS (
  SELECT id, focal_length_mm, equivalent_focal_length_mm, equivalent_focal_length_source,
    sensor_width_mm, sensor_height_mm, pixel_pitch_um, resolution_mp,
    coalesce(CAST(substr(aspect_ratio,1,instr(aspect_ratio,':')-1) AS REAL) /
      nullif(CAST(substr(aspect_ratio,instr(aspect_ratio,':')+1) AS REAL),0), 4.0/3) AS aspect
  FROM camera
), resolved AS (
  SELECT *,
    coalesce(equivalent_focal_length_mm / focal_length_mm,
      sqrt(1872.0 / (sensor_width_mm * sensor_width_mm + sensor_height_mm * sensor_height_mm)),
      sqrt(1872.0 / (pixel_pitch_um * pixel_pitch_um * resolution_mp * (aspect + 1.0/aspect)))
    ) AS multiplier
  FROM inputs
)
SELECT id AS camera_id, multiplier AS equivalence_multiplier,
  coalesce(equivalent_focal_length_mm, focal_length_mm * multiplier) AS effective_mm,
  coalesce(equivalent_focal_length_source, CASE
    WHEN sensor_width_mm IS NOT NULL THEN 'sensor_dimensions'
    WHEN multiplier IS NOT NULL THEN 'sensor_estimate'
    ELSE 'unknown' END) AS effective_source
FROM resolved;
--> statement-breakpoint
DROP VIEW camera_catalogue;
--> statement-breakpoint
CREATE VIEW camera_catalogue AS
SELECT id, smartphone_id, type, facing, sensor_id, sensor_model, sensor_width_mm, sensor_height_mm,
  e.equivalence_multiplier AS crop_factor, crop_factor_reported,
  CASE WHEN e.effective_source IN ('sensor_dimensions','sensor_estimate') THEN 'estimated'
       WHEN e.effective_source = 'unknown' THEN 'unknown'
       ELSE 'reported' END AS crop_factor_source,
  pixel_pitch_um AS native_pixel_pitch_um,
  resolution_mp AS sensor_resolution_mp, active_resolution_mp AS max_photo_resolution_mp,
  focal_length_mm AS focal_length_min_mm, focal_length_max_mm, aperture AS aperture_min_f_number,
  aperture_narrow AS aperture_max_f_number, aspect_ratio AS sensor_aspect_ratio, sensor_format AS optical_format,
  af_zones, ois, optical_zoom, variable_aperture, photo_width_px, photo_height_px, note,
  e.effective_mm AS equivalent_focal_length_mm, e.effective_source AS equivalent_focal_length_source,
  e.equivalence_multiplier, aperture * e.equivalence_multiplier AS equivalent_aperture,
  e.effective_source IN ('sensor_dimensions','sensor_estimate') AS equivalence_is_approximate
FROM camera JOIN camera_equivalence e ON e.camera_id = camera.id WHERE status = 'approved';
--> statement-breakpoint
-- Only the two supplied facts belong in history, not derived values. Preserve the 0015 allowlist.
DROP VIEW camera_history_spec;
--> statement-breakpoint
CREATE VIEW camera_history_spec AS
SELECT c.id AS camera_id, json_object(
  'smartphoneId', c.smartphone_id, 'type', c.type, 'facing', c.facing,
  'focalLengthMm', c.focal_length_mm, 'focalLengthMaxMm', c.focal_length_max_mm,
  'equivalentFocalLengthMm', c.equivalent_focal_length_mm,
  'equivalentFocalLengthSource', c.equivalent_focal_length_source,
  'opticalZoom', json(iif(c.optical_zoom, 'true', 'false')),
  'aperture', c.aperture, 'apertureNarrow', c.aperture_narrow,
  'variableAperture', json(iif(c.variable_aperture, 'true', 'false')),
  'afZones', c.af_zones, 'ois', c.ois,
  'cropFactor', c.crop_factor, 'cropFactorReported', c.crop_factor_reported, 'cropFactorSource', c.crop_factor_source,
  'sensorId', c.sensor_id, 'sensorModel', c.sensor_model,
  'sensorWidthMm', c.sensor_width_mm, 'sensorHeightMm', c.sensor_height_mm,
  'sensorFormat', c.sensor_format, 'sensorDenominator', c.sensor_denominator,
  'sensorFormatApprox', c.sensor_format_approx, 'sensorDenominatorApprox', c.sensor_denominator_approx,
  'pixelPitchUm', c.pixel_pitch_um, 'resolutionMp', c.resolution_mp, 'activeResolutionMp', c.active_resolution_mp,
  'photoResolutionsMp', json(c.photo_resolutions_mp), 'photoWidthPx', c.photo_width_px,
  'photoHeightPx', c.photo_height_px, 'aspectRatio', c.aspect_ratio, 'note', c.note,
  'videoModes', json((
    SELECT json_group_array(json_object('widthPx',width_px,'heightPx',height_px,'fpsMax',fps_max,'note',note))
    FROM (SELECT width_px,height_px,fps_max,note FROM camera_video_mode
          WHERE camera_id = c.id ORDER BY width_px,height_px,fps_max,note)
  )),
  'photoModes', json((
    SELECT json_group_array(json_object('widthPx',width_px,'heightPx',height_px,'resolutionMp',resolution_mp,
      'binningFactor',binning_factor,'isDefault',json(iif(is_default,'true','false'))))
    FROM (SELECT width_px,height_px,resolution_mp,binning_factor,is_default FROM camera_photo_mode
          WHERE camera_id = c.id ORDER BY position)
  ))
) AS spec FROM camera c;