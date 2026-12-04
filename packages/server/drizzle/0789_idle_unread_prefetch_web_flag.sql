-- Idle prefetch of unread conversations (web navigation/idleUnreadPrefetch.ts):
-- with it on, while the app is idle the web reads the latest page of up to 5
-- unread conversations of the current server per session and keeps it as
-- their cached page, so opening one is a re-visit (its own refresh read still
-- goes out). Web only: the server stores and evaluates the flag and reads it
-- nowhere. Server-scoped, default off, no rules. Off, the web behaves as
-- before.
INSERT INTO "feature_flags" (
	"key",
	"description",
	"enabled",
	"kill_switch",
	"randomization_unit",
	"default_enabled",
	"default_variant",
	"salt",
	"pre_auth_evaluable"
) VALUES (
	'idle_unread_prefetch_web',
	'Web: while idle, read ahead the latest page of up to 5 unread conversations so their first open is a re-visit',
	true,
	false,
	'server',
	false,
	NULL,
	'idle_unread_prefetch_web',
	false
) ON CONFLICT ("key") DO NOTHING;
