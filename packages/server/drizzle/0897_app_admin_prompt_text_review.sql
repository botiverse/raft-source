-- Prompt text review moves into App Admin (#proj-apps:#147, PR 3). An App's
-- name, description and When to use revision waiting for platform review
-- was decided only on Raft's product API (POST
-- /api/integrations/clients/:clientId/prompt-text/review, the reviewer list
-- in SLOCK_MARKETPLACE_REVIEWER_USER_IDS). Two entries for App Admin's role,
-- both SECURITY DEFINER, with the review entries' rule for who decides:
--
--   app_admin_list_prompt_text_reviews   the revisions waiting, oldest first
--   app_admin_decide_prompt_text_review  approve or reject one (reject: a reason)
--
-- Who: both first run marketplace_review_require_decider (0562): a person
-- who is a Botiverse owner or admin now, the membership row held FOR SHARE;
-- an agent is RVW07 whatever its role. The list is gated too: a waiting
-- text is not public.
--
-- A decision does what reviewPendingPromptText (services/appPromptTextService.ts)
-- does, in its own transaction, the App row locked FOR UPDATE first:
-- - reject: the revision -> rejected with reject_reason, reviewed_by_user_id
--   and reviewed_at; the App's text_pending_revision_id cleared;
-- - approve: the current revision -> superseded, the pending one -> active
--   (reviewed_*), its name, description and When to use copied onto the App,
--   which points at it as current with nothing pending; when a person wrote
--   it, the App's own Server counts as having confirmed it (its server_local
--   slot and its own installation, confirmed by the writer); every
--   installation, and the App's own slot, whose confirmed text shows agents
--   nothing new (no When to use before or after and the same description)
--   moves to it; and permission_updates_changed outbox rows tell the App's
--   own Server and every Server it is installed on (the server's worker
--   sends `permission-updates:changed`).
--   Not ported: moving confirmations along on Servers where
--   app_prompt_text_consent is off. The flag is on for every Server, and a
--   write path reads it as on when it cannot evaluate it, as this does.
-- - both: one integration_audit_events row on the App's home Server,
--   app.prompt_text_reviewed (category scope, source web, actor the person,
--   metadata revision and decision), as the Raft route writes it.
--
-- Errors (the review class):
--   RVW01 invalid argument: no App or revision id; decision not approve or
--         reject; a reject reason blank after trimming; and the gate's (actor)
--   RVW02 no prompt text is waiting for review on this App
--   RVW04 the developer replaced the text since it was shown: DETAIL
--         {"pendingRevisionId": <the revision waiting now>}
--   RVW07 the gate: an agent, or not a Botiverse owner or admin now
--
-- The reconciler is redefined in full (contract app-admin-functions-v15):
-- v14 plus EXECUTE on the two entries. No new table or column privilege.

-- The waiting revisions, oldest first: {"reviews": [{clientId, clientKey,
-- appName, logoUrl, publisherServerName, current, pending, lastRejected}]},
-- current and pending {id, revision, name, description, whenToUse,
-- createdByType, createdAt} (current NULL before any text was approved),
-- lastRejected {revision, rejectReason, reviewedAt} for the newest rejected
-- revision newer than the live one, else NULL.
CREATE FUNCTION public.app_admin_list_prompt_text_reviews(
  p_actor_type text,
  p_actor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $app_admin_list_prompt_text_reviews$
DECLARE
  v_reviews jsonb;
BEGIN
  PERFORM public.marketplace_review_require_decider(p_actor_type, p_actor_id);
  SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'clientId', c.id,
      'clientKey', c.client_id,
      'appName', c.name,
      'logoUrl', c.logo_url,
      'publisherServerName', s.name,
      'current', CASE WHEN cur.id IS NULL THEN NULL ELSE pg_catalog.jsonb_build_object(
        'id', cur.id, 'revision', cur.revision, 'name', cur.name, 'description', cur.description,
        'whenToUse', cur.when_to_use, 'createdByType', cur.created_by_type, 'createdAt', cur.created_at
      ) END,
      'pending', pg_catalog.jsonb_build_object(
        'id', p.id, 'revision', p.revision, 'name', p.name, 'description', p.description,
        'whenToUse', p.when_to_use, 'createdByType', p.created_by_type, 'createdAt', p.created_at
      ),
      'lastRejected', (
        SELECT pg_catalog.jsonb_build_object('revision', r.revision, 'rejectReason', r.reject_reason, 'reviewedAt', r.reviewed_at)
          FROM public.oauth_app_text_revisions r
          WHERE r.client_id = c.id AND r.state = 'rejected' AND (cur.id IS NULL OR r.revision > cur.revision)
          ORDER BY r.revision DESC
          LIMIT 1
      )
    ) ORDER BY p.created_at, p.id), '[]'::jsonb)
    INTO v_reviews
    FROM public.oauth_clients c
    JOIN public.oauth_app_text_revisions p ON p.id = c.text_pending_revision_id AND p.state = 'pending_review'
    LEFT JOIN public.oauth_app_text_revisions cur ON cur.id = c.text_current_revision_id
    LEFT JOIN public.servers s ON s.id = c.server_id;
  RETURN pg_catalog.jsonb_build_object('reviews', v_reviews);
