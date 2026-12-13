-- schema-snapshot: unchanged (role grants and owner functions only)
-- Audit tables become insert-only for the runtime role slock_server_rw
-- (0837_server_data_role): it keeps SELECT and INSERT, and loses UPDATE,
-- DELETE and TRUNCATE. The owner (the migration identity) still can, and
-- foreign key actions (ON DELETE CASCADE / SET NULL) run as the table owner,
-- so deleting a server, an agent or a person still cleans these rows up.
--
-- What this does not protect against:
--   - Insert-only does not stop the runtime from writing a forged new record;
--     it only keeps the records already written from being rewritten or
--     erased by the runtime role directly.
--   - A compromised runtime can still erase audit rows whose FK parent is
--     ON DELETE CASCADE (agents, servers, announcements, app_artifacts.items)
--     by deleting the parent: the cascade runs as the owner. SET NULL keys
--     (actor users and agents, integration_audit_events.server_id) likewise
--     let it blank a record's reference. Follow-up: make these audit FKs RESTRICT / NO ACTION where
--     the parent is only ever soft-deleted.
--
-- The two runtime writes that remain go through owner functions that take
-- only the row's identity and values, never a table, key or JSON:
--   integration_audit_events: the 30-day scrub of a retired device session's
--     requestIp (deviceAuthService.ts scrubDeviceAuthorizationRequesterDetails)
--     -> public.scrub_retired_device_session_request_ip.
--   agent_operator_events: a human restart's released delivery hold
--     (agentOperatorEvents.ts recordAgentResetReleasedDeliveryHold)
--     -> public.record_agent_operator_released_delivery_hold.
-- agent_config_change_events and agent_operator_events keep DELETE here: the
-- closed-server purge deletes a purged server's rows of both (its server_rows
-- step, closedServerPurgeClassification.ts).
-- slack_verified_ingress_replay_audits stays writable: the closed-server
-- bridge purge deletes a channel's rows (closedServerPurgeBridgeBlockers.ts).
--
-- 0837's default privileges give every new table UPDATE and DELETE: a new
-- audit table revokes them in its own migration and is listed in
-- src/db/auditTablesInsertOnly.test.ts (docs/development/migration-numbering.md).
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
DO $insert_only$
DECLARE
  owner_role name := COALESCE(to_regrole('neondb_owner')::text, current_user);
  audit_table text;
  rel regclass;
BEGIN
  IF current_user <> owner_role THEN RAISE EXCEPTION 'Run as the migration owner'; END IF;
  -- As 0837: a database that never had the runtime role gets the same unprivileged one.
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'slock_server_rw') THEN
    CREATE ROLE slock_server_rw NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB
      NOREPLICATION NOBYPASSRLS;
  END IF;
  FOREACH audit_table IN ARRAY ARRAY[
    'public.server_member_role_audit_events', 'public.announcement_audit_events',
    'public.server_membership_agreement_audit', 'public.release_note_audit',
    'public.integration_audit_events', 'public.server_lab_audit_events',
    'public.feature_flag_rollout_audit_events', 'public.read_cursor_widen_phase_audit',
    'public.agent_config_change_events', 'public.agent_operator_events',
    'app_artifacts.audit'
  ] LOOP
    rel := to_regclass(audit_table);
    IF rel IS NULL THEN RAISE EXCEPTION 'Audit table % is missing', audit_table; END IF;
    IF (SELECT relowner FROM pg_class WHERE oid = rel) <> to_regrole(owner_role) THEN
      RAISE EXCEPTION 'Audit table % is not owned by %', audit_table, owner_role;
    END IF;
    -- Explicit, so a database whose 0837 grants were stripped (a restored
    -- dump) still gives the runtime what it needs to write records.
    EXECUTE format('GRANT SELECT, INSERT ON %s TO slock_server_rw', rel);
    IF audit_table IN ('public.agent_config_change_events', 'public.agent_operator_events') THEN
      EXECUTE format('REVOKE UPDATE, TRUNCATE ON %s FROM slock_server_rw', rel);
    ELSE
      EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON %s FROM slock_server_rw', rel);
    END IF;
    -- Also through PUBLIC, another role it is a member of, or a column grant.
    IF has_any_column_privilege('slock_server_rw', rel, 'UPDATE')
      OR has_table_privilege('slock_server_rw', rel, 'TRUNCATE')
      OR (has_table_privilege('slock_server_rw', rel, 'DELETE')
        AND audit_table NOT IN ('public.agent_config_change_events', 'public.agent_operator_events')) THEN
      RAISE EXCEPTION 'slock_server_rw can still rewrite or erase %', audit_table;
    END IF;
    IF NOT (has_table_privilege('slock_server_rw', rel, 'SELECT')
      AND has_table_privilege('slock_server_rw', rel, 'INSERT')) THEN
      RAISE EXCEPTION 'slock_server_rw can no longer record %', audit_table;
    END IF;
  END LOOP;
