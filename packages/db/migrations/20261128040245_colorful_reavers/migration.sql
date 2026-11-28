CREATE TABLE `match_sightings` (
	`twitch_id` text NOT NULL,
	`match_id` integer NOT NULL,
	`reads` integer DEFAULT 1 NOT NULL,
	`last_seen_at` integer NOT NULL,
	CONSTRAINT `match_sightings_pk` PRIMARY KEY(`twitch_id`, `match_id`),
	CONSTRAINT `fk_match_sightings_twitch_id_streamers_twitch_id_fk` FOREIGN KEY (`twitch_id`) REFERENCES `streamers`(`twitch_id`)
);
--> statement-breakpoint
ALTER TABLE `streamers` ADD `sighting_due_at` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `streamers_sighting` ON `streamers` (`sighting_due_at`) WHERE "streamers"."steam_account_id" IS NULL;