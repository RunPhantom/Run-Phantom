CREATE TABLE `dataset_execution_receipts` (
	`scope_key` text NOT NULL,
	`operation_key` text NOT NULL,
	`execution_id` text NOT NULL,
	`request_digest` text NOT NULL,
	`cost_account` text NOT NULL,
	`endpoint_name` text NOT NULL,
	`endpoint_policy_digest` text NOT NULL,
	`job_token` text NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`scope_key`, `operation_key`),
	CONSTRAINT "dataset_execution_local" CHECK("dataset_execution_receipts"."scope_key"='local:local'),
	CONSTRAINT "dataset_execution_operation" CHECK(length(cast("dataset_execution_receipts"."operation_key" AS BLOB)) BETWEEN 1 AND 128),
	CONSTRAINT "dataset_execution_ids" CHECK(length("dataset_execution_receipts"."execution_id")=36 AND length("dataset_execution_receipts"."job_token")=36),
	CONSTRAINT "dataset_execution_digests" CHECK(length("dataset_execution_receipts"."request_digest")=64 AND length("dataset_execution_receipts"."endpoint_policy_digest")=64),
	CONSTRAINT "dataset_execution_target" CHECK(length(cast("dataset_execution_receipts"."cost_account" AS BLOB)) BETWEEN 1 AND 128 AND length(cast("dataset_execution_receipts"."endpoint_name" AS BLOB)) BETWEEN 1 AND 128),
	CONSTRAINT "dataset_execution_status" CHECK("dataset_execution_receipts"."status" IN ('queued','running','completed','cancelled','interrupted','deleted')),
	CONSTRAINT "dataset_execution_created" CHECK(typeof("dataset_execution_receipts"."created_at")='integer' AND "dataset_execution_receipts"."created_at" BETWEEN 0 AND 9007199254740991)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `dataset_execution_identity` ON `dataset_execution_receipts` (`execution_id`);
