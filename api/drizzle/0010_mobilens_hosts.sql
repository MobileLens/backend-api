UPDATE `review` SET `content_markdown` = REPLACE(REPLACE(REPLACE(`content_markdown`, 'mobilelens.duckdns.org', 'mobilens.duckdns.org'), 'mobilelens.me', 'mobilens.me'), 'mobilelens.github.io', 'mobilens.github.io');
--> statement-breakpoint
UPDATE `review_comment` SET `content` = REPLACE(REPLACE(REPLACE(`content`, 'mobilelens.duckdns.org', 'mobilens.duckdns.org'), 'mobilelens.me', 'mobilens.me'), 'mobilelens.github.io', 'mobilens.github.io');
--> statement-breakpoint
UPDATE `smartphone` SET `image_url` = REPLACE(REPLACE(`image_url`, 'mobilelens.duckdns.org', 'mobilens.duckdns.org'), 'mobilelens.me', 'mobilens.me') WHERE `image_url` IS NOT NULL;
--> statement-breakpoint
UPDATE `brand` SET `logo_url` = REPLACE(REPLACE(`logo_url`, 'mobilelens.duckdns.org', 'mobilens.duckdns.org'), 'mobilelens.me', 'mobilens.me') WHERE `logo_url` IS NOT NULL;
--> statement-breakpoint
UPDATE `notification` SET `payload` = REPLACE(REPLACE(REPLACE(`payload`, 'mobilelens.duckdns.org', 'mobilens.duckdns.org'), 'mobilelens.me', 'mobilens.me'), 'mobilelens.github.io', 'mobilens.github.io');
