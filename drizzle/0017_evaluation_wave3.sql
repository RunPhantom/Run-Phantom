CREATE TABLE `conversation_content` (
	`conversation_id` text PRIMARY KEY NOT NULL,
	`scenario_id` text,
	`record` text NOT NULL,
	`digest` text NOT NULL,
	`completed_at` integer,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversation_receipts`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "conversation_content_size" CHECK(json_valid("conversation_content"."record") AND length(cast("conversation_content"."record" AS BLOB))<=4194304)
);
--> statement-breakpoint
CREATE INDEX `conversation_content_scenario` ON `conversation_content` (`scenario_id`);--> statement-breakpoint
CREATE TABLE `conversation_receipts` (
	`id` text PRIMARY KEY NOT NULL,
	`operation_key` text NOT NULL,
	`request_digest` text NOT NULL,
	`policy_digest` text NOT NULL,
	`kind` text NOT NULL,
	`job_token` text NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT "conversation_receipts_digests" CHECK(length("conversation_receipts"."request_digest")=64 AND length("conversation_receipts"."policy_digest")=64),
	CONSTRAINT "conversation_receipts_kind" CHECK("conversation_receipts"."kind" IN ('scripted','played')),
	CONSTRAINT "conversation_receipts_state" CHECK("conversation_receipts"."status" IN ('queued','running','completed','cancelled','interrupted','deleted'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_receipts_operation` ON `conversation_receipts` (`operation_key`);--> statement-breakpoint
CREATE INDEX `conversation_receipts_status` ON `conversation_receipts` (`status`);--> statement-breakpoint
CREATE TABLE `dataset_execution_batches` (
	`id` text PRIMARY KEY NOT NULL,
	`operation_key` text NOT NULL,
	`request_digest` text NOT NULL,
	`status` text NOT NULL,
	`execution_ids` text NOT NULL,
	`experiment_ids` text NOT NULL,
	`record` text,
	`created_at` integer NOT NULL,
	CONSTRAINT "dataset_execution_batches_digest" CHECK(length("dataset_execution_batches"."request_digest")=64),
	CONSTRAINT "dataset_execution_batches_state" CHECK("dataset_execution_batches"."status" IN ('running','completed','cancelled','interrupted')),
	CONSTRAINT "dataset_execution_batches_ids" CHECK(json_valid("dataset_execution_batches"."execution_ids") AND json_valid("dataset_execution_batches"."experiment_ids"))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `dataset_execution_batches_operation` ON `dataset_execution_batches` (`operation_key`);--> statement-breakpoint
CREATE INDEX `dataset_execution_batches_status` ON `dataset_execution_batches` (`status`);--> statement-breakpoint
CREATE TABLE `evaluation_baselines` (
	`id` text PRIMARY KEY NOT NULL,
	`dataset_id` text NOT NULL,
	`version` integer NOT NULL,
	`hash` text NOT NULL,
	`experiment_id` text NOT NULL,
	`note` text NOT NULL,
	`known_failures` integer NOT NULL,
	`approved_at` integer NOT NULL,
	`ended_at` integer,
	FOREIGN KEY (`dataset_id`) REFERENCES `evaluation_datasets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `evaluation_baselines_current` ON `evaluation_baselines` (`dataset_id`) WHERE "evaluation_baselines"."ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX `evaluation_baselines_history` ON `evaluation_baselines` (`dataset_id`,"approved_at" desc);--> statement-breakpoint
CREATE TABLE `evaluation_case_index` (
	`experiment_id` text NOT NULL,
	`case_id` text NOT NULL,
	`dataset_id` text NOT NULL,
	`version` integer NOT NULL,
	`status` text,
	`missing_reason` text,
	`definition_digest` text,
	`input_digest` text,
	`run_id` text,
	`origin` text NOT NULL,
	`batch_id` text,
	`pass` integer,
	`duration_ms` real,
	`total_tokens` integer,
	`first_failure` text,
	`evaluator_versions` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`experiment_id`, `case_id`),
	FOREIGN KEY (`experiment_id`) REFERENCES `evaluation_experiments`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "evaluation_case_status" CHECK(("evaluation_case_index"."status" IS NULL)=("evaluation_case_index"."missing_reason" IS NOT NULL) AND ("evaluation_case_index"."status" IS NULL OR "evaluation_case_index"."status" IN ('pass','fail','inconclusive'))),
	CONSTRAINT "evaluation_case_origin" CHECK("evaluation_case_index"."origin" IN ('agentRun','promptRun'))
);
--> statement-breakpoint
CREATE INDEX `evaluation_case_history` ON `evaluation_case_index` (`dataset_id`,`case_id`,"created_at" desc);--> statement-breakpoint
CREATE INDEX `evaluation_case_input` ON `evaluation_case_index` (`input_digest`);--> statement-breakpoint
CREATE INDEX `evaluation_case_batch` ON `evaluation_case_index` (`batch_id`);--> statement-breakpoint
CREATE TABLE `evaluation_judge_index` (
	`judge_key` text NOT NULL,
	`experiment_id` text NOT NULL,
	`case_id` text NOT NULL,
	`check_index` integer NOT NULL,
	`judged_at` integer NOT NULL,
	PRIMARY KEY(`judge_key`, `experiment_id`, `case_id`, `check_index`),
	FOREIGN KEY (`experiment_id`) REFERENCES `evaluation_experiments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `evaluation_judge_experiment` ON `evaluation_judge_index` (`experiment_id`);--> statement-breakpoint
CREATE TABLE `evaluation_rubric_trials` (
	`id` text PRIMARY KEY NOT NULL,
	`operation_key` text NOT NULL,
	`status` text NOT NULL,
	`record` text NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT "evaluation_rubric_trials_status" CHECK("evaluation_rubric_trials"."status" IN ('running','completed','cancelled','interrupted'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `evaluation_rubric_trials_operation` ON `evaluation_rubric_trials` (`operation_key`);--> statement-breakpoint
CREATE TABLE `evaluation_scenario_revisions` (
	`scenario_id` text NOT NULL,
	`version` integer NOT NULL,
	`hash` text NOT NULL,
	`definition` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`scenario_id`, `version`),
	FOREIGN KEY (`scenario_id`) REFERENCES `evaluation_scenarios`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `evaluation_scenarios` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`latest_version` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `failure_marks` (
	`signature_key` text PRIMARY KEY NOT NULL,
	`resolved_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `prompt_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`operation_key` text NOT NULL,
	`request_digest` text NOT NULL,
	`status` text NOT NULL,
	`record` text,
	`experiment_id` text,
	`created_at` integer NOT NULL,
	CONSTRAINT "prompt_runs_digest" CHECK(length("prompt_runs"."request_digest")=64),
	CONSTRAINT "prompt_runs_status" CHECK("prompt_runs"."status" IN ('queued','running','completed','cancelled','interrupted'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `prompt_runs_operation` ON `prompt_runs` (`operation_key`);--> statement-breakpoint
CREATE TABLE `provider_spend` (
	`id` text PRIMARY KEY NOT NULL,
	`purpose` text NOT NULL,
	`operation_id` text NOT NULL,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`status` text NOT NULL,
	`reserved_microusd` integer NOT NULL,
	`held_microusd` integer NOT NULL,
	`charged_microusd` integer NOT NULL,
	`cost_known` integer NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT "provider_spend_purpose" CHECK("provider_spend"."purpose" IN ('judge','rubricTrial','playedUser','promptRun')),
	CONSTRAINT "provider_spend_provider_name" CHECK("provider_spend"."provider" IN ('openai','anthropic')),
	CONSTRAINT "provider_spend_status" CHECK("provider_spend"."status" IN ('held','settled')),
	CONSTRAINT "provider_spend_amounts" CHECK(typeof("provider_spend"."reserved_microusd")='integer' AND "provider_spend"."reserved_microusd">=0 AND typeof("provider_spend"."held_microusd")='integer' AND typeof("provider_spend"."charged_microusd")='integer' AND "provider_spend"."charged_microusd">=0
    AND (("provider_spend"."status"='held' AND "provider_spend"."held_microusd"="provider_spend"."reserved_microusd" AND "provider_spend"."charged_microusd"=0) OR ("provider_spend"."status"='settled' AND "provider_spend"."held_microusd"=0)))
);
--> statement-breakpoint
CREATE INDEX `provider_spend_operation` ON `provider_spend` (`operation_id`);--> statement-breakpoint
CREATE INDEX `provider_spend_provider` ON `provider_spend` (`provider`,`purpose`);--> statement-breakpoint
CREATE TABLE `standing_checks` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`agent` text,
	`rules` text NOT NULL,
	`enabled` integer NOT NULL,
	`revision` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `standing_results` (
	`check_id` text NOT NULL,
	`revision` integer NOT NULL,
	`run_id` text NOT NULL,
	`run_updated_at` integer NOT NULL,
	`status` text NOT NULL,
	`record` text NOT NULL,
	`checked_at` integer NOT NULL,
	PRIMARY KEY(`check_id`, `revision`, `run_id`),
	FOREIGN KEY (`check_id`) REFERENCES `standing_checks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "standing_results_status" CHECK("standing_results"."status" IN ('pass','fail','inconclusive'))
);
--> statement-breakpoint
CREATE INDEX `standing_results_window` ON `standing_results` (`check_id`,`revision`,"checked_at" desc);--> statement-breakpoint
CREATE INDEX `standing_results_run` ON `standing_results` (`run_id`);--> statement-breakpoint
ALTER TABLE `evaluation_datasets` ADD `dataset_key` text;--> statement-breakpoint
ALTER TABLE `evaluation_datasets` ADD `gate` text;--> statement-breakpoint
CREATE UNIQUE INDEX `evaluation_datasets_key` ON `evaluation_datasets` (`dataset_key`);--> statement-breakpoint
CREATE TRIGGER dataset_execution_batches_no_delete BEFORE DELETE ON dataset_execution_batches BEGIN SELECT RAISE(ABORT,'Batch identity retained'); END;
--> statement-breakpoint
CREATE TRIGGER dataset_execution_batches_identity BEFORE UPDATE ON dataset_execution_batches
 WHEN NEW.id<>OLD.id OR NEW.operation_key<>OLD.operation_key OR NEW.request_digest<>OLD.request_digest OR NEW.created_at<>OLD.created_at
 OR (OLD.status<>'running' AND NEW.status<>OLD.status) OR (OLD.record IS NULL AND NEW.record IS NOT NULL)
 BEGIN SELECT RAISE(ABORT,'Immutable batch identity'); END;
--> statement-breakpoint
CREATE TRIGGER conversation_receipts_no_delete BEFORE DELETE ON conversation_receipts BEGIN SELECT RAISE(ABORT,'Conversation receipt retained'); END;
--> statement-breakpoint
CREATE TRIGGER conversation_receipts_identity BEFORE UPDATE ON conversation_receipts
 WHEN NEW.id<>OLD.id OR NEW.operation_key<>OLD.operation_key OR NEW.request_digest<>OLD.request_digest OR NEW.policy_digest<>OLD.policy_digest OR NEW.kind<>OLD.kind OR NEW.created_at<>OLD.created_at
 OR (OLD.status NOT IN ('queued','running') AND NEW.status<>OLD.status AND NEW.status<>'deleted')
 OR (OLD.status='deleted' AND NEW.status<>'deleted')
 BEGIN SELECT RAISE(ABORT,'Immutable conversation receipt'); END;
--> statement-breakpoint
CREATE TRIGGER prompt_runs_no_delete BEFORE DELETE ON prompt_runs BEGIN SELECT RAISE(ABORT,'Prompt run identity retained'); END;
--> statement-breakpoint
CREATE TRIGGER prompt_runs_identity BEFORE UPDATE ON prompt_runs
 WHEN NEW.id<>OLD.id OR NEW.operation_key<>OLD.operation_key OR NEW.request_digest<>OLD.request_digest OR NEW.created_at<>OLD.created_at
 OR (OLD.status NOT IN ('queued','running') AND NEW.status<>OLD.status) OR (OLD.record IS NULL AND NEW.record IS NOT NULL)
 BEGIN SELECT RAISE(ABORT,'Immutable prompt run identity'); END;
--> statement-breakpoint
CREATE TRIGGER provider_spend_no_delete BEFORE DELETE ON provider_spend BEGIN SELECT RAISE(ABORT,'Spend retained'); END;
--> statement-breakpoint
CREATE TRIGGER provider_spend_identity BEFORE UPDATE ON provider_spend
 WHEN NEW.id<>OLD.id OR NEW.purpose<>OLD.purpose OR NEW.operation_id<>OLD.operation_id OR NEW.provider<>OLD.provider OR NEW.model<>OLD.model
 OR NEW.reserved_microusd<>OLD.reserved_microusd OR NEW.created_at<>OLD.created_at OR OLD.status='settled'
 BEGIN SELECT RAISE(ABORT,'Immutable spend record'); END;