END
$insert_only$;--> statement-breakpoint
-- The 30-day scrub of the address a Computer retiring its device session
-- recorded (event computer.device_session_retired, metadata key requestIp;
-- REQUESTER_DETAILS_RETENTION_MS in deviceAuthService.ts). The record itself
-- stays. A cutoff later than 30 days ago is clamped to it, so no caller (or
-- clock skew) scrubs a younger record. At most 1000 rows a call.
CREATE OR REPLACE FUNCTION public.scrub_retired_device_session_request_ip(cutoff timestamptz, batch_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $scrub_request_ip$
DECLARE
  effective_cutoff timestamptz;
  scrubbed integer;
BEGIN
  IF cutoff IS NULL OR batch_limit IS NULL OR batch_limit < 1 OR batch_limit > 1000 THEN
    RAISE EXCEPTION 'Unsupported request address scrub' USING ERRCODE = '22023';
  END IF;
  effective_cutoff := LEAST(cutoff, pg_catalog.now() - interval '30 days');
  UPDATE public.integration_audit_events e
     SET metadata = e.metadata - 'requestIp'
   WHERE e.id IN (
     SELECT r.id FROM public.integration_audit_events r
      WHERE r.event_type = 'computer.device_session_retired'
        AND r.created_at < effective_cutoff
        AND r.metadata -> 'requestIp' IS NOT NULL
      LIMIT batch_limit);
  GET DIAGNOSTICS scrubbed = ROW_COUNT;
  RETURN scrubbed;
END
$scrub_request_ip$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.scrub_retired_device_session_request_ip(timestamptz, integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.scrub_retired_device_session_request_ip(timestamptz, integer) TO slock_server_rw;--> statement-breakpoint
-- A human restart that released a provider-limit delivery hold on the online
-- Computer (#proj-runtime:#125; agentOrchestrator.ts): stamps the released
-- hold and the agent's runtime and model at reset onto that restart's own
-- record, once. Only a person's `restart` record of the last day, only the
-- keys releasedDeliveryHold, runtime and model; an empty or NULL runtime or
-- model is left out. False when there is no such record or it is stamped.
CREATE OR REPLACE FUNCTION public.record_agent_operator_released_delivery_hold(event_id uuid, released_delivery_hold text, runtime text, model text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $released_hold$
DECLARE
  stamp jsonb;
  stamped integer;
BEGIN
  IF event_id IS NULL OR released_delivery_hold IS NULL
    OR length(released_delivery_hold) NOT BETWEEN 1 AND 128
    OR length(runtime) > 64 OR length(model) > 256 THEN
    RAISE EXCEPTION 'Unsupported released delivery hold record' USING ERRCODE = '22023';
  END IF;
  stamp := jsonb_build_object('releasedDeliveryHold', released_delivery_hold);
  IF runtime <> '' THEN stamp := stamp || jsonb_build_object('runtime', runtime); END IF;
  IF model <> '' THEN stamp := stamp || jsonb_build_object('model', model); END IF;
  UPDATE public.agent_operator_events o
     SET details = COALESCE(o.details, '{}'::jsonb) || stamp
   WHERE o.id = event_id
     AND o.kind = 'restart'
     AND o.actor_kind = 'user'
     AND o.occurred_at > pg_catalog.now() - interval '1 day'
     AND NOT (COALESCE(o.details, '{}'::jsonb) ? 'releasedDeliveryHold');
  GET DIAGNOSTICS stamped = ROW_COUNT;
  RETURN stamped = 1;
END
$released_hold$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.record_agent_operator_released_delivery_hold(uuid, text, text, text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.record_agent_operator_released_delivery_hold(uuid, text, text, text) TO slock_server_rw;--> statement-breakpoint
-- Fail closed: owned by the owner, definer, fixed search_path, EXECUTE only
-- for the owner and the runtime (creator defaults or an earlier grant).
DO $definer_acl$
DECLARE
  owner_role name := COALESCE(to_regrole('neondb_owner')::text, current_user);
  fn regprocedure;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.scrub_retired_device_session_request_ip(timestamptz, integer)'::regprocedure,
    'public.record_agent_operator_released_delivery_hold(uuid, text, text, text)'::regprocedure
  ] LOOP
    IF NOT EXISTS (
      SELECT FROM pg_proc p WHERE p.oid = fn AND p.prosecdef
        AND p.proowner = to_regrole(owner_role)
        AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
    ) THEN
      RAISE EXCEPTION 'Unexpected owner, security or search_path on %', fn;
    END IF;
    IF EXISTS (
      SELECT FROM pg_proc p, LATERAL aclexplode(p.proacl) a
      WHERE p.oid = fn AND a.grantee NOT IN (p.proowner, 'slock_server_rw'::regrole)
    ) OR has_function_privilege('public', fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'Unexpected EXECUTE grantee on %', fn;
    END IF;
  END LOOP;
END
$definer_acl$;
