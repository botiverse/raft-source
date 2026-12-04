-- Notifications noise cut, step 2c (#proj-notification:#5): the gate for
-- writing messages.quiet_for_people=true (0811) on the task lifecycle lines.
-- A line is written quiet only where this flag is on for the server. It does
-- not read system_messages_history_only (already on for some servers), so the
-- order migration → writer → RisingWave rebuild → this flag holds (Tenny
-- a06719d2, Ray ca37f748). Server-scoped, default off, no rules; a default-on
-- exception keeps it off on staging too (FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS,
-- Tenny ad0a8670). Off, the
-- three kinds are written false, as before. Do not enable it on any server
-- until the RisingWave people views read quiet_for_people (Ray's rebuild):
-- they would still show the lines as unread and moving rows until then.
-- schema-snapshot: unchanged (a feature_flags row, no DDL)
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
INSERT INTO "feature_flags" (
	"key",
	"description",
	"enabled",
	"kill_switch",
	"randomization_unit",
	"default_enabled",
	"default_variant",
	"salt"
) VALUES (
	'task_lines_quiet_for_people_v0',
	'DO NOT ENABLE until the RisingWave people views read messages.quiet_for_people. Task lifecycle lines: status, took, created and converted summaries, are written quiet for people where this is on: not unread, not moving or previewing the task rows of people, unless they mention them; agents keep them',
	true,
	false,
	'server',
	false,
	NULL,
	'task_lines_quiet_for_people_v0'
) ON CONFLICT ("key") DO NOTHING;
