-- /raft's people operate App Admin as Botiverse's do (#proj-apps:#151;
-- yezizp 3c8f7576, scope AppFather 4edb97b0). Until now every App Admin power
-- was for a person who is an owner or admin of Botiverse
-- (95f993fa-2a68-4797-b8ae-7beb7d984ada) now. A person who is an owner or
-- admin of /raft (bccd5969-5c94-498c-9221-625f87d5ca12, the official
-- publisher Server) now gets exactly the same:
--
--   marketplace_review_require_decider (0562)  the gate of every review and
--       App decision: publish and offline, card URL, permission update (0564),
--       release notes (0818), prompt text (0897), account-mode login
--       suspension (0771), App home Server move (0794), client ID change (0645)
--   official_app_registry_require_operator (0489)  official registry writes
--   mcp_template_require_manager (0666)  MCP template writes
--   app_admin_can_manage_mcp_templates (0666)  App Admin's template probe
--   app_admin_review_summary (0896)  the pending review summary
--
-- Everything else stays: the same checks (not retired, Server not deleted,
-- role owner or admin, membership row held FOR SHARE in the same statement as
-- the write), the same SQLSTATEs, signatures and return values. Agents are
-- unchanged: refused by the review and registry gates whatever their role;
-- for templates and the summary only a Botiverse agent admin, and for the
-- summary any agent of /raft, as before (App Admin narrows those to its
-- named read-only list). A member or guest of either Server decides nothing.
--
-- Which membership row is held: the decider and registry gates hold one
-- owner/admin row, Botiverse's if the person has one, else /raft's (ORDER BY
-- server id, LIMIT 1, FOR SHARE: a row a concurrent demotion changes is
-- rechecked and skipped, and the next one is taken). The template gate keeps
-- its NOWAIT order (Server, then user, then membership): it picks the Server
-- first, from an unlocked read, then locks and rechecks as before, so a
-- Botiverse admin's write never waits on, or fails for, /raft's row.
--
-- CREATE OR REPLACE keeps each function's owner and privileges, so
-- reconcile_app_admin_privileges() and its receipt (0897) are unchanged.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.marketplace_review_require_decider(
  p_actor_type text,
  p_actor_id uuid
) RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, pg_temp
AS $marketplace_review_require_decider$
DECLARE
  -- Botiverse, the platform's own Server, and /raft, the official publisher
  -- Server: their human owners and admins decide.
  c_operator_server_ids CONSTANT uuid[] := ARRAY[
    '95f993fa-2a68-4797-b8ae-7beb7d984ada',
    'bccd5969-5c94-498c-9221-625f87d5ca12'
  ]::uuid[];
BEGIN
  IF p_actor_type IS NULL OR p_actor_type NOT IN ('human', 'agent') OR p_actor_id IS NULL THEN
    RAISE EXCEPTION 'actor type must be human or agent, with an actor id' USING ERRCODE = 'RVW01';
  END IF;
  IF p_actor_type = 'agent' THEN
    RAISE EXCEPTION 'review decisions are made by a person' USING ERRCODE = 'RVW07';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_actor_id AND retired_at IS NULL) THEN
    RAISE EXCEPTION 'unknown actor' USING ERRCODE = 'RVW01';
  END IF;
  PERFORM 1
    FROM public.server_members m
    JOIN public.servers s ON s.id = m.server_id
    WHERE m.server_id = ANY (c_operator_server_ids)
      AND m.user_id = p_actor_id
      AND m.role IN ('owner', 'admin')
      AND s.deleted_at IS NULL
    ORDER BY m.server_id
    LIMIT 1
    FOR SHARE OF m;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'review decisions need a Botiverse or /raft owner or admin' USING ERRCODE = 'RVW07';
  END IF;
  RETURN p_actor_id;
END
$marketplace_review_require_decider$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.official_app_registry_require_operator(
  p_actor_type text,
  p_actor_id uuid
) RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, pg_temp
AS $official_app_registry_require_operator$
DECLARE
  -- Botiverse, the platform's own Server, and /raft, the official publisher
  -- Server: their human owners and admins operate the registry.
  c_operator_server_ids CONSTANT uuid[] := ARRAY[
    '95f993fa-2a68-4797-b8ae-7beb7d984ada',
    'bccd5969-5c94-498c-9221-625f87d5ca12'
  ]::uuid[];
BEGIN
  IF p_actor_type = 'agent' THEN
    RAISE EXCEPTION 'official registry changes are made by a person' USING ERRCODE = 'ORG07';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_actor_id AND retired_at IS NULL) THEN
    RAISE EXCEPTION 'unknown actor' USING ERRCODE = 'ORG01';
  END IF;
  PERFORM 1
    FROM public.server_members m
    JOIN public.servers s ON s.id = m.server_id
    WHERE m.server_id = ANY (c_operator_server_ids)
      AND m.user_id = p_actor_id
      AND m.role IN ('owner', 'admin')
      AND s.deleted_at IS NULL
    ORDER BY m.server_id
    LIMIT 1
    FOR SHARE OF m;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'official registry changes need a Botiverse or /raft owner or admin' USING ERRCODE = 'ORG07';
  END IF;
  RETURN p_actor_id;
