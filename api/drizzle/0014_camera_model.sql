CREATE TABLE `camera_photo_mode` (
	`camera_id` text NOT NULL,
	`position` integer NOT NULL,
	`width_px` integer,
	`height_px` integer,
	`resolution_mp` real NOT NULL,
	`binning_factor` integer,
	`is_default` integer DEFAULT false NOT NULL,
	PRIMARY KEY(`camera_id`, `position`),
	FOREIGN KEY (`camera_id`) REFERENCES `camera`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "mode_values" CHECK(position >= 0 AND resolution_mp > 0 AND is_default IN (0,1) AND (binning_factor IS NULL OR binning_factor >= 1)),
	CONSTRAINT "mode_dimensions" CHECK((width_px IS NULL AND height_px IS NULL) OR
    (width_px IS NOT NULL AND height_px IS NOT NULL AND width_px >= height_px AND height_px > 0))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_photo_mode_default` ON `camera_photo_mode` (`camera_id`) WHERE is_default = 1;--> statement-breakpoint
CREATE TABLE `camera_revision` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`camera_id` text NOT NULL,
	`reviewed_by` text,
	`recorded_at` integer DEFAULT (unixepoch()) NOT NULL,
	`spec` text NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `camera`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`reviewed_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "revision_spec" CHECK(json_valid(spec))
);
--> statement-breakpoint
CREATE INDEX `idx_camera_revision` ON `camera_revision` (`camera_id`,`id`);--> statement-breakpoint
CREATE TABLE `camera_submission` (
	`id` text PRIMARY KEY NOT NULL,
	`camera_id` text,
	`submitter_id` text,
	`submitted_at` integer NOT NULL,
	`spec` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`legacy` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`camera_id`) REFERENCES `camera`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`submitter_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "submission_status" CHECK(status IN ('pending','approved','rejected','merged')),
	CONSTRAINT "submission_spec" CHECK(json_valid(spec))
);
--> statement-breakpoint
CREATE INDEX `idx_submission_camera` ON `camera_submission` (`camera_id`);--> statement-breakpoint
CREATE INDEX `idx_submission_author` ON `camera_submission` (`submitter_id`,`submitted_at`);--> statement-breakpoint
CREATE TABLE `sensor` (
	`id` text PRIMARY KEY NOT NULL,
	`manufacturer` text,
	`model` text NOT NULL,
	`native_width_px` integer,
	`native_height_px` integer,
	`native_pixel_pitch_um` real,
	`width_mm` real,
	`height_mm` real,
	`native_aspect_ratio` text,
	`optical_format` text,
	CONSTRAINT "sensor_pixels" CHECK((native_width_px IS NULL AND native_height_px IS NULL) OR
    (native_width_px IS NOT NULL AND native_height_px IS NOT NULL AND native_width_px >= native_height_px AND native_height_px > 0)),
	CONSTRAINT "sensor_dimensions" CHECK((width_mm IS NULL AND height_mm IS NULL) OR
    (width_mm IS NOT NULL AND height_mm IS NOT NULL AND width_mm >= height_mm AND height_mm > 0)),
	CONSTRAINT "sensor_pitch" CHECK(native_pixel_pitch_um > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_sensor_model` ON `sensor` ("model" COLLATE NOCASE);--> statement-breakpoint
