DROP INDEX `idx_report_open`;--> statement-breakpoint
ALTER TABLE `report` ADD `camera_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `idx_report_open_camera` ON `report` (`reporter_id`,`target_type`,`target_id`,`camera_id`) WHERE status = 'open' AND camera_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `idx_report_open` ON `report` (`reporter_id`,`target_type`,`target_id`) WHERE status = 'open' AND camera_id IS NULL;