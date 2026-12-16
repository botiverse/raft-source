-- How a message shows one of its attachments (#proj-mobile:#667): null = an
-- ordinary attachment, 'sticker' = drawn as a sticker. Per message-attachment
-- link, not per stored object. One nullable column, no default and no key
-- (metadata only: no rewrite, no scan). Only the new send path writes it;
-- older server code never names it, so rolling the code back leaves it unused.
-- The CHECK is added NOT VALID (every existing row is NULL; new and updated
-- rows are checked at once) and validated by the next migration, so this
-- one's ACCESS EXCLUSIVE lock on attachments is held for an instant, not a scan.
-- Reverse: ALTER TABLE "attachments" DROP COLUMN "presentation";
-- Locks: ACCESS EXCLUSIVE on attachments (hot: every send and file read) for
-- an instant; give up after 2 s rather than queue sends behind a long
-- transaction.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "presentation" text;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_presentation" CHECK ("attachments"."presentation" IS NULL OR "attachments"."presentation" IN ('sticker')) NOT VALID;
