-- App Admin reviews App release notes (#proj-apps:#111, PR 2a;
-- docs/raft-app/release-notes.md). A note of an App installable on other
-- Servers is written `pending_review` (0808); until now nothing could decide
-- it. Three entries for App Admin's role, all SECURITY DEFINER:
--
--   app_admin_list_release_note_reviews   the notes waiting (oldest first) or
--                                         approved now (newest reviewed first)
--   app_admin_decide_release_note_review  approve or reject one (reject: a reason)
--   app_admin_take_down_release_note      an approved one -> withdrawn (a reason)
--
-- Who: every entry, the list included (a waiting note is not public), first
-- runs the review entries' gate, marketplace_review_require_decider (0562):
-- a person who is a Botiverse owner or admin now, the membership row held FOR
-- SHARE before any App or note row; an agent is RVW07 whatever its role. A
-- refused caller learns nothing but RVW01/RVW07.
--
-- Locks, in this order, as the developers' own writes take them
-- (appReleaseNotesService): the membership row (the gate), the App row FOR
-- UPDATE, then the note FOR UPDATE. The note's App is read first without a
-- lock (a note's client_id never changes) and checked again under it.
--
-- A decision writes, in its own transaction:
-- - the note: approve -> `approved`, reject -> `rejected` with reject_reason,
--   both with reviewed_by_* (human, the reviewer) and reviewed_at; take down
--   -> `withdrawn` with withdrawn_at, withdrawn_by_* (the reviewer) and
--   withdraw_reason (the approval's reviewed_by_* stay);
-- - one integration_audit_events row on the App's home Server
--   (app.release_note_approved / _rejected / _taken_down, category
--   registration, metadata clientKey, noteId and the reason);
-- - one marketplace_review_outbox row of the new kind `release_note_decided`
--   (server_id the App's home, release_note_id the note, cause the audit
--   type), which the server's worker delivers to the note's writer: a person
--   gets an Activity notice, an agent an inbox-only notice (no wake).
--
-- Deciding a note that is not waiting (approved, rejected, withdrawn,
-- internal), or taking down one that is not approved, changes nothing and is
-- RVW04, with DETAIL {"state": <its state now>}, as the permission review
-- refuses a revision no longer pending (0564): a repeat of the same decision
-- reads as RVW04 with that decision's state.
--
-- Errors (the review class):
--   RVW01 invalid argument: no note id; decision not approve or reject; a
--         reason with approve; a reject or take-down reason blank after
--         trimming, over 500 characters or with a control character (one
--         line); a list state other than pending_review or approved, or a
--         limit outside 1-200; and the gate's (actor)
--   RVW02 no such note
--   RVW04 the note is not in the state the action needs (DETAIL its state)
--   RVW07 the gate: an agent, or not a Botiverse owner or admin now
--
-- The outbox: release_note_decided joins the kind CHECK, and the new
-- nullable release_note_id is set exactly for it (CHECK). The delivery that
-- knows the kind skips no row; an older server leaves it for one that does
-- (services/marketplaceReviewOutbox.ts reads only its own kinds), so this
-- migration needs that version deployed first (#16933) and must not be rolled
-- back past it.
--
-- The reconciler is redefined in full (contract app-admin-functions-v13):
-- v12 plus the three entries; their two helpers are the owner's only and
-- revoked from App Admin's role by name; app_release_notes stays without any
-- privilege for it (revoked by name too).
--
-- Locks: the column and CHECK changes take a brief ACCESS EXCLUSIVE lock on
-- the small outbox table (validating its rows: about 30 days of decisions);
-- wait at most 2 s for it, and a timeout fails the migration, which is safe
-- to re-run. Rollback: the previous release ignores the new kind and column.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "marketplace_review_outbox" DROP CONSTRAINT "marketplace_review_outbox_kind_valid";--> statement-breakpoint
ALTER TABLE "marketplace_review_outbox" ADD COLUMN "release_note_id" uuid;--> statement-breakpoint
ALTER TABLE "marketplace_review_outbox" ADD CONSTRAINT "marketplace_review_outbox_note_for_release_note" CHECK (("marketplace_review_outbox"."kind" = 'release_note_decided') = ("marketplace_review_outbox"."release_note_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "marketplace_review_outbox" ADD CONSTRAINT "marketplace_review_outbox_kind_valid" CHECK ("marketplace_review_outbox"."kind" IN ('app_bot_removed', 'permission_updates_changed', 'old_home_uninstall', 'release_note_decided'));--> statement-breakpoint
-- A reject or take-down reason as stored: trimmed (JavaScript's trim()
-- whitespace), 1-500 characters, one line (no control character). Anything
-- else is RVW01. Invoker rights, the owner's only (the entries run as it).
CREATE FUNCTION public.app_release_note_review_reason(p_reason text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $app_release_note_review_reason$
DECLARE
  c_space CONSTANT text := E'\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
  v_reason text;
BEGIN
  v_reason := pg_catalog.btrim(coalesce(p_reason, ''), c_space);
  IF pg_catalog.char_length(v_reason) NOT BETWEEN 1 AND 500 OR v_reason ~ '[\x00-\x1F\x7F-\x9F]' THEN
    RAISE EXCEPTION 'reason must be one line of 1 to 500 characters' USING ERRCODE = 'RVW01';
  END IF;
  RETURN v_reason;
END
$app_release_note_review_reason$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.app_release_note_review_reason(text) FROM PUBLIC;--> statement-breakpoint
-- What every decision writes besides the note: its audit event on the App's
-- home Server and the outbox row that tells the note's writer. Invoker
-- rights, the owner's only. Returns the audit event's id.
CREATE FUNCTION public.app_release_note_review_record(
  p_client_id uuid,
  p_server_id uuid,
  p_note_id uuid,
  p_event_type text,
  p_actor_id uuid,
  p_metadata jsonb
) RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, pg_temp
AS $app_release_note_review_record$
DECLARE
  v_audit_id uuid := pg_catalog.gen_random_uuid();
BEGIN
  INSERT INTO public.integration_audit_events (
    id, server_id, client_id, event_type, event_category, outcome, source,
    actor_type, actor_id, subject_type, subject_id, target_type, target_id, metadata
  ) VALUES (
    v_audit_id, p_server_id, p_client_id, p_event_type, 'registration', 'success', 'web',
    'human', p_actor_id, 'app', p_client_id, 'app', p_client_id, p_metadata
  );
  INSERT INTO public.marketplace_review_outbox (client_id, kind, server_id, release_note_id, cause)
  VALUES (p_client_id, 'release_note_decided', p_server_id, p_note_id, p_event_type);
  RETURN v_audit_id;
END
$app_release_note_review_record$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.app_release_note_review_record(uuid, uuid, uuid, text, uuid, jsonb) FROM PUBLIC;--> statement-breakpoint
-- The review lists: at most p_limit (NULL: 50; 1-200) notes in p_state, with
-- their App, writer and reviewer:
--   'pending_review' (NULL means it): the notes waiting, oldest first
--                    (created_at, then id)
--   'approved':      the notes approved now (not withdrawn or taken down),
--                    newest reviewed first (reviewed_at, then id, descending),
--                    so a reviewer reads the text before taking one down
-- Anything else is RVW01, checked after the gate.
-- Result: {"notes": [{noteId, state, clientId, clientKey, appName, appType,
-- homeServerId, homeServerSlug, title, body, createdByType, createdById,
-- createdByName, createdAt, reviewedAt, reviewedByType, reviewedById,
-- reviewedByName}], "hasMore"}. The names are the person's or agent's display
-- name (NULL for a system actor or one gone); the reviewed fields are NULL
-- for a waiting note.
CREATE FUNCTION public.app_admin_list_release_note_reviews(
  p_state text,
  p_limit integer,
  p_actor_type text,
  p_actor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $app_admin_list_release_note_reviews$
DECLARE
  v_state text := coalesce(p_state, 'pending_review');
  v_limit integer := coalesce(p_limit, 50);
  v_ids uuid[];
  v_has_more boolean;
  v_notes jsonb;
BEGIN
  PERFORM public.marketplace_review_require_decider(p_actor_type, p_actor_id);
  IF v_state NOT IN ('pending_review', 'approved') THEN
    RAISE EXCEPTION 'state must be pending_review or approved' USING ERRCODE = 'RVW01';
  END IF;
  IF v_limit NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'limit must be 1 to 200' USING ERRCODE = 'RVW01';
  END IF;
  -- One more than asked, in the list's order, to tell whether there are more.
  IF v_state = 'pending_review' THEN
    SELECT pg_catalog.array_agg(p.id ORDER BY p.created_at, p.id) INTO v_ids
      FROM (
        SELECT n.id, n.created_at FROM public.app_release_notes n
          WHERE n.state = 'pending_review'
          ORDER BY n.created_at, n.id
          LIMIT v_limit + 1
      ) p;
  ELSE
    SELECT pg_catalog.array_agg(p.id ORDER BY p.reviewed_at DESC, p.id DESC) INTO v_ids
      FROM (
        SELECT n.id, n.reviewed_at FROM public.app_release_notes n
          WHERE n.state = 'approved'
          ORDER BY n.reviewed_at DESC, n.id DESC
          LIMIT v_limit + 1
      ) p;
  END IF;
  v_ids := coalesce(v_ids, '{}'::uuid[]);
  v_has_more := pg_catalog.cardinality(v_ids) > v_limit;
  v_ids := v_ids[1:v_limit];

  SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'noteId', n.id,
      'state', n.state,
      'clientId', n.client_id,
      'clientKey', c.client_id,
      'appName', c.name,
      'appType', c.app_type,
      'homeServerId', c.server_id,
      'homeServerSlug', s.slug,
      'title', n.title,
      'body', n.body,
      'createdByType', n.created_by_type,
      'createdById', n.created_by_id,
      'createdByName', CASE n.created_by_type
        WHEN 'human' THEN (SELECT coalesce(u.display_name, u.name) FROM public.users u WHERE u.id = n.created_by_id)
        WHEN 'agent' THEN (SELECT coalesce(a.display_name, a.name) FROM public.agents a WHERE a.id = n.created_by_id)
      END,
      'createdAt', n.created_at,
      'reviewedAt', n.reviewed_at,
      'reviewedByType', n.reviewed_by_type,
      'reviewedById', n.reviewed_by_id,
      'reviewedByName', CASE n.reviewed_by_type
        WHEN 'human' THEN (SELECT coalesce(u.display_name, u.name) FROM public.users u WHERE u.id = n.reviewed_by_id)
        WHEN 'agent' THEN (SELECT coalesce(a.display_name, a.name) FROM public.agents a WHERE a.id = n.reviewed_by_id)
      END
    ) ORDER BY o.ord), '[]'::jsonb)
    INTO v_notes
    FROM pg_catalog.unnest(v_ids) WITH ORDINALITY AS o(id, ord)
    JOIN public.app_release_notes n ON n.id = o.id
    JOIN public.oauth_clients c ON c.id = n.client_id
    LEFT JOIN public.servers s ON s.id = c.server_id;
  RETURN pg_catalog.jsonb_build_object('notes', v_notes, 'hasMore', v_has_more);
END
$app_admin_list_release_note_reviews$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_list_release_note_reviews(text, integer, text, uuid) FROM PUBLIC;--> statement-breakpoint
-- Approve or reject one waiting note (p_decision 'approve' | 'reject'; a
-- reason only with reject). Result: {noteId, clientId, state, reviewedAt,
-- rejectReason, auditEventId}.
CREATE FUNCTION public.app_admin_decide_release_note_review(
  p_note_id uuid,
  p_decision text,
  p_reason text,
  p_actor_type text,
  p_actor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $app_admin_decide_release_note_review$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_reason text;
  v_client_id uuid;
  v_client record;
  v_note record;
  v_event_type text;
  v_audit_id uuid;
BEGIN
  PERFORM public.marketplace_review_require_decider(p_actor_type, p_actor_id);
  IF p_note_id IS NULL OR p_decision IS NULL OR p_decision NOT IN ('approve', 'reject') THEN
    RAISE EXCEPTION 'a note id and a decision of approve or reject are required' USING ERRCODE = 'RVW01';
  END IF;
  IF p_decision = 'approve' AND p_reason IS NOT NULL THEN
    RAISE EXCEPTION 'an approval takes no reason' USING ERRCODE = 'RVW01';
  END IF;
  IF p_decision = 'reject' THEN
    v_reason := public.app_release_note_review_reason(p_reason);
  END IF;

  SELECT n.client_id INTO v_client_id FROM public.app_release_notes n WHERE n.id = p_note_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such release note' USING ERRCODE = 'RVW02';
  END IF;
  SELECT c.id, c.server_id, c.client_id AS client_key INTO v_client
    FROM public.oauth_clients c WHERE c.id = v_client_id FOR UPDATE;
  SELECT n.id, n.state INTO v_note
    FROM public.app_release_notes n WHERE n.id = p_note_id AND n.client_id = v_client_id FOR UPDATE;
  IF v_client.id IS NULL OR v_note.id IS NULL THEN
    RAISE EXCEPTION 'no such release note' USING ERRCODE = 'RVW02';
  END IF;
  IF v_note.state <> 'pending_review' THEN
    RAISE EXCEPTION 'the release note is not waiting for review'
      USING ERRCODE = 'RVW04', DETAIL = pg_catalog.jsonb_build_object('state', v_note.state)::text;
  END IF;

  UPDATE public.app_release_notes SET
    state = CASE p_decision WHEN 'approve' THEN 'approved' ELSE 'rejected' END,
    reject_reason = v_reason,
    reviewed_by_type = 'human',
    reviewed_by_id = p_actor_id,
    reviewed_at = v_now
  WHERE id = p_note_id;

  v_event_type := CASE p_decision WHEN 'approve' THEN 'app.release_note_approved' ELSE 'app.release_note_rejected' END;
  v_audit_id := public.app_release_note_review_record(
    v_client.id, v_client.server_id, p_note_id, v_event_type, p_actor_id,
    pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object('clientKey', v_client.client_key, 'noteId', p_note_id, 'reason', v_reason))
  );
  RETURN pg_catalog.jsonb_build_object(
    'noteId', p_note_id,
    'clientId', v_client.id,
    'state', CASE p_decision WHEN 'approve' THEN 'approved' ELSE 'rejected' END,
    'reviewedAt', v_now,
    'rejectReason', v_reason,
    'auditEventId', v_audit_id
  );
END
$app_admin_decide_release_note_review$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_decide_release_note_review(uuid, text, text, text, uuid) FROM PUBLIC;--> statement-breakpoint
-- Take an approved note down: it becomes `withdrawn` and no Server reads it
-- any more (the developers still list it). A reason is required. Result:
-- {noteId, clientId, state, withdrawnAt, withdrawReason, auditEventId}.
CREATE FUNCTION public.app_admin_take_down_release_note(
  p_note_id uuid,
  p_reason text,
  p_actor_type text,
  p_actor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $app_admin_take_down_release_note$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_reason text;
  v_client_id uuid;
  v_client record;
  v_note record;
  v_audit_id uuid;
BEGIN
  PERFORM public.marketplace_review_require_decider(p_actor_type, p_actor_id);
  IF p_note_id IS NULL THEN
    RAISE EXCEPTION 'a note id is required' USING ERRCODE = 'RVW01';
  END IF;
  v_reason := public.app_release_note_review_reason(p_reason);

  SELECT n.client_id INTO v_client_id FROM public.app_release_notes n WHERE n.id = p_note_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such release note' USING ERRCODE = 'RVW02';
  END IF;
  SELECT c.id, c.server_id, c.client_id AS client_key INTO v_client
    FROM public.oauth_clients c WHERE c.id = v_client_id FOR UPDATE;
  SELECT n.id, n.state INTO v_note
    FROM public.app_release_notes n WHERE n.id = p_note_id AND n.client_id = v_client_id FOR UPDATE;
  IF v_client.id IS NULL OR v_note.id IS NULL THEN
    RAISE EXCEPTION 'no such release note' USING ERRCODE = 'RVW02';
  END IF;
  IF v_note.state <> 'approved' THEN
    RAISE EXCEPTION 'only an approved release note can be taken down'
      USING ERRCODE = 'RVW04', DETAIL = pg_catalog.jsonb_build_object('state', v_note.state)::text;
  END IF;

  UPDATE public.app_release_notes SET
    state = 'withdrawn',
    withdrawn_at = v_now,
    withdrawn_by_type = 'human',
    withdrawn_by_id = p_actor_id,
    withdraw_reason = v_reason
  WHERE id = p_note_id;

  v_audit_id := public.app_release_note_review_record(
    v_client.id, v_client.server_id, p_note_id, 'app.release_note_taken_down', p_actor_id,
    pg_catalog.jsonb_build_object('clientKey', v_client.client_key, 'noteId', p_note_id, 'reason', v_reason)
  );
  RETURN pg_catalog.jsonb_build_object(
    'noteId', p_note_id,
    'clientId', v_client.id,
    'state', 'withdrawn',
    'withdrawnAt', v_now,
    'withdrawReason', v_reason,
    'auditEventId', v_audit_id
  );
END
$app_admin_take_down_release_note$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_take_down_release_note(uuid, text, text, uuid) FROM PUBLIC;--> statement-breakpoint
-- The reconciler in full (it is redefined whole each time): v12 plus the
-- three release note review entries, with their two helpers revoked by name,
-- and no privilege on app_release_notes.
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
  VALUES ('app-admin-functions-v13', '0818_app_release_note_review', pg_catalog.clock_timestamp(), current_user)
  ON CONFLICT (contract_key) DO UPDATE SET
    migration_tag = EXCLUDED.migration_tag,
    applied_at = EXCLUDED.applied_at,
    applied_by = EXCLUDED.applied_by;
  RETURN true;
END
$reconcile_app_admin_privileges$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.reconcile_app_admin_privileges() FROM PUBLIC;
