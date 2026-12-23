CREATE TABLE `code_versions` (
	`digest` text PRIMARY KEY NOT NULL,
	`record` text NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT "code_versions_record" CHECK(length("code_versions"."digest")=64 AND json_valid("code_versions"."record") AND length(cast("code_versions"."record" AS BLOB))<=16777216)
);
--> statement-breakpoint
CREATE TABLE `evaluation_fix_checks` (
	`id` text PRIMARY KEY NOT NULL,
	`operation_key` text NOT NULL,
	`request_digest` text NOT NULL,
	`status` text NOT NULL,
	`run_id` text,
	`record` text,
	`created_at` integer NOT NULL,
	CONSTRAINT "evaluation_fix_checks_digest" CHECK(length("evaluation_fix_checks"."request_digest")=64),
	CONSTRAINT "evaluation_fix_checks_status" CHECK("evaluation_fix_checks"."status" IN ('running','completed','cancelled','interrupted'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `evaluation_fix_checks_operation` ON `evaluation_fix_checks` (`operation_key`);--> statement-breakpoint
CREATE INDEX `evaluation_fix_checks_run` ON `evaluation_fix_checks` (`run_id`,"created_at" desc);--> statement-breakpoint
CREATE TABLE `run_code_versions` (
	`run_id` text PRIMARY KEY NOT NULL,
	`digest` text NOT NULL,
	`recorded_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`digest`) REFERENCES `code_versions`(`digest`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `run_code_versions_digest` ON `run_code_versions` (`digest`);--> statement-breakpoint
CREATE TRIGGER run_code_versions_release AFTER DELETE ON run_code_versions
 WHEN NOT EXISTS(SELECT 1 FROM run_code_versions WHERE digest=OLD.digest)
 BEGIN DELETE FROM code_versions WHERE digest=OLD.digest; END;
--> statement-breakpoint
CREATE TRIGGER evaluation_fix_checks_no_delete BEFORE DELETE ON evaluation_fix_checks BEGIN SELECT RAISE(ABORT,'Fix check identity retained'); END;
--> statement-breakpoint
CREATE TRIGGER evaluation_fix_checks_identity BEFORE UPDATE ON evaluation_fix_checks
 WHEN NEW.id<>OLD.id OR NEW.operation_key<>OLD.operation_key OR NEW.request_digest<>OLD.request_digest OR NEW.created_at<>OLD.created_at
 OR (OLD.status<>'running' AND NEW.status<>OLD.status) OR (OLD.record IS NULL AND NEW.record IS NOT NULL)
 BEGIN SELECT RAISE(ABORT,'Immutable fix check identity'); END;
--> statement-breakpoint
CREATE TRIGGER evaluation_fix_checks_forget AFTER DELETE ON runs
 BEGIN UPDATE evaluation_fix_checks SET record=NULL,run_id=NULL WHERE run_id=OLD.id AND status<>'running'; END;
--> statement-breakpoint
CREATE TRIGGER evaluation_fix_checks_forget_repeat AFTER DELETE ON runs
 WHEN EXISTS(SELECT 1 FROM evaluation_fix_checks WHERE instr(record,OLD.id)>0)
 BEGIN UPDATE evaluation_fix_checks SET record=json_set(record,
  '$.repeats',(SELECT json_group_array(json(item)) FROM (SELECT CASE WHEN json_extract(value,'$.runId')=OLD.id
   THEN json_set(value,'$.checks',json('[]'),'$.problem','This run was deleted, and what its checks read was deleted with it.') ELSE value END item FROM json_each(record,'$.repeats') ORDER BY key)),
  '$.result.repeats',(SELECT json_group_array(json(item)) FROM (SELECT CASE WHEN json_extract(value,'$.runId')=OLD.id AND json_extract(value,'$.problem') IS NOT NULL
   THEN json_set(value,'$.problem','This run was deleted, and what its checks read was deleted with it.') ELSE value END item FROM json_each(record,'$.result.repeats') ORDER BY key)))
  WHERE instr(record,OLD.id)>0 AND EXISTS(SELECT 1 FROM json_each(record,'$.repeats') WHERE json_extract(value,'$.runId')=OLD.id); END;
