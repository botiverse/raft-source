-- App Admin moves an App's home Server (#proj-apps:#90).
--
-- An App's home is `oauth_clients.server_id`: the Server whose owners and
-- admins manage it in Raft, whose installation is its source installation,
-- and whose audit log its own changes land in. A human Botiverse owner or
-- admin can now move a shared or listed App (third_party_global) to another
-- Server that already has it installed, in two steps through App Admin:
--
--   app_admin_preview_move_home_server  what would change, and a fingerprint
--   app_admin_move_home_server          the move, given that fingerprint
--
-- Both run the review entries' gate first (marketplace_review_require_decider:
-- human, current Botiverse owner or admin, membership row held FOR SHARE).
--
-- Rules (artin, #proj-apps:#90):
-- - Installations on other Servers are untouched.
-- - The installation on the old home: `keep` leaves it as an ordinary
--   installation (its grants, consents and tokens keep working); `remove`
--   queues Raft's own uninstall for it (a marketplace_review_outbox row of the
--   new kind `old_home_uninstall`, naming the installation in its new
--   `install_id`, which the server's worker runs through oauthService's
--   uninstall, the one a person's uninstall and the closed-server purge use,
--   only while that installation is still the one there), so revocation and
--   cleanup are the normal ones.
-- - Manager: each one stays when they are on the target Server, otherwise
--   the target Server's owner takes their place. Concretely:
--   `created_by_user_id` stays when that person is a member (not a guest, not
--   retired) of the target, else becomes the target's owner; each active
--   `oauth_client_maintainers` row stays when its agent belongs to the target
--   (an agent belongs to one Server, so an old-home agent never does) or its
--   person is a member there, else it is revoked; when no active owner row
--   would remain (revoked, or none to begin with), the target's owner becomes
--   owner: a row of theirs the move keeps is promoted, else a human owner row
--   is added; `owner_agent_id`
--   (the owner's compatibility shadow) stays only with its agent.
-- - The target must have an active installation already (MVH03): the move
--   never decides permissions for that Server's admins.
--
-- Also moved: the App's live key aliases (oauth_client_key_aliases with this
-- client_id) take the new home as source_server_id, so a later deletion's
-- tombstones belong to the home at deletion, as the current key's does.
-- raft_apps.server_id follows through its trigger. Left as they are: share
-- links, Official App auto-install states (keyed by the installing Server),
-- other installations, past audit events, and the App's credentials (client
-- secret, webhook signing secret): whoever saw them on the old home can still
-- act as the App, which the preview says, suggesting a rotation from the new
-- home; the move never rotates them (the running App needs them).
--
-- Refused: no such App (RVW02); built-in or platform-managed (RVW03); not
-- third_party_global, in the official registry, or with an open publish or
-- offline review (RVW04); a stale fingerprint (RVW05); no open normal Server
-- with that slug (MVH01); already its home (MVH02); no active installation on
-- the target (MVH03); the target's owner (servers.owner_id) retired or not a
-- non-guest member there, so the manager rule would hand the App to nobody
-- (MVH04). Invalid arguments are RVW01, the gate RVW01/RVW07.
--
-- The reconciler is redefined in full (contract app-admin-functions-v12): App
-- Admin's role executes the two entries; the plan and describe bodies are the
-- owner's only and revoked from it by name.
--
-- Locks: the column and CHECK changes take a brief ACCESS EXCLUSIVE lock on
-- the small outbox table (bounded by lock_timeout); the functions take none
-- here. At run time the move locks the App row FOR UPDATE before the
-- installations; a person's uninstall takes the App row FOR KEY SHARE before
-- its installation (oauthService), so the two queue instead of deadlocking.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "marketplace_review_outbox" DROP CONSTRAINT "marketplace_review_outbox_kind_valid";--> statement-breakpoint
ALTER TABLE "marketplace_review_outbox" ADD COLUMN "install_id" uuid;--> statement-breakpoint
ALTER TABLE "marketplace_review_outbox" ADD CONSTRAINT "marketplace_review_outbox_install_for_old_home" CHECK (("marketplace_review_outbox"."kind" = 'old_home_uninstall') = ("marketplace_review_outbox"."install_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "marketplace_review_outbox" ADD CONSTRAINT "marketplace_review_outbox_kind_valid" CHECK ("marketplace_review_outbox"."kind" IN ('app_bot_removed', 'permission_updates_changed', 'old_home_uninstall'));--> statement-breakpoint
-- The plan: what a move of the App to the target would change, as a basis
-- (every fact the move acts on) and its fingerprint (sha256 of the basis).
-- With p_lock it first locks what the move writes or depends on, in this
-- order: the App row, the target Server row (FOR SHARE: it can't close under
-- the move), both installations, the active maintainer rows, the target
-- memberships the manager rule reads (FOR SHARE). Refusals as in the header.
-- Invoker rights, the owner's only: it runs as the owner inside the entries.
CREATE FUNCTION public.oauth_client_move_home_plan(
  p_client_id uuid,
  p_target_server_slug text,
  p_old_home_install text,
  p_lock boolean
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, pg_temp
AS $oauth_client_move_home_plan$
DECLARE
  v_slug text := pg_catalog.lower(pg_catalog.btrim(p_target_server_slug));
  v_home uuid;
  v_client_key text;
  v_app_type text;
  v_publish_status text;
  v_created_by uuid;
  v_owner_agent uuid;
  v_to uuid;
  v_to_kind text;
  v_to_owner uuid;
  v_to_deleted timestamptz;
  v_target_install uuid;
  v_target_install_status text;
  v_old_install uuid;
  v_old_install_status text;
  v_creator_after uuid;
  v_creator_reason text;
  v_owner_agent_after uuid;
  v_maintainers jsonb := '[]'::jsonb;
  v_owner_revoked boolean := false;
  v_owner_stays boolean := false;
  v_new_owner_reason text;
  v_promote uuid;
  v_aliases jsonb;
  v_basis jsonb;
  v_m record;
  v_stays boolean;
BEGIN
  IF p_client_id IS NULL OR v_slug IS NULL OR v_slug = ''
     OR p_old_home_install IS NULL OR p_old_home_install NOT IN ('keep', 'remove') THEN
    RAISE EXCEPTION 'the App, the target Server''s slug and keep or remove for the old home''s installation are required' USING ERRCODE = 'RVW01';
  END IF;

  IF p_lock THEN
    PERFORM 1 FROM public.oauth_clients WHERE id = p_client_id FOR UPDATE;
  END IF;
  SELECT c.server_id, c.client_id, c.app_type, c.publish_status, c.created_by_user_id, c.owner_agent_id
    INTO v_home, v_client_key, v_app_type, v_publish_status, v_created_by, v_owner_agent
    FROM public.oauth_clients c WHERE c.id = p_client_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such App' USING ERRCODE = 'RVW02';
  END IF;
  IF v_app_type = 'slock_builtin'
     OR EXISTS (SELECT 1 FROM public.external_app_registrations r WHERE r.oauth_client_id = p_client_id) THEN
    RAISE EXCEPTION 'built-in and platform-managed Apps have no home Server to move' USING ERRCODE = 'RVW03';
  END IF;
  IF v_app_type <> 'third_party_global' THEN
    RAISE EXCEPTION 'only a shared or listed App can move its home Server: a Server-only App is usable on its own Server alone' USING ERRCODE = 'RVW04';
  END IF;
  IF EXISTS (SELECT 1 FROM public.official_app_registry r WHERE r.oauth_client_id = p_client_id) THEN
    RAISE EXCEPTION 'an App in the official registry is published from its home Server and can''t move' USING ERRCODE = 'RVW04';
  END IF;
  IF v_publish_status IN ('publish_requested', 'in_review', 'unpublish_requested') THEN
    RAISE EXCEPTION 'an App with an open publish or offline review can''t move until it is decided' USING ERRCODE = 'RVW04';
  END IF;

  IF p_lock THEN
    PERFORM 1 FROM public.servers WHERE slug = v_slug FOR SHARE;
  END IF;
  SELECT s.id, s.kind, s.owner_id, s.deleted_at INTO v_to, v_to_kind, v_to_owner, v_to_deleted
    FROM public.servers s WHERE s.slug = v_slug;
  IF NOT FOUND OR v_to_deleted IS NOT NULL OR v_to_kind <> 'normal' THEN
    RAISE EXCEPTION 'no open Server has this slug' USING ERRCODE = 'MVH01';
  END IF;
  IF v_to = v_home THEN
    RAISE EXCEPTION 'the App''s home is already this Server' USING ERRCODE = 'MVH02',
      DETAIL = pg_catalog.jsonb_build_object('currentHomeServerId', v_home)::text;
  END IF;

  IF p_lock THEN
    PERFORM 1 FROM public.oauth_client_installs
      WHERE client_id = p_client_id AND server_id IN (v_home, v_to) ORDER BY id FOR UPDATE;
  END IF;
  SELECT i.id, i.status INTO v_target_install, v_target_install_status
    FROM public.oauth_client_installs i WHERE i.client_id = p_client_id AND i.server_id = v_to;
  IF v_target_install IS NULL OR v_target_install_status <> 'active' THEN
    RAISE EXCEPTION 'the App has no active installation on the target Server: install it there first' USING ERRCODE = 'MVH03';
  END IF;
  SELECT i.id, i.status INTO v_old_install, v_old_install_status
    FROM public.oauth_client_installs i WHERE i.client_id = p_client_id AND i.server_id = v_home;

  IF p_lock THEN
    PERFORM 1 FROM public.oauth_client_maintainers
      WHERE client_id = p_client_id AND revoked_at IS NULL ORDER BY id FOR UPDATE;
    PERFORM 1 FROM public.server_members m
      WHERE m.server_id = v_to
        AND m.user_id IN (
          SELECT v_created_by
          UNION SELECT v_to_owner
          UNION SELECT mt.user_id FROM public.oauth_client_maintainers mt
            WHERE mt.client_id = p_client_id AND mt.revoked_at IS NULL AND mt.user_id IS NOT NULL
        )
      ORDER BY m.user_id FOR SHARE;
  END IF;

  -- The target's owner is who the manager rule hands the App to: they must be
  -- able to manage it there (a non-guest member, not retired).
  IF NOT EXISTS (
    SELECT 1 FROM public.server_members m JOIN public.users u ON u.id = m.user_id
    WHERE m.server_id = v_to AND m.user_id = v_to_owner AND m.role <> 'guest' AND u.retired_at IS NULL
  ) THEN
    RAISE EXCEPTION 'the target Server has no usable owner to manage the App' USING ERRCODE = 'MVH04',
      DETAIL = pg_catalog.jsonb_build_object('targetOwnerUserId', v_to_owner)::text;
  END IF;

  -- A person stays when they are a member of the target (not a guest, not retired).
  IF EXISTS (
    SELECT 1 FROM public.server_members m JOIN public.users u ON u.id = m.user_id
    WHERE m.server_id = v_to AND m.user_id = v_created_by AND m.role <> 'guest' AND u.retired_at IS NULL
  ) THEN
    v_creator_after := v_created_by;
    v_creator_reason := 'member_of_target';
  ELSE
    v_creator_after := v_to_owner;
    v_creator_reason := 'not_member_of_target';
  END IF;

  FOR v_m IN
    SELECT mt.id, mt.principal_type, mt.agent_id, mt.user_id, mt.role
    FROM public.oauth_client_maintainers mt
    WHERE mt.client_id = p_client_id AND mt.revoked_at IS NULL
    ORDER BY mt.role, mt.id
  LOOP
    IF v_m.principal_type = 'agent' THEN
      v_stays := EXISTS (
        SELECT 1 FROM public.agents a WHERE a.id = v_m.agent_id AND a.server_id = v_to AND a.deleted_at IS NULL
      );
    ELSE
      v_stays := EXISTS (
        SELECT 1 FROM public.server_members m JOIN public.users u ON u.id = m.user_id
        WHERE m.server_id = v_to AND m.user_id = v_m.user_id AND m.role <> 'guest' AND u.retired_at IS NULL
      );
    END IF;
    IF v_m.role = 'owner' THEN
      IF v_stays THEN v_owner_stays := true; ELSE v_owner_revoked := true; END IF;
    END IF;
    v_maintainers := v_maintainers || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'id', v_m.id,
      'principalType', v_m.principal_type,
      'principalId', COALESCE(v_m.agent_id, v_m.user_id),
      'role', v_m.role,
      'stays', v_stays,
      'reason', CASE
        WHEN v_m.principal_type = 'agent' AND v_stays THEN 'agent_on_target'
        WHEN v_m.principal_type = 'agent' THEN 'agent_not_on_target'
        WHEN v_stays THEN 'member_of_target'
        ELSE 'not_member_of_target'
      END
    ));
  END LOOP;

  IF v_owner_agent IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.agents a WHERE a.id = v_owner_agent AND a.server_id = v_to AND a.deleted_at IS NULL
  ) THEN
    v_owner_agent_after := v_owner_agent;
  END IF;

  -- No active owner row once the move is done (the owner can't follow, or
  -- there was none: an App that only ever had owner_agent_id, or whose owner
  -- row was revoked earlier): the target's owner becomes its owner.
  IF NOT v_owner_stays THEN
    v_new_owner_reason := CASE WHEN v_owner_revoked THEN 'owner_not_on_target' ELSE 'no_owner_row' END;
    -- A row of theirs the move keeps (a rotate row: they are a member) is
    -- promoted to owner, so they don't end with two active rows.
    SELECT (e->>'id')::uuid INTO v_promote
      FROM pg_catalog.jsonb_array_elements(v_maintainers) e
      WHERE e->>'principalType' = 'human' AND (e->>'principalId')::uuid = v_to_owner AND (e->>'stays')::boolean
      ORDER BY e->>'id' LIMIT 1;
  END IF;

  SELECT COALESCE(pg_catalog.jsonb_agg(a.key ORDER BY a.key), '[]'::jsonb) INTO v_aliases
    FROM public.oauth_client_key_aliases a WHERE a.client_id = p_client_id;

  v_basis := pg_catalog.jsonb_build_object(
    'clientId', p_client_id,
    'clientKey', v_client_key,
    'publishStatus', v_publish_status,
    'fromServerId', v_home,
    'toServerId', v_to,
    'targetOwnerUserId', v_to_owner,
    'oldHomeInstall', p_old_home_install,
    'oldHomeInstallationId', v_old_install,
    'oldHomeInstallationStatus', v_old_install_status,
    'targetInstallationId', v_target_install,
    'createdByUserId', pg_catalog.jsonb_build_object('before', v_created_by, 'after', v_creator_after, 'reason', v_creator_reason),
    'ownerAgentId', pg_catalog.jsonb_build_object('before', v_owner_agent, 'after', v_owner_agent_after),
    'maintainers', v_maintainers,
    'newOwnerUserId', CASE WHEN v_new_owner_reason IS NOT NULL THEN v_to_owner END,
    'newOwnerReason', v_new_owner_reason,
    'newOwnerPromotedMaintainerId', v_promote,
    'keyAliases', v_aliases
  );
  RETURN pg_catalog.jsonb_build_object(
    'basis', v_basis,
    'fingerprint', pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_basis::text, 'UTF8')), 'hex')
  );
