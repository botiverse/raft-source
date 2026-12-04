-- Chat object windows (#proj-workspace:#377): in Raft Desktop (a shell with
-- facts.objectWindows), channels, DMs and threads can open in standalone
-- object windows behind this separate dogfooding flag (independent of
-- artifact_mini_window_v0). Web (desktop renderer) only: the server stores and
-- evaluates the flag and reads it nowhere. Server-scoped, default off, no rules
-- (on in staging by the default-on policy). Off, or in a browser: existing
-- in-window navigation and routes, as before.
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
	'chat_object_window_v0',
	'Chat object windows: in Raft Desktop channels, DMs and threads can open in standalone object windows',
	true,
	false,
	'server',
	false,
	NULL,
	'chat_object_window_v0',
	false
) ON CONFLICT ("key") DO NOTHING;
