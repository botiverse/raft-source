-- #140 upgrade dedupe (proj-raft-computer). "Another installation is running"
-- came from one Computer getting two upgrade requests seconds apart.
--
-- joined_request_id: the Computer answered that another request's installer
-- was already running for the same target; this request stays open and
-- follows that one (computerUpgradeRequestService joinComputerUpgradeRequest,
-- followJoinedComputerUpgradeRequests).
--
-- idx_computer_upgrade_requests_one_open: at most one open request per
-- machine row (createComputerUpgradeRequest checked, then inserted, outside
-- any transaction, so two clicks could both pass the check). Open duplicates
-- already there are closed first: per machine the newest open request stays
-- (the one every reader already takes, getOpenComputerUpgradeRequest), the
-- others become `failed` with reason `duplicate_open_request` (each would
-- otherwise expire as no_response). Production had about 4,600 rows in all.
--
-- Like 0777, the index is built here only on a small table (tests, dev;
-- production's size decides, read it first), by physical size, under the ACCESS
-- EXCLUSIVE lock the ADD COLUMN already holds, so no duplicate can be
-- inserted between the close and the build. On a larger table the migration
-- only notes it, and db:migrate:deploy then runs
--   pnpm --filter @botiverse/raft-server db:create-device-session-key-indexes
-- which closes duplicates again and builds it CONCURRENTLY (an invalid copy
-- from an interrupted build is dropped and built again; scripts/
-- device-session-key-indexes.ts), before the post-migration index guard
-- (src/db/postMigrationIndexes.ts). Until it is built, requests are created
-- as before (check, then insert).
--
-- change_log_computer_upgrade_requests: also on auto_retry_result (the note
-- in computerUpgradeRequestService touchChangeLog asked for it with the next
-- migration of this table) and joined_request_id, so both reach delta-synced
-- clients.
--
-- Rolling deploy and rollback: the previous release never reads the column;
-- its check-then-insert meets the index only when two of its inserts race,
-- and then the second fails with 23505 instead of opening a duplicate.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
ALTER TABLE "computer_upgrade_requests" ADD COLUMN "joined_request_id" uuid;--> statement-breakpoint
DROP TRIGGER IF EXISTS change_log_computer_upgrade_requests ON public.computer_upgrade_requests;--> statement-breakpoint
CREATE TRIGGER change_log_computer_upgrade_requests AFTER INSERT OR DELETE OR UPDATE OF outcome, resolved_at, observed_version, auto_retry_result, joined_request_id ON public.computer_upgrade_requests
  FOR EACH ROW EXECUTE FUNCTION public.change_log_machine_fn();--> statement-breakpoint
UPDATE "computer_upgrade_requests" AS r
  SET outcome = 'failed', reason = 'duplicate_open_request', resolved_at = now()
  FROM (
    SELECT id, row_number() OVER (PARTITION BY machine_id ORDER BY requested_at DESC, id DESC) AS n
    FROM "computer_upgrade_requests" WHERE outcome IS NULL
  ) AS d
  WHERE r.id = d.id AND d.n > 1 AND r.outcome IS NULL;--> statement-breakpoint
DO $$
BEGIN
  IF pg_relation_size('public.computer_upgrade_requests'::regclass) <= 1048576 THEN
    CREATE UNIQUE INDEX IF NOT EXISTS "idx_computer_upgrade_requests_one_open" ON "computer_upgrade_requests" USING btree ("machine_id") WHERE outcome IS NULL;
  ELSE
    RAISE NOTICE 'computer_upgrade_requests is large: run db:create-device-session-key-indexes (CONCURRENTLY) to build idx_computer_upgrade_requests_one_open';
  END IF;
END
$$;
