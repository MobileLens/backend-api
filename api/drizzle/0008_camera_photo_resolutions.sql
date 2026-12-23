ALTER TABLE `camera` ADD `photo_resolutions_mp` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
-- The previous active resolution as a one-item list (also a single value when it equals the sensor resolution).
UPDATE `camera` SET `photo_resolutions_mp` = json_array(`active_resolution_mp`);
