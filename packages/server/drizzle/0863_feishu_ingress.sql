-- Feishu bridge F3 (design "飞书 bridge MVP" v5, 2.2 A7, 2.4, 4.1, 4.3):
-- the callback inbox (feishu_ingress_partitions, feishu_ingress_events,
-- feishu_ingress_dedupe) and the thread-root wait records
-- (feishu_thread_root_waits, peng #botiverse-raft-IM-bridge:#71). New, empty
-- tables only; no existing row is read or written.
--
-- Queue number provisional (#raft-architecture:#44); renumbered with
-- scripts/renumber-migration.sh before merge.
--
-- Locks on existing tables: each new foreign key takes SHARE ROW EXCLUSIVE
-- on the table it references (external_app_registrations: a handful of rows;
-- external_inbound_events: the Slack inbound queue, written by the inbound
-- worker), held to the end of this migration's transaction, which creates
-- only empty tables and their indexes. The short lock_timeout makes a busy
-- queue fail the migration fast (to retry) rather than queue writers behind it.
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
CREATE TABLE "feishu_ingress_dedupe" (
	"registration_id" uuid NOT NULL,
	"event_id" text NOT NULL,
	"provider_message_id" text,
	"received_at" timestamp with time zone NOT NULL,
	"compacted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "feishu_ingress_dedupe_pkey" PRIMARY KEY("registration_id","event_id"),
	CONSTRAINT "feishu_ingress_dedupe_shape" CHECK (length(btrim("feishu_ingress_dedupe"."event_id")) BETWEEN 1 AND 512
    AND ("feishu_ingress_dedupe"."provider_message_id" IS NULL OR length(btrim("feishu_ingress_dedupe"."provider_message_id")) BETWEEN 1 AND 512))
);
--> statement-breakpoint
CREATE TABLE "feishu_ingress_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"registration_id" uuid NOT NULL,
	"event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"provider_message_id" text,
	"provider_root_id" text,
	"chat_id" text NOT NULL,
	"partition_id" uuid NOT NULL,
	"position" bigint NOT NULL,
	"binding_id" uuid NOT NULL,
	"raft_channel_id" uuid NOT NULL,
	"connection_epoch" integer NOT NULL,
	"binding_epoch" integer NOT NULL,
	"raw_digest" text NOT NULL,
	"encrypted_payload" text,
	"envelope_key_id" text,
	"state" text DEFAULT 'queued' NOT NULL,
	"outcome_reason" text,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"lease_generation" bigint DEFAULT 0 NOT NULL,
	"materialized_inbound_event_id" uuid,
	"quarantined_at" timestamp with time zone,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_feishu_ingress_handoff" UNIQUE("id","materialized_inbound_event_id"),
	CONSTRAINT "feishu_ingress_event_coordinates" CHECK (
    length(btrim("feishu_ingress_events"."event_id")) BETWEEN 1 AND 512
    AND "feishu_ingress_events"."event_type" IN ('im.message.receive_v1', 'im.chat.member.bot.added_v1', 'im.chat.member.bot.deleted_v1', 'im.chat.disbanded_v1')
    AND (("feishu_ingress_events"."event_type" = 'im.message.receive_v1' AND "feishu_ingress_events"."provider_message_id" IS NOT NULL
        AND length(btrim("feishu_ingress_events"."provider_message_id")) BETWEEN 1 AND 512)
      OR ("feishu_ingress_events"."event_type" <> 'im.message.receive_v1' AND "feishu_ingress_events"."provider_message_id" IS NULL AND "feishu_ingress_events"."provider_root_id" IS NULL))
    AND ("feishu_ingress_events"."provider_root_id" IS NULL OR length(btrim("feishu_ingress_events"."provider_root_id")) BETWEEN 1 AND 512)
    AND length(btrim("feishu_ingress_events"."chat_id")) BETWEEN 1 AND 160
    AND "feishu_ingress_events"."position" BETWEEN 1 AND 9007199254740991
    AND "feishu_ingress_events"."connection_epoch" > 0 AND "feishu_ingress_events"."binding_epoch" > 0
    AND "feishu_ingress_events"."raw_digest" ~ '^[0-9a-f]{64}$'
    AND "feishu_ingress_events"."attempt_count" >= 0
    AND "feishu_ingress_events"."lease_generation" BETWEEN 0 AND 9007199254740991
    AND ("feishu_ingress_events"."outcome_reason" IS NULL OR "feishu_ingress_events"."outcome_reason" ~ '^[a-z][a-z0-9_]{0,159}$')),
	CONSTRAINT "feishu_ingress_event_custody" CHECK (
    "feishu_ingress_events"."state" IN ('queued', 'processing', 'handed_off', 'completed', 'discarded', 'quarantined')
    AND (("feishu_ingress_events"."state" IN ('queued', 'processing', 'quarantined') AND "feishu_ingress_events"."encrypted_payload" IS NOT NULL
        AND octet_length("feishu_ingress_events"."encrypted_payload") BETWEEN 1 AND 1500000
        AND "feishu_ingress_events"."envelope_key_id" IS NOT NULL AND length(btrim("feishu_ingress_events"."envelope_key_id")) BETWEEN 1 AND 320)
      OR ("feishu_ingress_events"."state" IN ('handed_off', 'completed', 'discarded') AND "feishu_ingress_events"."encrypted_payload" IS NULL
        AND "feishu_ingress_events"."envelope_key_id" IS NULL))
    AND ("feishu_ingress_events"."state" NOT IN ('discarded', 'quarantined') OR "feishu_ingress_events"."outcome_reason" IS NOT NULL)
    AND (("feishu_ingress_events"."state" = 'quarantined') = ("feishu_ingress_events"."quarantined_at" IS NOT NULL))),
	CONSTRAINT "feishu_ingress_event_lease" CHECK (
    ("feishu_ingress_events"."state" = 'processing' AND "feishu_ingress_events"."lease_owner" IS NOT NULL AND length(btrim("feishu_ingress_events"."lease_owner")) BETWEEN 1 AND 160
      AND "feishu_ingress_events"."lease_expires_at" IS NOT NULL AND "feishu_ingress_events"."lease_generation" > 0)
    OR ("feishu_ingress_events"."state" <> 'processing' AND "feishu_ingress_events"."lease_owner" IS NULL AND "feishu_ingress_events"."lease_expires_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "feishu_ingress_partitions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"registration_id" uuid NOT NULL,
	"chat_id" text NOT NULL,
	"last_position" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_feishu_ingress_partition_registration" UNIQUE("id","registration_id"),
	CONSTRAINT "feishu_ingress_partition_shape" CHECK (length(btrim("feishu_ingress_partitions"."chat_id")) BETWEEN 1 AND 160
    AND "feishu_ingress_partitions"."last_position" BETWEEN 0 AND 9007199254740991)
);
--> statement-breakpoint
CREATE TABLE "feishu_thread_root_waits" (
	"id" uuid PRIMARY KEY NOT NULL,
	"registration_id" uuid NOT NULL,
	"ingress_event_id" uuid NOT NULL,
	"inbound_event_id" uuid NOT NULL,
	"install_id" uuid NOT NULL,
	"binding_id" uuid NOT NULL,
	"binding_epoch" integer NOT NULL,
	"connection_epoch" integer NOT NULL,
	"provider_root_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"state" text DEFAULT 'waiting' NOT NULL,
	"resolved_at" timestamp with time zone,
	"root_link_id" uuid,
	"root_accepted_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "feishu_thread_root_wait_shape" CHECK (
    length(btrim("feishu_thread_root_waits"."provider_root_id")) BETWEEN 1 AND 512
    AND "feishu_thread_root_waits"."binding_epoch" > 0 AND "feishu_thread_root_waits"."connection_epoch" > 0
    AND "feishu_thread_root_waits"."deadline_at" = "feishu_thread_root_waits"."created_at" + interval '10 minutes'
    AND "feishu_thread_root_waits"."state" IN ('waiting', 'root_linked', 'timed_out', 'binding_changed', 'cancelled')
    AND (("feishu_thread_root_waits"."state" = 'waiting') = ("feishu_thread_root_waits"."resolved_at" IS NULL))
    AND (("feishu_thread_root_waits"."state" = 'root_linked') = ("feishu_thread_root_waits"."root_link_id" IS NOT NULL))
    AND (("feishu_thread_root_waits"."state" = 'root_linked') = ("feishu_thread_root_waits"."root_accepted_at" IS NOT NULL))
    AND ("feishu_thread_root_waits"."state" <> 'root_linked' OR "feishu_thread_root_waits"."root_accepted_at" <= "feishu_thread_root_waits"."deadline_at")
    AND ("feishu_thread_root_waits"."state" <> 'timed_out' OR "feishu_thread_root_waits"."resolved_at" >= "feishu_thread_root_waits"."deadline_at")
    AND ("feishu_thread_root_waits"."delivered_at" IS NULL OR ("feishu_thread_root_waits"."state" IN ('root_linked', 'timed_out') AND "feishu_thread_root_waits"."delivered_at" >= "feishu_thread_root_waits"."resolved_at")))
);
--> statement-breakpoint
ALTER TABLE "feishu_ingress_dedupe" ADD CONSTRAINT "feishu_ingress_dedupe_registration_id_external_app_registrations_id_fk" FOREIGN KEY ("registration_id") REFERENCES "public"."external_app_registrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feishu_ingress_events" ADD CONSTRAINT "feishu_ingress_events_registration_id_external_app_registrations_id_fk" FOREIGN KEY ("registration_id") REFERENCES "public"."external_app_registrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feishu_ingress_events" ADD CONSTRAINT "feishu_ingress_events_materialized_inbound_event_id_external_inbound_events_id_fk" FOREIGN KEY ("materialized_inbound_event_id") REFERENCES "public"."external_inbound_events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feishu_ingress_events" ADD CONSTRAINT "feishu_ingress_event_partition_fk" FOREIGN KEY ("partition_id","registration_id") REFERENCES "public"."feishu_ingress_partitions"("id","registration_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feishu_ingress_partitions" ADD CONSTRAINT "feishu_ingress_partitions_registration_id_external_app_registrations_id_fk" FOREIGN KEY ("registration_id") REFERENCES "public"."external_app_registrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feishu_thread_root_waits" ADD CONSTRAINT "feishu_thread_root_waits_registration_id_external_app_registrations_id_fk" FOREIGN KEY ("registration_id") REFERENCES "public"."external_app_registrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feishu_thread_root_waits" ADD CONSTRAINT "feishu_thread_root_waits_inbound_event_id_external_inbound_events_id_fk" FOREIGN KEY ("inbound_event_id") REFERENCES "public"."external_inbound_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feishu_thread_root_waits" ADD CONSTRAINT "feishu_thread_root_wait_handoff_fk" FOREIGN KEY ("ingress_event_id","inbound_event_id") REFERENCES "public"."feishu_ingress_events"("id","materialized_inbound_event_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_feishu_ingress_dedupe_message" ON "feishu_ingress_dedupe" USING btree ("registration_id","provider_message_id") WHERE "feishu_ingress_dedupe"."provider_message_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_feishu_ingress_dedupe_retention" ON "feishu_ingress_dedupe" USING btree ("compacted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_feishu_ingress_event" ON "feishu_ingress_events" USING btree ("registration_id","event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_feishu_ingress_message" ON "feishu_ingress_events" USING btree ("registration_id","provider_message_id") WHERE "feishu_ingress_events"."provider_message_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_feishu_ingress_position" ON "feishu_ingress_events" USING btree ("partition_id","position");--> statement-breakpoint
CREATE INDEX "idx_feishu_ingress_active_head" ON "feishu_ingress_events" USING btree ("partition_id","position") WHERE "feishu_ingress_events"."state" IN ('queued', 'processing');--> statement-breakpoint
CREATE INDEX "idx_feishu_ingress_terminal_retention" ON "feishu_ingress_events" USING btree ("updated_at","id") WHERE "feishu_ingress_events"."state" IN ('handed_off', 'completed', 'discarded');--> statement-breakpoint
CREATE INDEX "idx_feishu_ingress_quarantine_retention" ON "feishu_ingress_events" USING btree ("quarantined_at","id") WHERE "feishu_ingress_events"."state" = 'quarantined';--> statement-breakpoint
CREATE INDEX "idx_feishu_ingress_materialized" ON "feishu_ingress_events" USING btree ("materialized_inbound_event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_feishu_ingress_partition_chat" ON "feishu_ingress_partitions" USING btree ("registration_id","chat_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_feishu_thread_root_wait_ingress" ON "feishu_thread_root_waits" USING btree ("ingress_event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_feishu_thread_root_wait_inbound" ON "feishu_thread_root_waits" USING btree ("inbound_event_id");--> statement-breakpoint
CREATE INDEX "idx_feishu_thread_root_wait_root" ON "feishu_thread_root_waits" USING btree ("registration_id","binding_id","provider_root_id") WHERE "feishu_thread_root_waits"."state" = 'waiting';--> statement-breakpoint
CREATE INDEX "idx_feishu_thread_root_wait_deadline" ON "feishu_thread_root_waits" USING btree ("deadline_at") WHERE "feishu_thread_root_waits"."state" = 'waiting';--> statement-breakpoint
CREATE INDEX "idx_feishu_thread_root_wait_undelivered" ON "feishu_thread_root_waits" USING btree ("resolved_at") WHERE "feishu_thread_root_waits"."state" IN ('root_linked', 'timed_out') AND "feishu_thread_root_waits"."delivered_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_feishu_thread_root_wait_retention" ON "feishu_thread_root_waits" USING btree ("resolved_at") WHERE "feishu_thread_root_waits"."state" <> 'waiting';