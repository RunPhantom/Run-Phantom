CREATE TABLE `run_reviews` (
	`run_id` text PRIMARY KEY NOT NULL,
	`run_updated_at` integer NOT NULL,
	`record` text NOT NULL,
	`reviewed_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "run_reviews_size" CHECK(json_valid("run_reviews"."record") AND length(cast("run_reviews"."record" AS BLOB))<=65536)
);
