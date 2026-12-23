CREATE TABLE `run_arrivals` (
	`run_id` text PRIMARY KEY NOT NULL,
	`first_at` integer NOT NULL,
	`last_at` integer NOT NULL,
	`writes` integer NOT NULL,
	`checked_writes` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `run_arrivals_unchecked` ON `run_arrivals` (`last_at`) WHERE "run_arrivals"."writes"<>"run_arrivals"."checked_writes";--> statement-breakpoint
CREATE TABLE `standing_unchecked` (
	`check_id` text NOT NULL,
	`revision` integer NOT NULL,
	`run_id` text NOT NULL,
	`reason` text NOT NULL,
	PRIMARY KEY(`check_id`, `run_id`),
	FOREIGN KEY (`check_id`) REFERENCES `standing_checks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "standing_unchecked_reason" CHECK("standing_unchecked"."reason" IN ('missed','unknownAgent'))
);
--> statement-breakpoint
CREATE INDEX `standing_unchecked_run` ON `standing_unchecked` (`run_id`);--> statement-breakpoint
CREATE INDEX `idx_runs_convo_id` ON `runs` (`convo_id`) WHERE "runs"."convo_id" IS NOT NULL;
--> statement-breakpoint
INSERT INTO run_arrivals(run_id,first_at,last_at,writes,checked_writes) SELECT id,last_updated_at,last_updated_at,1,1 FROM runs;
--> statement-breakpoint
CREATE TRIGGER run_arrivals_run_added AFTER INSERT ON runs BEGIN
 INSERT INTO run_arrivals(run_id,first_at,last_at,writes,checked_writes) SELECT NEW.id,at,at,1,0 FROM (SELECT CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) at) WHERE true
 ON CONFLICT(run_id) DO UPDATE SET last_at=excluded.last_at,writes=writes+1;
END;
--> statement-breakpoint
CREATE TRIGGER run_arrivals_run_changed AFTER UPDATE OF last_updated_at ON runs BEGIN
 INSERT INTO run_arrivals(run_id,first_at,last_at,writes,checked_writes) SELECT NEW.id,at,at,1,0 FROM (SELECT CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) at) WHERE true
 ON CONFLICT(run_id) DO UPDATE SET last_at=excluded.last_at,writes=writes+1;
END;
