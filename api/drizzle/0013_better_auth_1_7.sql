DROP INDEX `idx_account_issuer_account_id`;--> statement-breakpoint
CREATE UNIQUE INDEX `idx_account_provider_account_id` ON `account` (`provider_id`,`account_id`);--> statement-breakpoint
ALTER TABLE `account` DROP COLUMN `issuer`;--> statement-breakpoint
ALTER TABLE `jwks` ADD `expires_at` integer;