-- Count and revoke only unexpired installation tokens in
-- public.marketplace_approve_permission_review (#proj-stamp:#139).
--
-- Already-expired rows cannot authenticate (verifyAppInstallationCredential
-- requires expires_at > now), so updating them on permission approval inflated
-- revokedTokenCount with thousands of historical rows and scanned past the
-- active slice of idx_oauth_app_installation_tokens_installation.
--
-- Everything else in public.marketplace_approve_permission_review (from 0625)
-- is unchanged: arguments, refusals, source installation resync, outbox rows,
-- and result shape.
CREATE OR REPLACE FUNCTION public.marketplace_approve_permission_review(
  p_client_id uuid,
  p_expected_revision_id uuid,
  p_reviewer_user_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, pg_temp
AS $marketplace_approve_permission_review$
DECLARE
  -- The installation's own events: APP_INSTALLATION_NOTIFICATION_EVENTS
  -- (packages/shared/src/appNotifications.ts), never declared by an App.
  c_installation_events CONSTANT text[] := ARRAY['installation.bot_changed'];
  v_now timestamptz := pg_catalog.now();
  v_client record;
  v_revision record;
  v_install record;
  v_groups_changed boolean;
  v_events_changed boolean;
  v_kept_events jsonb;
  v_next_events jsonb;
  v_changed_install_ids uuid[] := '{}';
  v_rows integer;
  v_synced integer := 0;
  v_revoked integer := 0;
BEGIN
  -- ── Arguments ──────────────────────────────────────────────────────────
  IF p_client_id IS NULL OR p_reviewer_user_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id and p_reviewer_user_id are required' USING ERRCODE = 'RVW01';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_reviewer_user_id AND retired_at IS NULL) THEN
    RAISE EXCEPTION 'unknown reviewer' USING ERRCODE = 'RVW01';
  END IF;

  -- ── The App, locked, with what the reviewer was shown ──────────────────
  -- The server's lock: the App row, only when it is user-managed
  -- (oauthClientIsUserManagedPredicate).
  SELECT c.id, c.server_id, c.client_id AS client_key, c.outbound_pending_revision_id AS pending_revision_id
    INTO v_client
    FROM public.oauth_clients c
    WHERE c.id = p_client_id
      AND c.app_type <> 'slock_builtin'
      AND NOT EXISTS (
        SELECT 1 FROM public.external_app_registrations platform_registration
        WHERE platform_registration.oauth_client_id = c.id
      )
    LIMIT 1
    FOR UPDATE;
  IF NOT FOUND THEN
    IF NOT EXISTS (SELECT 1 FROM public.oauth_clients WHERE id = p_client_id) THEN
      RAISE EXCEPTION 'App not found' USING ERRCODE = 'RVW02';
    END IF;
    RAISE EXCEPTION 'a platform-managed App has no permission review' USING ERRCODE = 'RVW03';
  END IF;
  IF v_client.pending_revision_id IS NULL THEN
    RAISE EXCEPTION 'no permission revision is waiting for review' USING ERRCODE = 'RVW04';
  END IF;
  IF p_expected_revision_id IS NOT NULL AND p_expected_revision_id <> v_client.pending_revision_id THEN
    RAISE EXCEPTION 'the pending permission revision changed since it was shown'
      USING ERRCODE = 'RVW05',
            DETAIL = pg_catalog.jsonb_build_object('pendingRevisionId', v_client.pending_revision_id)::text;
  END IF;

  -- ── The revision ───────────────────────────────────────────────────────
  UPDATE public.oauth_app_permission_revisions r SET
    state = 'active',
    reviewed_by_user_id = p_reviewer_user_id,
    reviewed_at = v_now
  WHERE r.id = v_client.pending_revision_id
    AND r.client_id = v_client.id
    AND r.state = 'pending_review'
  RETURNING r.id, r.revision, r.state, r.requested_groups, r.requested_events
  INTO v_revision;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the pending permission revision is no longer waiting for review' USING ERRCODE = 'RVW04';
  END IF;

  UPDATE public.oauth_clients SET
    outbound_current_revision_id = v_revision.id,
    outbound_pending_revision_id = NULL,
    outbound_current_groups = v_revision.requested_groups,
    outbound_current_events = v_revision.requested_events,
    updated_at = v_now
  WHERE id = v_client.id;

  -- ── The source Server's active installation ────────────────────────────
  -- Read without a lock, then each row written from what was read, as the
  -- server did. Its subscription becomes the revision's events plus the
  -- installation's own events it had (installation.bot_changed), which no
  -- revision lists: the server put them back after this function until now.
  -- With none kept the revision's list goes in as stored; with some, the
  -- union, sorted (byte order) and without duplicates, as the server wrote
  -- it. Changed: the installation's list, sorted, is not the list written
  -- element for element (for events, the list with the kept ones, as
  -- createAppOutboundPermissionRevision compares).
  FOR v_install IN
    SELECT i.id, i.approved_groups, i.grant_revision, i.subscribed_events, i.subscription_revision
      FROM public.oauth_client_installs i
      WHERE i.client_id = v_client.id
        AND i.server_id = v_client.server_id
        AND i.status = 'active'
  LOOP
    v_groups_changed := coalesce(
      (SELECT pg_catalog.jsonb_agg(g.value ORDER BY (g.value #>> '{}') COLLATE "C")
         FROM pg_catalog.jsonb_array_elements(v_install.approved_groups) AS g),
      '[]'::jsonb
    ) IS DISTINCT FROM v_revision.requested_groups;
    SELECT pg_catalog.jsonb_agg(e.value)
      INTO v_kept_events
      FROM pg_catalog.jsonb_array_elements(v_install.subscribed_events) AS e
      WHERE (e.value #>> '{}') = ANY (c_installation_events);
    IF v_kept_events IS NULL THEN
      v_next_events := v_revision.requested_events;
    ELSE
      SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(merged.name) ORDER BY merged.name COLLATE "C")
        INTO v_next_events
        FROM (
          SELECT DISTINCT e.value #>> '{}' AS name
            FROM pg_catalog.jsonb_array_elements(v_revision.requested_events || v_kept_events) AS e
        ) merged;
    END IF;
    v_events_changed := coalesce(
      (SELECT pg_catalog.jsonb_agg(e.value ORDER BY (e.value #>> '{}') COLLATE "C")
         FROM pg_catalog.jsonb_array_elements(v_install.subscribed_events) AS e),
      '[]'::jsonb
    ) IS DISTINCT FROM v_next_events;
    UPDATE public.oauth_client_installs SET
      approved_request_revision_id = v_revision.id,
      approved_groups = v_revision.requested_groups,
      grant_revision = CASE WHEN v_groups_changed THEN v_install.grant_revision + 1 ELSE v_install.grant_revision END,
      subscribed_events = v_next_events,
      subscription_revision = CASE WHEN v_events_changed THEN v_install.subscription_revision + 1 ELSE v_install.subscription_revision END,
      updated_at = v_now
    WHERE id = v_install.id;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_synced := v_synced + v_rows;
    IF v_groups_changed THEN
      v_changed_install_ids := v_changed_install_ids || v_install.id;
    END IF;
  END LOOP;

  -- Installation tokens minted for groups that changed stop working. Only
  -- unexpired rows can still authenticate (verifyAppInstallationCredential
  -- checks expires_at > now), so skip already-expired rows to keep
  -- revokedTokenCount accurate and use idx_oauth_app_installation_tokens_installation.
  IF pg_catalog.cardinality(v_changed_install_ids) > 0 THEN
    UPDATE public.oauth_app_installation_tokens SET
      revoked_at = v_now
    WHERE installation_id = ANY (v_changed_install_ids)
      AND revoked_at IS NULL
      AND expires_at > v_now;
    GET DIAGNOSTICS v_revoked = ROW_COUNT;
  END IF;

  INSERT INTO public.integration_audit_events (
    id, server_id, client_id, event_type, event_category, outcome, source,
    actor_type, actor_id, subject_type, subject_id, target_type, target_id, metadata
  ) VALUES (
    pg_catalog.gen_random_uuid(), v_client.server_id, v_client.id, 'app.outbound_permission_approved', 'scope', 'success', 'api',
    'human', p_reviewer_user_id, 'app', v_client.id, 'app', v_client.id,
    pg_catalog.jsonb_build_object(
      'clientKey', v_client.client_key,
      'revision', v_revision.revision,
      'groupCount', pg_catalog.jsonb_array_length(v_revision.requested_groups),
      'eventCount', pg_catalog.jsonb_array_length(v_revision.requested_events)
    )
  );

  -- What follows outside the database, delivered by the server after the
  -- commit whoever approved (marketplace_review_outbox): every Server the App
  -- is installed on is told its permission updates may have changed.
  INSERT INTO public.marketplace_review_outbox (client_id, kind, server_id, cause)
  SELECT v_client.id, 'permission_updates_changed', installed.server_id, 'app.outbound_permission_approved'
    FROM (SELECT DISTINCT i.server_id FROM public.oauth_client_installs i WHERE i.client_id = v_client.id) installed
    ORDER BY installed.server_id;

  RETURN pg_catalog.jsonb_build_object(
    'revisionId', v_revision.id,
    'revision', v_revision.revision,
    'state', v_revision.state,
    'requestedGroups', v_revision.requested_groups,
    'requestedEvents', v_revision.requested_events,
    'syncedInstallCount', v_synced,
    'revokedTokenCount', v_revoked
  );
END
$marketplace_approve_permission_review$;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.marketplace_approve_permission_review(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
DO $revoke_app_admin$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'app_admin_operator') THEN
    REVOKE ALL PRIVILEGES ON FUNCTION public.marketplace_approve_permission_review(uuid, uuid, uuid) FROM app_admin_operator;
  END IF;
END
$revoke_app_admin$;
