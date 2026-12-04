-- #proj-stamp:#160: the trace context of the write that produced an App
-- Notification event (W3C traceparent of the span active at enqueue, or NULL),
-- so each delivery attempt's span can name the trace it came from. Nullable,
-- no backfill: catalog only. Not in RisingWave's CDC publication (Ray, 11-25).
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "notification_events" ADD COLUMN "enqueue_traceparent" text;