END
$app_admin_list_prompt_text_reviews$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_list_prompt_text_reviews(text, uuid) FROM PUBLIC;--> statement-breakpoint
-- Approve or reject the revision waiting on one App (p_decision 'approve' |
-- 'reject'), as shown to the reviewer (p_expected_revision_id). A reject
-- reason is trimmed (JavaScript's trim() whitespace) and kept to 2000
-- characters, as the Raft route does; an approval ignores one. Returns
-- {"revisionId", "state": "active" | "rejected", "auditEventId"}.
CREATE FUNCTION public.app_admin_decide_prompt_text_review(
  p_client_id uuid,
  p_decision text,
  p_expected_revision_id uuid,
  p_reason text,
  p_actor_type text,
  p_actor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $app_admin_decide_prompt_text_review$
DECLARE
  c_space CONSTANT text := E'\t\n\v\f\r                  　﻿';
  v_reason text;
  v_client record;
  v_pending record;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_description text;
  v_audit_id uuid := pg_catalog.gen_random_uuid();
BEGIN
  PERFORM public.marketplace_review_require_decider(p_actor_type, p_actor_id);
  IF p_client_id IS NULL OR p_expected_revision_id IS NULL THEN
    RAISE EXCEPTION 'App id and expected revision id are required' USING ERRCODE = 'RVW01';
  END IF;
  IF p_decision IS NULL OR p_decision NOT IN ('approve', 'reject') THEN
    RAISE EXCEPTION 'decision must be approve or reject' USING ERRCODE = 'RVW01';
  END IF;
  v_reason := pg_catalog.left(pg_catalog.btrim(coalesce(p_reason, ''), c_space), 2000);
  IF p_decision = 'reject' AND v_reason = '' THEN
    RAISE EXCEPTION 'a rejection needs a reason the developer can act on' USING ERRCODE = 'RVW01';
  END IF;

  SELECT c.id, c.server_id, c.text_current_revision_id, c.text_pending_revision_id
    INTO v_client
    FROM public.oauth_clients c
    WHERE c.id = p_client_id
    FOR UPDATE;
  IF NOT FOUND OR v_client.text_pending_revision_id IS NULL THEN
    RAISE EXCEPTION 'no prompt text is waiting for review' USING ERRCODE = 'RVW02';
  END IF;
  IF v_client.text_pending_revision_id <> p_expected_revision_id THEN
    RAISE EXCEPTION 'the developer replaced the text you reviewed'
      USING ERRCODE = 'RVW04',
            DETAIL = pg_catalog.jsonb_build_object('pendingRevisionId', v_client.text_pending_revision_id)::text;
  END IF;
  SELECT r.id, r.revision, r.name, r.description, r.when_to_use, r.created_by_type, r.created_by_id
    INTO v_pending
    FROM public.oauth_app_text_revisions r
    WHERE r.id = v_client.text_pending_revision_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no prompt text is waiting for review' USING ERRCODE = 'RVW02';
  END IF;

  IF p_decision = 'reject' THEN
    UPDATE public.oauth_app_text_revisions
       SET state = 'rejected', reject_reason = v_reason, reviewed_by_user_id = p_actor_id, reviewed_at = v_now
     WHERE id = v_pending.id;
    UPDATE public.oauth_clients SET text_pending_revision_id = NULL, updated_at = v_now WHERE id = v_client.id;
  ELSE
    IF v_client.text_current_revision_id IS NOT NULL THEN
      UPDATE public.oauth_app_text_revisions SET state = 'superseded' WHERE id = v_client.text_current_revision_id;
    END IF;
    UPDATE public.oauth_app_text_revisions
       SET state = 'active', reviewed_by_user_id = p_actor_id, reviewed_at = v_now
     WHERE id = v_pending.id;
    UPDATE public.oauth_clients
       SET name = v_pending.name, description = v_pending.description, when_to_use = v_pending.when_to_use,
           text_current_revision_id = v_pending.id, text_pending_revision_id = NULL, updated_at = v_now
     WHERE id = v_client.id;
    -- The source admin who wrote it through the web has read it; an agent's
    -- edit still waits for a person on the source Server.
    IF v_pending.created_by_type = 'human' THEN
      UPDATE public.oauth_clients SET local_confirmed_text_revision_id = v_pending.id WHERE id = v_client.id;
      UPDATE public.oauth_client_installs
         SET confirmed_text_revision_id = v_pending.id, text_confirmed_by_user_id = v_pending.created_by_id,
             text_confirmed_at = v_now, updated_at = v_now
       WHERE client_id = v_client.id AND server_id = v_client.server_id;
    END IF;
    -- Nothing new for agents (no When to use, the description they read):
    -- the confirmation moves along (advanceConfirmationsOfUnchangedAgentText).
    IF pg_catalog.btrim(coalesce(v_pending.when_to_use, ''), c_space) = '' THEN
      v_description := pg_catalog.btrim(coalesce(v_pending.description, ''), c_space);
      UPDATE public.oauth_client_installs i
         SET confirmed_text_revision_id = v_pending.id, text_confirmed_by_user_id = NULL,
             text_confirmed_at = v_now, updated_at = v_now
       WHERE i.client_id = v_client.id
         AND i.confirmed_text_revision_id IS DISTINCT FROM v_pending.id
         AND (
           (i.confirmed_text_revision_id IS NULL AND v_description = '')
           OR EXISTS (
             SELECT 1 FROM public.oauth_app_text_revisions t
              WHERE t.id = i.confirmed_text_revision_id
                AND coalesce(pg_catalog.btrim(t.when_to_use), '') = ''
                AND coalesce(pg_catalog.btrim(t.description), '') = v_description
           )
         );
      UPDATE public.oauth_clients c
         SET local_confirmed_text_revision_id = v_pending.id
       WHERE c.id = v_client.id
         AND c.local_confirmed_text_revision_id IS DISTINCT FROM v_pending.id
         AND (
           (c.local_confirmed_text_revision_id IS NULL AND v_description = '')
           OR EXISTS (
             SELECT 1 FROM public.oauth_app_text_revisions t
              WHERE t.id = c.local_confirmed_text_revision_id
                AND coalesce(pg_catalog.btrim(t.when_to_use), '') = ''
                AND coalesce(pg_catalog.btrim(t.description), '') = v_description
           )
         );
    END IF;
    -- permission-updates:changed to the App's own Server and every Server it
    -- is installed on, sent by the server's outbox worker after the commit.
    INSERT INTO public.marketplace_review_outbox (client_id, kind, server_id, cause)
    SELECT v_client.id, 'permission_updates_changed', t.server_id, 'app.prompt_text_reviewed'
      FROM (
        SELECT v_client.server_id AS server_id
        UNION
        SELECT i.server_id FROM public.oauth_client_installs i WHERE i.client_id = v_client.id
      ) t;
  END IF;

  INSERT INTO public.integration_audit_events (
    id, server_id, client_id, event_type, event_category, outcome, source,
    actor_type, actor_id, subject_type, subject_id, target_type, target_id, metadata
  ) VALUES (
    v_audit_id, v_client.server_id, v_client.id, 'app.prompt_text_reviewed', 'scope', 'success', 'web',
    'human', p_actor_id, 'app', v_client.id, 'app', v_client.id,
    pg_catalog.jsonb_build_object('revision', v_pending.revision, 'decision', p_decision)
  );
  RETURN pg_catalog.jsonb_build_object(
    'revisionId', v_pending.id,
    'state', CASE p_decision WHEN 'approve' THEN 'active' ELSE 'rejected' END,
    'auditEventId', v_audit_id
  );
END
$app_admin_decide_prompt_text_review$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_decide_prompt_text_review(uuid, text, uuid, text, text, uuid) FROM PUBLIC;--> statement-breakpoint
-- The reconciler in full (it is redefined whole each time): v14 plus EXECUTE
-- on the two prompt text review entries.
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

  REVOKE ALL PRIVILEGES ON FUNCTION public.oauth_client_move_home_plan(uuid, text, text, boolean) FROM app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.oauth_client_move_home_describe(jsonb) FROM app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_preview_move_home_server(uuid, text, text, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_preview_move_home_server(uuid, text, text, text, uuid) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_move_home_server(uuid, text, text, text, text, uuid, text) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_move_home_server(uuid, text, text, text, text, uuid, text) TO app_admin_operator;

  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_list_release_note_reviews(text, integer, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_list_release_note_reviews(text, integer, text, uuid) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_decide_release_note_review(uuid, text, text, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_decide_release_note_review(uuid, text, text, text, uuid) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_take_down_release_note(uuid, text, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_take_down_release_note(uuid, text, text, uuid) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_release_note_review_reason(text) FROM app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_release_note_review_record(uuid, uuid, uuid, text, uuid, jsonb) FROM app_admin_operator;

  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_review_summary(text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_review_summary(text, uuid) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_list_prompt_text_reviews(text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_list_prompt_text_reviews(text, uuid) TO app_admin_operator;
  REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_decide_prompt_text_review(uuid, text, uuid, text, text, uuid) FROM app_admin_operator;
  GRANT EXECUTE ON FUNCTION public.app_admin_decide_prompt_text_review(uuid, text, uuid, text, text, uuid) TO app_admin_operator;

  -- Revoking a table's privileges revokes its column privileges too, so a
  -- column a later contract drops from this list does not linger.
  -- The release notes are read and written only through the three entries:
  -- no privilege on the table, revoked by name so a stray grant goes.
  REVOKE ALL PRIVILEGES ON TABLE public.app_release_notes FROM app_admin_operator;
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
  VALUES ('app-admin-functions-v15', '0897_app_admin_prompt_text_review', pg_catalog.clock_timestamp(), current_user)
  ON CONFLICT (contract_key) DO UPDATE SET
    migration_tag = EXCLUDED.migration_tag,
    applied_at = EXCLUDED.applied_at,
    applied_by = EXCLUDED.applied_by;
  RETURN true;
END
$reconcile_app_admin_privileges$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.reconcile_app_admin_privileges() FROM PUBLIC;