END
$oauth_client_move_home_plan$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.oauth_client_move_home_plan(uuid, text, text, boolean) FROM PUBLIC;--> statement-breakpoint
-- What a plan means, for the person deciding: the plan, the names behind its
-- ids, what the old home's installation holds now, what is left untouched,
-- and a plain summary. Read-only; the owner's only.
CREATE FUNCTION public.oauth_client_move_home_describe(p_plan jsonb) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, pg_temp
AS $oauth_client_move_home_describe$
DECLARE
  v_b jsonb := p_plan->'basis';
  v_client uuid := (v_b->>'clientId')::uuid;
  v_from uuid := (v_b->>'fromServerId')::uuid;
  v_to uuid := (v_b->>'toServerId')::uuid;
  v_old_install uuid := (v_b->>'oldHomeInstallationId')::uuid;
  v_target_install uuid := (v_b->>'targetInstallationId')::uuid;
  v_choice text := v_b->>'oldHomeInstall';
  v_from_server jsonb;
  v_to_server jsonb;
  v_from_label text;
  v_to_label text;
  v_app jsonb;
  v_grants integer := 0;
  v_tokens integer := 0;
  v_consents integer := 0;
  v_bot boolean := false;
  v_other_installs integer;
  v_share_links integer;
  v_auto_states integer;
  v_text_current boolean;
  v_maintainers jsonb;
  v_summary text[] := ARRAY[]::text[];
  v_creator_before jsonb;
  v_creator_after jsonb;
  v_owner_agent_before jsonb;
  v_owner_agent_after jsonb;
  v_new_owner jsonb;
  v_m jsonb;
  v_alias_count integer := pg_catalog.jsonb_array_length(v_b->'keyAliases');
  v_webhook boolean;
