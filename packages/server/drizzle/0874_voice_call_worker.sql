-- Voice calls through a Worker (#proj-raft-computer:#180,
-- docs/contracts/voice-worker.md): a call answered by the agent's voice
-- Worker keeps its thread in the caller's DM (worker_thread_id, the thread
-- channel), the thread as the agent names it (worker_target) and how its
-- Worker start went (worker_start: `pending` from the call's start, then the
-- Computer's outcome; NULL: the side-ask path). Nullable columns: catalog
-- only, no rewrite. Then the path's own flag, agent_voice_worker_v1.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "agent_voice_calls" ADD COLUMN IF NOT EXISTS "worker_thread_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_voice_calls" ADD COLUMN IF NOT EXISTS "worker_target" text;--> statement-breakpoint
ALTER TABLE "agent_voice_calls" ADD COLUMN IF NOT EXISTS "worker_start" text;--> statement-breakpoint
-- The Worker path's own switch: server-scoped, default off, no rules; off,
-- calls are exactly as before (Claude's side ask). Staging is turned on by
-- the author; production is a person's decision.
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
	'agent_voice_worker_v1',
	'Voice calls to an agent whose Computer has the voice Worker are answered by that Worker in a thread of the caller''s DM, for any runtime (needs agent_voice_v1); off, only Claude agents take calls, through the side ask',
	true,
	false,
	'server',
	false,
	NULL,
	'agent_voice_worker_v1'
) ON CONFLICT ("key") DO NOTHING;
