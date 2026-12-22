CREATE TABLE `counter` (
	`key` text PRIMARY KEY NOT NULL,
	`count` integer NOT NULL,
	`reset_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_counter_reset` ON `counter` (`reset_at`);--> statement-breakpoint
CREATE TABLE `phone_view_pending` (
	`smartphone_id` text PRIMARY KEY NOT NULL,
	`n` integer NOT NULL,
	FOREIGN KEY (`smartphone_id`) REFERENCES `smartphone`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `review_upload` (
	`storage_url` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_review_upload_created` ON `review_upload` (`created_at`);--> statement-breakpoint
CREATE TABLE `revision` (
	`scope` text PRIMARY KEY NOT NULL,
	`n` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `variant_job` (
	`storage_url` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_variant_job_next` ON `variant_job` (`next_at`);--> statement-breakpoint
CREATE TABLE `write_guard` (
	`ok` integer NOT NULL,
	CONSTRAINT "write_guard_ok" CHECK(ok = 1)
);
--> statement-breakpoint
ALTER TABLE `brand` ADD `sort_key` text;--> statement-breakpoint
CREATE INDEX `idx_photo_storage_url` ON `photo` (`storage_url`);
--> statement-breakpoint
-- Dawne adresy API i strony w zapisanych treściach. Na pustej bazie D1 nic nie robi; dane poprawia scripts/migrate/prepare.mjs.
UPDATE `review` SET `content_markdown` = REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(`content_markdown`, 'mobilelens.duckdns.org', 'api.mobilens.tech'), 'mobilens.duckdns.org', 'api.mobilens.tech'), 'mobilelens.me', 'mobilens.tech'), 'mobilens.me', 'mobilens.tech'), 'mobilelens.github.io', 'mobilens.tech'), 'mobilens.github.io', 'mobilens.tech') WHERE `content_markdown` LIKE '%mobil%';
--> statement-breakpoint
UPDATE `review_comment` SET `content` = REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(`content`, 'mobilelens.duckdns.org', 'api.mobilens.tech'), 'mobilens.duckdns.org', 'api.mobilens.tech'), 'mobilelens.me', 'mobilens.tech'), 'mobilens.me', 'mobilens.tech'), 'mobilelens.github.io', 'mobilens.tech'), 'mobilens.github.io', 'mobilens.tech') WHERE `content` LIKE '%mobil%';
--> statement-breakpoint
UPDATE `smartphone` SET `image_url` = REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(`image_url`, 'mobilelens.duckdns.org', 'api.mobilens.tech'), 'mobilens.duckdns.org', 'api.mobilens.tech'), 'mobilelens.me', 'mobilens.tech'), 'mobilens.me', 'mobilens.tech'), 'mobilelens.github.io', 'mobilens.tech'), 'mobilens.github.io', 'mobilens.tech') WHERE `image_url` LIKE '%mobil%';
--> statement-breakpoint
UPDATE `brand` SET `logo_url` = REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(`logo_url`, 'mobilelens.duckdns.org', 'api.mobilens.tech'), 'mobilens.duckdns.org', 'api.mobilens.tech'), 'mobilelens.me', 'mobilens.tech'), 'mobilens.me', 'mobilens.tech'), 'mobilelens.github.io', 'mobilens.tech'), 'mobilens.github.io', 'mobilens.tech') WHERE `logo_url` LIKE '%mobil%';
--> statement-breakpoint
UPDATE `notification` SET `payload` = REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(`payload`, 'mobilelens.duckdns.org', 'api.mobilens.tech'), 'mobilens.duckdns.org', 'api.mobilens.tech'), 'mobilelens.me', 'mobilens.tech'), 'mobilens.me', 'mobilens.tech'), 'mobilelens.github.io', 'mobilens.tech'), 'mobilens.github.io', 'mobilens.tech') WHERE `payload` LIKE '%mobil%';
--> statement-breakpoint
INSERT INTO `revision` (`scope`, `n`) VALUES ('catalogue', 0), ('photos', 0), ('reviews', 0), ('accounts', 0), ('notifications', 0);
--> statement-breakpoint
-- Wyzwalacze wersji: każda zmiana wiersza zwiększa numer grupy tabel (src/db/atomically.ts).
-- Migracja, która tworzy tabelę od nowa (tak robi drizzle przy zmianie kolumn), usuwa jej wyzwalacze i musi je dodać ponownie.
CREATE TRIGGER `rev_brand_insert` AFTER INSERT ON `brand` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_brand_update` AFTER UPDATE ON `brand` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_brand_delete` AFTER DELETE ON `brand` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_smartphone_insert` AFTER INSERT ON `smartphone` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_smartphone_update` AFTER UPDATE ON `smartphone` WHEN OLD.view_count = NEW.view_count BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_smartphone_delete` AFTER DELETE ON `smartphone` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_smartphone_build_model_insert` AFTER INSERT ON `smartphone_build_model` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_smartphone_build_model_update` AFTER UPDATE ON `smartphone_build_model` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_smartphone_build_model_delete` AFTER DELETE ON `smartphone_build_model` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_smartphone_redirect_insert` AFTER INSERT ON `smartphone_redirect` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_smartphone_redirect_update` AFTER UPDATE ON `smartphone_redirect` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_smartphone_redirect_delete` AFTER DELETE ON `smartphone_redirect` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_camera_insert` AFTER INSERT ON `camera` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_camera_update` AFTER UPDATE ON `camera` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_camera_delete` AFTER DELETE ON `camera` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_camera_video_mode_insert` AFTER INSERT ON `camera_video_mode` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_camera_video_mode_update` AFTER UPDATE ON `camera_video_mode` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_camera_video_mode_delete` AFTER DELETE ON `camera_video_mode` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'catalogue'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_photo_insert` AFTER INSERT ON `photo` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'photos'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_photo_update` AFTER UPDATE ON `photo` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'photos'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_photo_delete` AFTER DELETE ON `photo` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'photos'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_review_insert` AFTER INSERT ON `review` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'reviews'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_review_update` AFTER UPDATE ON `review` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'reviews'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_review_delete` AFTER DELETE ON `review` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'reviews'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_review_smartphone_insert` AFTER INSERT ON `review_smartphone` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'reviews'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_review_smartphone_update` AFTER UPDATE ON `review_smartphone` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'reviews'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_review_smartphone_delete` AFTER DELETE ON `review_smartphone` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'reviews'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_review_media_insert` AFTER INSERT ON `review_media` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'reviews'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_review_media_update` AFTER UPDATE ON `review_media` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'reviews'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_review_media_delete` AFTER DELETE ON `review_media` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'reviews'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_review_comment_insert` AFTER INSERT ON `review_comment` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'reviews'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_review_comment_update` AFTER UPDATE ON `review_comment` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'reviews'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_review_comment_delete` AFTER DELETE ON `review_comment` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'reviews'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_review_upload_insert` AFTER INSERT ON `review_upload` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'reviews'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_review_upload_update` AFTER UPDATE ON `review_upload` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'reviews'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_review_upload_delete` AFTER DELETE ON `review_upload` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'reviews'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_user_insert` AFTER INSERT ON `user` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'accounts'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_user_update` AFTER UPDATE ON `user` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'accounts'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_user_delete` AFTER DELETE ON `user` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'accounts'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_user_ban_insert` AFTER INSERT ON `user_ban` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'accounts'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_user_ban_update` AFTER UPDATE ON `user_ban` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'accounts'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_user_ban_delete` AFTER DELETE ON `user_ban` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'accounts'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_promotion_offer_insert` AFTER INSERT ON `promotion_offer` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'accounts'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_promotion_offer_update` AFTER UPDATE ON `promotion_offer` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'accounts'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_promotion_offer_delete` AFTER DELETE ON `promotion_offer` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'accounts'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_user_block_insert` AFTER INSERT ON `user_block` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'accounts'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_user_block_update` AFTER UPDATE ON `user_block` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'accounts'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_user_block_delete` AFTER DELETE ON `user_block` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'accounts'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_notification_insert` AFTER INSERT ON `notification` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'notifications'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_notification_update` AFTER UPDATE ON `notification` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'notifications'; END;
--> statement-breakpoint
CREATE TRIGGER `rev_notification_delete` AFTER DELETE ON `notification` BEGIN UPDATE `revision` SET `n` = `n` + 1 WHERE `scope` = 'notifications'; END;
