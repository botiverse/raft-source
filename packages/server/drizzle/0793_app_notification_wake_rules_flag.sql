-- #proj-apps:#101 (RFC 081 §15.9, Tenny f7d59744): the platform wake rules for
-- App events and the new inbox row sit behind one server flag. Server-scoped,
-- default off, no rules: FFA adds allow rules through #raft-feature-flag, at
-- first only for /raft, /botiverse and /open-agent-runtime. A default-on
-- exception keeps it off on staging too (FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS).
-- Off, an event's own `delivery` decides, as before; the shadow result is
-- recorded either way.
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
	'app_notification_wake_rules_v0',
	'App notification wake rules: Raft decides whether an App event wakes the agent, from its follow and mute choices, the relation and the categories its App declares',
	true,
	false,
	'server',
	false,
	NULL,
	'app_notification_wake_rules_v0'
) ON CONFLICT ("key") DO NOTHING;
