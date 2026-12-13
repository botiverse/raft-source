// Which audit tables the runtime role slock_server_rw may only read and add to
// (migration audit_tables_insert_only; docs/development/migration-numbering.md,
// "Audit tables are insert-only"). Read by the guards
// auditTablesInsertOnly.test.ts (grants, against the migrated database) and
// auditTablesInsertOnly.structure.test.ts (server source); not used at runtime.
//
// Every table whose name contains "audit" (AUDIT_TABLE_NAME) is in exactly one
// of INSERT_ONLY_AUDIT_TABLES and RUNTIME_WRITABLE_AUDIT_TABLES. Names are
// schema-qualified.

/** Tables whose name makes them audit tables: each must be classified below. */
export const AUDIT_TABLE_NAME = /audit/;

/** The runtime may SELECT and INSERT, nothing else. */
export const INSERT_ONLY_AUDIT_TABLES = [
  "app_artifacts.audit",
  "public.agent_config_change_events",
  "public.agent_operator_events",
  "public.announcement_audit_events",
  "public.feature_flag_rollout_audit_events",
  "public.integration_audit_events",
  "public.read_cursor_widen_phase_audit",
  "public.release_note_audit",
  "public.server_lab_audit_events",
  "public.server_member_role_audit_events",
  "public.server_membership_agreement_audit",
] as const;

export type InsertOnlyAuditTable = (typeof INSERT_ONLY_AUDIT_TABLES)[number];

/**
 * Tables named like audit tables that the runtime may still change, with why.
 * Each must exist; making one insert-only moves it to INSERT_ONLY_AUDIT_TABLES.
 */
export const RUNTIME_WRITABLE_AUDIT_TABLES: Readonly<Record<string, string>> = {
  "public.slack_verified_ingress_replay_audits":
    "the closed-server bridge purge deletes a channel's rows (closedServerPurgeBridgeBlockers.ts BEFORE_DELIVERIES)",
};
