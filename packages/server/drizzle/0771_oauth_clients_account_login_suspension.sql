-- RFC 079 §8.4: per-App emergency kill switch for account-mode Login with Raft.
--
-- Adds nullable suspension columns on oauth_clients so a human Botiverse
-- owner/admin can pause or resume one account-mode App in App Admin without
-- touching other account-mode Apps (e.g., pausing Stamp without affecting
-- Vault). The global `oauth_account_login` feature flag remains the master
-- switch.
--
-- Lock budget: oauth_clients is tiny (~hundreds of rows); adding nullable
-- columns and validated CHECK constraints takes a brief ACCESS EXCLUSIVE lock,
-- bounded by lock_timeout = '5s'.
--
-- Invariants enforced by CHECK:
-- - account_login_suspended_at and account_login_suspended_reason are paired
--   (both NULL or both non-NULL).
-- - Only an account-mode App can be suspended (account_login_suspended_at IS
--   NULL OR login_mode = 'account'). Any mode change requires resuming first.
-- - Suspension reason is 1..1000 trimmed chars with no disallowed control chars.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD COLUMN "account_login_suspended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD COLUMN "account_login_suspended_reason" text;--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD CONSTRAINT "oauth_clients_account_login_suspension" CHECK (("oauth_clients"."account_login_suspended_at" IS NULL) = ("oauth_clients"."account_login_suspended_reason" IS NULL));--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD CONSTRAINT "oauth_clients_account_login_suspension_account_only" CHECK ("oauth_clients"."account_login_suspended_at" IS NULL OR "oauth_clients"."login_mode" = 'account');--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD CONSTRAINT "oauth_clients_account_login_suspended_reason_valid" CHECK ("oauth_clients"."account_login_suspended_reason" IS NULL OR (length("oauth_clients"."account_login_suspended_reason") BETWEEN 1 AND 1000 AND length(btrim("oauth_clients"."account_login_suspended_reason", E'\t\n\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')) >= 1 AND "oauth_clients"."account_login_suspended_reason" !~ '[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]'));--> statement-breakpoint
-- App Admin gated entry: suspend or resume one account-mode App's Login with
-- Raft. Human Botiverse owner/admin ONLY (marketplace_review_require_decider
-- refuses agents and non-admins with RVW07). Both suspend and resume require a
-- non-empty reason (1..1000 trimmed chars, no disallowed control chars) and
-- write an integration_audit_events row in the same transaction.
--
-- Errors (same RVWnn class as App Admin's review and key-change entries):
--   RVW01 invalid argument (missing id/flag, blank/oversized/control-char reason, unknown actor)
--   RVW02 no such App
--   RVW04 App is platform-managed/built-in or not in account login_mode
--   RVW05 App is already in the requested suspension state (DETAIL carries current JSON state)
--   RVW07 actor is an agent or not a current Botiverse owner/admin
CREATE FUNCTION public.app_admin_set_account_login_suspension(
  p_client_id uuid,
  p_suspended boolean,
  p_reason text,
  p_actor_type text,
  p_actor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $app_admin_set_account_login_suspension$
DECLARE
  c_space CONSTANT text := E'\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
  v_now timestamptz := pg_catalog.now();
  v_reason text;
  v_client record;
  v_audit_id uuid := pg_catalog.gen_random_uuid();
BEGIN
  PERFORM public.marketplace_review_require_decider(p_actor_type, p_actor_id);
  IF p_client_id IS NULL OR p_suspended IS NULL OR p_reason IS NULL THEN
    RAISE EXCEPTION 'the App, suspension state and reason are required' USING ERRCODE = 'RVW01';
  END IF;
  v_reason := pg_catalog.btrim(p_reason, c_space);
  IF pg_catalog.length(v_reason) NOT BETWEEN 1 AND 1000
     OR v_reason ~ '[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]' THEN
    RAISE EXCEPTION 'reason must be 1 to 1000 characters without control characters' USING ERRCODE = 'RVW01';
  END IF;

  SELECT
    c.id,
    c.server_id,
    c.client_id,
    c.app_type,
    c.login_mode,
    c.account_login_suspended_at,
    c.account_login_suspended_reason
  INTO v_client
  FROM public.oauth_clients c
  WHERE c.id = p_client_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such App' USING ERRCODE = 'RVW02';
  END IF;
  IF v_client.app_type = 'slock_builtin'
     OR EXISTS (SELECT 1 FROM public.external_app_registrations r WHERE r.oauth_client_id = p_client_id) THEN
    RAISE EXCEPTION 'built-in and platform-managed Apps have no account-mode login' USING ERRCODE = 'RVW04';
  END IF;
  IF v_client.login_mode <> 'account' THEN
    RAISE EXCEPTION 'only account-mode Apps can suspend or resume account-mode login' USING ERRCODE = 'RVW04';
  END IF;

  IF p_suspended AND v_client.account_login_suspended_at IS NOT NULL THEN
    RAISE EXCEPTION 'account-mode login for this App is already suspended' USING ERRCODE = 'RVW05',
      DETAIL = pg_catalog.jsonb_build_object(
        'suspended', true,
        'suspendedAt', v_client.account_login_suspended_at,
        'suspendedReason', v_client.account_login_suspended_reason
      )::text;
  END IF;
  IF NOT p_suspended AND v_client.account_login_suspended_at IS NULL THEN
    RAISE EXCEPTION 'account-mode login for this App is already active' USING ERRCODE = 'RVW05',
      DETAIL = pg_catalog.jsonb_build_object(
        'suspended', false,
        'suspendedAt', NULL,
        'suspendedReason', NULL
      )::text;
  END IF;

  IF p_suspended THEN
    UPDATE public.oauth_clients
      SET account_login_suspended_at = v_now,
          account_login_suspended_reason = v_reason,
          updated_at = v_now
      WHERE id = p_client_id;
    INSERT INTO public.integration_audit_events (
      id, server_id, client_id, event_type, event_category, outcome, source,
      actor_type, actor_id, subject_type, subject_id, target_type, target_id, metadata
    ) VALUES (
      v_audit_id, v_client.server_id, p_client_id,
      'oauth.account_login_suspended', 'revocation', 'success', 'web',
      'human', p_actor_id, 'app', p_client_id, 'app', p_client_id,
      pg_catalog.jsonb_build_object(
        'clientKey', v_client.client_id,
        'reason', v_reason
      )
    );
  ELSE
    UPDATE public.oauth_clients
      SET account_login_suspended_at = NULL,
          account_login_suspended_reason = NULL,
          updated_at = v_now
      WHERE id = p_client_id;
    INSERT INTO public.integration_audit_events (
      id, server_id, client_id, event_type, event_category, outcome, source,
      actor_type, actor_id, subject_type, subject_id, target_type, target_id, metadata
    ) VALUES (
      v_audit_id, v_client.server_id, p_client_id,
      'oauth.account_login_resumed', 'registration', 'success', 'web',
      'human', p_actor_id, 'app', p_client_id, 'app', p_client_id,
      pg_catalog.jsonb_build_object(
        'clientKey', v_client.client_id,
        'reason', v_reason,
        'previousSuspendedAt', v_client.account_login_suspended_at,
        'previousReason', v_client.account_login_suspended_reason
      )
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'clientId', p_client_id,
    'clientKey', v_client.client_id,
    'suspended', p_suspended,
    'suspendedAt', CASE WHEN p_suspended THEN v_now ELSE NULL END,
    'suspendedReason', CASE WHEN p_suspended THEN v_reason ELSE NULL END,
    'auditEventId', v_audit_id
  );
END
$app_admin_set_account_login_suspension$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_set_account_login_suspension(uuid, boolean, text, text, uuid) FROM PUBLIC;--> statement-breakpoint
-- The reconciler in full (it is redefined whole each time): v10 plus
-- app_admin_set_account_login_suspension and oauth_clients login_mode /
-- account_login_suspended_* SELECT grants.
CREATE OR REPLACE FUNCTION public.reconcile_app_admin_privileges()
RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $reconcile_app_admin_privileges$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'app_admin_operator') THEN
    RETURN false;
  END IF;

  REVOKE ALL PRIVILEGES ON SCHEMA public FROM app_admin_operator;
  GRANT USAGE ON SCHEMA public TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.marketplace_decide_publish_review(uuid, text, text, text, uuid, text) FROM app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.marketplace_decide_action_endpoint_review(uuid, text, text, uuid, text) FROM app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.marketplace_approve_permission_review(uuid, uuid, uuid) FROM app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.marketplace_review_require_decider(text, uuid) FROM app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.marketplace_permission_review_keeps_bot_changed() FROM app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_decide_publish_review(uuid, text, text, text, uuid, text) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_decide_publish_review(uuid, text, text, text, uuid, text) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_decide_action_endpoint_review(uuid, text, text, text, uuid, text) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_decide_action_endpoint_review(uuid, text, text, text, uuid, text) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_approve_permission_review(uuid, uuid, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_approve_permission_review(uuid, uuid, text, uuid) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.official_app_registry_register(uuid, text, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.official_app_registry_register(uuid, text, text, uuid) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.official_app_registry_update(uuid, integer, text, text, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.official_app_registry_update(uuid, integer, text, text, text, uuid) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.mcp_app_template_admin_entry(public.mcp_app_templates) FROM app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.oauth_client_change_key(uuid, text, boolean, text, uuid, text, text) FROM app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.oauth_client_legacy_scope_keys() FROM app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_change_client_key(uuid, text, text, text, uuid, text) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_change_client_key(uuid, text, text, text, uuid, text) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_create_mcp_app_template(text, text, text, text, text, text, text, text, uuid, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_create_mcp_app_template(text, text, text, text, text, text, text, text, uuid, text, uuid) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_update_mcp_app_template(uuid, integer, text, text, text, text, text, text, text, uuid, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_update_mcp_app_template(uuid, integer, text, text, text, text, text, text, text, uuid, text, uuid) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_retire_mcp_app_template(uuid, integer, uuid, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_retire_mcp_app_template(uuid, integer, uuid, text, uuid) TO app_admin_operator;

  REVOKE ALL PRIVILEGES ON FUNCTION public.mcp_template_require_manager(text, uuid) FROM app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.mcp_template_require_audit_server(uuid) FROM app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.mcp_app_template_admin_entry_v2(public.mcp_app_templates) FROM app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_create_mcp_app_template_v2(text, text, text, text, text, text, text, text, text, uuid, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_create_mcp_app_template_v2(text, text, text, text, text, text, text, text, text, uuid, text, uuid) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_update_mcp_app_template_v2(uuid, integer, text, text, text, text, text, text, text, text, uuid, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_update_mcp_app_template_v2(uuid, integer, text, text, text, text, text, text, text, text, uuid, text, uuid) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_retire_mcp_app_template_v2(uuid, integer, uuid, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_retire_mcp_app_template_v2(uuid, integer, uuid, text, uuid) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_restore_mcp_app_template_v2(uuid, integer, text, uuid, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_restore_mcp_app_template_v2(uuid, integer, text, uuid, text, uuid) TO app_admin_operator;

  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_can_manage_mcp_templates(text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_can_manage_mcp_templates(text, uuid) TO app_admin_operator;

  REVOKE ALL PRIVILEGES ON FUNCTION public.mcp_app_template_oauth_client_setup_valid(jsonb) FROM app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_create_mcp_app_template_v3(text, text, text, text, text, text, text, text, text, jsonb, uuid, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_create_mcp_app_template_v3(text, text, text, text, text, text, text, text, text, jsonb, uuid, text, uuid) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_update_mcp_app_template_v3(uuid, integer, text, text, text, text, text, text, text, text, jsonb, uuid, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_update_mcp_app_template_v3(uuid, integer, text, text, text, text, text, text, text, text, jsonb, uuid, text, uuid) TO app_admin_operator;

  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_set_account_login_suspension(uuid, boolean, text, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_set_account_login_suspension(uuid, boolean, text, text, uuid) TO app_admin_operator;

  -- Revoking a table's privileges revokes its column privileges too, so a
  -- column a later contract drops from this list does not linger.
  REVOKE ALL PRIVILEGES ON TABLE public.external_app_registrations FROM app_admin_operator;
  GRANT SELECT ("oauth_client_id") ON TABLE public.external_app_registrations TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON TABLE public.integration_audit_events FROM app_admin_operator;
  GRANT SELECT ("id", "server_id", "client_id", "event_type", "event_category", "outcome", "source", "actor_type", "actor_id", "requester_type", "requester_id", "subject_type", "subject_id", "target_type", "target_id", "correlation_id", "request_id", "metadata", "diff", "created_at") ON TABLE public.integration_audit_events TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON TABLE public.mcp_app_templates FROM app_admin_operator;
  GRANT SELECT ("id", "key", "name", "description", "homepage_url", "logo_url", "category", "endpoint_url", "auth_kind", "oauth_client_mode", "oauth_client_setup", "status", "revision", "created_by_user_id", "updated_by_user_id", "created_at", "updated_at") ON TABLE public.mcp_app_templates TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON TABLE public.oauth_access_requests FROM app_admin_operator;
  GRANT SELECT ("id", "client_id", "server_id", "principal_type", "user_id", "agent_id", "status", "consumed_at", "created_at") ON TABLE public.oauth_access_requests TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON TABLE public.oauth_access_tokens FROM app_admin_operator;
  GRANT SELECT ("request_id", "created_at") ON TABLE public.oauth_access_tokens TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON TABLE public.oauth_app_link_previews FROM app_admin_operator;
  GRANT SELECT ("client_id", "origin", "action_endpoint", "pending_action_endpoint", "pending_action_endpoint_requested_at", "action_endpoint_reject_reason", "verified_at", "suspended_at") ON TABLE public.oauth_app_link_previews TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON TABLE public.oauth_app_permission_revisions FROM app_admin_operator;
  GRANT SELECT ("id", "client_id", "revision", "requested_groups", "requested_events", "state", "created_by_type", "created_at") ON TABLE public.oauth_app_permission_revisions TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON TABLE public.oauth_client_installs FROM app_admin_operator;
  GRANT SELECT ("client_id", "server_id") ON TABLE public.oauth_client_installs TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON TABLE public.oauth_clients FROM app_admin_operator;
  GRANT SELECT ("id", "server_id", "client_id", "app_type", "login_mode", "account_login_suspended_at", "account_login_suspended_reason", "name", "description", "homepage_url", "return_url", "agent_manifest_url", "logo_url", "logo_storage_key", "category", "enabled", "human_marketplace_visible", "publish_status", "publish_requested_at", "publish_reviewed_at", "publish_reviewed_by_user_id", "publish_rejection_reason", "created_by_user_id", "outbound_pending_revision_id", "outbound_current_groups", "outbound_current_events", "created_at", "updated_at") ON TABLE public.oauth_clients TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON TABLE public.official_app_registry FROM app_admin_operator;
  GRANT SELECT ("oauth_client_id", "client_key", "publisher_server_id", "auto_install", "purpose", "status", "revision", "created_by_user_id", "updated_by_user_id", "created_at", "updated_at") ON TABLE public.official_app_registry TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON TABLE public.server_members FROM app_admin_operator;
  GRANT SELECT ("server_id", "user_id", "role") ON TABLE public.server_members TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON TABLE public.servers FROM app_admin_operator;
  GRANT SELECT ("id", "name", "slug", "deleted_at") ON TABLE public.servers TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON TABLE public.users FROM app_admin_operator;
  GRANT SELECT ("id", "name", "display_name", "retired_at") ON TABLE public.users TO app_admin_operator;

  INSERT INTO public.app_admin_privilege_receipts (contract_key, migration_tag, applied_at, applied_by)
  VALUES ('app-admin-functions-v11', '0771_oauth_clients_account_login_suspension', pg_catalog.clock_timestamp(), current_user)
  ON CONFLICT (contract_key) DO UPDATE SET
    migration_tag = EXCLUDED.migration_tag,
    applied_at = EXCLUDED.applied_at,
    applied_by = EXCLUDED.applied_by;
  RETURN true;
END
$reconcile_app_admin_privileges$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.reconcile_app_admin_privileges() FROM PUBLIC;
