CREATE TABLE `daily_usage` (
	`user_id` text NOT NULL,
	`day` text NOT NULL,
	`action` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	`bytes` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`user_id`, `day`, `action`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_daily_usage_day` ON `daily_usage` (`day`,`action`);--> statement-breakpoint
CREATE TABLE `report` (
	`id` text PRIMARY KEY NOT NULL,
	`reporter_id` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`reason` text NOT NULL,
	`details` text(1000),
	`status` text DEFAULT 'open' NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`resolved_by` text,
	`resolved_at` integer,
	FOREIGN KEY (`reporter_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`resolved_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_report_open` ON `report` (`reporter_id`,`target_type`,`target_id`) WHERE status = 'open';--> statement-breakpoint
CREATE INDEX `idx_report_status_target` ON `report` (`status`,`target_type`,`target_id`);--> statement-breakpoint
CREATE TABLE `smartphone_redirect` (
	`old_id` text PRIMARY KEY NOT NULL,
	`smartphone_id` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`smartphone_id`) REFERENCES `smartphone`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_smartphone_redirect_target` ON `smartphone_redirect` (`smartphone_id`);--> statement-breakpoint
CREATE TABLE `user_block` (
	`blocker_id` text NOT NULL,
	`blocked_id` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	PRIMARY KEY(`blocker_id`, `blocked_id`),
	FOREIGN KEY (`blocker_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`blocked_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_user_block_blocked` ON `user_block` (`blocked_id`);--> statement-breakpoint
ALTER TABLE `brand` ADD `name_key` text(128);--> statement-breakpoint
ALTER TABLE `brand` ADD `added_by` text REFERENCES user(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `brand` ADD `created_at` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `idx_brand_name_key` ON `brand` (`name_key`);--> statement-breakpoint
ALTER TABLE `camera` ADD `review_reason` text(500);--> statement-breakpoint
ALTER TABLE `photo` ADD `review_reason` text(500);--> statement-breakpoint
CREATE INDEX `idx_photo_status_date` ON `photo` (`status`,`upload_date`);--> statement-breakpoint
ALTER TABLE `review` ADD `status_reason` text(500);--> statement-breakpoint
CREATE INDEX `idx_review_status_upd` ON `review` (`status`,`updated_at`);--> statement-breakpoint
ALTER TABLE `smartphone` ADD `sort_key` text;--> statement-breakpoint
ALTER TABLE `smartphone` ADD `image_source_url` text(512);--> statement-breakpoint
ALTER TABLE `smartphone` ADD `image_author` text(256);--> statement-breakpoint
ALTER TABLE `smartphone` ADD `image_licence` text(128);--> statement-breakpoint
CREATE INDEX `idx_smartphone_sort_key` ON `smartphone` (`sort_key`,`id`);--> statement-breakpoint
ALTER TABLE `smartphone_build_model` ADD `added_by` text REFERENCES user(id) ON DELETE set null;--> statement-breakpoint
CREATE INDEX `idx_build_model_created` ON `smartphone_build_model` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_account_user` ON `account` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_review_media_url` ON `review_media` (`storage_url`);--> statement-breakpoint
CREATE INDEX `idx_session_user` ON `session` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_verification_identifier` ON `verification` (`identifier`);