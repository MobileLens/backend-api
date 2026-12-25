CREATE TABLE `bug_report` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`reporter_id` text,
	`contact_email` text(254),
	`source` text NOT NULL,
	`description` text(2000) NOT NULL,
	`app_version` text(100),
	`system` text(300),
	`device` text(200),
	`page` text(300),
	`crash` text(20000),
	`phone_id` text,
	`lens` text(200),
	`status` text DEFAULT 'open' NOT NULL,
	`issue_url` text,
	`created_at` integer NOT NULL,
	`resolved_by` text,
	`resolved_at` integer,
	FOREIGN KEY (`reporter_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`resolved_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_bug_report_status` ON `bug_report` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_bug_report_reporter` ON `bug_report` (`reporter_id`);--> statement-breakpoint
CREATE TABLE `bug_report_file` (
	`report_id` text NOT NULL,
	`kind` text NOT NULL,
	`position` integer NOT NULL,
	`storage_url` text NOT NULL,
	PRIMARY KEY(`report_id`, `kind`, `position`),
	FOREIGN KEY (`report_id`) REFERENCES `bug_report`(`id`) ON UPDATE no action ON DELETE cascade
);
