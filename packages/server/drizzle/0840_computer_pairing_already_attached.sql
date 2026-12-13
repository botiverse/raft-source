-- #171 (docs/contracts/computer-pairing.md): the Add Computer window's
-- command ran on a machine already attached to the pairing's server, and that
-- Computer reported it with its own Computer key. The window then shows
-- "already connected" instead of waiting forever.
--   already_attached_machine_id  the reporting key's machine (from the key's
--                                computers row, never from the request); no
--                                foreign key: the window only reads its name.
--   already_attached_at          when; ends the pairing.
--
-- Locks: ADD COLUMN without a default or constraint is a catalog-only change
-- taking ACCESS EXCLUSIVE on computer_pairings (small, short-lived rows)
-- until the migration's transaction commits; no other table. 2 s lock wait, then the deploy retries.
-- Rolling deploy: an older replica never reads or writes the columns.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "computer_pairings" ADD COLUMN "already_attached_machine_id" uuid;--> statement-breakpoint
ALTER TABLE "computer_pairings" ADD COLUMN "already_attached_at" timestamp with time zone;
