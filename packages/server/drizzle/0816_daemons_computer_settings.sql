-- Worker v1 step 2 (1b): settings people give a Computer on its page, one key
-- each, read by key (shared computerSettings.ts; a bad key reads as unset).
-- First key: `workerRuntimes`, the runtimes its agents' Workers may use
-- besides their own. A constant default is catalog-only on PG 11+ (no table
-- rewrite); every existing row reads `{}`: no runtime turned on, as before.
-- Merges after the RW081 window and 1.40.0 in production (Tenny); renumbered
-- then with scripts/renumber-migration.sh.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "daemons" ADD COLUMN "computer_settings" jsonb DEFAULT '{}'::jsonb NOT NULL;
