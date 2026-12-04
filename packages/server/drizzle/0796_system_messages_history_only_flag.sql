-- Notifications noise cut, step 1a: `history-only` system notices (membership,
-- join, archive, unarchive, announcement, rename (step 1b), joint connect/disconnect, assistant
-- delegated receipts) stay in history but stop counting as unread and stop
-- waking agents or holding their sends, except for the agent a notice is
-- about. Server-scoped, default off, no rules; a default-on exception keeps it
-- off on staging too (FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS). Off, those notices
-- behave as born-read, as before. Do not enable it on any server until the
-- RisingWave counts_unread migration lands: the inbox views still count
-- history-only notices as unread until then.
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
	'system_messages_history_only',
	'DO NOT ENABLE until the RisingWave counts_unread migration lands. History-only system messages: membership, archive, announcement, rename, joint and assistant receipt notices stay in history without counting as unread, waking agents or holding sends, except for the agent a notice is about',
	true,
	false,
	'server',
	false,
	NULL,
	'system_messages_history_only'
) ON CONFLICT ("key") DO NOTHING;