BEGIN
  SELECT pg_catalog.jsonb_build_object('id', s.id, 'slug', s.slug, 'name', s.name, 'closed', s.deleted_at IS NOT NULL)
    INTO v_from_server FROM public.servers s WHERE s.id = v_from;
  SELECT pg_catalog.jsonb_build_object('id', s.id, 'slug', s.slug, 'name', s.name, 'ownerUserId', s.owner_id)
    INTO v_to_server FROM public.servers s WHERE s.id = v_to;
  v_from_label := '/' || (v_from_server->>'slug');
  v_to_label := '/' || (v_to_server->>'slug');
  SELECT pg_catalog.jsonb_build_object('id', c.id, 'clientKey', c.client_id, 'name', c.name),
         i.confirmed_text_revision_id IS NOT DISTINCT FROM c.text_current_revision_id
    INTO v_app, v_text_current
    FROM public.oauth_clients c
    JOIN public.oauth_client_installs i ON i.id = v_target_install
    WHERE c.id = v_client;

  IF v_old_install IS NOT NULL THEN
    SELECT pg_catalog.count(*) INTO v_grants FROM public.oauth_grants g
      WHERE g.client_id = v_client AND g.server_id = v_from AND g.revoked_at IS NULL;
    SELECT pg_catalog.count(*) INTO v_tokens FROM public.oauth_access_tokens t
      WHERE t.client_id = v_client AND t.server_id = v_from AND t.revoked_at IS NULL AND t.expires_at > pg_catalog.now();
    SELECT pg_catalog.count(*) INTO v_consents FROM public.oauth_user_consents uc
      WHERE uc.client_id = v_client AND uc.server_id = v_from AND uc.revoked_at IS NULL;
    v_bot := EXISTS (SELECT 1 FROM public.app_bot_bindings b WHERE b.install_id = v_old_install AND b.state = 'active');
  END IF;
  SELECT pg_catalog.count(*) INTO v_other_installs FROM public.oauth_client_installs i
    WHERE i.client_id = v_client AND i.server_id NOT IN (v_from, v_to);
  SELECT pg_catalog.count(*) INTO v_share_links FROM public.oauth_client_share_links l
    WHERE l.client_id = v_client AND l.revoked_at IS NULL;
  SELECT pg_catalog.count(*) INTO v_auto_states FROM public.official_app_auto_install_states st
    WHERE st.client_id = v_client;
  v_webhook := EXISTS (SELECT 1 FROM public.oauth_app_webhook_configs w WHERE w.client_id = v_client);

  SELECT pg_catalog.jsonb_build_object('userId', u.id, 'name', COALESCE(u.display_name, u.name))
    INTO v_creator_before FROM public.users u WHERE u.id = (v_b->'createdByUserId'->>'before')::uuid;
  SELECT pg_catalog.jsonb_build_object('userId', u.id, 'name', COALESCE(u.display_name, u.name))
    INTO v_creator_after FROM public.users u WHERE u.id = (v_b->'createdByUserId'->>'after')::uuid;
  SELECT pg_catalog.jsonb_build_object('agentId', a.id, 'name', COALESCE(a.display_name, a.name))
    INTO v_owner_agent_before FROM public.agents a WHERE a.id = (v_b->'ownerAgentId'->>'before')::uuid;
  SELECT pg_catalog.jsonb_build_object('agentId', a.id, 'name', COALESCE(a.display_name, a.name))
    INTO v_owner_agent_after FROM public.agents a WHERE a.id = (v_b->'ownerAgentId'->>'after')::uuid;
  SELECT pg_catalog.jsonb_build_object('userId', u.id, 'name', COALESCE(u.display_name, u.name))
    INTO v_new_owner FROM public.users u WHERE u.id = (v_b->>'newOwnerUserId')::uuid;
  SELECT COALESCE(pg_catalog.jsonb_agg(e || pg_catalog.jsonb_build_object('name', COALESCE(
      (SELECT COALESCE(a.display_name, a.name) FROM public.agents a WHERE e->>'principalType' = 'agent' AND a.id = (e->>'principalId')::uuid),
      (SELECT COALESCE(u.display_name, u.name) FROM public.users u WHERE e->>'principalType' = 'human' AND u.id = (e->>'principalId')::uuid)
    )) ORDER BY e->>'role', e->>'id'), '[]'::jsonb)
    INTO v_maintainers FROM pg_catalog.jsonb_array_elements(v_b->'maintainers') e;

  v_summary := v_summary || pg_catalog.format(
    'Home Server: %s → %s. Owners and admins of %s manage the App in Raft from now on; those of %s no longer do.',
    v_from_label, v_to_label, v_to_label, v_from_label);
  IF v_b->'createdByUserId'->>'reason' = 'member_of_target' THEN
    v_summary := v_summary || pg_catalog.format('Created by: %s stays (a member of %s).', v_creator_before->>'name', v_to_label);
  ELSE
    v_summary := v_summary || pg_catalog.format('Created by: %s → %s, the owner of %s (%s is not a member of %s).',
      COALESCE(v_creator_before->>'name', 'nobody'), v_creator_after->>'name', v_to_label, COALESCE(v_creator_before->>'name', 'nobody'), v_to_label);
  END IF;
  FOR v_m IN SELECT e FROM pg_catalog.jsonb_array_elements(v_maintainers) e LOOP
    IF (v_m->>'stays')::boolean THEN
      v_summary := v_summary || pg_catalog.format('App %s %s stays (on %s).', v_m->>'role', v_m->>'name', v_to_label);
    ELSIF v_m->>'principalType' = 'agent' THEN
      v_summary := v_summary || pg_catalog.format('App %s %s is removed: it is an agent of another Server and can''t act on %s.', v_m->>'role', v_m->>'name', v_to_label);
    ELSE
      v_summary := v_summary || pg_catalog.format('App %s %s is removed: not a member of %s.', v_m->>'role', v_m->>'name', v_to_label);
    END IF;
  END LOOP;
  IF v_new_owner IS NOT NULL THEN
    v_summary := v_summary || pg_catalog.format('%s, the owner of %s, becomes the App''s owner%s%s.', v_new_owner->>'name', v_to_label,
      CASE WHEN v_b->>'newOwnerReason' = 'no_owner_row' THEN ' (it has no owner row now)' ELSE '' END,
      CASE WHEN v_b->>'newOwnerPromotedMaintainerId' IS NOT NULL THEN '; their rotate row is promoted to owner' ELSE '' END);
  END IF;
  IF v_old_install IS NULL THEN
    v_summary := v_summary || pg_catalog.format('There is no installation on %s.', v_from_label);
  ELSIF v_choice = 'keep' THEN
    v_summary := v_summary || pg_catalog.format(
      'The installation on %s stays as an ordinary installation: its %s grants, %s live tokens and %s consents keep working.',
      v_from_label, v_grants, v_tokens, v_consents);
  ELSE
    v_summary := v_summary || pg_catalog.format(
      'The installation on %s is uninstalled within seconds of the move, by Raft''s uninstall: its %s grants, %s live tokens and %s consents are revoked%s.',
      v_from_label, v_grants, v_tokens, v_consents, CASE WHEN v_bot THEN ' and its Bot removed' ELSE '' END);
  END IF;
  v_summary := v_summary || pg_catalog.format(
    'The installation on %s stays as it is (its approved permissions%s).',
    v_to_label, CASE WHEN v_text_current THEN ' and confirmed text' ELSE '; it has not confirmed the App''s current text yet' END);
  IF v_other_installs > 0 THEN
    v_summary := v_summary || pg_catalog.format('Installations on %s other Servers are untouched.', v_other_installs);
  END IF;
  IF v_alias_count > 0 THEN
    v_summary := v_summary || pg_catalog.format('Its %s old client ids move with it: if the App is deleted, %s may reuse them.', v_alias_count, v_to_label);
  END IF;
  v_summary := v_summary || pg_catalog.format(
    'Not rotated: the App''s client secret%s. Whoever saw %s on %s (its managers there) can still act as the App; rotate %s from %s after the move if they shouldn''t.',
    CASE WHEN v_webhook THEN ' and webhook signing secret' ELSE '' END,
    CASE WHEN v_webhook THEN 'them' ELSE 'it' END, v_from_label,
    CASE WHEN v_webhook THEN 'them' ELSE 'it' END, v_to_label);

  RETURN pg_catalog.jsonb_build_object(
    'fingerprint', p_plan->>'fingerprint',
    'plan', v_b,
    'app', v_app,
    'homeServer', pg_catalog.jsonb_build_object('from', v_from_server, 'to', v_to_server),
    'managers', pg_catalog.jsonb_build_object(
      'createdBy', pg_catalog.jsonb_build_object('before', v_creator_before, 'after', v_creator_after, 'reason', v_b->'createdByUserId'->>'reason'),
      'ownerAgent', pg_catalog.jsonb_build_object('before', v_owner_agent_before, 'after', v_owner_agent_after),
      'maintainers', v_maintainers,
      'newOwner', v_new_owner,
      'newOwnerReason', v_b->>'newOwnerReason',
      'newOwnerPromotedMaintainerId', v_b->>'newOwnerPromotedMaintainerId'
    ),
    'oldHomeInstallation', pg_catalog.jsonb_build_object(
      'id', v_old_install,
      'status', v_b->>'oldHomeInstallationStatus',
      'choice', v_choice,
      'effect', CASE WHEN v_old_install IS NULL THEN 'none' WHEN v_choice = 'keep' THEN 'kept_as_ordinary_installation' ELSE 'uninstalled_after_move' END,
      'liveGrantCount', v_grants,
      'liveTokenCount', v_tokens,
      'liveConsentCount', v_consents,
      'activeBot', v_bot
    ),
    'targetInstallation', pg_catalog.jsonb_build_object('id', v_target_install, 'confirmedCurrentText', v_text_current),
    'untouched', pg_catalog.jsonb_build_object(
      'otherInstallationCount', v_other_installs,
      'activeShareLinkCount', v_share_links,
      'autoInstallStateCount', v_auto_states
    ),
    'keyAliases', v_b->'keyAliases',
    'credentials', pg_catalog.jsonb_build_object(
      'rotated', false,
      'clientSecret', true,
      'webhookSigningSecret', v_webhook
    ),
    'summary', pg_catalog.to_jsonb(v_summary)
  );
