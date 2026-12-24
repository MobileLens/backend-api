CREATE TABLE `photo_block` (
	`id` text PRIMARY KEY NOT NULL,
	`blocker_id` text NOT NULL,
	`uploader_id` text NOT NULL,
	`photo_id` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`blocker_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`uploader_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`photo_id`) REFERENCES `photo`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_photo_block_pair` ON `photo_block` (`blocker_id`,`uploader_id`);--> statement-breakpoint
CREATE INDEX `idx_photo_block_uploader` ON `photo_block` (`uploader_id`);--> statement-breakpoint
CREATE INDEX `idx_photo_block_photo` ON `photo_block` (`photo_id`);