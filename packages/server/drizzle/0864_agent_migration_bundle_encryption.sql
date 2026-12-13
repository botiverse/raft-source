-- Agent migration bundle encryption, server half (#wg-agent-migration:#35
-- design v3 §4.4 group 2). transport_bundle_encryption holds the decision a
-- migration's start makes once: {scheme: "agent-migration-aead/v1"} when both
-- Computers advertise migration:bundle-encryption-v1, the target is a Computer
-- and agent_migration_bundle_encryption is on; {scheme: "none", reason}
-- otherwise. An encrypted row later gains the target's X25519 PUBLIC key for
-- its transport generation (/resumable/target-key). Never a private or data
-- key. Every existing row stays null: a plaintext move, as before.
--
-- The flag row: server-scoped, enabled with its kill switch off and default
-- off, no rules. A default-on exception keeps it off on staging too
-- (FEATURE_FLAG_DEFAULT_ON_EXCEPTIONS) until its security review.
--
-- Locks: ADD COLUMN without a default is catalog-only; it takes ACCESS
-- EXCLUSIVE on agent_migrations until commit. 2s lock wait, then the deploy
-- retries. The flag insert takes only a row lock on feature_flags.
-- Rolling deploy: an older replica never reads or writes the column, never
-- leases `bundleEncryption` and refuses an encrypted control (its required
-- list is migration/v3 alone), so a move it touches stays plaintext or fails
-- before the flip; the flag stays off until every replica runs this.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "agent_migrations" ADD COLUMN "transport_bundle_encryption" jsonb;--> statement-breakpoint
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
	'agent_migration_bundle_encryption',
	'Agent migration bundle encryption: a Computer-to-Computer move whose two Computers advertise migration:bundle-encryption-v1 is encrypted end to end. Read at migration start; off changes only moves that start afterwards. Turn on only once every replica runs the release with this migration: an older replica leases and accepts plaintext for an encrypted move',
	true,
	false,
	'server',
	false,
	NULL,
	'agent_migration_bundle_encryption'
) ON CONFLICT ("key") DO NOTHING;
