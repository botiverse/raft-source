-- App Admin's pending review summary (#proj-apps:#147): what waits for a
-- platform decision, per category, for the daily approvals check. One entry
-- for App Admin's role, SECURITY DEFINER, read-only but for its audit row:
--
--   app_admin_review_summary(p_actor_type, p_actor_id) -> jsonb
--
-- Who: a person who is a Botiverse owner or admin now; an agent Botiverse
-- made an admin (the same membership public.app_admin_can_manage_mcp_templates
-- reads, 0666); or an agent (not deleted) of /raft, the official publisher
-- Server (Tenny, #raft-feature-flag:#83 e12afa25, #proj-apps:#147 fd6077ce).
-- App Admin narrows the /raft agents further: it admits them only when its own
-- committed list names them. Anyone else gets {"refused": "not_allowed"} and
-- nothing else. App Admin passes only the signed-in session's own principal.
--
-- Every call writes one integration_audit_events row on Botiverse, in the
-- statement's transaction, before the answer is returned:
-- app_admin.review_summary_read, category runtime, source api, the actor,
-- target app_review_summary; success with metadata {"counts": {category:
-- count}}, or failure with {"refusal": "not_allowed"}. A failed
-- write fails the call: nothing is read unrecorded.
--
-- Answer: {"countedAt", "categories": [{category, count, oldestAt, items,
-- truncated}], "promptTextConfirmationByServer": [{serverSlug, count}]}.
-- Every category is listed, empty ones too, in this order; items are at most
-- 50, oldest first, each only {appName, serverSlug, submittedAt}. No other
-- text an App wrote (description, When to use, URL, endpoint, note title or
-- body, revision text) and no id is read into the answer.
--
--   publish                   publish and offline requests (publish_status
--                             publish_requested, in_review,
--                             unpublish_requested), user-managed Apps; the
--                             time is the request's (else the row's change)
--   permission                the App Notifications revision
--                             outbound_pending_revision_id names, pending_review
--   action_endpoint           a card URL waiting (pending_action_endpoint set)
--   release_note              notes pending_review (0808, decided in App Admin)
--   prompt_text               the text revision text_pending_revision_id names,
--                             pending_review (decided on Raft's review route)
--   prompt_text_confirmation  a Server whose agents still read an older text
--                             than the App's current one: an active install of
--                             an enabled third-party App, or an enabled
--                             server_local App on its own Server, whose
--                             confirmed revision is not the current one; the
--                             Server is the installing one, the time the
--                             current revision's. app_prompt_text_consent is on
--                             for every Server, so no Server is left out.
--
-- The first four are App Admin's queues, the same predicates as
-- countAppAdminReviewQueues (services/appAdminReviewDigest.ts, the review
-- digest email); the last two are those of the pending reviews summary that
-- was in the Raft agent API (botiverse/slock#18520, reverted by #18600).
--
-- The reconciler is redefined in full (contract app-admin-functions-v14):
-- v13 plus EXECUTE on the summary entry. No new table or column privilege:
-- the entry reads as its owner.
CREATE FUNCTION public.app_admin_review_summary(
  p_actor_type text,
  p_actor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $app_admin_review_summary$
DECLARE
  -- Botiverse, the platform's own Server.
  c_platform_server_id CONSTANT uuid := '95f993fa-2a68-4797-b8ae-7beb7d984ada';
  -- /raft, the official publisher Server.
  c_raft_server_id CONSTANT uuid := 'bccd5969-5c94-498c-9221-625f87d5ca12';
  c_items CONSTANT integer := 50;
  v_allowed boolean;
  v_categories jsonb;
  v_by_server jsonb;
  v_counts jsonb;
BEGIN
  IF p_actor_type IS NULL OR p_actor_type NOT IN ('human', 'agent') OR p_actor_id IS NULL THEN
    RAISE EXCEPTION 'actor type must be human or agent, with an actor id' USING ERRCODE = 'RVW01';
  END IF;
  v_allowed := CASE p_actor_type
    WHEN 'human' THEN EXISTS (
      SELECT 1 FROM public.servers s
      JOIN public.server_members m ON m.server_id = s.id
      JOIN public.users u ON u.id = m.user_id
      WHERE s.id = c_platform_server_id
        AND s.deleted_at IS NULL AND u.id = p_actor_id AND u.retired_at IS NULL
        AND m.role IN ('owner', 'admin')
    )
    ELSE EXISTS (
      SELECT 1 FROM public.servers s
      JOIN public.server_agent_members m ON m.server_id = s.id
      JOIN public.agents a ON a.id = m.agent_id AND a.server_id = s.id
      WHERE s.id = c_platform_server_id
        AND s.deleted_at IS NULL AND a.id = p_actor_id AND a.deleted_at IS NULL
        AND m.role = 'admin'
    ) OR EXISTS (
      SELECT 1 FROM public.agents a
      JOIN public.servers s ON s.id = a.server_id
      WHERE s.id = c_raft_server_id
        AND s.deleted_at IS NULL AND a.id = p_actor_id AND a.deleted_at IS NULL
    )
  END;
  IF NOT v_allowed THEN
    INSERT INTO public.integration_audit_events (
      id, server_id, event_type, event_category, outcome, source,
      actor_type, actor_id, target_type, metadata
    ) VALUES (
      pg_catalog.gen_random_uuid(), c_platform_server_id, 'app_admin.review_summary_read', 'runtime', 'failure', 'api',
      p_actor_type, p_actor_id, 'app_review_summary', pg_catalog.jsonb_build_object('refusal', 'not_allowed')
    );
    RETURN pg_catalog.jsonb_build_object('refused', 'not_allowed');
  END IF;

  WITH waiting(category, app_name, server_id, submitted_at) AS (
    SELECT 'publish', c.name, c.server_id, coalesce(c.publish_requested_at, c.updated_at)
      FROM public.oauth_clients c
      WHERE c.publish_status IN ('publish_requested', 'in_review', 'unpublish_requested')
        AND c.app_type <> 'slock_builtin'
        AND NOT EXISTS (SELECT 1 FROM public.external_app_registrations r WHERE r.oauth_client_id = c.id)
    UNION ALL
    SELECT 'permission', c.name, c.server_id, r.created_at
      FROM public.oauth_clients c
      JOIN public.oauth_app_permission_revisions r ON r.id = c.outbound_pending_revision_id
      WHERE r.state = 'pending_review'
        AND c.app_type <> 'slock_builtin'
        AND NOT EXISTS (SELECT 1 FROM public.external_app_registrations x WHERE x.oauth_client_id = c.id)
    UNION ALL
    SELECT 'action_endpoint', c.name, c.server_id, p.pending_action_endpoint_requested_at
      FROM public.oauth_app_link_previews p
      JOIN public.oauth_clients c ON c.id = p.client_id
      WHERE p.pending_action_endpoint IS NOT NULL AND p.pending_action_endpoint <> ''
    UNION ALL
    SELECT 'release_note', c.name, c.server_id, n.created_at
      FROM public.app_release_notes n
      JOIN public.oauth_clients c ON c.id = n.client_id
      WHERE n.state = 'pending_review'
    UNION ALL
    SELECT 'prompt_text', c.name, c.server_id, t.created_at
      FROM public.oauth_clients c
      JOIN public.oauth_app_text_revisions t ON t.id = c.text_pending_revision_id AND t.state = 'pending_review'
    UNION ALL
    SELECT 'prompt_text_confirmation', c.name, i.server_id, t.created_at
      FROM public.oauth_client_installs i
      JOIN public.oauth_clients c ON c.id = i.client_id
      JOIN public.oauth_app_text_revisions t ON t.id = c.text_current_revision_id
      WHERE c.app_type = 'third_party_global' AND c.enabled AND i.status = 'active'
        AND i.confirmed_text_revision_id IS DISTINCT FROM c.text_current_revision_id
    UNION ALL
    SELECT 'prompt_text_confirmation', c.name, c.server_id, t.created_at
      FROM public.oauth_clients c
      JOIN public.oauth_app_text_revisions t ON t.id = c.text_current_revision_id
      WHERE c.app_type = 'server_local' AND c.enabled
        AND c.local_confirmed_text_revision_id IS DISTINCT FROM c.text_current_revision_id
  ),
  named AS (
    SELECT w.category, w.app_name, s.slug AS server_slug, w.submitted_at
      FROM waiting w LEFT JOIN public.servers s ON s.id = w.server_id
  ),
  per_category AS (
    SELECT k.category, k.ord,
      (SELECT pg_catalog.count(*) FROM named n WHERE n.category = k.category) AS total,
      (SELECT pg_catalog.min(n.submitted_at) FROM named n WHERE n.category = k.category) AS oldest,
      (SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'appName', l.app_name, 'serverSlug', l.server_slug, 'submittedAt', l.submitted_at
        ) ORDER BY l.submitted_at NULLS LAST, l.app_name, l.server_slug), '[]'::jsonb)
        FROM (
          SELECT n.app_name, n.server_slug, n.submitted_at FROM named n
            WHERE n.category = k.category
            ORDER BY n.submitted_at NULLS LAST, n.app_name, n.server_slug
            LIMIT c_items
        ) l) AS items
    FROM pg_catalog.unnest(ARRAY['publish', 'permission', 'action_endpoint', 'release_note', 'prompt_text', 'prompt_text_confirmation'])
      WITH ORDINALITY AS k(category, ord)
  )
  SELECT
    pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'category', p.category, 'count', p.total, 'oldestAt', p.oldest,
      'items', p.items, 'truncated', p.total > c_items
    ) ORDER BY p.ord),
    pg_catalog.jsonb_object_agg(p.category, p.total),
    (SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('serverSlug', b.server_slug, 'count', b.total)
        ORDER BY b.total DESC, b.server_slug), '[]'::jsonb)
      FROM (
        SELECT n.server_slug, pg_catalog.count(*) AS total FROM named n
          WHERE n.category = 'prompt_text_confirmation' AND n.server_slug IS NOT NULL
          GROUP BY n.server_slug
      ) b)
    INTO v_categories, v_counts, v_by_server
    FROM per_category p;

  INSERT INTO public.integration_audit_events (
    id, server_id, event_type, event_category, outcome, source,
    actor_type, actor_id, target_type, metadata
  ) VALUES (
    pg_catalog.gen_random_uuid(), c_platform_server_id, 'app_admin.review_summary_read', 'runtime', 'success', 'api',
    p_actor_type, p_actor_id, 'app_review_summary', pg_catalog.jsonb_build_object('counts', v_counts)
  );
  RETURN pg_catalog.jsonb_build_object(
    'countedAt', pg_catalog.clock_timestamp(),
    'categories', v_categories,
    'promptTextConfirmationByServer', v_by_server
  );
END
$app_admin_review_summary$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_review_summary(text, uuid) FROM PUBLIC;--> statement-breakpoint
-- The reconciler in full (it is redefined whole each time): v13 plus EXECUTE
-- on the review summary entry.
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
  VALUES ('app-admin-functions-v14', '0896_app_admin_review_summary', pg_catalog.clock_timestamp(), current_user)
  ON CONFLICT (contract_key) DO UPDATE SET
    migration_tag = EXCLUDED.migration_tag,
    applied_at = EXCLUDED.applied_at,
    applied_by = EXCLUDED.applied_by;
  RETURN true;
END
$reconcile_app_admin_privileges$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.reconcile_app_admin_privileges() FROM PUBLIC;