--> statement-breakpoint
CREATE INDEX `dataset_execution_window` ON `dataset_execution_receipts` ("created_at" desc,`execution_id`);
--> statement-breakpoint
CREATE INDEX `dataset_execution_account` ON `dataset_execution_receipts` (`cost_account`);
--> statement-breakpoint
CREATE TABLE `dataset_execution_attempts` (
	`execution_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`case_index` integer NOT NULL,
	`position` integer NOT NULL,
	`status` text NOT NULL,
	`reserve_microusd` integer NOT NULL,
	`hold_microusd` integer NOT NULL,
	`charged_or_uncertain_microusd` integer NOT NULL,
	`deadline_at` integer NOT NULL,
	PRIMARY KEY(`execution_id`, `attempt_id`),
	FOREIGN KEY (`execution_id`) REFERENCES `dataset_execution_receipts`(`execution_id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "dataset_execution_attempt_id" CHECK(length("dataset_execution_attempts"."attempt_id")=36),
	CONSTRAINT "dataset_execution_attempt_case" CHECK(typeof("dataset_execution_attempts"."case_index")='integer' AND "dataset_execution_attempts"."case_index" BETWEEN 0 AND 49),
	CONSTRAINT "dataset_execution_attempt_index" CHECK(typeof("dataset_execution_attempts"."position")='integer' AND "dataset_execution_attempts"."position" BETWEEN 0 AND 2),
	CONSTRAINT "dataset_execution_attempt_status" CHECK("dataset_execution_attempts"."status" IN ('not_started','running','transport_success','failed','timed_out','cancelled','interrupted','unavailable')),
	CONSTRAINT "dataset_execution_attempt_reserve" CHECK(typeof("dataset_execution_attempts"."reserve_microusd")='integer' AND "dataset_execution_attempts"."reserve_microusd" BETWEEN 0 AND 30000000),
	CONSTRAINT "dataset_execution_attempt_hold" CHECK(typeof("dataset_execution_attempts"."hold_microusd")='integer' AND "dataset_execution_attempts"."hold_microusd" BETWEEN 0 AND 30000000),
	CONSTRAINT "dataset_execution_attempt_charge" CHECK(typeof("dataset_execution_attempts"."charged_or_uncertain_microusd")='integer' AND "dataset_execution_attempts"."charged_or_uncertain_microusd" BETWEEN 0 AND 30000000),
	CONSTRAINT "dataset_execution_attempt_budget" CHECK("dataset_execution_attempts"."hold_microusd"+"dataset_execution_attempts"."charged_or_uncertain_microusd"<="dataset_execution_attempts"."reserve_microusd"),
	CONSTRAINT "dataset_execution_attempt_deadline" CHECK(typeof("dataset_execution_attempts"."deadline_at")='integer' AND "dataset_execution_attempts"."deadline_at" BETWEEN 0 AND 9007199254740991)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `dataset_execution_attempt_identity` ON `dataset_execution_attempts` (`attempt_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `dataset_execution_attempt_position` ON `dataset_execution_attempts` (`execution_id`,`case_index`,`position`);
--> statement-breakpoint
CREATE INDEX `dataset_execution_running` ON `dataset_execution_attempts` (`status`);
--> statement-breakpoint
CREATE TABLE `dataset_execution_content` (
	`execution_id` text PRIMARY KEY NOT NULL,
	`dataset_id` text NOT NULL,
	`dataset_version` integer NOT NULL,
	`dataset_hash` text NOT NULL,
	`data` text NOT NULL,
	`digest` text NOT NULL,
	`completed_at` integer,
	FOREIGN KEY (`execution_id`) REFERENCES `dataset_execution_receipts`(`execution_id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "dataset_execution_dataset_id" CHECK(length(cast("dataset_execution_content"."dataset_id" AS BLOB)) BETWEEN 1 AND 128),
	CONSTRAINT "dataset_execution_version" CHECK(typeof("dataset_execution_content"."dataset_version")='integer' AND "dataset_execution_content"."dataset_version" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "dataset_execution_hashes" CHECK(length("dataset_execution_content"."dataset_hash")=64 AND length("dataset_execution_content"."digest")=64),
	CONSTRAINT "dataset_execution_size" CHECK(json_valid("dataset_execution_content"."data") AND length(cast("dataset_execution_content"."data" AS BLOB))<=4194304),
	CONSTRAINT "dataset_execution_completed" CHECK("dataset_execution_content"."completed_at" IS NULL OR (typeof("dataset_execution_content"."completed_at")='integer' AND "dataset_execution_content"."completed_at" BETWEEN 0 AND 9007199254740991))
);
--> statement-breakpoint
CREATE INDEX `dataset_execution_history` ON `dataset_execution_content` (`dataset_id`,`dataset_version`,`dataset_hash`);
--> statement-breakpoint
CREATE TRIGGER dataset_execution_receipt_no_delete BEFORE DELETE ON dataset_execution_receipts BEGIN SELECT RAISE(ABORT,'Execution receipt retained'); END;
--> statement-breakpoint
CREATE TRIGGER dataset_execution_attempt_no_delete BEFORE DELETE ON dataset_execution_attempts
 WHEN OLD.reserve_microusd<>0 OR NOT EXISTS (SELECT 1 FROM dataset_execution_receipts WHERE execution_id=OLD.execution_id AND status='deleted')
 BEGIN SELECT RAISE(ABORT,'Execution charge retained'); END;
--> statement-breakpoint
CREATE TRIGGER dataset_execution_receipt_identity BEFORE UPDATE ON dataset_execution_receipts
 WHEN NEW.scope_key<>OLD.scope_key OR NEW.operation_key<>OLD.operation_key OR NEW.execution_id<>OLD.execution_id OR NEW.request_digest<>OLD.request_digest
 OR NEW.cost_account<>OLD.cost_account OR NEW.endpoint_name<>OLD.endpoint_name OR NEW.endpoint_policy_digest<>OLD.endpoint_policy_digest OR NEW.created_at<>OLD.created_at
 OR (OLD.status NOT IN ('queued','running') AND NEW.status<>OLD.status AND NEW.status<>'deleted')
 OR (OLD.status='deleted' AND NEW.status<>'deleted')
 BEGIN SELECT RAISE(ABORT,'Immutable execution receipt'); END;
--> statement-breakpoint
CREATE TRIGGER dataset_execution_attempt_identity BEFORE UPDATE ON dataset_execution_attempts
 WHEN NEW.execution_id<>OLD.execution_id OR NEW.attempt_id<>OLD.attempt_id OR NEW.case_index<>OLD.case_index OR NEW.position<>OLD.position
 OR NEW.reserve_microusd<>OLD.reserve_microusd OR NEW.deadline_at<>OLD.deadline_at
 OR NEW.charged_or_uncertain_microusd<OLD.charged_or_uncertain_microusd OR NEW.hold_microusd>OLD.hold_microusd
 OR (OLD.status NOT IN ('not_started','running') AND (NEW.status<>OLD.status OR NEW.hold_microusd<>OLD.hold_microusd OR NEW.charged_or_uncertain_microusd<>OLD.charged_or_uncertain_microusd))
 OR (OLD.status='running' AND NEW.status='not_started')
 BEGIN SELECT RAISE(ABORT,'Immutable execution attempt accounting'); END;
--> statement-breakpoint
CREATE TRIGGER dataset_execution_content_identity BEFORE UPDATE ON dataset_execution_content
 WHEN NEW.execution_id<>OLD.execution_id OR NEW.dataset_id<>OLD.dataset_id OR NEW.dataset_version<>OLD.dataset_version OR NEW.dataset_hash<>OLD.dataset_hash
 BEGIN SELECT RAISE(ABORT,'Immutable execution source'); END;
