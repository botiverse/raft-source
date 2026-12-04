-- Notifications noise cut, step 2c (#proj-notification:#5, raft-design #1440):
-- whether a message is quiet for people. True for a `people-quiet` system
-- line (SYSTEM_MESSAGE_PEOPLE_DISPLAY in systemMessageBornReadRegistry: the
-- task lifecycle lines) where task_lines_quiet_for_people_v0 (0812, the write
-- gate) is on; written
-- once at insert (systemMessageQuietForPeople), never updated. Agents keep
-- reading counts_unread only. A person's reads count a message only when
-- counts_unread AND NOT quiet_for_people AND NOT agent_only, or it
-- personally mentions them (peopleActivityMessageSql). A display rule, not a
-- permission.
--
-- A constant default, so the ADD COLUMN is a catalog change in PostgreSQL
-- 11+: no table rewrite, no scan. No backfill, by decision (Tenny): older
-- task lines read false and keep the position and preview they have today.
--
-- The CHECK is added NOT VALID: it holds for every insert and update from
-- here on, and does not scan messages under the ALTER's lock (every existing
-- row is false, so it holds for them too). messages is a hot table, so each
-- ALTER waits at most 2 s for its lock; a timeout fails the migration, which
-- is safe to re-run.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "quiet_for_people" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_quiet_for_people_not_agent_only" CHECK (NOT ("messages"."quiet_for_people" AND "messages"."agent_only")) NOT VALID;
