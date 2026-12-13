SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "slack_excluded_message_origins" (
	"app_registration_id" uuid NOT NULL,
	"binding_id" uuid NOT NULL,
	"binding_epoch" integer NOT NULL,
	"connection_epoch" integer NOT NULL,
	"provider_conversation_id" text NOT NULL,
	"provider_message_id" text NOT NULL,
	"reason" text NOT NULL,
	"config_generation" integer NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	CONSTRAINT "pk_slack_excluded_message_origin" PRIMARY KEY("binding_id","binding_epoch","connection_epoch","provider_conversation_id","provider_message_id"),
	CONSTRAINT "slack_excluded_origin_shape" CHECK ("slack_excluded_message_origins"."reason" IN ('legacy_bot_filter', 'third_party_bot_disabled', 'system_membership_notice')
    AND "slack_excluded_message_origins"."binding_epoch" > 0 AND "slack_excluded_message_origins"."connection_epoch" > 0 AND "slack_excluded_message_origins"."config_generation" >= 0
    AND length("slack_excluded_message_origins"."provider_conversation_id") BETWEEN 1 AND 160 AND "slack_excluded_message_origins"."provider_message_id" ~ '^[0-9]{1,20}[.][0-9]{1,20}$')
);
--> statement-breakpoint
ALTER TABLE "external_inbound_events" ADD COLUMN "excluded_reaction_origin" text;--> statement-breakpoint
ALTER TABLE "slack_excluded_message_origins" ADD CONSTRAINT "slack_excluded_message_origins_app_registration_id_external_app_registrations_id_fk" FOREIGN KEY ("app_registration_id") REFERENCES "public"."external_app_registrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_excluded_message_origins" ADD CONSTRAINT "slack_excluded_message_origins_binding_id_external_channel_bindings_id_fk" FOREIGN KEY ("binding_id") REFERENCES "public"."external_channel_bindings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_slack_excluded_origin_retention" ON "slack_excluded_message_origins" USING btree ("app_registration_id","received_at");--> statement-breakpoint
-- The nullable column was just added; all pre-existing rows satisfy this check.
-- Enforce it on writes without scanning the entire live inbox under an exclusive lock.
ALTER TABLE "external_inbound_events" ADD CONSTRAINT "external_inbound_excluded_reaction_shape" CHECK ("external_inbound_events"."excluded_reaction_origin" IS NULL OR (
    "external_inbound_events"."excluded_reaction_origin" IN ('legacy_bot_filter', 'third_party_bot_disabled', 'system_membership_notice')
    AND "external_inbound_events"."provider" = 'slack' AND "external_inbound_events"."payload_schema_version" = 3 AND "external_inbound_events"."status" = 'dead'
    AND "external_inbound_events"."outcome_reason" IS NOT DISTINCT FROM 'confirmed_thread_root_missing')) NOT VALID;
