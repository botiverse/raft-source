-- Feishu bridge, design v5 7.3 (step 0-B): let Feishu rows be written next
-- to Slack ones. Relaxes Slack-only CHECKs and adds columns, keys and two
-- triggers; no row is rewritten, and every existing (Slack) row satisfies the
-- new rules. Slack behaviour does not change.
--
-- Production sizes (Tenny, #raft-architecture:#44): 1 Slack registration,
-- 4 team installs; external_ingress_discard_receipts, external_inbound_events
-- and external_outbound_deliveries are each under 1.1 MB. Every CHECK and key
-- is therefore added validated in this file: each scan reads at most a few
-- MB under the lock.
--
-- Locks (read from pg_locks on PostgreSQL 17.12 before commit, peng): every
-- external_* table altered here, the three traffic tables included, holds
-- ACCESS EXCLUSIVE; servers (hot) holds SHARE ROW EXCLUSIVE for the
-- owner_server_id key (blocks writes to servers, not reads), taken last.
-- lock_timeout bounds only the wait to take each lock: once taken, a lock is
-- held until this file's transaction commits. No hot table is locked ACCESS
-- EXCLUSIVE.
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
ALTER TABLE "external_app_registrations" DROP CONSTRAINT "external_app_registration_provider_valid";
--> statement-breakpoint
ALTER TABLE "external_app_registrations" ADD COLUMN "distribution" text DEFAULT 'platform' NOT NULL;
--> statement-breakpoint
ALTER TABLE "external_app_registrations" ADD COLUMN "owner_server_id" uuid;
--> statement-breakpoint
CREATE INDEX "idx_external_app_registrations_owner_server" ON "external_app_registrations" USING btree ("owner_server_id");
--> statement-breakpoint
ALTER TABLE "external_app_registrations" ADD CONSTRAINT "external_app_registrations_id_provider_unique" UNIQUE("id","provider");
--> statement-breakpoint
ALTER TABLE "external_app_registrations" ADD CONSTRAINT "external_app_registration_provider_valid" CHECK ("external_app_registrations"."provider" IN ('slack', 'feishu'));
--> statement-breakpoint
ALTER TABLE "external_app_registrations" ADD CONSTRAINT "external_app_registration_distribution_valid" CHECK ("external_app_registrations"."distribution" IN ('platform', 'customer_self_built'));
--> statement-breakpoint
ALTER TABLE "external_app_registrations" ADD CONSTRAINT "external_app_registration_owner_valid" CHECK (("external_app_registrations"."distribution" = 'customer_self_built') = ("external_app_registrations"."owner_server_id" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "external_app_registrations" ADD CONSTRAINT "external_app_registration_slack_platform" CHECK ("external_app_registrations"."provider" <> 'slack' OR "external_app_registrations"."distribution" = 'platform');
--> statement-breakpoint
ALTER TABLE "external_app_registration_secrets" DROP CONSTRAINT "external_app_registration_secret_purpose_valid";
--> statement-breakpoint
ALTER TABLE "external_app_registration_secrets" ADD CONSTRAINT "external_app_registration_secret_purpose_valid" CHECK ("external_app_registration_secrets"."purpose" IN (
      'signing_secret', 'manifest_manager', 'oauth_client_secret',
      'feishu_app_secret', 'feishu_encrypt_key', 'feishu_verification_token'
    ));
--> statement-breakpoint
ALTER TABLE "external_app_server_grants" ADD CONSTRAINT "external_app_server_grants_id_registration_unique" UNIQUE("id","registration_id");
--> statement-breakpoint
ALTER TABLE "external_app_installs" DROP CONSTRAINT "external_app_install_m0_team_only";
--> statement-breakpoint
ALTER TABLE "external_app_installs" DROP CONSTRAINT "external_app_install_authority_type_valid";
--> statement-breakpoint
ALTER TABLE "external_app_installs" ADD COLUMN "provider" text DEFAULT 'slack' NOT NULL;
--> statement-breakpoint
ALTER TABLE "external_app_installs" ADD CONSTRAINT "external_app_install_authority_type_valid" CHECK ("external_app_installs"."authority_type" IN ('team', 'enterprise', 'tenant'));
--> statement-breakpoint
ALTER TABLE "external_app_installs" ADD CONSTRAINT "external_app_install_provider_authority_valid" CHECK (("external_app_installs"."provider" = 'slack' AND "external_app_installs"."authority_type" = 'team' AND "external_app_installs"."provider_team_id" IS NOT NULL
        AND "external_app_installs"."provider_enterprise_id" IS NULL AND "external_app_installs"."provider_authority_id" = "external_app_installs"."provider_team_id")
      OR ("external_app_installs"."provider" = 'feishu' AND "external_app_installs"."authority_type" = 'tenant' AND "external_app_installs"."provider_team_id" IS NULL
        AND "external_app_installs"."provider_enterprise_id" IS NULL AND length(btrim("external_app_installs"."provider_authority_id")) BETWEEN 1 AND 160));
--> statement-breakpoint
ALTER TABLE "external_app_installs" ADD CONSTRAINT "external_app_installs_registration_provider_fk" FOREIGN KEY ("registration_id","provider") REFERENCES "public"."external_app_registrations"("id","provider") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "external_app_installs" ADD CONSTRAINT "external_app_installs_server_grant_registration_fk" FOREIGN KEY ("server_grant_id","registration_id") REFERENCES "public"."external_app_server_grants"("id","registration_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "external_app_installs" ADD CONSTRAINT "external_app_installs_id_registration_unique" UNIQUE("id","registration_id");
--> statement-breakpoint
ALTER TABLE "external_app_install_server_grants" ADD CONSTRAINT "external_app_install_server_grants_install_registration_fk" FOREIGN KEY ("install_id","registration_id") REFERENCES "public"."external_app_installs"("id","registration_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "external_app_install_server_grants" ADD CONSTRAINT "external_app_install_server_grants_grant_registration_fk" FOREIGN KEY ("server_grant_id","registration_id") REFERENCES "public"."external_app_server_grants"("id","registration_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
-- A customer self-built registration (a Feishu self-built app) belongs to
-- one server: its grants, installs and install-server associations may name
-- only that server. The (..., registration_id) keys above make a row's install
-- and grant belong to the registration it names, so checking that
-- registration's owner covers them. AFTER, so the registration key's check
-- (RI_ triggers sort first) has found the registration row; a registration
-- not found here is the key's to refuse.
CREATE FUNCTION external_app_customer_owner_fence() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  registration_distribution text;
  registration_owner uuid;
BEGIN
  SELECT r.distribution, r.owner_server_id INTO registration_distribution, registration_owner
    FROM external_app_registrations r WHERE r.id = NEW.registration_id;
  IF registration_distribution = 'customer_self_built' AND NEW.server_id IS DISTINCT FROM registration_owner THEN
    RAISE EXCEPTION '%: server % does not own customer self-built registration %', TG_TABLE_NAME, NEW.server_id, NEW.registration_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'external_app_customer_owner_fence';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER external_app_customer_owner_fence AFTER INSERT OR UPDATE OF server_id, registration_id ON external_app_server_grants
  FOR EACH ROW EXECUTE FUNCTION external_app_customer_owner_fence();
--> statement-breakpoint
CREATE TRIGGER external_app_customer_owner_fence AFTER INSERT OR UPDATE OF server_id, registration_id ON external_app_installs
  FOR EACH ROW EXECUTE FUNCTION external_app_customer_owner_fence();
--> statement-breakpoint
CREATE TRIGGER external_app_customer_owner_fence AFTER INSERT OR UPDATE OF server_id, registration_id ON external_app_install_server_grants
  FOR EACH ROW EXECUTE FUNCTION external_app_customer_owner_fence();
--> statement-breakpoint
-- The owner fence holds only while a registration's owner and distribution
-- never change: changing them would move existing grants' authority.
CREATE FUNCTION external_app_registration_owner_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.owner_server_id IS DISTINCT FROM OLD.owner_server_id OR NEW.distribution IS DISTINCT FROM OLD.distribution THEN
    RAISE EXCEPTION 'external_app_registrations: owner_server_id and distribution of registration % are immutable', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'external_app_registration_owner_immutable';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER external_app_registration_owner_immutable BEFORE UPDATE OF owner_server_id, distribution ON external_app_registrations
  FOR EACH ROW EXECUTE FUNCTION external_app_registration_owner_immutable();
--> statement-breakpoint
ALTER TABLE "external_channel_bindings" DROP CONSTRAINT "external_channel_binding_conversation_kind_valid";
--> statement-breakpoint
ALTER TABLE "external_channel_bindings" DROP CONSTRAINT "external_channel_binding_privacy_valid";
--> statement-breakpoint
ALTER TABLE "external_channel_bindings" ADD CONSTRAINT "external_channel_binding_conversation_kind_valid" CHECK ("external_channel_bindings"."provider_conversation_kind" IN ('public_channel', 'private_channel', 'feishu_group'));
--> statement-breakpoint
ALTER TABLE "external_channel_bindings" ADD CONSTRAINT "external_channel_binding_privacy_valid" CHECK (("external_channel_bindings"."privacy_class" = 'public' AND "external_channel_bindings"."provider_conversation_kind" = 'public_channel')
      OR ("external_channel_bindings"."privacy_class" = 'private' AND "external_channel_bindings"."provider_conversation_kind" = 'private_channel')
      OR ("external_channel_bindings"."privacy_class" IN ('public', 'private') AND "external_channel_bindings"."provider_conversation_kind" = 'feishu_group'));
--> statement-breakpoint
ALTER TABLE "external_app_ingress_endpoints" ADD COLUMN "url_verified_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "external_ingress_discard_receipts" DROP CONSTRAINT "external_ingress_discard_coordinates_valid";
--> statement-breakpoint
ALTER TABLE "external_ingress_discard_receipts" ADD CONSTRAINT "external_ingress_discard_coordinates_valid" CHECK (length(btrim("external_ingress_discard_receipts"."provider")) > 0
      AND length("external_ingress_discard_receipts"."provider") <= 80
      AND "external_ingress_discard_receipts"."provider" IN ('slack', 'feishu')
      AND "external_ingress_discard_receipts"."environment" IN ('test', 'production')
      AND "external_ingress_discard_receipts"."endpoint_revision" > 0
      AND "external_ingress_discard_receipts"."signing_secret_revision" > 0
      AND length(btrim("external_ingress_discard_receipts"."provider_authority_id")) > 0
      AND length("external_ingress_discard_receipts"."provider_authority_id") <= 160
      AND ("external_ingress_discard_receipts"."provider_conversation_id" IS NULL OR (
        length(btrim("external_ingress_discard_receipts"."provider_conversation_id")) > 0
        AND length("external_ingress_discard_receipts"."provider_conversation_id") <= 160
      ))
      AND length(btrim("external_ingress_discard_receipts"."provider_event_id")) > 0
      AND length("external_ingress_discard_receipts"."provider_event_id") <= 320
      AND length(btrim("external_ingress_discard_receipts"."outcome_reason")) > 0
      AND length("external_ingress_discard_receipts"."outcome_reason") <= 160
      AND ("external_ingress_discard_receipts"."outcome_reason" IN (
        'unsupported_event',
        'lifecycle_metadata_processed',
        'lifecycle_metadata_stale_authority',
        'lifecycle_metadata_unpaired',
        'provider_tokens_unrelated',
        'provider_loop_suppressed',
        'unsupported_message_subtype',
        'capability_disabled'
      ) OR ("external_ingress_discard_receipts"."provider" = 'feishu' AND "external_ingress_discard_receipts"."outcome_reason" = 'conversation_unpaired'))
      AND ("external_ingress_discard_receipts"."slack_retry_num" IS NULL OR (
        length(btrim("external_ingress_discard_receipts"."slack_retry_num")) > 0
        AND length("external_ingress_discard_receipts"."slack_retry_num") <= 32
      ))
      AND ("external_ingress_discard_receipts"."slack_retry_reason" IS NULL OR (
        length(btrim("external_ingress_discard_receipts"."slack_retry_reason")) > 0
        AND length("external_ingress_discard_receipts"."slack_retry_reason") <= 160
      ))
      AND "external_ingress_discard_receipts"."payload_digest" ~ '^[0-9a-f]{64}$');
--> statement-breakpoint
ALTER TABLE "external_inbound_events" DROP CONSTRAINT "external_inbound_event_coordinates_valid";
--> statement-breakpoint
ALTER TABLE "external_inbound_events" ADD CONSTRAINT "external_inbound_event_coordinates_valid" CHECK (length(btrim("external_inbound_events"."provider")) > 0
      AND length(btrim("external_inbound_events"."app_registration_id")) > 0
      AND length(btrim("external_inbound_events"."install_id")) > 0
      AND length(btrim("external_inbound_events"."workspace_id")) > 0
      AND length(btrim("external_inbound_events"."provider_authority_id")) > 0
      AND length(btrim("external_inbound_events"."provider_conversation_id")) > 0
      AND length(btrim("external_inbound_events"."provider_event_id")) > 0
      AND length(btrim("external_inbound_events"."binding_id")) > 0
      AND length(btrim("external_inbound_events"."runtime_revision")) > 0
      AND length("external_inbound_events"."provider") <= 80
      AND length("external_inbound_events"."app_registration_id") <= 320
      AND length("external_inbound_events"."install_id") <= 160
      AND length("external_inbound_events"."workspace_id") <= 320
      AND length("external_inbound_events"."provider_authority_id") <= 160
      AND length("external_inbound_events"."provider_conversation_id") <= 160
      AND length("external_inbound_events"."provider_event_id") <= 320
      AND length("external_inbound_events"."binding_id") <= 160
      AND length("external_inbound_events"."runtime_revision") <= 320
      AND "external_inbound_events"."binding_epoch" > 0 AND "external_inbound_events"."connection_epoch" > 0
      AND "external_inbound_events"."privacy_class" IN ('public', 'private')
      AND "external_inbound_events"."environment" IN ('test', 'production')
      AND "external_inbound_events"."normalized_payload_digest" ~ '^[0-9a-f]{64}$'
      AND "external_inbound_events"."payload_aad_purpose" = 'external-inbound-normalized-event'
      AND "external_inbound_events"."payload_aad_version" = 1 AND (
        ("external_inbound_events"."provider" <> 'feishu' AND "external_inbound_events"."payload_schema_version" IN (1, 2, 3, 4))
        OR ("external_inbound_events"."provider" = 'feishu' AND "external_inbound_events"."payload_schema_version" = 5)
      ));
--> statement-breakpoint
ALTER TABLE "external_outbound_deliveries" DROP CONSTRAINT "external_outbound_delivery_contract_valid";
--> statement-breakpoint
ALTER TABLE "external_outbound_deliveries" ADD CONSTRAINT "external_outbound_delivery_contract_valid" CHECK (("external_outbound_deliveries"."delivery_contract_version" = 'slack-bridge-delivery.v1'
      AND "external_outbound_deliveries"."render_snapshot_schema" IN ('slack-bridge-render-snapshot.v3', 'slack-bridge-render-snapshot.v4', 'slack-bridge-render-snapshot.v5'))
      OR ("external_outbound_deliveries"."delivery_contract_version" = 'feishu-bridge-delivery.v1'
      AND "external_outbound_deliveries"."render_snapshot_schema" = 'feishu-bridge-render-snapshot.v1'));
--> statement-breakpoint
ALTER TABLE "external_app_registrations" ADD CONSTRAINT "external_app_registrations_owner_server_id_servers_id_fk" FOREIGN KEY ("owner_server_id") REFERENCES "public"."servers"("id") ON DELETE restrict ON UPDATE no action;