DROP INDEX `idx_camera_smartphone`;--> statement-breakpoint
ALTER TABLE `camera` ADD `sensor_id` text REFERENCES sensor(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `camera` ADD `sensor_width_mm` real CHECK(sensor_width_mm > 0);--> statement-breakpoint
ALTER TABLE `camera` ADD `sensor_height_mm` real CHECK(sensor_height_mm > 0);--> statement-breakpoint
ALTER TABLE `camera` ADD `crop_factor_reported` real CHECK(crop_factor_reported > 0);--> statement-breakpoint
ALTER TABLE `camera` ADD `crop_factor_source` text DEFAULT 'legacy' NOT NULL
  CHECK(crop_factor_source IN ('legacy','calculated','reported','estimated','unknown'));--> statement-breakpoint
CREATE INDEX `idx_camera_sensor` ON `camera` (`sensor_id`);--> statement-breakpoint
DROP INDEX `idx_photo_camera`;--> statement-breakpoint
ALTER TABLE `photo` ADD `exif_focal_length_35mm` real CHECK(exif_focal_length_35mm > 0);--> statement-breakpoint
CREATE INDEX `idx_favorite_phone` ON `favorite` (`smartphone_id`);--> statement-breakpoint
-- Preserve all phones, including old comparisons with tied positions.
WITH ranked AS MATERIALIZED (
  SELECT rs.rowid AS rid, row_number() OVER (PARTITION BY rs.review_id
    ORDER BY rs.smartphone_id = r.smartphone_id DESC, rs.position, rs.smartphone_id) - 1 AS pos
  FROM review_smartphone rs JOIN review r ON r.id = rs.review_id
)
UPDATE review_smartphone SET position = ranked.pos FROM ranked
WHERE review_smartphone.rowid = ranked.rid AND position <> ranked.pos;
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_review_phone_position` ON `review_smartphone` (`review_id`,`position`);
--> statement-breakpoint
-- Only backfill facts we have. Never infer native dimensions from output MP or an optical-format label.
INSERT INTO sensor(id,model)
SELECT lower(hex(randomblob(16))), min(trim(sensor_model)) FROM camera
WHERE trim(sensor_model) <> '' GROUP BY trim(sensor_model) COLLATE NOCASE;
--> statement-breakpoint
-- As in 0004, relax NOT NULL without dropping the referenced camera table. All steps run in one D1 migration.
ALTER TABLE camera ADD COLUMN crop_nullable real;--> statement-breakpoint
ALTER TABLE camera ADD COLUMN pitch_nullable real;--> statement-breakpoint
ALTER TABLE camera ADD COLUMN resolution_nullable real;--> statement-breakpoint
ALTER TABLE camera ADD COLUMN active_nullable real;--> statement-breakpoint
UPDATE camera SET crop_nullable = crop_factor, pitch_nullable = pixel_pitch_um,
  resolution_nullable = resolution_mp, active_nullable = active_resolution_mp,
  crop_factor_reported = CASE WHEN crop_factor > 0 THEN crop_factor END,
  sensor_id = (SELECT id FROM sensor WHERE model = trim(camera.sensor_model) COLLATE NOCASE);
--> statement-breakpoint
ALTER TABLE camera DROP COLUMN crop_factor;--> statement-breakpoint
ALTER TABLE camera DROP COLUMN pixel_pitch_um;--> statement-breakpoint
ALTER TABLE camera DROP COLUMN resolution_mp;--> statement-breakpoint
ALTER TABLE camera DROP COLUMN active_resolution_mp;--> statement-breakpoint
ALTER TABLE camera RENAME COLUMN crop_nullable TO crop_factor;--> statement-breakpoint
ALTER TABLE camera RENAME COLUMN pitch_nullable TO pixel_pitch_um;--> statement-breakpoint
ALTER TABLE camera RENAME COLUMN resolution_nullable TO resolution_mp;--> statement-breakpoint
ALTER TABLE camera RENAME COLUMN active_nullable TO active_resolution_mp;--> statement-breakpoint
INSERT INTO camera_photo_mode(camera_id,position,resolution_mp)
SELECT c.id, j.key, j.value FROM camera c, json_each(c.photo_resolutions_mp) j
WHERE j.type IN ('real','integer') AND j.value > 0;
--> statement-breakpoint
CREATE TRIGGER rev_sensor_insert AFTER INSERT ON `sensor` BEGIN UPDATE revision SET n=n+1 WHERE scope='catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER rev_sensor_update AFTER UPDATE ON `sensor` BEGIN UPDATE revision SET n=n+1 WHERE scope='catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER rev_sensor_delete AFTER DELETE ON `sensor` BEGIN UPDATE revision SET n=n+1 WHERE scope='catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER rev_camera_photo_mode_insert AFTER INSERT ON `camera_photo_mode` BEGIN UPDATE revision SET n=n+1 WHERE scope='catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER rev_camera_photo_mode_update AFTER UPDATE ON `camera_photo_mode` BEGIN UPDATE revision SET n=n+1 WHERE scope='catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER rev_camera_photo_mode_delete AFTER DELETE ON `camera_photo_mode` BEGIN UPDATE revision SET n=n+1 WHERE scope='catalogue'; END;