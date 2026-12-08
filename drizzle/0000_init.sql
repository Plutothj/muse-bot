CREATE TABLE `action_audit_log` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`action_type` text NOT NULL,
	`summary` text NOT NULL,
	`is_reversible` integer NOT NULL,
	`before_snapshot_json` text,
	`after_snapshot_json` text,
	`rollback_status` text DEFAULT 'none' NOT NULL,
	`created_at` text NOT NULL,
	`rolled_back_at` text
);
--> statement-breakpoint
CREATE TABLE `approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`thread_id` text NOT NULL,
	`action_type` text NOT NULL,
	`payload_json` text NOT NULL,
	`scope` text DEFAULT 'once' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` text NOT NULL,
	`resolved_at` text
);
--> statement-breakpoint
CREATE TABLE `artifacts` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`type` text NOT NULL,
	`summary` text NOT NULL,
	`html_content` text,
	`file_url` text,
	`goal_id` text,
	`version` integer DEFAULT 1 NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `chat_message_events` (
	`message_id` text NOT NULL,
	`seq` integer NOT NULL,
	`chunk_json` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_message_events_seq` ON `chat_message_events` (`message_id`,`seq`);--> statement-breakpoint
CREATE TABLE `chat_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`thread_id` text NOT NULL,
	`role` text NOT NULL,
	`parts_json` text NOT NULL,
	`seq` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'done' NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_chat_messages_thread_time` ON `chat_messages` (`thread_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `context_events` (
	`event_id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`payload_json` text NOT NULL,
	`occurred_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_context_events_kind_time` ON `context_events` (`kind`,`occurred_at`);--> statement-breakpoint
CREATE TABLE `daily_token_usage` (
	`date_key` text PRIMARY KEY NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`cached_tokens` integer DEFAULT 0 NOT NULL,
	`estimated_cost_cny` real DEFAULT 0 NOT NULL,
	`background_paused` integer DEFAULT false NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `device_tokens` (
	`token` text PRIMARY KEY NOT NULL,
	`platform` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `execution_traces` (
	`id` text PRIMARY KEY NOT NULL,
	`thread_id` text NOT NULL,
	`intent_summary` text NOT NULL,
	`tool_sequence_json` text NOT NULL,
	`step_count` integer NOT NULL,
	`had_user_correction` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `feed_editions` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`edition_label` text NOT NULL,
	`bullets_json` text NOT NULL,
	`is_read` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `goals` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`progress` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`schedule_label` text,
	`steps_json` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `ideas` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`category` text NOT NULL,
	`is_daily` integer DEFAULT false NOT NULL,
	`context_hint` text,
	`prompt_to_run` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `live_snapshots` (
	`user_id` text PRIMARY KEY NOT NULL,
	`snapshot_json` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `memory_episodes` (
	`id` text PRIMARY KEY NOT NULL,
	`summary` text NOT NULL,
	`category` text NOT NULL,
	`source_thread_id` text,
	`importance` integer DEFAULT 2 NOT NULL,
	`occurred_at` text NOT NULL,
	`expires_at` text
);
--> statement-breakpoint
CREATE TABLE `memory_facts` (
	`id` text PRIMARY KEY NOT NULL,
	`category` text NOT NULL,
	`fact_key` text NOT NULL,
	`content` text NOT NULL,
	`confidence` real DEFAULT 0.8 NOT NULL,
	`visibility` text DEFAULT 'private' NOT NULL,
	`source_ref` text,
	`status` text DEFAULT 'active' NOT NULL,
	`superseded_by` text,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_facts_active` ON `memory_facts` (`status`,`category`);--> statement-breakpoint
CREATE TABLE `memory_files` (
	`name` text PRIMARY KEY NOT NULL,
	`content` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `notification_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`reference` text NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `threads` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`is_main` integer DEFAULT false NOT NULL,
	`status` text DEFAULT 'idle' NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `user_devices` (
	`device_id` text PRIMARY KEY NOT NULL,
	`user_id` text DEFAULT 'owner' NOT NULL,
	`platform` text NOT NULL,
	`expo_push_token` text,
	`is_primary` integer DEFAULT true NOT NULL,
	`last_seen_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `user_settings` (
	`user_id` text PRIMARY KEY NOT NULL,
	`proactivity` text DEFAULT 'balanced' NOT NULL,
	`quiet_hours_json` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `user_skills` (
	`id` text PRIMARY KEY NOT NULL,
	`slug` text NOT NULL,
	`slash_command` text NOT NULL,
	`name` text NOT NULL,
	`description` text NOT NULL,
	`trigger_hints_json` text NOT NULL,
	`instructions_md` text NOT NULL,
	`required_tools_json` text NOT NULL,
	`status` text DEFAULT 'candidate' NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`usage_count` integer DEFAULT 0 NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_skills_slug_unique` ON `user_skills` (`slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `user_skills_slash_command_unique` ON `user_skills` (`slash_command`);--> statement-breakpoint
CREATE TABLE `user_workflows` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`definition_json` text NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`consecutive_failures` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `workflow_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`workflow_id` text NOT NULL,
	`status` text NOT NULL,
	`logs_json` text NOT NULL,
	`output_ref` text,
	`started_at` text NOT NULL,
	`finished_at` text
);
--> statement-breakpoint
CREATE INDEX `idx_workflow_runs_workflow` ON `workflow_runs` (`workflow_id`,`started_at`);