-- migration: transaction_timeout=5s
-- The read model's position (#raft-architecture:#70; contract
-- #raft-architecture:#67 §1, Ray #70 msg 7411d4d7). Any server instance adds
-- a row about once a second (services/readModelHeartbeat.ts), skipped while
-- the newest row is under 900 ms old, and prunes rows older than an hour. Each
-- row is the sync cursor a GET /api/sync/changes without `since` mints, built
-- in the database by the writer's own INSERT ... SELECT: the change_log and
-- messages sequences, that statement's snapshot xmin (horizon; xid8 as
-- bigint so the CDC source takes it) and the whole snapshot
-- (pg_current_snapshot()::text, 'xmin:xmax:xip,...'; the same one), so two
-- instances cannot write positions out of order. The cursor uses the horizon;
-- the inbox_row.v2 gate counts a change as in the read model when its xid is
-- visible in the snapshot (Tenny #70 msg 68af37cf: a long transaction then
-- delays only its own rows). RisingWave ingests the table on the same CDC source as the
-- Activity tables (Ray's side: publication, CREATE TABLE ... FROM source,
-- rw_read_model_heartbeat_latest); a read that sees a row has ingested every
-- commit before it. The latest row is the max id, never an app clock.
--
-- A new, empty table: no lock on any existing table. Older servers neither
-- read nor write it.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "read_model_heartbeats" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"log_seq" bigint NOT NULL,
	"message_seq" bigint NOT NULL,
	"horizon" bigint NOT NULL,
	"snapshot" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
