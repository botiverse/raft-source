CREATE TABLE "raft_primary_heartbeat" (
	"id" integer PRIMARY KEY NOT NULL,
	"beat_at" timestamp with time zone NOT NULL,
	CONSTRAINT "raft_primary_heartbeat_singleton" CHECK ("raft_primary_heartbeat"."id" = 1)
);
--> statement-breakpoint
INSERT INTO raft_primary_heartbeat (id, beat_at) VALUES (1, clock_timestamp());