END
$official_app_registry_require_operator$;
--> statement-breakpoint
-- Fail closed rather than form a server -> user lock cycle with account retirement.
CREATE OR REPLACE FUNCTION public.mcp_template_require_manager(p_actor_type text, p_actor_id uuid)
RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $gate$
DECLARE
  -- Botiverse: its human owners and admins and its agent admins.
  c_server CONSTANT uuid := '95f993fa-2a68-4797-b8ae-7beb7d984ada';
  -- /raft: its human owners and admins.
  c_raft_server CONSTANT uuid := 'bccd5969-5c94-498c-9221-625f87d5ca12';
  v_server uuid := c_server;
BEGIN
  IF p_actor_type IS NULL OR p_actor_type NOT IN ('human', 'agent') OR p_actor_id IS NULL THEN
    RAISE EXCEPTION 'actor type and id required' USING ERRCODE = 'RVW01';
  END IF;
  IF p_actor_type = 'human' THEN
    -- The Server to hold, unlocked: Botiverse unless only /raft makes the
    -- person an owner or admin. Locked and rechecked below.
    SELECT m.server_id INTO v_server
      FROM public.server_members m
      JOIN public.servers s ON s.id = m.server_id
      WHERE m.server_id IN (c_server, c_raft_server) AND m.user_id = p_actor_id
        AND m.role IN ('owner', 'admin') AND s.deleted_at IS NULL
      ORDER BY m.server_id
      LIMIT 1;
    v_server := coalesce(v_server, c_server);
  END IF;
  PERFORM 1 FROM public.servers WHERE id = v_server AND deleted_at IS NULL FOR SHARE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'server unavailable' USING ERRCODE = 'RVW07'; END IF;
  IF p_actor_type = 'human' THEN
    PERFORM 1 FROM public.users WHERE id = p_actor_id AND retired_at IS NULL FOR SHARE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'actor unavailable' USING ERRCODE = 'RVW07'; END IF;
    PERFORM 1 FROM public.server_members WHERE server_id = v_server AND user_id = p_actor_id
      AND role IN ('owner', 'admin') FOR SHARE NOWAIT;
  ELSE
    PERFORM 1 FROM public.agents WHERE id = p_actor_id AND server_id = c_server AND deleted_at IS NULL FOR SHARE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'actor unavailable' USING ERRCODE = 'RVW07'; END IF;
    PERFORM 1 FROM public.server_agent_members WHERE server_id = c_server AND agent_id = p_actor_id
      AND role = 'admin' FOR SHARE NOWAIT;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'template management requires a Botiverse administrator, or a /raft owner or admin' USING ERRCODE = 'RVW07'; END IF;
END
$gate$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.app_admin_can_manage_mcp_templates(p_actor_type text, p_actor_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $capability$
  SELECT CASE p_actor_type
    WHEN 'human' THEN EXISTS (
      SELECT 1 FROM public.servers s
      JOIN public.server_members m ON m.server_id = s.id
      JOIN public.users u ON u.id = m.user_id
      WHERE s.id IN ('95f993fa-2a68-4797-b8ae-7beb7d984ada'::uuid, 'bccd5969-5c94-498c-9221-625f87d5ca12'::uuid)
        AND s.deleted_at IS NULL AND u.id = p_actor_id AND u.retired_at IS NULL
        AND m.role IN ('owner', 'admin')
    )
    WHEN 'agent' THEN EXISTS (
      SELECT 1 FROM public.servers s
      JOIN public.server_agent_members m ON m.server_id = s.id
      JOIN public.agents a ON a.id = m.agent_id AND a.server_id = s.id
      WHERE s.id = '95f993fa-2a68-4797-b8ae-7beb7d984ada'::uuid
        AND s.deleted_at IS NULL AND a.id = p_actor_id AND a.deleted_at IS NULL
        AND m.role = 'admin'
    )
    ELSE false
  END
$capability$;
--> statement-breakpoint
-- The pending review summary: the people of 0896 plus /raft's owners and
-- admins; agents as before. The rest of the function is 0896's, unchanged.
CREATE OR REPLACE FUNCTION public.app_admin_review_summary(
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
  -- /raft, the official publisher Server: its owners and admins (people),
  -- and its agents (App Admin narrows those to its named list).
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
      WHERE s.id IN (c_platform_server_id, c_raft_server_id)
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
$app_admin_review_summary$;
