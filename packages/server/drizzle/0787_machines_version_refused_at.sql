-- When the server last refused a machine on `ready` for being below the
-- built-in Computer version floor or reporting no version
-- (agentOrchestrator refuseUnsupportedComputerAtReady). Such a machine is
-- never online, so the web's Notification Center reads this to keep telling
-- its owner to re-run the install command while it is still being run.
--
-- Lock budget: a nullable column with no default is catalog-only; 2s so a
-- busy lock fails the deploy step fast instead of queueing writes.
--
-- Rolling deploy and rollback: the previous release never reads or writes it.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "daemons" ADD COLUMN "version_refused_at" timestamp with time zone;