END
$oauth_client_move_home_describe$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.oauth_client_move_home_describe(jsonb) FROM PUBLIC;--> statement-breakpoint
-- App Admin's preview: the gate, then the plan without locks, described.
-- Changes nothing.
CREATE FUNCTION public.app_admin_preview_move_home_server(
  p_client_id uuid,
  p_target_server_slug text,
  p_old_home_install text,
  p_actor_type text,
  p_actor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $app_admin_preview_move_home_server$
BEGIN
  PERFORM public.marketplace_review_require_decider(p_actor_type, p_actor_id);
  RETURN public.oauth_client_move_home_describe(
    public.oauth_client_move_home_plan(p_client_id, p_target_server_slug, p_old_home_install, false)
  );
END
$app_admin_preview_move_home_server$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_preview_move_home_server(uuid, text, text, text, uuid) FROM PUBLIC;--> statement-breakpoint
-- App Admin's move: the gate, the plan under its locks, the fingerprint the
-- person was shown (RVW05 with DETAIL {"fingerprint", "currentHomeServerId"}
-- when anything it covers changed), then in this transaction: the App row
-- (home, created_by_user_id, owner_agent_id), the maintainer rows, the key
-- aliases, the outbox rows (old_home_uninstall when `remove` and there is an
-- installation, then permission_updates_changed for both Servers) and an
-- app.home_server_moved audit event on each of the two Servers. A repeat
-- after success is refused (MVH02, or RVW05) and changes nothing.
CREATE FUNCTION public.app_admin_move_home_server(
  p_client_id uuid,
  p_target_server_slug text,
  p_old_home_install text,
  p_fingerprint text,
  p_actor_type text,
  p_actor_id uuid,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $app_admin_move_home_server$
DECLARE
  c_space CONSTANT text := E'\t\n\v\f\r                  　﻿';
  v_now timestamptz := pg_catalog.now();
  v_reason text;
  v_plan jsonb;
  v_preview jsonb;
  v_b jsonb;
  v_from uuid;
  v_to uuid;
  v_new_owner uuid;
  v_revoked uuid[];
  v_uninstall boolean;
  v_correlation text := pg_catalog.gen_random_uuid()::text;
  v_audit_to uuid := pg_catalog.gen_random_uuid();
  v_audit_from uuid := pg_catalog.gen_random_uuid();
  v_metadata jsonb;
  v_alias_count integer;
BEGIN
  PERFORM public.marketplace_review_require_decider(p_actor_type, p_actor_id);
  v_reason := pg_catalog.btrim(p_reason, c_space);
  IF p_fingerprint IS NULL OR v_reason IS NULL OR pg_catalog.length(v_reason) NOT BETWEEN 1 AND 500
     OR v_reason ~ '[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]' THEN
    RAISE EXCEPTION 'the preview''s fingerprint and a reason (1 to 500 characters) are required' USING ERRCODE = 'RVW01';
  END IF;

  v_plan := public.oauth_client_move_home_plan(p_client_id, p_target_server_slug, p_old_home_install, true);
  v_b := v_plan->'basis';
  v_from := (v_b->>'fromServerId')::uuid;
  v_to := (v_b->>'toServerId')::uuid;
  IF v_plan->>'fingerprint' <> p_fingerprint THEN
    RAISE EXCEPTION 'the App changed since the preview: preview it again' USING ERRCODE = 'RVW05',
      DETAIL = pg_catalog.jsonb_build_object('fingerprint', v_plan->>'fingerprint', 'currentHomeServerId', v_from)::text;
  END IF;
  -- Described before anything changes: the counts are the old home's as they were.
  v_preview := public.oauth_client_move_home_describe(v_plan);

  UPDATE public.oauth_clients
    SET server_id = v_to,
        created_by_user_id = (v_b->'createdByUserId'->>'after')::uuid,
        owner_agent_id = (v_b->'ownerAgentId'->>'after')::uuid,
        updated_at = v_now
    WHERE id = p_client_id;

  SELECT COALESCE(pg_catalog.array_agg((e->>'id')::uuid ORDER BY e->>'id'), ARRAY[]::uuid[]) INTO v_revoked
    FROM pg_catalog.jsonb_array_elements(v_b->'maintainers') e WHERE NOT (e->>'stays')::boolean;
  UPDATE public.oauth_client_maintainers SET revoked_at = v_now WHERE id = ANY (v_revoked);
  v_new_owner := (v_b->>'newOwnerUserId')::uuid;
  IF v_new_owner IS NOT NULL AND v_b->>'newOwnerPromotedMaintainerId' IS NOT NULL THEN
    UPDATE public.oauth_client_maintainers
      SET role = 'owner', assigned_by_type = 'human', assigned_by_id = p_actor_id, assigned_by_authority = NULL, assigned_at = v_now
      WHERE id = (v_b->>'newOwnerPromotedMaintainerId')::uuid;
  ELSIF v_new_owner IS NOT NULL THEN
    INSERT INTO public.oauth_client_maintainers (
      id, client_id, principal_type, user_id, role, assigned_by_type, assigned_by_id, assigned_at
    ) VALUES (
      pg_catalog.gen_random_uuid(), p_client_id, 'human', v_new_owner, 'owner', 'human', p_actor_id, v_now
    );
  END IF;

  UPDATE public.oauth_client_key_aliases SET source_server_id = v_to WHERE client_id = p_client_id;
  GET DIAGNOSTICS v_alias_count = ROW_COUNT;

  v_uninstall := p_old_home_install = 'remove' AND v_b->>'oldHomeInstallationId' IS NOT NULL;
  IF v_uninstall THEN
    INSERT INTO public.marketplace_review_outbox (client_id, kind, server_id, install_id, cause)
      VALUES (p_client_id, 'old_home_uninstall', v_from, (v_b->>'oldHomeInstallationId')::uuid, 'app.home_server_moved');
  END IF;
  INSERT INTO public.marketplace_review_outbox (client_id, kind, server_id, cause)
    VALUES (p_client_id, 'permission_updates_changed', v_from, 'app.home_server_moved'),
           (p_client_id, 'permission_updates_changed', v_to, 'app.home_server_moved');

  v_metadata := pg_catalog.jsonb_build_object(
    'clientKey', v_b->>'clientKey',
    'fromServerId', v_from,
    'toServerId', v_to,
    'oldHomeInstall', p_old_home_install,
    'oldHomeInstallationId', v_b->>'oldHomeInstallationId',
    'previousCreatedByUserId', v_b->'createdByUserId'->>'before',
    'createdByUserId', v_b->'createdByUserId'->>'after',
    'previousOwnerAgentId', v_b->'ownerAgentId'->>'before',
    'ownerAgentId', v_b->'ownerAgentId'->>'after',
    'revokedMaintainerIds', pg_catalog.to_jsonb(v_revoked),
    'newOwnerUserId', v_new_owner,
    'newOwnerReason', v_b->>'newOwnerReason',
    'promotedMaintainerId', v_b->>'newOwnerPromotedMaintainerId',
    'movedKeyAliasCount', v_alias_count,
    'reason', v_reason,
    'fingerprint', p_fingerprint
  );
  INSERT INTO public.integration_audit_events (
    id, server_id, client_id, event_type, event_category, outcome, source,
    actor_type, actor_id, subject_type, subject_id, target_type, target_id, correlation_id, metadata
  ) VALUES
    (v_audit_to, v_to, p_client_id, 'app.home_server_moved', 'registration', 'success', 'web',
     'human', p_actor_id, 'app', p_client_id, 'server', v_to, v_correlation, v_metadata),
    (v_audit_from, v_from, p_client_id, 'app.home_server_moved', 'registration', 'success', 'web',
     'human', p_actor_id, 'app', p_client_id, 'server', v_to, v_correlation, v_metadata);

  RETURN v_preview || pg_catalog.jsonb_build_object(
    'moved', true,
    'oldHomeUninstallQueued', v_uninstall,
    'auditEventIds', pg_catalog.jsonb_build_array(v_audit_to, v_audit_from)
  );
END
$app_admin_move_home_server$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.app_admin_move_home_server(uuid, text, text, text, text, uuid, text) FROM PUBLIC;--> statement-breakpoint
-- The reconciler in full (it is redefined whole each time): v11 plus the two
-- home-move entries, with their plan and describe bodies revoked by name.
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
  VALUES ('app-admin-functions-v12', '0794_app_admin_move_home_server', pg_catalog.clock_timestamp(), current_user)
  ON CONFLICT (contract_key) DO UPDATE SET
    migration_tag = EXCLUDED.migration_tag,
    applied_at = EXCLUDED.applied_at,
    applied_by = EXCLUDED.applied_by;
  RETURN true;
END
$reconcile_app_admin_privileges$;--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.reconcile_app_admin_privileges() FROM PUBLIC;
