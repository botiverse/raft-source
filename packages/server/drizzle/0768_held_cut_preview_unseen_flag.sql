-- A hold shows each unseen message as a preview cut at 160 characters; until
-- now the server counted every shown row as read and acknowledged its
-- delivery, so a cut message was never handed to the agent in full
-- (#wg-ax:#41; about 70% of production holds show a cut row). With this flag
-- on, a cut row stays unread and queued (services/heldContextShown.ts), and
-- the Computer keeps it queued too (AgentConfig.heldCutPreviewUnseen).
-- Server-scoped, default off, no rules: FFA turns it on per server.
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
	'held_cut_preview_unseen_v0',
	'A message a send hold shows only as a cut preview stays unread and is delivered in full later',
	true,
	false,
	'server',
	false,
	NULL,
	'held_cut_preview_unseen_v0'
) ON CONFLICT ("key") DO NOTHING;
