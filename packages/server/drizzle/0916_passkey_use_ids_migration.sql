-- When passkey-use recording reached this database (#triage:#842). The
-- passkey_use_ids migration added session_families.sign_in_passkey_id with no
-- backfill, so removing a passkey treats a family created before a cut-off as
-- "old" (sessionService webFamiliesThatUsedPasskey). That cut-off was a fixed
-- date (2026-12-31), right only for a database that upgraded before it; it is
-- now derived from this row (src/db/sessionFamilyPasskeyIds.ts).
--
-- Why a row of our own: drizzle.__drizzle_migrations.created_at is the
-- journal's `when` (when the migration was written), not when it ran, and
-- PostgreSQL keeps no time for ADD COLUMN. Recorded here, in its own
-- migration, because a released migration cannot change. On a database that
-- already ran passkey_use_ids this records a later time than it ran: more
-- families count as old, which only signs out more, never keeps a sign-in that
-- used the removed passkey.
--
-- The server only reads it: the runtime role keeps SELECT and loses INSERT,
-- UPDATE and DELETE (0837's default privileges grant them), so it cannot move
-- the cut-off.
-- Reverse: DROP TABLE "passkey_use_ids_migration"; (with the code that reads it)
-- Locks: a new table only.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "passkey_use_ids_migration" (
	"ran_at" timestamp with time zone PRIMARY KEY NOT NULL
);--> statement-breakpoint
INSERT INTO "passkey_use_ids_migration" ("ran_at") VALUES (now());--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE ON "passkey_use_ids_migration" FROM slock_server_rw;
