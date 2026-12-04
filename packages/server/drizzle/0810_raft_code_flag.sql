-- Raft Code sits behind one server flag. Server-scoped, default off, no rules:
-- FFA adds allow rules through #raft-feature-flag, at first only for /raft and
-- /botiverse. A default-on exception keeps it off on staging too
-- (FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS). Off: the routes answer 404 and no
-- `code:*` message is sent or accepted.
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
	'raft_code_v0',
	'Raft Code: coding sessions people run on a connected Computer',
	true,
	false,
	'server',
	false,
	NULL,
	'raft_code_v0'
) ON CONFLICT ("key") DO NOTHING;
