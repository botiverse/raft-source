-- schema-snapshot: unchanged (VALIDATE CONSTRAINT only)
-- Validates attachments_presentation, added NOT VALID by the previous
-- migration (#proj-mobile:#667). VALIDATE takes SHARE UPDATE EXCLUSIVE on
-- attachments, so sends and reads go on while it scans; every row written
-- before the column existed is NULL, which the CHECK allows.
-- Reverse: nothing to undo (dropping the column drops the constraint).
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "attachments" VALIDATE CONSTRAINT "attachments_presentation";
