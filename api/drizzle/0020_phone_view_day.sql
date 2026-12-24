CREATE TABLE `phone_view_day` (
	`smartphone_id` text NOT NULL,
	`day` text NOT NULL,
	`n` integer NOT NULL,
	PRIMARY KEY(`smartphone_id`, `day`),
	FOREIGN KEY (`smartphone_id`) REFERENCES `smartphone`(`id`) ON UPDATE no action ON DELETE cascade
) WITHOUT ROWID;
--> statement-breakpoint
DROP INDEX `idx_camera_phone_status`;--> statement-breakpoint
CREATE INDEX `idx_camera_phone_lens` ON `camera` (`smartphone_id`,`status`,`facing`,`type`);--> statement-breakpoint
DROP INDEX `idx_smartphone_trending`;