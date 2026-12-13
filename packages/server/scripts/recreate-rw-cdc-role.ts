import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  DescribeParametersCommand,
  GetParameterCommand,
  ParameterNotFound,
  PutParameterCommand,
  SSMClient,
  SSMServiceException,
} from "@aws-sdk/client-ssm";
import { errorClassOf } from "@botiverse/raft-shared";
import pg from "pg";

export const ALLOWED_TIERS = ["staging", "prod"] as const;
export type EnvironmentTier = (typeof ALLOWED_TIERS)[number];

export const ALLOWED_MODES = [
  "preflight-audit",
  "revoke-grants",
  "staging-drop-sql-role",
  "recreate-and-grant",
  "verify-only",
  "terminate-cdc-walsender",
  "check-prod-rw-source",
  "sync-staging-rw-secret",
  "reconnect-staging-rw-source",
] as const;
export type CdcRoleMode = (typeof ALLOWED_MODES)[number];

export const ALLOWED_TARGET_ROLES = [
  "slock_rw_cdc",
  "slock_dist_rw_cdc",
  "slock_console_recreate_drill",
] as const;
export type AllowedTargetRole = (typeof ALLOWED_TARGET_ROLES)[number];

export const PUBLICATION_NAME = "slock_rw_publication";
export const PROD_CDC_SLOT_NAME = "slock_dist_cdc_slot";
export const PROD_RW_SOURCE_NAME = "slock_neon_cdc";
export const STAGING_RW_SECRET_NAME = "slock_staging_neon_cdc_v2_password";
export const STAGING_RW_SOURCE_NAME = "slock_neon_cdc";
export const STAGING_RW_SOURCE_ID = 1680;
export const STAGING_WAL2JSON_PROBE_SLOT = "slock_cdc_wal2json_probe_382";
export const MAX_WAIT_FOR_ROLE_ABSENT_SECONDS = 600;
export const ROLE_ABSENT_POLL_INTERVAL_MS = 500;

export interface PublicationTableManifest {
  readonly table: string;
  readonly columnFiltered: boolean;
  readonly columns?: readonly string[];
}

const MESSAGES_PUBLISHED_COLUMNS = [
  "action_metadata",
  "agent_send_key",
  "causal_actor_id",
  "causal_actor_type",
  "channel_id",
  "content",
  "created_at",
  "id",
  "message_type",
  "random_id",
  "search_text",
  "sender_id",
  "sender_type",
  "seq",
  "system_subtype",
  "task_assignee_id",
  "task_assignee_type",
  "task_claimed_at",
  "task_completed_at",
  "task_number",
  "task_status",
  "thread_id",
  "updated_at",
] as const;

const COMMON_17_PUBLICATION_TABLES: readonly PublicationTableManifest[] = [
  { table: "agent_channel_read_cursors", columnFiltered: false },
  { table: "channel_agents", columnFiltered: false },
  { table: "channel_humans", columnFiltered: false },
  { table: "channels", columnFiltered: false },
  { table: "inbox_suppression_states", columnFiltered: false },
  { table: "inbox_target_mute_states", columnFiltered: false },
  { table: "joint_channel_servers", columnFiltered: false },
  { table: "joint_channels", columnFiltered: false },
  { table: "message_mentions", columnFiltered: false },
  {
    table: "messages",
    columnFiltered: true,
    columns: MESSAGES_PUBLISHED_COLUMNS,
  },
  { table: "read_mutation_authorities", columnFiltered: false },
  { table: "server_members", columnFiltered: false },
  { table: "servers", columnFiltered: false },
  { table: "tasks", columnFiltered: false },
  { table: "thread_follows", columnFiltered: false },
  { table: "user_channel_inbox_states", columnFiltered: false },
  { table: "user_channel_read_cursors", columnFiltered: false },
];

const STAGING_081_PUBLICATION_TABLES: readonly PublicationTableManifest[] = [
  {
    table: "joint_channel_admissions",
    columnFiltered: true,
    columns: ["ended_at", "generation", "joint_channel_id", "server_id", "user_id"],
  },
  {
    table: "joint_channel_members",
    columnFiltered: true,
    columns: ["generation", "joined_at", "joint_channel_id", "user_id"],
  },
  {
    table: "joint_membership_departures",
    columnFiltered: true,
    columns: ["completed_at", "id", "joint_channel_id"],
  },
  {
    table: "joint_membership_removals",
    columnFiltered: true,
    columns: ["departure_id", "id", "remove_membership", "user_id"],
  },
];

export const EXPECTED_PUBLICATION_MANIFESTS: Readonly<
  Record<EnvironmentTier, readonly PublicationTableManifest[]>
> = {
  staging: [...COMMON_17_PUBLICATION_TABLES, ...STAGING_081_PUBLICATION_TABLES].sort((a, b) =>
    a.table.localeCompare(b.table),
  ),
  prod: [...COMMON_17_PUBLICATION_TABLES].sort((a, b) => a.table.localeCompare(b.table)),
};

export interface TierSsmPlan {
  readonly migrationDatabaseUrlParam: string;
  readonly cdcPasswordParams: Readonly<Partial<Record<AllowedTargetRole, string>>>;
  readonly risingwaveDatabaseUrlParam?: string;
}

export const TIER_SSM_PLANS: Readonly<Record<EnvironmentTier, TierSsmPlan>> = {
  staging: {
    migrationDatabaseUrlParam: "/slock/aws-staging/MIGRATION_DATABASE_URL",
    cdcPasswordParams: {
      slock_rw_cdc: "/slock/aws-staging/SLOCK_RW_CDC_PASSWORD",
      slock_console_recreate_drill: "/slock/aws-staging/SLOCK_CONSOLE_DRILL_PASSWORD",
    },
    risingwaveDatabaseUrlParam: "/slock/aws-staging/RISINGWAVE_DATABASE_URL",
  },
  prod: {
    migrationDatabaseUrlParam: "/raft/prod/MIGRATION_DATABASE_URL",
    cdcPasswordParams: {
      slock_dist_rw_cdc: "/raft/prod/SLOCK_DIST_RW_CDC_PASSWORD",
    },
    risingwaveDatabaseUrlParam: "/raft/prod/RISINGWAVE_DATABASE_URL",
  },
};

const SAFE_URL_SAFE_PASSWORD_RE = /^[A-Za-z0-9_-]{32,128}$/;
const SAFE_PLAINTEXT_ROLE_PASSWORD_RE = /^[\x20-\x7e]{16,256}$/;
const SAFE_SQL_IDENTIFIER_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const SAFE_INT_RE = /^[0-9]{1,4}$/;
const SAFE_SSM_VERSION_RE = /^[1-9][0-9]{0,8}$/;
const SAFE_PG_TIMESTAMP_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9:.+\-Z ]{5,40}$/;
const SAFE_ERROR_CLASS_RE = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const SAFE_SQLSTATE_RE = /^[0-9A-Z]{5}$/;
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9-]{1,128}$/;
const CONTROL_PLANE_HTTP_STATUS_RE = /Received HTTP code ([1-5][0-9]{2}) from control plane/i;
const OID_TEXT_RE = /^[0-9]{1,10}$/;
const BIGINT_TEXT_RE = /^-?[0-9]{1,20}$/;
const POSITIVE_SIZE_BYTES_RE = /^[0-9]{1,8}$/;
const ZERO_SAMPLE_RATE_RE = /^0(?:\.0+)?$/;
const SAFE_PG_LSN_RE = /^[0-9A-Fa-f]{1,8}\/[0-9A-Fa-f]{1,8}$/;
const SAFE_ECS_FAMILY_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const RISINGWAVE_VERSION_CAPTURE_RE =
  /RisingWave-([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}(?:-[0-9A-Za-z._]{1,32})?)/;

const EXPECTED_ECS_TASK_FAMILIES: Readonly<Record<string, string>> = {
  "staging:preflight-audit:slock_console_recreate_drill":
    "slock-staging-cdc-382-drill-preflight",
  "staging:recreate-and-grant:slock_console_recreate_drill":
    "slock-staging-cdc-382-drill-recreate",
  "staging:verify-only:slock_console_recreate_drill":
    "slock-staging-cdc-382-drill-verify",
  "staging:preflight-audit:slock_rw_cdc": "slock-staging-cdc-382-cdc-preflight",
  "staging:staging-drop-sql-role:slock_rw_cdc": "slock-staging-cdc-382-cdc-drop",
  "staging:recreate-and-grant:slock_rw_cdc": "slock-staging-cdc-382-cdc-recreate",
  "staging:sync-staging-rw-secret:slock_rw_cdc": "slock-staging-cdc-382-cdc-sync-rw-secret",
  "staging:reconnect-staging-rw-source:slock_rw_cdc":
    "slock-staging-cdc-382-cdc-reconnect-rw-source",
  "staging:verify-only:slock_rw_cdc": "slock-staging-cdc-382-cdc-verify",
  "prod:preflight-audit:slock_dist_rw_cdc": "slock-prod-cdc-382-prod-preflight",
  "prod:recreate-and-grant:slock_dist_rw_cdc": "slock-prod-cdc-382-prod-recreate",
  "prod:verify-only:slock_dist_rw_cdc": "slock-prod-cdc-382-prod-verify",
  "prod:terminate-cdc-walsender:slock_dist_rw_cdc":
    "slock-prod-cdc-382-prod-terminate-walsender",
  "prod:check-prod-rw-source:slock_dist_rw_cdc": "slock-prod-cdc-382-prod-rw-source-check",
  "prod:preflight-audit:slock_rw_cdc": "slock-prod-cdc-382-legacy-preflight",
  "prod:revoke-grants:slock_rw_cdc": "slock-prod-cdc-382-legacy-revoke",
  "prod:revoke-grants:slock_dist_rw_cdc": "slock-prod-cdc-382-prod-revoke",
};

export function expectedEcsTaskFamilyFor(
  tier: EnvironmentTier,
  mode: CdcRoleMode,
  role: AllowedTargetRole,
): string {
  const expected = EXPECTED_ECS_TASK_FAMILIES[`${tier}:${mode}:${role}`];
  if (!expected) {
    throw new ConfigValidationError("No ECS task family mapping configured for mode");
  }
  return expected;
}

export const MAX_SAFE_TRACK_ACTIVITY_QUERY_BYTES = 1024;
const ACTIVITY_PAD_SAFETY_MARGIN_BYTES = 64;
const ACTIVITY_PAD_MIN_BYTES = MAX_SAFE_TRACK_ACTIVITY_QUERY_BYTES + ACTIVITY_PAD_SAFETY_MARGIN_BYTES;
const PAD_PREFIX = "/* slock-recreate-rw-cdc-role activity pad: ";
const PAD_SUFFIX = " */";
export const ROLE_DDL_ACTIVITY_PAD_COMMENT =
  PAD_PREFIX +
  "x".repeat(
    Math.max(
      0,
      ACTIVITY_PAD_MIN_BYTES -
        Buffer.byteLength(PAD_PREFIX, "utf8") -
        Buffer.byteLength(PAD_SUFFIX, "utf8") +
        64,
    ),
  ) +
  PAD_SUFFIX;

export interface ParsedCdcRoleArgs {
  tier: EnvironmentTier;
  mode: CdcRoleMode;
  role: AllowedTargetRole;
  probeWal2jsonSlot: boolean;
  waitForRoleAbsentSeconds: number;
  expectedPasswordSsmVersion?: number;
  expectedStaleRoleOid?: number;
}

export interface ParameterVersionStamp {
  version: number;
  lastModifiedDate: string;
}

export interface PublicationTableDrift {
  table: string;
  reason:
    | "unexpected_schema"
    | "unexpected_rowfilter"
    | "column_filtered_mismatch"
    | "published_columns_mismatch";
  expectedColumnFiltered?: boolean;
  actualColumnFiltered?: boolean;
  expectedColumns?: readonly string[];
  actualColumns?: readonly string[];
}

export interface PublicationManifestDiff {
  publicationExists: boolean;
  ownerMatches: boolean;
  pubAllTablesFalse: boolean;
  unexpectedPublishedSchemas: string[];
  missingTables: string[];
  unexpectedTables: string[];
  tableMismatches: PublicationTableDrift[];
}

export interface PrivilegeAssertionSummary {
  publishedTableCount: number;
  publishedColumnSelectCount: number;
  unpublishedColumnDeniedCount: number;
  nonPublishedTableDeniedCount: number;
  nonSelectPrivilegeViolations: string[];
  grantOptionViolations: string[];
  ownerKeyAssertion: "passed" | "not_present";
}

export interface RolePostureSummary {
  exists: boolean;
  rolsuper: boolean;
  rolcreaterole: boolean;
  rolcreatedb: boolean;
  rolcanlogin: boolean;
  rolreplication: boolean;
  rolbypassrls: boolean;
  memberOfRoles: string[];
}

export interface SlotSummary {
  slotName: string;
  slotType: string;
  plugin: string | null;
  active: boolean;
  activePid: number | null;
  walStatus: string | null;
  confirmedFlushLsn: string | null;
  lagBytes: number | null;
  walsenderUsesysid: number | null;
  walsenderUsename: string | null;
  walsenderIsTargetRole: boolean | null;
  walsenderIsNewRole: boolean | null;
  walsenderBackendStart: string | null;
}

export interface TerminatedWalsenderReport {
  slotName: string;
  pid: number;
  previousUsesysid: number;
  previousUsename: string | null;
  previousBackendStart: string | null;
}

export interface ProdRwSourceCheckReport {
  risingwaveVersion: string | null;
  schemaName: string;
  sourceName: string;
  sourceId: number;
  connector: string;
  slotName: string;
  databaseUser: string;
  secretName: string;
  currentUser: string;
  sourceOwnerMatchesCurrentUser: boolean;
  secretVisibleInCatalog: boolean;
  secretId: number | null;
  secretDependencyMatched: boolean;
  dependencyRefIds: number[];
}

export interface Wal2jsonProbeReport {
  result: "allowed" | "refused";
  sqlstate?: string;
  slotAbsentVerified: boolean;
}

export type StatsScrubStatus = "verified" | "reset_function_not_found" | "failed";
export const STATS_SCRUB_VERIFIED_NOTE = "pgss_entry_removed_qtext_file_compacted_on_gc" as const;
export type StatsScrubNote = typeof STATS_SCRUB_VERIFIED_NOTE;

export interface CdcRoleSuccessOutput {
  ok: true;
  tier: EnvironmentTier;
  mode: CdcRoleMode;
  role: AllowedTargetRole;
  roleOid?: number;
  rolePosture?: RolePostureSummary;
  ownedObjectCount?: number;
  explicitGrantCount?: number;
  activeSessionCount?: number;
  canReadAllStats?: boolean;
  canSignalBackend?: boolean;
  terminatedBackends?: number;
  terminatedWalsender?: TerminatedWalsenderReport;
  manifestTableCount?: number;
  privileges?: PrivilegeAssertionSummary;
  currentWalLsn?: string;
  slots?: SlotSummary[];
  ssmPasswordReceipt?: {
    name: string;
    before: ParameterVersionStamp | null;
    after?: ParameterVersionStamp;
  };
  recreatePrerequisitesVerified?: boolean;
  existingPasswordLoginVerified?: boolean;
  waitedForRoleAbsentMs?: number;
  recreateCommitElapsedMs?: number;
  statsScrubbed?: boolean;
  statsScrubStatus?: "verified" | "reset_function_not_found";
  statsScrubNote?: StatsScrubNote;
  loginVerified?: boolean;
  wal2jsonProbe?: Wal2jsonProbeReport;
  rwSecretUpdated?: {
    secretName: string;
    statementLoggingNote: string;
  };
  rwSourceReconnected?: {
    schemaName: string;
    sourceName: string;
    sourceId: number;
    secretName: string;
  };
  rwSourceChecked?: ProdRwSourceCheckReport;
}

export type ControlPlaneDiagnosticCategory =
  | "neon_control_plane_plaintext_password_required"
  | "neon_control_plane_role_conflict"
  | "neon_control_plane_http_error";

export interface CdcRoleFailureOutput {
  ok: false;
  tier?: EnvironmentTier;
  mode?: CdcRoleMode;
  role?: AllowedTargetRole;
  step: string;
  error: string;
  sqlstate?: string;
  controlPlaneHttpStatus?: number;
  diagnosticCategory?: ControlPlaneDiagnosticCategory;
  statsScrubbed?: boolean;
  statsScrubStatus?: StatsScrubStatus;
  statsScrubNote?: StatsScrubNote;
  terminatedBackends?: number;
  terminatedWalsender?: TerminatedWalsenderReport;
  ssmRequestId?: string;
  manifestDiff?: PublicationManifestDiff;
  violationDetail?: string;
}

export type CdcRoleOutput = CdcRoleSuccessOutput | CdcRoleFailureOutput;

export interface CdcRoleArmedProgressEvent {
  event: "waiting_for_role_absent";
  tier: EnvironmentTier;
  mode: "recreate-and-grant";
  role: AllowedTargetRole;
  armedAt: string;
  deadlineAt: string;
  waitForRoleAbsentSeconds: number;
}

export interface QueryResultRow {
  [column: string]: unknown;
}

export interface PgSession {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: QueryResultRow[] }>;
  close(): Promise<void>;
}

export interface SsmParameterReadResult {
  value: string;
  version: number;
  lastModifiedDate: string;
  keyId: string;
}

export interface SsmPort {
  getParameterDecrypted(name: string): Promise<SsmParameterReadResult | null>;
  putSecureParameter(name: string, value: string, keyId: string): Promise<{ version: number }>;
  getParameterMetadata(name: string): Promise<ParameterVersionStamp>;
}

export interface CdcRoleDependencies {
  migrationDatabaseUrl: string | undefined;
  expectedSessionOwner?: string;
  expectedDatabaseName?: string;
  ssm: SsmPort;
  connectPg(connectionString: string): Promise<PgSession>;
  generatePasswordBytes?: () => Buffer;
  sleepMs?: (ms: number) => Promise<void>;
  nowMs?: () => number;
  onProgress?: (event: CdcRoleArmedProgressEvent) => void;
  requireEcsTaskFamily?: boolean;
  readEcsTaskFamily?: () => Promise<string | null>;
}

class ConfigValidationError extends Error {
  constructor(message = "Invalid CDC role configuration") {
    super(message);
    this.name = "ConfigValidationError";
  }
}

class PublicationManifestDriftError extends Error {
  readonly diff: PublicationManifestDiff;
  constructor(diff: PublicationManifestDiff) {
    super("Publication manifest drifted from reviewed configuration");
    this.name = "PublicationManifestDriftError";
    this.diff = diff;
  }
}

class RoleValidationError extends Error {
  readonly detail: string;
  constructor(detail: string) {
    super("Role posture or privilege assertion failed");
    this.name = "RoleValidationError";
    this.detail = detail;
  }
}

class UnsafeLoggingConfigurationError extends Error {
  constructor() {
    super("Unsafe PostgreSQL logging configuration");
    this.name = "UnsafeLoggingConfigurationError";
  }
}

class StatsScrubError extends Error {
  constructor() {
    super("Failed to scrub pg_stat_statements for role DDL");
    this.name = "StatsScrubError";
  }
}

function quoteIdent(ident: string): string {
  if (!SAFE_SQL_IDENTIFIER_RE.test(ident)) {
    throw new ConfigValidationError("Unsafe SQL identifier");
  }
  return `"${ident}"`;
}

function defaultRoleForTier(tier: EnvironmentTier): AllowedTargetRole {
  return tier === "staging" ? "slock_rw_cdc" : "slock_dist_rw_cdc";
}

function isAllowedRoleForTierMode(
  tier: EnvironmentTier,
  mode: CdcRoleMode,
  role: AllowedTargetRole,
): boolean {
  if (tier === "staging") {
    if (mode === "terminate-cdc-walsender" || mode === "check-prod-rw-source") {
      return false;
    }
    if (
      mode === "staging-drop-sql-role" ||
      mode === "sync-staging-rw-secret" ||
      mode === "reconnect-staging-rw-source"
    ) {
      return role === "slock_rw_cdc";
    }
    return role === "slock_rw_cdc" || role === "slock_console_recreate_drill";
  }
  if (
    mode === "staging-drop-sql-role" ||
    mode === "sync-staging-rw-secret" ||
    mode === "reconnect-staging-rw-source"
  ) {
    return false;
  }
  if (mode === "preflight-audit" || mode === "revoke-grants") {
    return role === "slock_dist_rw_cdc" || role === "slock_rw_cdc";
  }
  return role === "slock_dist_rw_cdc";
}

export function parseCdcRoleArgs(argv: readonly string[]): ParsedCdcRoleArgs {
  let tier: EnvironmentTier | null = null;
  let mode: CdcRoleMode | null = null;
  let role: AllowedTargetRole | null = null;
  let probeWal2jsonSlot = false;
  let waitForRoleAbsentSeconds: number | null = null;
  let expectedPasswordSsmVersion: number | null = null;
  let expectedStaleRoleOid: number | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--tier") {
      const next = argv[i + 1];
      if (!next || tier !== null || !(ALLOWED_TIERS as readonly string[]).includes(next)) {
        throw new ConfigValidationError();
      }
      tier = next as EnvironmentTier;
      i += 1;
      continue;
    }
    if (arg === "--mode") {
      const next = argv[i + 1];
      if (!next || mode !== null || !(ALLOWED_MODES as readonly string[]).includes(next)) {
        throw new ConfigValidationError();
      }
      mode = next as CdcRoleMode;
      i += 1;
      continue;
    }
    if (arg === "--role") {
      const next = argv[i + 1];
      if (
        !next ||
        role !== null ||
        !(ALLOWED_TARGET_ROLES as readonly string[]).includes(next)
      ) {
        throw new ConfigValidationError();
      }
      role = next as AllowedTargetRole;
      i += 1;
      continue;
    }
    if (arg === "--probe-wal2json-slot") {
      if (probeWal2jsonSlot) {
        throw new ConfigValidationError();
      }
      probeWal2jsonSlot = true;
      continue;
    }
    if (arg === "--wait-for-role-absent-seconds") {
      const next = argv[i + 1];
      if (!next || waitForRoleAbsentSeconds !== null || !SAFE_INT_RE.test(next)) {
        throw new ConfigValidationError();
      }
      const parsedSeconds = Number.parseInt(next, 10);
      if (
        !Number.isInteger(parsedSeconds) ||
        parsedSeconds < 0 ||
        parsedSeconds > MAX_WAIT_FOR_ROLE_ABSENT_SECONDS
      ) {
        throw new ConfigValidationError();
      }
      waitForRoleAbsentSeconds = parsedSeconds;
      i += 1;
      continue;
    }
    if (arg === "--expected-password-ssm-version") {
      const next = argv[i + 1];
      if (!next || expectedPasswordSsmVersion !== null || !SAFE_SSM_VERSION_RE.test(next)) {
        throw new ConfigValidationError();
      }
      const parsedVersion = Number.parseInt(next, 10);
      if (!Number.isSafeInteger(parsedVersion) || parsedVersion < 1) {
        throw new ConfigValidationError();
      }
      expectedPasswordSsmVersion = parsedVersion;
      i += 1;
      continue;
    }
    if (arg === "--expected-stale-role-oid") {
      const next = argv[i + 1];
      if (!next || expectedStaleRoleOid !== null || !OID_TEXT_RE.test(next)) {
        throw new ConfigValidationError();
      }
      const parsedOid = Number.parseInt(next, 10);
      if (!Number.isSafeInteger(parsedOid) || parsedOid < 1) {
        throw new ConfigValidationError();
      }
      expectedStaleRoleOid = parsedOid;
      i += 1;
      continue;
    }
    throw new ConfigValidationError();
  }

  if (tier === null || mode === null) {
    throw new ConfigValidationError();
  }
  const resolvedRole = role ?? defaultRoleForTier(tier);
  if (!isAllowedRoleForTierMode(tier, mode, resolvedRole)) {
    throw new ConfigValidationError();
  }
  if (
    probeWal2jsonSlot &&
    !(tier === "staging" && mode === "recreate-and-grant" && resolvedRole === "slock_rw_cdc")
  ) {
    throw new ConfigValidationError();
  }
  if (waitForRoleAbsentSeconds !== null && mode !== "recreate-and-grant") {
    throw new ConfigValidationError();
  }
  const requiresPinnedProdPasswordVersion =
    tier === "prod" &&
    resolvedRole === "slock_dist_rw_cdc" &&
    (mode === "recreate-and-grant" || mode === "revoke-grants");
  if (expectedPasswordSsmVersion !== null && !requiresPinnedProdPasswordVersion) {
    throw new ConfigValidationError();
  }
  if (requiresPinnedProdPasswordVersion && expectedPasswordSsmVersion === null) {
    throw new ConfigValidationError();
  }
  const requiresStaleRoleOid = mode === "terminate-cdc-walsender";
  if (expectedStaleRoleOid !== null && !requiresStaleRoleOid) {
    throw new ConfigValidationError();
  }
  if (requiresStaleRoleOid && expectedStaleRoleOid === null) {
    throw new ConfigValidationError();
  }

  return {
    tier,
    mode,
    role: resolvedRole,
    probeWal2jsonSlot,
    waitForRoleAbsentSeconds: waitForRoleAbsentSeconds ?? 0,
    ...(expectedPasswordSsmVersion !== null ? { expectedPasswordSsmVersion } : {}),
    ...(expectedStaleRoleOid !== null ? { expectedStaleRoleOid } : {}),
  };
}

export function generateUrlSafePasswordBytes(): Buffer {
  return Buffer.from(randomBytes(32).toString("base64url"), "utf8");
}

function assertSafePassword(passwordBytes: Buffer): string {
  const password = passwordBytes.toString("utf8").trim();
  if (!SAFE_URL_SAFE_PASSWORD_RE.test(password)) {
    throw new ConfigValidationError("Password must match 32..128 URL-safe ASCII characters");
  }
  return password;
}

export function assertSafePlaintextRolePassword(rawPassword: string): string {
  if (!SAFE_PLAINTEXT_ROLE_PASSWORD_RE.test(rawPassword)) {
    throw new ConfigValidationError("Role password must be 16..256 printable ASCII characters");
  }
  if (/^SCRAM-SHA-256\$/i.test(rawPassword) || /^md5[0-9a-fA-F]{32}$/.test(rawPassword)) {
    throw new ConfigValidationError(
      "Role password must be plaintext; Neon control plane rejects pre-hashed verifiers",
    );
  }
  return rawPassword;
}

export function buildPaddedCreateCdcRoleStatement(
  role: AllowedTargetRole,
  plaintextPassword: string,
): string {
  if (Buffer.byteLength(ROLE_DDL_ACTIVITY_PAD_COMMENT, "utf8") < ACTIVITY_PAD_MIN_BYTES) {
    throw new ConfigValidationError("Insufficient activity pad length");
  }
  const validPassword = assertSafePlaintextRolePassword(plaintextPassword);
  const sqlEscapedPassword = validPassword.replace(/'/g, "''");
  // Leading >= 1,100-byte block comment pushes `CREATE ROLE ... PASSWORD` past PostgreSQL's
  // 1,024-byte `track_activity_query_size` window in `pg_stat_activity`. Neon's DDL handler
  // (`neon_ddl_handler.c`) syncs role credentials to Neon's control plane at `COMMIT` and
  // rejects pre-hashed SCRAM verifiers (`HTTP 400` / `XX000`), requiring a SQL-escaped
  // plaintext `PASSWORD` under `standard_conforming_strings = 'on'`.
  return `${ROLE_DDL_ACTIVITY_PAD_COMMENT}\nCREATE ROLE ${quoteIdent(role)} WITH LOGIN REPLICATION NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS PASSWORD '${sqlEscapedPassword}'`;
}

export function buildDirectCdcDatabaseUrl(
  migrationDatabaseUrl: string,
  role: AllowedTargetRole,
  password: string,
): string {
  let parsed: URL;
  try {
    parsed = new URL(migrationDatabaseUrl);
  } catch {
    throw new ConfigValidationError("Invalid MIGRATION_DATABASE_URL");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new ConfigValidationError("Invalid database protocol");
  }
  parsed.hostname = parsed.hostname.replace(/-pooler(?=\.)/, "");
  const queryHost = parsed.searchParams.get("host");
  parsed.search = "";
  if (queryHost) {
    parsed.searchParams.set("host", queryHost.replace(/-pooler(?=\.)/, ""));
  }
  parsed.searchParams.set("sslmode", "verify-full");
  parsed.hash = "";
  parsed.username = role;
  parsed.password = password;
  return parsed.toString();
}

async function verifyOwnerSession(
  session: PgSession,
  expectedOwner: string,
  expectedDb: string,
): Promise<void> {
  const res = await session.query(
    "SELECT current_user AS current_user, current_database() AS current_database",
  );
  const row = res.rows[0];
  if (!row || row.current_user !== expectedOwner || row.current_database !== expectedDb) {
    throw new RoleValidationError(
      `unexpected_session_identity:${String(row?.current_user)}@${String(row?.current_database)}`,
    );
  }
}

interface StatsResetPosture {
  readonly statsTrackingPresent: boolean;
  readonly resetCallableWithThreeArgs: boolean;
  readonly resetExecutable: boolean;
}

async function resolveStatsResetPosture(session: PgSession): Promise<StatsResetPosture> {
  // Match both PG <= 16 / pg_stat_statements <= 1.10 3-arg `(oid, oid, bigint)` and
  // PG 17+ / pg_stat_statements >= 1.11 4-arg `(oid, oid, bigint, boolean DEFAULT false)`
  // (`pronargdefaults >= 1` guarantees a 3-argument reset call is valid).
  const res = await session.query(
    `WITH candidate_fns AS (
       SELECT p.oid AS fn_oid
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname = 'pg_stat_statements_reset'
          AND (
            p.oid = to_regprocedure('public.pg_stat_statements_reset(pg_catalog.oid, pg_catalog.oid, pg_catalog.int8)')
            OR (
              p.oid = to_regprocedure('public.pg_stat_statements_reset(pg_catalog.oid, pg_catalog.oid, pg_catalog.int8, pg_catalog.bool)')
              AND p.pronargdefaults >= 1
            )
          )
     )
     SELECT
       EXISTS (SELECT 1 FROM candidate_fns) AS reset_present,
       EXISTS (
         SELECT 1
           FROM candidate_fns c
          WHERE has_function_privilege(current_user, c.fn_oid, 'EXECUTE')
       ) AS reset_executable,
       (
         EXISTS (
           SELECT 1
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relname = 'pg_stat_statements'
              AND c.relkind IN ('v', 'r', 'm')
              AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         )
         OR EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements')
         OR COALESCE(current_setting('pg_stat_statements.track', true), 'none') <> 'none'
       ) AS stats_tracking_present`,
  );
  const row = res.rows[0];
  return {
    statsTrackingPresent: Boolean(row?.stats_tracking_present),
    resetCallableWithThreeArgs: Boolean(row?.reset_present),
    resetExecutable: Boolean(row?.reset_executable),
  };
}

function isPgauditLogSafeForRoleDdl(rawPgauditLog: unknown): boolean {
  if (rawPgauditLog === null || rawPgauditLog === undefined) {
    return true;
  }
  if (typeof rawPgauditLog !== "string") {
    return false;
  }
  const trimmed = rawPgauditLog.trim().toLowerCase();
  if (trimmed === "" || trimmed === "none") {
    return true;
  }
  const tokens = trimmed.split(/[\s,]+/).filter(Boolean);
  for (const tok of tokens) {
    if (tok === "role" || tok === "all" || tok === "+role" || tok === "+all") {
      return false;
    }
  }
  return true;
}

async function verifySessionLoggingPosture(session: PgSession): Promise<void> {
  let row: QueryResultRow | undefined;
  let statsPosture: StatsResetPosture;
  try {
    const res = await session.query(
      `SELECT
         current_setting('log_statement') AS log_statement,
         current_setting('log_min_error_statement') AS log_min_error_statement,
         current_setting('log_min_duration_statement') AS log_min_duration_statement,
         current_setting('log_min_duration_sample', true) AS log_min_duration_sample,
         current_setting('log_transaction_sample_rate') AS log_transaction_sample_rate,
         current_setting('debug_print_parse') AS debug_print_parse,
         current_setting('debug_print_rewritten') AS debug_print_rewritten,
         current_setting('debug_print_plan') AS debug_print_plan,
         current_setting('pgaudit.log', true) AS pgaudit_log,
         current_setting('standard_conforming_strings') AS standard_conforming_strings,
         pg_size_bytes(current_setting('track_activity_query_size'))::text AS track_activity_query_bytes`,
    );
    row = res.rows[0];
    statsPosture = await resolveStatsResetPosture(session);
  } catch {
    throw new UnsafeLoggingConfigurationError();
  }

  const rawActivityBytes = row?.track_activity_query_bytes;
  const rawTxSampleRate = row?.log_transaction_sample_rate;
  if (
    typeof rawActivityBytes !== "string" ||
    !POSITIVE_SIZE_BYTES_RE.test(rawActivityBytes) ||
    typeof rawTxSampleRate !== "string" ||
    !ZERO_SAMPLE_RATE_RE.test(rawTxSampleRate)
  ) {
    throw new UnsafeLoggingConfigurationError();
  }
  const trackActivityQueryBytes = Number.parseInt(rawActivityBytes, 10);
  const padBytes = Buffer.byteLength(ROLE_DDL_ACTIVITY_PAD_COMMENT, "utf8");
  const sampleSetting = row?.log_min_duration_sample;

  if (
    !row ||
    row.log_statement !== "none" ||
    row.log_min_error_statement !== "panic" ||
    row.log_min_duration_statement !== "-1" ||
    (sampleSetting !== null && sampleSetting !== undefined && sampleSetting !== "-1") ||
    row.debug_print_parse !== "off" ||
    row.debug_print_rewritten !== "off" ||
    row.debug_print_plan !== "off" ||
    !isPgauditLogSafeForRoleDdl(row.pgaudit_log) ||
    row.standard_conforming_strings !== "on" ||
    !Number.isInteger(trackActivityQueryBytes) ||
    trackActivityQueryBytes < 1 ||
    trackActivityQueryBytes > MAX_SAFE_TRACK_ACTIVITY_QUERY_BYTES ||
    padBytes < trackActivityQueryBytes + ACTIVITY_PAD_SAFETY_MARGIN_BYTES ||
    (statsPosture.statsTrackingPresent && !statsPosture.resetExecutable)
  ) {
    throw new UnsafeLoggingConfigurationError();
  }
}

function buildRoleCreateStatsPattern(role: AllowedTargetRole): string {
  if (!(ALLOWED_TARGET_ROLES as readonly string[]).includes(role)) {
    throw new ConfigValidationError("Unsafe target role");
  }
  return `^\\s*(?:/\\*.*?\\*/\\s*|--[^\\r\\n]*[\\r\\n]+\\s*)*create\\s+(?:role|user)\\s+"?${role}"?(?:[^a-z0-9_]|$)`;
}

type VerifiedOrMissingStatsScrub = "verified" | "reset_function_not_found";

async function scrubRoleCreateStats(
  session: PgSession,
  role: AllowedTargetRole,
): Promise<VerifiedOrMissingStatsScrub> {
  try {
    const statsPosture = await resolveStatsResetPosture(session);
    if (!statsPosture.resetCallableWithThreeArgs) {
      if (statsPosture.statsTrackingPresent) {
        throw new StatsScrubError();
      }
      return "reset_function_not_found";
    }
    if (!statsPosture.resetExecutable) {
      throw new StatsScrubError();
    }
    const pattern = buildRoleCreateStatsPattern(role);
    const matches = await session.query(
      `SELECT DISTINCT
         userid::text AS userid,
         dbid::text AS dbid,
         queryid::text AS queryid
       FROM public.pg_stat_statements
      WHERE query ~* $1`,
      [pattern],
    );
    for (const row of matches.rows) {
      const userid = row.userid;
      const dbid = row.dbid;
      const queryid = row.queryid;
      if (
        typeof userid !== "string" ||
        !OID_TEXT_RE.test(userid) ||
        typeof dbid !== "string" ||
        !OID_TEXT_RE.test(dbid) ||
        typeof queryid !== "string" ||
        !BIGINT_TEXT_RE.test(queryid)
      ) {
        throw new StatsScrubError();
      }
      await session.query("SELECT public.pg_stat_statements_reset($1::oid, $2::oid, $3::bigint)", [
        userid,
        dbid,
        queryid,
      ]);
    }
    const rem = await session.query(
      "SELECT count(*)::int AS remaining FROM public.pg_stat_statements WHERE query ~* $1",
      [pattern],
    );
    const remaining = Number(rem.rows[0]?.remaining ?? Number.NaN);
    if (!Number.isInteger(remaining) || remaining !== 0) {
      throw new StatsScrubError();
    }
    return "verified";
  } catch (err) {
    if (err instanceof StatsScrubError) {
      throw err;
    }
    throw new StatsScrubError();
  }
}

async function scrubRoleCreateStatsWithReconnect(
  currentSession: PgSession | null,
  migrationUrl: string,
  connectPg: (connectionString: string) => Promise<PgSession>,
  role: AllowedTargetRole,
  onReconnect: (freshSession: PgSession) => void,
): Promise<VerifiedOrMissingStatsScrub> {
  if (currentSession) {
    try {
      return await scrubRoleCreateStats(currentSession, role);
    } catch {
      await currentSession.close().catch(() => {});
    }
  }
  let freshSession: PgSession;
  try {
    freshSession = await connectPg(migrationUrl);
  } catch {
    throw new StatsScrubError();
  }
  onReconnect(freshSession);
  return scrubRoleCreateStats(freshSession, role);
}

export async function inspectAndVerifyPublicationManifest(
  session: PgSession,
  expectedManifest: readonly PublicationTableManifest[],
  expectedOwner: string,
): Promise<void> {
  const pubRes = await session.query(
    `SELECT p.pubname,
            r.rolname AS owner,
            p.puballtables
       FROM pg_publication p
       JOIN pg_roles r ON r.oid = p.pubowner
      WHERE p.pubname = $1`,
    [PUBLICATION_NAME],
  );
  if (pubRes.rows.length !== 1) {
    throw new PublicationManifestDriftError({
      publicationExists: false,
      ownerMatches: false,
      pubAllTablesFalse: false,
      unexpectedPublishedSchemas: [],
      missingTables: expectedManifest.map((m) => m.table),
      unexpectedTables: [],
      tableMismatches: [],
    });
  }
  const pubRow = pubRes.rows[0];
  const ownerMatches = pubRow.owner === expectedOwner;
  const pubAllTablesFalse = pubRow.puballtables === false;

  // PostgreSQL 15+ allows schema-level publication entries (`ADD TABLES IN SCHEMA ...`) in
  // `pg_publication_namespace` while keeping `puballtables = false` and `pg_publication_rel` empty.
  const pubNsRes = await session.query(
    `SELECT n.nspname AS schemaname
       FROM pg_publication p
       JOIN pg_publication_namespace pn ON pn.pnpubid = p.oid
       JOIN pg_namespace n ON n.oid = pn.pnnspid
      WHERE p.pubname = $1
      ORDER BY n.nspname`,
    [PUBLICATION_NAME],
  );
  const unexpectedPublishedSchemas = pubNsRes.rows.map((r) => String(r.schemaname));

  const relRes = await session.query(
    `SELECT n.nspname AS schemaname,
            c.relname AS tablename,
            pr.prattrs IS NOT NULL AS column_filtered,
            ARRAY(
              SELECT a.attname::text
                FROM pg_attribute a
               WHERE a.attrelid = c.oid
                 AND a.attnum > 0
                 AND NOT a.attisdropped
                 AND (pr.prattrs IS NULL OR a.attnum = ANY(pr.prattrs::int2[]))
               ORDER BY a.attname
            ) AS attnames,
            pg_get_expr(pr.prqual, pr.prrelid) AS rowfilter
       FROM pg_publication p
       JOIN pg_publication_rel pr ON pr.prpubid = p.oid
       JOIN pg_class c ON c.oid = pr.prrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE p.pubname = $1
      ORDER BY n.nspname, c.relname`,
    [PUBLICATION_NAME],
  );

  const expectedByTable = new Map<string, PublicationTableManifest>();
  for (const item of expectedManifest) {
    expectedByTable.set(item.table, item);
  }

  const seenPublicTables = new Set<string>();
  const unexpectedTables: string[] = [];
  const tableMismatches: PublicationTableDrift[] = [];

  for (const row of relRes.rows) {
    const schemaName = String(row.schemaname);
    const tableName = String(row.tablename);
    if (schemaName !== "public") {
      tableMismatches.push({
        table: `${schemaName}.${tableName}`,
        reason: "unexpected_schema",
      });
      continue;
    }
    seenPublicTables.add(tableName);
    const exp = expectedByTable.get(tableName);
    if (!exp) {
      unexpectedTables.push(tableName);
      continue;
    }
    if (row.rowfilter !== null && row.rowfilter !== undefined) {
      tableMismatches.push({
        table: tableName,
        reason: "unexpected_rowfilter",
      });
      continue;
    }
    const actualFiltered = Boolean(row.column_filtered);
    if (actualFiltered !== exp.columnFiltered) {
      tableMismatches.push({
        table: tableName,
        reason: "column_filtered_mismatch",
        expectedColumnFiltered: exp.columnFiltered,
        actualColumnFiltered: actualFiltered,
      });
      continue;
    }
    if (exp.columnFiltered) {
      const expectedCols = [...(exp.columns ?? [])].sort();
      const rawAtt = Array.isArray(row.attnames) ? row.attnames.map(String) : [];
      const actualCols = [...rawAtt].sort();
      if (
        expectedCols.length !== actualCols.length ||
        expectedCols.some((c, idx) => c !== actualCols[idx])
      ) {
        tableMismatches.push({
          table: tableName,
          reason: "published_columns_mismatch",
          expectedColumns: expectedCols,
          actualColumns: actualCols,
        });
      }
    }
  }

  const missingTables: string[] = [];
  for (const exp of expectedManifest) {
    if (!seenPublicTables.has(exp.table)) {
      missingTables.push(exp.table);
    }
  }

  if (
    !ownerMatches ||
    !pubAllTablesFalse ||
    unexpectedPublishedSchemas.length > 0 ||
    missingTables.length > 0 ||
    unexpectedTables.length > 0 ||
    tableMismatches.length > 0
  ) {
    throw new PublicationManifestDriftError({
      publicationExists: true,
      ownerMatches,
      pubAllTablesFalse,
      unexpectedPublishedSchemas,
      missingTables,
      unexpectedTables,
      tableMismatches,
    });
  }
}

async function getRolePosture(
  session: PgSession,
  role: AllowedTargetRole,
): Promise<RolePostureSummary> {
  const roleRes = await session.query(
    `SELECT oid,
            rolsuper,
            rolcreaterole,
            rolcreatedb,
            rolcanlogin,
            rolreplication,
            rolbypassrls
       FROM pg_roles
      WHERE rolname = $1`,
    [role],
  );
  if (roleRes.rows.length === 0) {
    return {
      exists: false,
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolcanlogin: false,
      rolreplication: false,
      rolbypassrls: false,
      memberOfRoles: [],
    };
  }
  const r = roleRes.rows[0];
  const memRes = await session.query(
    `SELECT grp.rolname AS role_name
       FROM pg_auth_members m
       JOIN pg_roles grp ON grp.oid = m.roleid
      WHERE m.member = $1::oid
      ORDER BY grp.rolname`,
    [r.oid],
  );
  return {
    exists: true,
    rolsuper: Boolean(r.rolsuper),
    rolcreaterole: Boolean(r.rolcreaterole),
    rolcreatedb: Boolean(r.rolcreatedb),
    rolcanlogin: Boolean(r.rolcanlogin),
    rolreplication: Boolean(r.rolreplication),
    rolbypassrls: Boolean(r.rolbypassrls),
    memberOfRoles: memRes.rows.map((m) => String(m.role_name)),
  };
}

async function countOwnedObjects(session: PgSession, role: AllowedTargetRole): Promise<number> {
  const res = await session.query(
    `SELECT (
       (SELECT count(*) FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE r.rolname = $1) +
       (SELECT count(*) FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE r.rolname = $1) +
       (SELECT count(*) FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner WHERE r.rolname = $1) +
       (SELECT count(*) FROM pg_type t JOIN pg_roles r ON r.oid = t.typowner WHERE r.rolname = $1 AND t.typtype <> 'b') +
       (SELECT count(*) FROM pg_publication pub JOIN pg_roles r ON r.oid = pub.pubowner WHERE r.rolname = $1) +
       (SELECT count(*) FROM pg_default_acl d JOIN pg_roles r ON r.oid = d.defaclrole WHERE r.rolname = $1)
     )::int AS total`,
    [role],
  );
  return Number(res.rows[0]?.total ?? 0);
}

async function countExplicitAclEntries(
  session: PgSession,
  role: AllowedTargetRole,
): Promise<number> {
  const res = await session.query(
    `WITH role_ref AS (
       SELECT oid FROM pg_roles WHERE rolname = $1
     ),
     all_acls AS (
       SELECT datacl AS acl FROM pg_database WHERE datname = current_database()
       UNION ALL
       SELECT nspacl FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema'
       UNION ALL
       SELECT c.relacl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'
       UNION ALL
       SELECT a.attacl FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE a.attnum > 0 AND NOT a.attisdropped AND n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'
       UNION ALL
       SELECT d.defaclacl FROM pg_default_acl d
     )
     SELECT count(*)::int AS total
       FROM all_acls
      CROSS JOIN LATERAL aclexplode(acl) g
       JOIN role_ref rr ON rr.oid = g.grantee`,
    [role],
  );
  return Number(res.rows[0]?.total ?? 0);
}

async function revokeAllExplicitGrantsForRole(
  session: PgSession,
  role: AllowedTargetRole,
  databaseName: string,
): Promise<void> {
  const roleIdent = quoteIdent(role);
  const dbIdent = quoteIdent(databaseName);
  await session.query(`REVOKE ALL PRIVILEGES ON DATABASE ${dbIdent} FROM ${roleIdent}`);

  const schemasRes = await session.query(
    `SELECT DISTINCT n.nspname AS schema_name
       FROM pg_namespace n
      WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'
      ORDER BY n.nspname`,
  );
  for (const row of schemasRes.rows) {
    const schemaIdent = quoteIdent(String(row.schema_name));
    await session.query(`REVOKE ALL PRIVILEGES ON SCHEMA ${schemaIdent} FROM ${roleIdent}`);
  }

  const relRes = await session.query(
    `SELECT DISTINCT n.nspname AS schema_name, c.relname AS rel_name, c.relkind AS rel_kind
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_roles r ON r.rolname = $1
      WHERE n.nspname NOT LIKE 'pg_%'
        AND n.nspname <> 'information_schema'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
        AND (
          EXISTS (SELECT 1 FROM aclexplode(c.relacl) g WHERE g.grantee = r.oid)
          OR EXISTS (
            SELECT 1
              FROM pg_attribute a
             CROSS JOIN LATERAL aclexplode(a.attacl) g
             WHERE a.attrelid = c.oid
               AND a.attnum > 0
               AND NOT a.attisdropped
               AND g.grantee = r.oid
          )
        )
      ORDER BY n.nspname, c.relname`,
    [role],
  );
  for (const row of relRes.rows) {
    const schemaIdent = quoteIdent(String(row.schema_name));
    const relIdent = quoteIdent(String(row.rel_name));
    if (row.rel_kind === "S") {
      await session.query(
        `REVOKE ALL PRIVILEGES ON SEQUENCE ${schemaIdent}.${relIdent} FROM ${roleIdent}`,
      );
    } else {
      await session.query(
        `REVOKE ALL PRIVILEGES ON TABLE ${schemaIdent}.${relIdent} FROM ${roleIdent}`,
      );
    }
  }
}

interface CallerBackendCapabilities {
  readonly canReadAllStats: boolean;
  readonly canSignalBackend: boolean;
}

async function getCallerBackendCapabilities(
  session: PgSession,
): Promise<CallerBackendCapabilities> {
  const res = await session.query(
    `SELECT
       (
         pg_has_role(current_user, 'pg_read_all_stats', 'USAGE')
         OR COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false)
       ) AS can_read_all_stats,
       (
         pg_has_role(current_user, 'pg_signal_backend', 'USAGE')
         OR COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false)
       ) AS can_signal_backend`,
  );
  const row = res.rows[0];
  return {
    canReadAllStats: Boolean(row?.can_read_all_stats),
    canSignalBackend: Boolean(row?.can_signal_backend),
  };
}

async function countActiveSessionsForRole(
  session: PgSession,
  role: AllowedTargetRole,
): Promise<number> {
  const res = await session.query(
    `SELECT count(*)::int AS cnt
       FROM pg_stat_activity a
      WHERE a.pid <> pg_backend_pid()
        AND (
          a.usename = $1
          OR a.usesysid = (SELECT oid FROM pg_roles WHERE rolname = $1)
        )`,
    [role],
  );
  return Number(res.rows[0]?.cnt ?? 0);
}

async function listReplicationSlots(
  session: PgSession,
  targetRole: AllowedTargetRole,
): Promise<{ currentWalLsn: string; slots: SlotSummary[] }> {
  const lsnRes = await session.query(
    "SELECT pg_current_wal_lsn()::text AS current_wal_lsn",
  );
  const rawCurrentLsn = String(lsnRes.rows[0]?.current_wal_lsn ?? "");
  if (!SAFE_PG_LSN_RE.test(rawCurrentLsn)) {
    throw new ConfigValidationError("Unexpected pg_current_wal_lsn format");
  }

  const res = await session.query(
    `SELECT s.slot_name,
            s.slot_type,
            s.plugin,
            s.active,
            s.active_pid::int AS active_pid,
            s.wal_status,
            s.confirmed_flush_lsn::text AS confirmed_flush_lsn,
            CASE
              WHEN s.confirmed_flush_lsn IS NULL THEN NULL
              ELSE pg_wal_lsn_diff(pg_current_wal_lsn(), s.confirmed_flush_lsn)::text
            END AS lag_bytes,
            r.usesysid::text AS walsender_usesysid,
            r.usename::text AS walsender_usename,
            CASE
              WHEN r.pid IS NULL OR r.usesysid IS NULL THEN NULL
              ELSE (
                EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)
                AND r.usesysid = (SELECT oid FROM pg_roles WHERE rolname = $1)
              )
            END AS walsender_is_target_role,
            to_char(r.backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS walsender_backend_start
       FROM pg_replication_slots s
       LEFT JOIN pg_stat_replication r ON r.pid = s.active_pid
      ORDER BY s.slot_name`,
    [targetRole],
  );

  const slots = res.rows.map((r) => {
    const rawLsn =
      r.confirmed_flush_lsn === null || r.confirmed_flush_lsn === undefined
        ? null
        : String(r.confirmed_flush_lsn);
    if (rawLsn !== null && !SAFE_PG_LSN_RE.test(rawLsn)) {
      throw new ConfigValidationError("Unexpected confirmed_flush_lsn format");
    }

    let activePid: number | null = null;
    if (r.active_pid !== null && r.active_pid !== undefined) {
      const parsedPid = Number(r.active_pid);
      if (!Number.isSafeInteger(parsedPid) || parsedPid <= 0) {
        throw new ConfigValidationError("Unexpected active_pid format");
      }
      activePid = parsedPid;
    }

    let lagBytes: number | null = null;
    if (r.lag_bytes !== null && r.lag_bytes !== undefined) {
      const lagText = String(r.lag_bytes);
      if (!BIGINT_TEXT_RE.test(lagText)) {
        throw new ConfigValidationError("Unexpected lag_bytes format");
      }
      const parsedLag = Number(lagText);
      if (!Number.isSafeInteger(parsedLag)) {
        throw new ConfigValidationError("Oversized lag_bytes value");
      }
      lagBytes = parsedLag;
    }

    let walsenderUsesysid: number | null = null;
    if (r.walsender_usesysid !== null && r.walsender_usesysid !== undefined) {
      const uidText = String(r.walsender_usesysid);
      if (!OID_TEXT_RE.test(uidText)) {
        throw new ConfigValidationError("Unexpected walsender_usesysid format");
      }
      walsenderUsesysid = Number(uidText);
    }

    const slotName = String(r.slot_name);
    let walsenderUsename: string | null = null;
    // Validate and emit walsender_usename ONLY for `slock_dist_cdc_slot` so unrelated physical
    // or system replication slots (`wal_proposer_slot`, `wal_retention_slot`, etc.) running under
    // uppercase or hyphenated internal roles never fail preflight or verify runs.
    if (
      slotName === PROD_CDC_SLOT_NAME &&
      r.walsender_usename !== null &&
      r.walsender_usename !== undefined
    ) {
      const uname = String(r.walsender_usename);
      if (!SAFE_SQL_IDENTIFIER_RE.test(uname)) {
        throw new ConfigValidationError("Unexpected walsender_usename format");
      }
      walsenderUsename = uname;
    }

    const walsenderIsTargetRole =
      r.walsender_is_target_role === null || r.walsender_is_target_role === undefined
        ? null
        : Boolean(r.walsender_is_target_role);

    let walsenderBackendStart: string | null = null;
    if (r.walsender_backend_start !== null && r.walsender_backend_start !== undefined) {
      const bstart = String(r.walsender_backend_start);
      if (!SAFE_PG_TIMESTAMP_RE.test(bstart)) {
        throw new ConfigValidationError("Unexpected walsender_backend_start format");
      }
      walsenderBackendStart = bstart;
    }

    return {
      slotName,
      slotType: String(r.slot_type),
      plugin: r.plugin === null || r.plugin === undefined ? null : String(r.plugin),
      active: Boolean(r.active),
      activePid,
      walStatus: r.wal_status === null || r.wal_status === undefined ? null : String(r.wal_status),
      confirmedFlushLsn: rawLsn,
      lagBytes,
      walsenderUsesysid,
      walsenderUsename,
      walsenderIsTargetRole,
      walsenderIsNewRole: walsenderIsTargetRole,
      walsenderBackendStart,
    };
  });

  return { currentWalLsn: rawCurrentLsn, slots };
}

export async function verifyRoleAndColumnPrivileges(
  session: PgSession,
  tier: EnvironmentTier,
  role: AllowedTargetRole,
  expectedManifest: readonly PublicationTableManifest[],
): Promise<{ posture: RolePostureSummary; privileges: PrivilegeAssertionSummary }> {
  const posture = await getRolePosture(session, role);
  if (
    !posture.exists ||
    posture.rolsuper ||
    posture.rolcreaterole ||
    posture.rolcreatedb ||
    !posture.rolcanlogin ||
    !posture.rolreplication ||
    posture.rolbypassrls ||
    posture.memberOfRoles.length > 0
  ) {
    throw new RoleValidationError(`invalid_role_posture:${JSON.stringify(posture)}`);
  }

  const isControlDrillRole = role === "slock_console_recreate_drill";
  const effectiveManifest = isControlDrillRole ? [] : expectedManifest;
  const manifestByTable = new Map<string, PublicationTableManifest>();
  for (const m of effectiveManifest) {
    manifestByTable.set(m.table, m);
  }

  const serverVersionRes = await session.query(
    "SELECT current_setting('server_version_num')::int AS ver",
  );
  const serverVer = Number(serverVersionRes.rows[0]?.ver ?? 170000);
  const nonSelectTableRights =
    serverVer >= 170000
      ? "INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN"
      : "INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER";

  const relsRes = await session.query(
    `SELECT c.oid AS relid,
            n.nspname AS schemaname,
            c.relname AS relname,
            c.relkind AS relkind,
            (
              EXISTS (
                SELECT 1
                  FROM pg_depend d
                 WHERE d.classid = 'pg_class'::regclass
                   AND d.objid = c.oid
                   AND d.objsubid = 0
                   AND d.refclassid = 'pg_extension'::regclass
                   AND d.deptype = 'e'
              )
              AND NOT EXISTS (
                SELECT 1
                  FROM aclexplode(c.relacl) g
                  JOIN pg_roles r ON r.oid = g.grantee
                 WHERE r.rolname = $1
              )
              AND NOT EXISTS (
                SELECT 1
                  FROM pg_attribute a
                 CROSS JOIN LATERAL aclexplode(a.attacl) g
                  JOIN pg_roles r ON r.oid = g.grantee
                 WHERE a.attrelid = c.oid
                   AND a.attnum > 0
                   AND NOT a.attisdropped
                   AND r.rolname = $1
              )
            ) AS is_extension_rel_without_role_acl,
            has_table_privilege($1, c.oid, 'SELECT') AS table_select,
            has_any_column_privilege($1, c.oid, 'SELECT') AS any_col_select,
            has_table_privilege($1, c.oid, $2) AS table_non_select,
            has_any_column_privilege($1, c.oid, 'INSERT,UPDATE,REFERENCES') AS col_non_select
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname !~ '^pg_(toast|temp)'
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      ORDER BY n.nspname, c.relname`,
    [role, nonSelectTableRights],
  );

  let publishedColumnSelectCount = 0;
  let unpublishedColumnDeniedCount = 0;
  let nonPublishedTableDeniedCount = 0;
  const nonSelectPrivilegeViolations: string[] = [];
  const seenPublishedTables = new Set<string>();

  for (const row of relsRes.rows) {
    const schemaName = String(row.schemaname);
    const relName = String(row.relname);
    const fqName = `${schemaName}.${relName}`;
    if (Boolean(row.table_non_select) || Boolean(row.col_non_select)) {
      nonSelectPrivilegeViolations.push(fqName);
    }

    const manifestEntry = schemaName === "public" ? manifestByTable.get(relName) : undefined;
    if (!manifestEntry) {
      if (Boolean(row.is_extension_rel_without_role_acl)) {
        continue;
      }
      if (Boolean(row.table_select) || Boolean(row.any_col_select)) {
        throw new RoleValidationError(`unexpected_select_on_non_published_table:${fqName}`);
      }
      nonPublishedTableDeniedCount += 1;
      continue;
    }

    seenPublishedTables.add(relName);
    const colsRes = await session.query(
      `SELECT a.attname AS colname,
              has_column_privilege($1, $2::oid, a.attnum, 'SELECT') AS col_select
         FROM pg_attribute a
        WHERE a.attrelid = $2::oid
          AND a.attnum > 0
          AND NOT a.attisdropped
        ORDER BY a.attname`,
      [role, row.relid],
    );

    if (!manifestEntry.columnFiltered) {
      if (colsRes.rows.length === 0) {
        throw new RoleValidationError(`published_table_has_zero_columns:${fqName}`);
      }
      for (const colRow of colsRes.rows) {
        if (!colRow.col_select) {
          throw new RoleValidationError(
            `missing_select_on_published_column:${fqName}.${String(colRow.colname)}`,
          );
        }
        publishedColumnSelectCount += 1;
      }
    } else {
      const publishedSet = new Set(manifestEntry.columns ?? []);
      let matchedPublishedCols = 0;
      for (const colRow of colsRes.rows) {
        const colName = String(colRow.colname);
        const hasSelect = Boolean(colRow.col_select);
        if (publishedSet.has(colName)) {
          if (!hasSelect) {
            throw new RoleValidationError(
              `missing_select_on_published_column:${fqName}.${colName}`,
            );
          }
          publishedColumnSelectCount += 1;
          matchedPublishedCols += 1;
        } else {
          if (hasSelect) {
            throw new RoleValidationError(
              `unexpected_select_on_unpublished_column:${fqName}.${colName}`,
            );
          }
          unpublishedColumnDeniedCount += 1;
        }
      }
      if (matchedPublishedCols !== publishedSet.size) {
        throw new RoleValidationError(`published_column_missing_in_table:${fqName}`);
      }
    }
  }

  if (seenPublishedTables.size !== effectiveManifest.length) {
    throw new RoleValidationError(
      `published_table_missing_in_catalog:${seenPublishedTables.size}/${effectiveManifest.length}`,
    );
  }
  if (nonSelectPrivilegeViolations.length > 0) {
    throw new RoleValidationError(
      `non_select_privileges_present:${nonSelectPrivilegeViolations.join(",")}`,
    );
  }

  const schemaCheckRes = await session.query(
    `SELECT n.nspname AS schemaname,
            has_schema_privilege($1, n.oid, 'CREATE') AS has_create,
            has_schema_privilege($1, n.oid, 'USAGE') AS has_usage,
            (
              EXISTS (
                SELECT 1
                  FROM pg_depend d
                 WHERE d.classid = 'pg_namespace'::regclass
                   AND d.objid = n.oid
                   AND d.objsubid = 0
                   AND d.refclassid = 'pg_extension'::regclass
                   AND d.deptype = 'e'
              )
              AND NOT EXISTS (
                SELECT 1
                  FROM aclexplode(n.nspacl) g
                  JOIN pg_roles r ON r.oid = g.grantee
                 WHERE r.rolname = $1
              )
            ) AS is_extension_schema_without_role_acl
       FROM pg_namespace n
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname !~ '^pg_(toast|temp)'`,
    [role],
  );
  for (const sRow of schemaCheckRes.rows) {
    const sName = String(sRow.schemaname);
    if (Boolean(sRow.has_create)) {
      throw new RoleValidationError(`unexpected_schema_create:${sName}`);
    }
    if (
      sName !== "public" &&
      Boolean(sRow.has_usage) &&
      !Boolean(sRow.is_extension_schema_without_role_acl)
    ) {
      throw new RoleValidationError(`unexpected_schema_usage:${sName}`);
    }
    if (!isControlDrillRole && sName === "public" && !sRow.has_usage) {
      throw new RoleValidationError("missing_public_schema_usage");
    }
  }

  const grantOptRes = await session.query(
    `WITH role_ref AS (
       SELECT oid FROM pg_roles WHERE rolname = $1
     ),
     all_acls AS (
       SELECT 'db:' || datname AS target, datacl AS acl FROM pg_database WHERE datname = current_database()
       UNION ALL
       SELECT 'schema:' || nspname, nspacl FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema'
       UNION ALL
       SELECT 'rel:' || n.nspname || '.' || c.relname, c.relacl
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'
       UNION ALL
       SELECT 'col:' || n.nspname || '.' || c.relname || '.' || a.attname, a.attacl
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE a.attnum > 0 AND NOT a.attisdropped AND n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'
     )
     SELECT DISTINCT target
       FROM all_acls
      CROSS JOIN LATERAL aclexplode(acl) g
       JOIN role_ref rr ON rr.oid = g.grantee
      WHERE g.is_grantable`,
    [role],
  );
  const grantOptionViolations = grantOptRes.rows.map((r) => String(r.target));
  if (grantOptionViolations.length > 0) {
    throw new RoleValidationError(`grant_option_present:${grantOptionViolations.join(",")}`);
  }

  // Require exact signature `message_keys.assert_owner_key_access(pg_catalog.regrole)`.
  // Staging already deployed 0844_message_owner_keys and MUST execute it (fail closed if missing);
  // production has not yet deployed 0844 (tightening slock_dist_rw_cdc is its prerequisite).
  const assertFnRes = await session.query(
    `SELECT to_regprocedure('message_keys.assert_owner_key_access(pg_catalog.regrole)') IS NOT NULL AS present`,
  );
  const assertFnPresent = Boolean(assertFnRes.rows[0]?.present);
  let ownerKeyAssertion: "passed" | "not_present" = "not_present";
  if (assertFnPresent) {
    await session.query(
      "SELECT message_keys.assert_owner_key_access('slock_server_rw'::pg_catalog.regrole)",
    );
    ownerKeyAssertion = "passed";
  } else if (tier === "staging") {
    throw new RoleValidationError("missing_owner_key_assert_function");
  }

  return {
    posture,
    privileges: {
      publishedTableCount: effectiveManifest.length,
      publishedColumnSelectCount,
      unpublishedColumnDeniedCount,
      nonPublishedTableDeniedCount,
      nonSelectPrivilegeViolations: [],
      grantOptionViolations: [],
      ownerKeyAssertion,
    },
  };
}

function sanitizeErrorClass(error: unknown): string {
  if (error instanceof pg.DatabaseError) {
    return "DatabaseError";
  }
  const name = errorClassOf(error);
  if (name === "error" && typeof error === "object" && error !== null && "code" in error) {
    return "DatabaseError";
  }
  return SAFE_ERROR_CLASS_RE.test(name) ? name : "UnknownError";
}

function extractSqlState(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && SAFE_SQLSTATE_RE.test(code) ? code : undefined;
}

function extractClosedDiagnosticFields(error: unknown): {
  controlPlaneHttpStatus?: number;
  diagnosticCategory?: ControlPlaneDiagnosticCategory;
} {
  if (typeof error !== "object" || error === null) {
    return {};
  }
  const rawMessage =
    "message" in error && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : "";
  const rawDetail =
    "detail" in error && typeof (error as { detail?: unknown }).detail === "string"
      ? (error as { detail: string }).detail
      : "";

  // Never echo free-text or JSON payloads from Neon's control plane (which could reflect
  // secret request fields inside double-quoted JSON strings). Emit only a parsed integer HTTP
  // status and a compile-time closed-set diagnostic category.
  let controlPlaneHttpStatus: number | undefined;
  const httpMatch =
    CONTROL_PLANE_HTTP_STATUS_RE.exec(rawMessage) ?? CONTROL_PLANE_HTTP_STATUS_RE.exec(rawDetail);
  if (httpMatch) {
    const parsedCode = Number.parseInt(httpMatch[1], 10);
    if (Number.isInteger(parsedCode) && parsedCode >= 100 && parsedCode <= 599) {
      controlPlaneHttpStatus = parsedCode;
    }
  }

  let diagnosticCategory: ControlPlaneDiagnosticCategory | undefined;
  if (
    /Neon only supports being given plaintext passwords/i.test(rawMessage) ||
    /Neon only supports being given plaintext passwords/i.test(rawDetail)
  ) {
    diagnosticCategory = "neon_control_plane_plaintext_password_required";
  } else if (
    controlPlaneHttpStatus !== undefined &&
    (/role\b.*\balready exists/i.test(rawMessage) || /role\b.*\balready exists/i.test(rawDetail))
  ) {
    diagnosticCategory = "neon_control_plane_role_conflict";
  } else if (controlPlaneHttpStatus !== undefined) {
    diagnosticCategory = "neon_control_plane_http_error";
  }

  return {
    ...(controlPlaneHttpStatus !== undefined ? { controlPlaneHttpStatus } : {}),
    ...(diagnosticCategory !== undefined ? { diagnosticCategory } : {}),
  };
}

function extractSsmRequestId(error: unknown): string | undefined {
  if (!(error instanceof SSMServiceException)) return undefined;
  const reqId = error.$metadata.requestId;
  return typeof reqId === "string" && SAFE_REQUEST_ID_RE.test(reqId) ? reqId : undefined;
}

type PrecheckedSsmInputs =
  | {
      readonly tier: "staging";
      readonly passwordParamName: string;
      readonly stagingKmsKeyId: string;
      readonly beforeStamp: ParameterVersionStamp | null;
    }
  | {
      readonly tier: "prod";
      readonly passwordParamName: string;
      readonly prodPasswordString: string;
      readonly beforeStamp: ParameterVersionStamp;
    };

async function precheckRecreateSsmInputs(
  ssm: SsmPort,
  tier: EnvironmentTier,
  role: AllowedTargetRole,
  tierSsm: TierSsmPlan,
  expectedPasswordSsmVersion?: number,
): Promise<PrecheckedSsmInputs> {
  if (tier === "staging") {
    const passwordParamName = tierSsm.cdcPasswordParams[role];
    if (!passwordParamName) {
      throw new ConfigValidationError("No SSM password parameter configured for role");
    }
    const migrationMeta = await ssm.getParameterDecrypted(tierSsm.migrationDatabaseUrlParam);
    if (!migrationMeta || !migrationMeta.keyId) {
      throw new ConfigValidationError("Unable to resolve KMS key from MIGRATION_DATABASE_URL");
    }
    const existingPw = await ssm.getParameterDecrypted(passwordParamName);
    return {
      tier: "staging",
      passwordParamName,
      stagingKmsKeyId: migrationMeta.keyId,
      beforeStamp: existingPw
        ? { version: existingPw.version, lastModifiedDate: existingPw.lastModifiedDate }
        : null,
    };
  }

  const passwordParamName = tierSsm.cdcPasswordParams[role];
  if (!passwordParamName) {
    throw new ConfigValidationError("No SSM password parameter configured for role");
  }
  const existingProdPw = await ssm.getParameterDecrypted(passwordParamName);
  const cleanedProdPw = existingProdPw?.value.replace(/[\r\n]+$/, "") ?? "";
  if (cleanedProdPw.length === 0) {
    throw new ConfigValidationError("Missing existing production CDC password in SSM");
  }
  const prodPasswordString = assertSafePlaintextRolePassword(cleanedProdPw);
  if (
    expectedPasswordSsmVersion !== undefined &&
    existingProdPw!.version !== expectedPasswordSsmVersion
  ) {
    throw new RoleValidationError(
      `unexpected_ssm_password_version:${existingProdPw!.version}!=${expectedPasswordSsmVersion}`,
    );
  }
  return {
    tier: "prod",
    passwordParamName,
    prodPasswordString,
    beforeStamp: {
      version: existingProdPw!.version,
      lastModifiedDate: existingProdPw!.lastModifiedDate,
    },
  };
}

async function precheckManifestReadOnly(
  session: PgSession,
  expectedManifest: readonly PublicationTableManifest[],
  expectedOwner: string,
): Promise<void> {
  await session.query("BEGIN READ ONLY");
  await session.query("SET LOCAL statement_timeout = '30s'");
  try {
    await inspectAndVerifyPublicationManifest(session, expectedManifest, expectedOwner);
    await session.query("ROLLBACK");
  } catch (err) {
    await session.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

export async function runCdcRoleOperation(
  argv: readonly string[],
  deps: CdcRoleDependencies,
): Promise<CdcRoleOutput> {
  let parsed: ParsedCdcRoleArgs;
  try {
    parsed = parseCdcRoleArgs(argv);
  } catch (err) {
    return {
      ok: false,
      step: "config",
      error: sanitizeErrorClass(err),
    };
  }

  const {
    tier,
    mode,
    role,
    probeWal2jsonSlot,
    waitForRoleAbsentSeconds,
    expectedPasswordSsmVersion,
    expectedStaleRoleOid,
  } = parsed;
  const expectedOwner = deps.expectedSessionOwner ?? "neondb_owner";
  const expectedDb = deps.expectedDatabaseName ?? "neondb";
  const expectedManifest = EXPECTED_PUBLICATION_MANIFESTS[tier];
  const tierSsm = TIER_SSM_PLANS[tier];
  const sleepFn =
    deps.sleepMs ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const nowFn = deps.nowMs ?? (() => Date.now());

  if (deps.requireEcsTaskFamily || deps.readEcsTaskFamily) {
    try {
      const expectedFamily = expectedEcsTaskFamilyFor(tier, mode, role);
      const actualFamily = deps.readEcsTaskFamily ? await deps.readEcsTaskFamily() : null;
      if (actualFamily === null) {
        if (deps.requireEcsTaskFamily) {
          throw new RoleValidationError("missing_ecs_task_family_metadata");
        }
      } else if (!SAFE_ECS_FAMILY_RE.test(actualFamily)) {
        throw new ConfigValidationError("Unsafe ECS task family metadata");
      } else if (actualFamily !== expectedFamily) {
        throw new RoleValidationError(`unexpected_ecs_task_family:${actualFamily}`);
      }
    } catch (err) {
      return {
        ok: false,
        tier,
        mode,
        role,
        step: "verifyEcsTaskFamily",
        error: sanitizeErrorClass(err),
        ...(err instanceof RoleValidationError ? { violationDetail: err.detail } : {}),
      };
    }
  }

  if (mode === "sync-staging-rw-secret") {
    let step = "ssmReadSecretInputs";
    let rwSession: PgSession | null = null;
    try {
      const pwParamName = tierSsm.cdcPasswordParams.slock_rw_cdc;
      const rwUrlParamName = tierSsm.risingwaveDatabaseUrlParam;
      if (!pwParamName || !rwUrlParamName) {
        throw new ConfigValidationError();
      }
      const pwParam = await deps.ssm.getParameterDecrypted(pwParamName);
      const rwUrlParam = await deps.ssm.getParameterDecrypted(rwUrlParamName);
      if (!pwParam || !rwUrlParam) {
        throw new ConfigValidationError("Required staging SSM parameter missing");
      }
      const password = assertSafePassword(Buffer.from(pwParam.value, "utf8"));

      step = "connectRisingWave";
      rwSession = await deps.connectPg(rwUrlParam.value);
      const secCheck = await rwSession.query(
        "SELECT name FROM rw_catalog.rw_secrets WHERE name = $1",
        [STAGING_RW_SECRET_NAME],
      );
      if (secCheck.rows.length !== 1) {
        throw new RoleValidationError("missing_rw_secret");
      }

      step = "alterRisingWaveSecret";
      await rwSession.query(
        `ALTER SECRET ${quoteIdent(STAGING_RW_SECRET_NAME)} WITH ( backend = 'meta' ) AS '${password}'`,
      );
      return {
        ok: true,
        tier,
        mode,
        role,
        ssmPasswordReceipt: {
          name: pwParamName,
          before: { version: pwParam.version, lastModifiedDate: pwParam.lastModifiedDate },
        },
        rwSecretUpdated: {
          secretName: STAGING_RW_SECRET_NAME,
          // Verified in RisingWave 3.0.3 (ec07f2eb) src/frontend/src/session.rs & handler/alter_secret.rs:
          // frontend does not info-log SQL statement strings and rw_event_logs does not record DDL text;
          // SQL is held only in transient in-memory ExecContextGuard.running_sql during the RPC and cleared on drop.
          statementLoggingNote:
            "rw_3_0_3_verified_no_persistent_sql_log_transient_running_sql_only",
        },
      };
    } catch (err) {
      const sqlstate = extractSqlState(err);
      const ssmRequestId = extractSsmRequestId(err);
      return {
        ok: false,
        tier,
        mode,
        role,
        step,
        error: sanitizeErrorClass(err),
        ...(sqlstate !== undefined ? { sqlstate } : {}),
        ...extractClosedDiagnosticFields(err),
        ...(ssmRequestId !== undefined ? { ssmRequestId } : {}),
        ...(err instanceof RoleValidationError ? { violationDetail: err.detail } : {}),
      };
    } finally {
      await rwSession?.close().catch(() => {});
    }
  }

  if (mode === "reconnect-staging-rw-source") {
    let step = "ssmReadSecretInputs";
    let rwSession: PgSession | null = null;
    try {
      const rwUrlParamName = tierSsm.risingwaveDatabaseUrlParam;
      if (!rwUrlParamName) {
        throw new ConfigValidationError();
      }
      const rwUrlParam = await deps.ssm.getParameterDecrypted(rwUrlParamName);
      if (!rwUrlParam) {
        throw new ConfigValidationError("Required staging SSM parameter missing");
      }

      step = "connectRisingWave";
      rwSession = await deps.connectPg(rwUrlParam.value);

      step = "verifyRisingWaveSource";
      const srcCheck = await rwSession.query(
        `SELECT s.id::text AS id_text,
                n.name AS schema_name,
                s.name AS source_name,
                s.connector AS connector,
                (s.associated_table_id IS NOT NULL) AS has_associated_table,
                (s.connection_id IS NOT NULL) AS has_connection,
                s.connector_props->'password'->>'type' AS password_prop_type,
                s.connector_props->'password'->'value'->>'value' AS password_secret_name
           FROM rw_catalog.rw_sources s
           JOIN rw_catalog.rw_schemas n ON n.id = s.schema_id
          WHERE n.name = current_schema()
            AND s.name = $1`,
        [STAGING_RW_SOURCE_NAME],
      );
      if (srcCheck.rows.length === 0) {
        throw new RoleValidationError("missing_rw_source");
      }
      if (srcCheck.rows.length !== 1) {
        throw new RoleValidationError("ambiguous_rw_source");
      }
      const srcRow = srcCheck.rows[0];
      const schemaName = String(srcRow.schema_name ?? "");
      if (!SAFE_SQL_IDENTIFIER_RE.test(schemaName)) {
        throw new RoleValidationError("unsafe_rw_schema_name");
      }
      if (String(srcRow.source_name ?? "") !== STAGING_RW_SOURCE_NAME) {
        throw new RoleValidationError("unexpected_rw_source_name");
      }
      const idText = String(srcRow.id_text ?? "");
      if (!OID_TEXT_RE.test(idText) || Number(idText) !== STAGING_RW_SOURCE_ID) {
        throw new RoleValidationError(
          `unexpected_rw_source_id:${OID_TEXT_RE.test(idText) ? idText : "invalid"}`,
        );
      }
      if (String(srcRow.connector ?? "").toUpperCase() !== "POSTGRES-CDC") {
        throw new RoleValidationError("unexpected_rw_source_connector");
      }
      if (Boolean(srcRow.has_associated_table)) {
        throw new RoleValidationError("unexpected_rw_source_associated_table");
      }
      if (Boolean(srcRow.has_connection)) {
        throw new RoleValidationError("unexpected_rw_source_connection");
      }
      if (
        srcRow.password_prop_type !== "secret" ||
        srcRow.password_secret_name !== STAGING_RW_SECRET_NAME
      ) {
        throw new RoleValidationError("rw_source_password_not_bound_to_expected_secret");
      }

      step = "verifyRisingWaveSecret";
      const secCheck = await rwSession.query(
        `SELECT sec.id::text AS id_text,
                n.name AS schema_name
           FROM rw_catalog.rw_secrets sec
           JOIN rw_catalog.rw_schemas n ON n.id = sec.schema_id
          WHERE sec.name = $1`,
        [STAGING_RW_SECRET_NAME],
      );
      if (secCheck.rows.length === 0) {
        throw new RoleValidationError("missing_rw_secret");
      }
      if (
        secCheck.rows.length !== 1 ||
        String(secCheck.rows[0].schema_name ?? "") !== schemaName
      ) {
        throw new RoleValidationError("ambiguous_or_cross_schema_rw_secret");
      }
      const secretIdText = String(secCheck.rows[0].id_text ?? "");
      if (!OID_TEXT_RE.test(secretIdText)) {
        throw new RoleValidationError("invalid_rw_secret_id");
      }

      // Prove the visible target secret ID is the exact object originally bound on `password`,
      // even when rw_catalog.rw_secrets filters invisible cross-schema secrets by current-user ACL:
      // 1. Ensure no other connector or format-encode property on this source references a secret
      //    with the same bare name (using implicit lateral `CROSS JOIN jsonb_object_keys(...)`,
      //    because RisingWave 3.0.3 SQL parser rejects `LATERAL` before a bare table function).
      // 2. Verify (objid = source.id, refobjid = targetSecret.id) in rw_catalog.rw_depend, which
      //    iterates catalog_guard.iter_object_dependencies() without ACL filtering.
      step = "verifyRisingWaveSecretProps";
      const secretPropCheck = await rwSession.query(
        `SELECT 'connector' AS scope,
                k AS prop_key,
                s.connector_props->k->'value'->>'value' AS secret_name
           FROM rw_catalog.rw_sources s
          CROSS JOIN jsonb_object_keys(s.connector_props) AS k
          WHERE s.id = $1
            AND s.connector_props->k->>'type' = 'secret'
         UNION ALL
         SELECT 'format_encode' AS scope,
                k AS prop_key,
                s.format_encode_options->k->'value'->>'value' AS secret_name
           FROM rw_catalog.rw_sources s
          CROSS JOIN jsonb_object_keys(s.format_encode_options) AS k
          WHERE s.id = $1
            AND s.format_encode_options->k->>'type' = 'secret'`,
        [STAGING_RW_SOURCE_ID],
      );
      const matchingSecretProps = secretPropCheck.rows.filter(
        (r) => String(r.secret_name ?? "") === STAGING_RW_SECRET_NAME,
      );
      if (
        matchingSecretProps.length !== 1 ||
        matchingSecretProps[0].scope !== "connector" ||
        matchingSecretProps[0].prop_key !== "password"
      ) {
        throw new RoleValidationError("unexpected_duplicate_secret_name_prop_on_source");
      }

      step = "verifyRisingWaveSecretDepend";
      const depCheck = await rwSession.query(
        `SELECT 1 AS matched
           FROM rw_catalog.rw_depend
          WHERE objid = $1
            AND refobjid = $2`,
        [STAGING_RW_SOURCE_ID, Number(secretIdText)],
      );
      if (depCheck.rows.length !== 1) {
        throw new RoleValidationError("rw_source_secret_dependency_mismatch");
      }

      step = "alterRisingWaveSourceConnector";
      const schemaIdent = quoteIdent(schemaName);
      const sourceIdent = quoteIdent(STAGING_RW_SOURCE_NAME);
      const secretIdent = quoteIdent(STAGING_RW_SECRET_NAME);
      await rwSession.query(
        `ALTER SOURCE ${schemaIdent}.${sourceIdent} CONNECTOR WITH (password = SECRET ${schemaIdent}.${secretIdent})`,
      );
      return {
        ok: true,
        tier,
        mode,
        role,
        rwSourceReconnected: {
          schemaName,
          sourceName: STAGING_RW_SOURCE_NAME,
          sourceId: STAGING_RW_SOURCE_ID,
          secretName: STAGING_RW_SECRET_NAME,
        },
      };
    } catch (err) {
      const sqlstate = extractSqlState(err);
      const ssmRequestId = extractSsmRequestId(err);
      return {
        ok: false,
        tier,
        mode,
        role,
        step,
        error: sanitizeErrorClass(err),
        ...(sqlstate !== undefined ? { sqlstate } : {}),
        ...extractClosedDiagnosticFields(err),
        ...(ssmRequestId !== undefined ? { ssmRequestId } : {}),
        ...(err instanceof RoleValidationError ? { violationDetail: err.detail } : {}),
      };
    } finally {
      await rwSession?.close().catch(() => {});
    }
  }

  if (mode === "check-prod-rw-source") {
    let step = "ssmReadSecretInputs";
    let rwSession: PgSession | null = null;
    let rwTxStarted = false;
    try {
      const rwUrlParamName = tierSsm.risingwaveDatabaseUrlParam;
      if (!rwUrlParamName) {
        throw new ConfigValidationError();
      }
      const rwUrlParam = await deps.ssm.getParameterDecrypted(rwUrlParamName);
      if (!rwUrlParam) {
        throw new ConfigValidationError("Required production RisingWave SSM parameter missing");
      }

      step = "connectRisingWave";
      rwSession = await deps.connectPg(rwUrlParam.value);

      step = "beginRisingWaveReadOnly";
      await rwSession.query("START TRANSACTION READ ONLY");
      rwTxStarted = true;

      step = "verifyRisingWaveSource";
      const srcCheck = await rwSession.query(
        `SELECT version() AS rw_version,
                current_user AS current_user_name,
                s.id::text AS id_text,
                n.name AS schema_name,
                s.name AS source_name,
                u.name AS owner_name,
                s.connector AS connector,
                (s.associated_table_id IS NOT NULL) AS has_associated_table,
                (s.connection_id IS NOT NULL) AS has_connection,
                CASE
                  WHEN jsonb_typeof(s.connector_props->'slot.name') = 'string'
                    THEN s.connector_props->>'slot.name'
                  WHEN s.connector_props->'slot.name'->>'type' = 'plaintext'
                    THEN s.connector_props->'slot.name'->>'value'
                  ELSE NULL
                END AS slot_name,
                CASE
                  WHEN jsonb_typeof(s.connector_props->'username') = 'string'
                    THEN s.connector_props->>'username'
                  WHEN s.connector_props->'username'->>'type' = 'plaintext'
                    THEN s.connector_props->'username'->>'value'
                  ELSE NULL
                END AS database_user,
                s.connector_props->'password'->>'type' AS password_prop_type,
                s.connector_props->'password'->'value'->>'value' AS password_secret_name
           FROM rw_catalog.rw_sources s
           JOIN rw_catalog.rw_schemas n ON n.id = s.schema_id
           LEFT JOIN rw_catalog.rw_users u ON u.id = s.owner
          WHERE n.name = current_schema()
            AND s.name = $1`,
        [PROD_RW_SOURCE_NAME],
      );
      if (srcCheck.rows.length === 0) {
        throw new RoleValidationError("missing_rw_source");
      }
      if (srcCheck.rows.length !== 1) {
        throw new RoleValidationError("ambiguous_rw_source");
      }
      const srcRow = srcCheck.rows[0];
      const rwVerMatch = RISINGWAVE_VERSION_CAPTURE_RE.exec(String(srcRow.rw_version ?? ""));
      const risingwaveVersion = rwVerMatch ? rwVerMatch[1] : null;
      const currentUser = String(srcRow.current_user_name ?? "");
      if (!SAFE_SQL_IDENTIFIER_RE.test(currentUser)) {
        throw new RoleValidationError("unsafe_rw_current_user");
      }
      const ownerName =
        srcRow.owner_name === null || srcRow.owner_name === undefined
          ? null
          : String(srcRow.owner_name);
      if (ownerName !== null && !SAFE_SQL_IDENTIFIER_RE.test(ownerName)) {
        throw new RoleValidationError("unsafe_rw_owner_name");
      }
      const schemaName = String(srcRow.schema_name ?? "");
      if (!SAFE_SQL_IDENTIFIER_RE.test(schemaName)) {
        throw new RoleValidationError("unsafe_rw_schema_name");
      }
      if (String(srcRow.source_name ?? "") !== PROD_RW_SOURCE_NAME) {
        throw new RoleValidationError("unexpected_rw_source_name");
      }
      const idText = String(srcRow.id_text ?? "");
      if (!OID_TEXT_RE.test(idText)) {
        throw new RoleValidationError("invalid_rw_source_id");
      }
      const sourceId = Number(idText);
      const connector = String(srcRow.connector ?? "").toUpperCase();
      if (connector !== "POSTGRES-CDC") {
        throw new RoleValidationError("unexpected_rw_source_connector");
      }
      if (Boolean(srcRow.has_associated_table)) {
        throw new RoleValidationError("unexpected_rw_source_associated_table");
      }
      if (Boolean(srcRow.has_connection)) {
        throw new RoleValidationError("unexpected_rw_source_connection");
      }
      const slotName =
        srcRow.slot_name === null || srcRow.slot_name === undefined
          ? null
          : String(srcRow.slot_name);
      if (slotName !== null && !SAFE_SQL_IDENTIFIER_RE.test(slotName)) {
        throw new RoleValidationError("unsafe_rw_slot_name");
      }
      if (slotName !== PROD_CDC_SLOT_NAME) {
        throw new RoleValidationError(`unexpected_rw_source_slot_name:${slotName ?? "missing"}`);
      }
      const databaseUser =
        srcRow.database_user === null || srcRow.database_user === undefined
          ? null
          : String(srcRow.database_user);
      if (databaseUser !== null && !SAFE_SQL_IDENTIFIER_RE.test(databaseUser)) {
        throw new RoleValidationError("unsafe_rw_database_user");
      }
      if (databaseUser !== role) {
        throw new RoleValidationError(`unexpected_rw_source_username:${databaseUser ?? "missing"}`);
      }
      const secretName = String(srcRow.password_secret_name ?? "");
      if (srcRow.password_prop_type !== "secret" || !SAFE_SQL_IDENTIFIER_RE.test(secretName)) {
        throw new RoleValidationError("rw_source_password_not_bound_to_secret");
      }

      step = "verifyRisingWaveSecret";
      const secCheck = await rwSession.query(
        `SELECT sec.id::text AS id_text,
                n.name AS schema_name
           FROM rw_catalog.rw_secrets sec
           JOIN rw_catalog.rw_schemas n ON n.id = sec.schema_id
          WHERE sec.name = $1`,
        [secretName],
      );
      let secretVisibleInCatalog = false;
      let secretId: number | null = null;
      if (secCheck.rows.length > 1) {
        throw new RoleValidationError("ambiguous_or_cross_schema_rw_secret");
      }
      if (secCheck.rows.length === 1) {
        if (String(secCheck.rows[0].schema_name ?? "") !== schemaName) {
          throw new RoleValidationError("ambiguous_or_cross_schema_rw_secret");
        }
        const secretIdText = String(secCheck.rows[0].id_text ?? "");
        if (!OID_TEXT_RE.test(secretIdText)) {
          throw new RoleValidationError("invalid_rw_secret_id");
        }
        secretVisibleInCatalog = true;
        secretId = Number(secretIdText);
      }

      step = "verifyRisingWaveSecretProps";
      const secretPropCheck = await rwSession.query(
        `SELECT 'connector' AS scope,
                k AS prop_key,
                s.connector_props->k->'value'->>'value' AS secret_name
           FROM rw_catalog.rw_sources s
          CROSS JOIN jsonb_object_keys(s.connector_props) AS k
          WHERE s.id = $1
            AND s.connector_props->k->>'type' = 'secret'
         UNION ALL
         SELECT 'format_encode' AS scope,
                k AS prop_key,
                s.format_encode_options->k->'value'->>'value' AS secret_name
           FROM rw_catalog.rw_sources s
          CROSS JOIN jsonb_object_keys(s.format_encode_options) AS k
          WHERE s.id = $1
            AND s.format_encode_options->k->>'type' = 'secret'`,
        [sourceId],
      );
      const matchingSecretProps = secretPropCheck.rows.filter(
        (r) => String(r.secret_name ?? "") === secretName,
      );
      if (
        matchingSecretProps.length !== 1 ||
        matchingSecretProps[0].scope !== "connector" ||
        matchingSecretProps[0].prop_key !== "password"
      ) {
        throw new RoleValidationError("unexpected_duplicate_secret_name_prop_on_source");
      }

      step = "verifyRisingWaveSecretDepend";
      const depCheck = await rwSession.query(
        `SELECT refobjid::text AS ref_id_text
           FROM rw_catalog.rw_depend
          WHERE objid = $1
          ORDER BY refobjid`,
        [sourceId],
      );
      const dependencyRefIds: number[] = [];
      for (const depRow of depCheck.rows) {
        const refText = String(depRow.ref_id_text ?? "");
        if (!OID_TEXT_RE.test(refText)) {
          throw new RoleValidationError("invalid_rw_depend_refobjid");
        }
        dependencyRefIds.push(Number(refText));
      }
      const secretDependencyMatched = secretId !== null && dependencyRefIds.includes(secretId);
      if (secretVisibleInCatalog && !secretDependencyMatched) {
        throw new RoleValidationError("rw_source_secret_dependency_mismatch");
      }

      await rwSession.query("ROLLBACK");
      rwTxStarted = false;

      return {
        ok: true,
        tier,
        mode,
        role,
        rwSourceChecked: {
          risingwaveVersion,
          schemaName,
          sourceName: PROD_RW_SOURCE_NAME,
          sourceId,
          connector,
          slotName,
          databaseUser,
          secretName,
          currentUser,
          sourceOwnerMatchesCurrentUser: ownerName !== null && ownerName === currentUser,
          secretVisibleInCatalog,
          secretId,
          secretDependencyMatched,
          dependencyRefIds,
        },
      };
    } catch (err) {
      if (rwTxStarted && rwSession) {
        await rwSession.query("ROLLBACK").catch(() => {});
      }
      const sqlstate = extractSqlState(err);
      const ssmRequestId = extractSsmRequestId(err);
      return {
        ok: false,
        tier,
        mode,
        role,
        step,
        error: sanitizeErrorClass(err),
        ...(sqlstate !== undefined ? { sqlstate } : {}),
        ...extractClosedDiagnosticFields(err),
        ...(ssmRequestId !== undefined ? { ssmRequestId } : {}),
        ...(err instanceof RoleValidationError ? { violationDetail: err.detail } : {}),
      };
    } finally {
      await rwSession?.close().catch(() => {});
    }
  }

  const migrationDatabaseUrl = deps.migrationDatabaseUrl;
  if (!migrationDatabaseUrl) {
    return {
      ok: false,
      tier,
      mode,
      role,
      step: "config",
      error: "MissingMigrationDatabaseUrl",
    };
  }

  let session: PgSession | null = null;
  let step = "connectOwner";
  let createRoleIssued = false;
  let statsScrubbed: boolean | undefined;
  let statsScrubStatus: StatsScrubStatus | undefined;
  let terminatedWalsenderReport: TerminatedWalsenderReport | undefined;
  try {
    session = await deps.connectPg(migrationDatabaseUrl);
    step = "verifyOwnerSession";
    await verifyOwnerSession(session, expectedOwner, expectedDb);

    if (mode === "preflight-audit") {
      step = "loggingCheck";
      await verifySessionLoggingPosture(session);

      if (tier === "staging") {
        step = "precheckStagingSsm";
        const migrationMeta = await deps.ssm.getParameterDecrypted(
          tierSsm.migrationDatabaseUrlParam,
        );
        if (!migrationMeta || !migrationMeta.keyId) {
          throw new ConfigValidationError("Unable to resolve KMS key from MIGRATION_DATABASE_URL");
        }
      }

      step = "beginReadOnly";
      await session.query("BEGIN READ ONLY");
      await session.query("SET LOCAL statement_timeout = '30s'");
      let rolePosture: RolePostureSummary;
      let roleOid: number | undefined;
      let ownedObjectCount: number;
      let explicitGrantCount: number;
      let activeSessionCount: number;
      let callerCaps: CallerBackendCapabilities;
      let currentWalLsn: string;
      let slots: SlotSummary[];
      try {
        step = "verifyManifest";
        await inspectAndVerifyPublicationManifest(session, expectedManifest, expectedOwner);
        step = "auditRole";
        callerCaps = await getCallerBackendCapabilities(session);
        rolePosture = await getRolePosture(session, role);
        if (rolePosture.exists) {
          const oidRes = await session.query(
            "SELECT oid::text AS oid_text FROM pg_roles WHERE rolname = $1",
            [role],
          );
          const oidText = String(oidRes.rows[0]?.oid_text ?? "");
          if (!OID_TEXT_RE.test(oidText)) {
            throw new ConfigValidationError("Unexpected role oid format");
          }
          roleOid = Number(oidText);
        }
        ownedObjectCount = rolePosture.exists ? await countOwnedObjects(session, role) : 0;
        explicitGrantCount = rolePosture.exists ? await countExplicitAclEntries(session, role) : 0;
        activeSessionCount = rolePosture.exists ? await countActiveSessionsForRole(session, role) : 0;
        const slotSnapshot = await listReplicationSlots(session, role);
        currentWalLsn = slotSnapshot.currentWalLsn;
        slots = slotSnapshot.slots;
        await session.query("ROLLBACK");
      } catch (err) {
        await session.query("ROLLBACK").catch(() => {});
        throw err;
      }

      // On production `slock_dist_rw_cdc`, prove that `/raft/prod/SLOCK_DIST_RW_CDC_PASSWORD` in SSM
      // is valid plaintext and matches the live role's password BEFORE anyone deletes the Console role.
      let existingPasswordLoginVerified: boolean | undefined;
      let ssmPasswordReceipt:
        | { name: string; before: ParameterVersionStamp | null }
        | undefined;
      if (tier === "prod" && role === "slock_dist_rw_cdc") {
        if (!rolePosture.exists) {
          throw new RoleValidationError("prod_cdc_role_missing_in_preflight");
        }
        step = "readExistingProdCdcPassword";
        const pwParamName = tierSsm.cdcPasswordParams.slock_dist_rw_cdc;
        if (!pwParamName) {
          throw new ConfigValidationError();
        }
        const existingProdPw = await deps.ssm.getParameterDecrypted(pwParamName);
        const cleanedProdPw = existingProdPw?.value.replace(/[\r\n]+$/, "") ?? "";
        if (cleanedProdPw.length === 0) {
          throw new ConfigValidationError("Missing existing production CDC password in SSM");
        }
        const validProdPw = assertSafePlaintextRolePassword(cleanedProdPw);
        ssmPasswordReceipt = {
          name: pwParamName,
          before: {
            version: existingProdPw!.version,
            lastModifiedDate: existingProdPw!.lastModifiedDate,
          },
        };

        step = "verifyExistingProdCdcPassword";
        const prodCdcUrl = buildDirectCdcDatabaseUrl(
          migrationDatabaseUrl,
          "slock_dist_rw_cdc",
          validProdPw,
        );
        let prodCdcSession: PgSession | null = null;
        try {
          prodCdcSession = await deps.connectPg(prodCdcUrl);
          const whoRes = await prodCdcSession.query("SELECT current_user AS current_user");
          if (whoRes.rows[0]?.current_user !== "slock_dist_rw_cdc") {
            throw new RoleValidationError("prod_cdc_login_user_mismatch");
          }
          existingPasswordLoginVerified = true;
        } finally {
          await prodCdcSession?.close().catch(() => {});
        }
      }

      return {
        ok: true,
        tier,
        mode,
        role,
        ...(roleOid !== undefined ? { roleOid } : {}),
        rolePosture,
        ownedObjectCount,
        explicitGrantCount,
        activeSessionCount,
        canReadAllStats: callerCaps.canReadAllStats,
        canSignalBackend: callerCaps.canSignalBackend,
        manifestTableCount: expectedManifest.length,
        recreatePrerequisitesVerified: true,
        ...(ssmPasswordReceipt ? { ssmPasswordReceipt } : {}),
        ...(existingPasswordLoginVerified !== undefined ? { existingPasswordLoginVerified } : {}),
        currentWalLsn,
        slots,
      };
    }

    if (mode === "verify-only") {
      step = "beginReadOnly";
      await session.query("BEGIN READ ONLY");
      await session.query("SET LOCAL statement_timeout = '30s'");
      try {
        step = "verifyManifest";
        if (role !== "slock_console_recreate_drill") {
          await inspectAndVerifyPublicationManifest(session, expectedManifest, expectedOwner);
        }
        step = "verifyRoleAndPrivileges";
        const { posture, privileges } = await verifyRoleAndColumnPrivileges(
          session,
          tier,
          role,
          expectedManifest,
        );
        const { currentWalLsn, slots } = await listReplicationSlots(session, role);
        await session.query("ROLLBACK");
        return {
          ok: true,
          tier,
          mode,
          role,
          rolePosture: posture,
          manifestTableCount: role === "slock_console_recreate_drill" ? 0 : expectedManifest.length,
          privileges,
          currentWalLsn,
          slots,
        };
      } catch (err) {
        await session.query("ROLLBACK").catch(() => {});
        throw err;
      }
    }

    if (mode === "terminate-cdc-walsender") {
      if (expectedStaleRoleOid === undefined) {
        throw new ConfigValidationError();
      }
      step = "verifyBackendSignalCapabilities";
      const callerCaps = await getCallerBackendCapabilities(session);
      if (!callerCaps.canReadAllStats) {
        throw new RoleValidationError("missing_pg_read_all_stats");
      }
      if (!callerCaps.canSignalBackend) {
        throw new RoleValidationError("missing_pg_signal_backend");
      }

      step = "beginTerminateTransaction";
      await session.query("BEGIN");
      await session.query("SET LOCAL lock_timeout = '5s'");
      await session.query("SET LOCAL statement_timeout = '30s'");
      let posture: RolePostureSummary;
      let privileges: PrivilegeAssertionSummary;
      let targetPid: number;
      let previousUsesysid: number;
      let previousBackendStart: string;
      let currentWalLsn: string;
      let slots: SlotSummary[];
      try {
        step = "verifyManifest";
        await inspectAndVerifyPublicationManifest(session, expectedManifest, expectedOwner);
        step = "verifyRoleAndPrivileges";
        const verified = await verifyRoleAndColumnPrivileges(
          session,
          tier,
          role,
          expectedManifest,
        );
        posture = verified.posture;
        privileges = verified.privileges;

        const oidRes = await session.query(
          "SELECT oid::text AS role_oid FROM pg_roles WHERE rolname = $1",
          [role],
        );
        const newRoleOidText = String(oidRes.rows[0]?.role_oid ?? "");
        if (!OID_TEXT_RE.test(newRoleOidText)) {
          throw new RoleValidationError("missing_recreated_role_oid");
        }
        const newRoleOid = Number(newRoleOidText);

        step = "verifyStaleWalsender";
        if (expectedStaleRoleOid === newRoleOid) {
          throw new RoleValidationError("expected_stale_role_oid_matches_new_role");
        }
        const staleRoleExistsRes = await session.query(
          "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE oid = $1::oid) AS exists_in_pg_roles",
          [String(expectedStaleRoleOid)],
        );
        if (Boolean(staleRoleExistsRes.rows[0]?.exists_in_pg_roles)) {
          throw new RoleValidationError("expected_stale_role_oid_still_exists_in_pg_roles");
        }

        await session.query("SELECT pg_stat_clear_snapshot()");
        const slotCheck = await session.query(
          `SELECT s.slot_name,
                  s.active,
                  s.active_pid::int AS active_pid,
                  r.pid::int AS rep_pid,
                  r.usesysid::text AS walsender_usesysid,
                  EXISTS (SELECT 1 FROM pg_roles WHERE oid = r.usesysid) AS walsender_role_exists,
                  to_char(r.backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS walsender_backend_start
             FROM pg_replication_slots s
             LEFT JOIN pg_stat_replication r ON r.pid = s.active_pid
            WHERE s.slot_name = $1`,
          [PROD_CDC_SLOT_NAME],
        );
        if (slotCheck.rows.length !== 1) {
          throw new RoleValidationError("missing_prod_cdc_slot");
        }
        const slotRow = slotCheck.rows[0];
        if (
          !slotRow ||
          !Boolean(slotRow.active) ||
          slotRow.active_pid === null ||
          slotRow.active_pid === undefined
        ) {
          throw new RoleValidationError("prod_cdc_slot_not_active");
        }
        targetPid = Number(slotRow.active_pid);
        if (!Number.isSafeInteger(targetPid) || targetPid <= 0) {
          throw new ConfigValidationError("Unexpected active_pid format");
        }
        if (
          slotRow.rep_pid === null ||
          slotRow.rep_pid === undefined ||
          slotRow.walsender_usesysid === null ||
          slotRow.walsender_usesysid === undefined ||
          slotRow.walsender_backend_start === null ||
          slotRow.walsender_backend_start === undefined
        ) {
          throw new RoleValidationError("prod_cdc_walsender_not_in_pg_stat_replication");
        }
        const previousUsesysidText = String(slotRow.walsender_usesysid);
        if (!OID_TEXT_RE.test(previousUsesysidText)) {
          throw new ConfigValidationError("Unexpected walsender_usesysid format");
        }
        previousUsesysid = Number(previousUsesysidText);
        if (previousUsesysid === newRoleOid) {
          throw new RoleValidationError("prod_cdc_walsender_already_new_role");
        }
        if (Boolean(slotRow.walsender_role_exists)) {
          throw new RoleValidationError("prod_cdc_walsender_role_still_exists_in_pg_roles");
        }
        if (previousUsesysid !== expectedStaleRoleOid) {
          throw new RoleValidationError(
            `prod_cdc_walsender_unexpected_role_oid:${previousUsesysid}!=${expectedStaleRoleOid}`,
          );
        }
        previousBackendStart = String(slotRow.walsender_backend_start);
        if (!SAFE_PG_TIMESTAMP_RE.test(previousBackendStart)) {
          throw new ConfigValidationError("Unexpected walsender_backend_start format");
        }

        step = "terminateStaleWalsender";
        await session.query("SELECT pg_stat_clear_snapshot()");
        const termRes = await session.query(
          `SELECT pg_terminate_backend(s.active_pid) AS terminated
             FROM pg_replication_slots s
             JOIN pg_stat_replication r ON r.pid = s.active_pid
            WHERE s.slot_name = $1
              AND s.active
              AND s.active_pid = $2::int
              AND r.usesysid = $3::oid
              AND EXISTS (
                SELECT 1
                  FROM pg_roles nr
                 WHERE nr.rolname = $4
                   AND nr.oid = $5::oid
                   AND nr.rolcanlogin
                   AND nr.rolreplication
                   AND NOT nr.rolsuper
                   AND NOT nr.rolbypassrls
              )
              AND r.usesysid IS DISTINCT FROM $5::oid
              AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE oid = r.usesysid)
              AND to_char(r.backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = $6`,
          [
            PROD_CDC_SLOT_NAME,
            targetPid,
            String(expectedStaleRoleOid),
            role,
            newRoleOidText,
            previousBackendStart,
          ],
        );
        if (termRes.rows.length !== 1 || !Boolean(termRes.rows[0]?.terminated)) {
          throw new RoleValidationError("prod_cdc_walsender_terminate_not_applied");
        }

        // `pg_terminate_backend` sends an immediate OS signal that ROLLBACK cannot undo.
        // Record the side effect immediately and COMMIT first so any subsequent failure in
        // COMMIT or post-signal slot readback still reports `terminatedBackends: 1`.
        terminatedWalsenderReport = {
          slotName: PROD_CDC_SLOT_NAME,
          pid: targetPid,
          previousUsesysid,
          previousUsename: null,
          previousBackendStart,
        };
        step = "postTerminateReport";
        await session.query("COMMIT");
      } catch (err) {
        if (terminatedWalsenderReport === undefined) {
          await session.query("ROLLBACK").catch(() => {});
        } else {
          await session.query("ROLLBACK").catch(() => {});
        }
        throw err;
      }

      step = "postTerminateReport";
      await session.query("SELECT pg_stat_clear_snapshot()");
      const postSlots = await listReplicationSlots(session, role);
      currentWalLsn = postSlots.currentWalLsn;
      slots = postSlots.slots;

      return {
        ok: true,
        tier,
        mode,
        role,
        rolePosture: posture,
        manifestTableCount: expectedManifest.length,
        privileges,
        canReadAllStats: true,
        canSignalBackend: true,
        terminatedBackends: 1,
        terminatedWalsender: terminatedWalsenderReport,
        currentWalLsn,
        slots,
      };
    }

    if (mode === "revoke-grants") {
      // Verify the complete recreate prerequisite suite (logging/reset posture, SSM KMS key or
      // plaintext production password, and publication manifest) BEFORE stripping grants so we
      // never cut CDC SELECT when the subsequent recreate-and-grant would refuse to run.
      // Exception (§9 Phase 2): legacy prod `slock_rw_cdc` has no recreate step and no SSM password
      // grant (`MIGRATION_URL` only); instead, enforce 0 active sessions in `pg_stat_activity`.
      step = "loggingCheck";
      await verifySessionLoggingPosture(session);

      const isLegacyProdCleanup = tier === "prod" && role === "slock_rw_cdc";
      if (!isLegacyProdCleanup) {
        step = "precheckSsmAndManifest";
        await precheckRecreateSsmInputs(
          deps.ssm,
          tier,
          role,
          tierSsm,
          expectedPasswordSsmVersion,
        );
      }

      step = "verifyManifest";
      await precheckManifestReadOnly(session, expectedManifest, expectedOwner);

      step = "beginRevoke";
      await session.query("BEGIN");
      await session.query("SET LOCAL lock_timeout = '5s'");
      await session.query("SET LOCAL statement_timeout = '30s'");
      try {
        step = "verifyManifestInTx";
        await inspectAndVerifyPublicationManifest(session, expectedManifest, expectedOwner);

        step = "beginRevoke";
        const posture = await getRolePosture(session, role);
        if (!posture.exists) {
          throw new RoleValidationError("role_does_not_exist");
        }
        if (isLegacyProdCleanup) {
          const caps = await getCallerBackendCapabilities(session);
          if (!caps.canReadAllStats) {
            throw new RoleValidationError("missing_pg_read_all_stats");
          }
          const activeSessions = await countActiveSessionsForRole(session, role);
          if (activeSessions !== 0) {
            throw new RoleValidationError(`role_has_active_sessions:${activeSessions}`);
          }
        }
        const ownedObjectCount = await countOwnedObjects(session, role);
        if (ownedObjectCount !== 0) {
          throw new RoleValidationError(`role_owns_objects:${ownedObjectCount}`);
        }
        step = "revokeAll";
        await revokeAllExplicitGrantsForRole(session, role, expectedDb);
        const remainingGrants = await countExplicitAclEntries(session, role);
        if (remainingGrants !== 0) {
          throw new RoleValidationError(`remaining_explicit_grants:${remainingGrants}`);
        }
        await session.query("COMMIT");
        return {
          ok: true,
          tier,
          mode,
          role,
          ownedObjectCount,
          explicitGrantCount: remainingGrants,
        };
      } catch (err) {
        await session.query("ROLLBACK").catch(() => {});
        throw err;
      }
    }

    if (mode === "staging-drop-sql-role") {
      // Verify the complete recreate prerequisite suite BEFORE revoking grants or dropping the role.
      step = "loggingCheck";
      await verifySessionLoggingPosture(session);

      step = "precheckSsmAndManifest";
      await precheckRecreateSsmInputs(deps.ssm, tier, role, tierSsm);

      step = "verifyManifest";
      await precheckManifestReadOnly(session, expectedManifest, expectedOwner);

      step = "beginDropStagingRole";
      await session.query("BEGIN");
      await session.query("SET LOCAL lock_timeout = '5s'");
      await session.query("SET LOCAL statement_timeout = '30s'");
      try {
        step = "verifyManifestInTx";
        await inspectAndVerifyPublicationManifest(session, expectedManifest, expectedOwner);

        step = "beginDropStagingRole";
        const posture = await getRolePosture(session, role);
        if (!posture.exists) {
          throw new RoleValidationError("role_does_not_exist");
        }
        if (posture.memberOfRoles.includes("neon_superuser") || posture.rolbypassrls) {
          throw new RoleValidationError("console_managed_role_requires_console_delete");
        }
        const ownedObjectCount = await countOwnedObjects(session, role);
        if (ownedObjectCount !== 0) {
          throw new RoleValidationError(`role_owns_objects:${ownedObjectCount}`);
        }
        await revokeAllExplicitGrantsForRole(session, role, expectedDb);
        const termRes = await session.query(
          `SELECT count(*)::int AS terminated
             FROM (
               SELECT pg_terminate_backend(pid)
                 FROM pg_stat_activity
                WHERE usename = $1 AND pid <> pg_backend_pid()
             ) t`,
          [role],
        );
        const terminatedBackends = Number(termRes.rows[0]?.terminated ?? 0);
        await session.query(`DROP ROLE ${quoteIdent(role)}`);
        const afterPosture = await getRolePosture(session, role);
        if (afterPosture.exists) {
          throw new RoleValidationError("role_still_exists_after_drop");
        }
        await session.query("COMMIT");
        return {
          ok: true,
          tier,
          mode,
          role,
          ownedObjectCount: 0,
          explicitGrantCount: 0,
          terminatedBackends,
        };
      } catch (err) {
        await session.query("ROLLBACK").catch(() => {});
        throw err;
      }
    }

    // mode === "recreate-and-grant"
    step = "loggingCheck";
    await verifySessionLoggingPosture(session);

    // Validate SSM inputs and publication manifest BEFORE waiting for Neon Console deletion so the
    // task is completely warm and exits with zero mutations if anything is misconfigured or times out.
    step = "precheckSsmAndManifest";
    const ssmInputs = await precheckRecreateSsmInputs(
      deps.ssm,
      tier,
      role,
      tierSsm,
      expectedPasswordSsmVersion,
    );

    if (role !== "slock_console_recreate_drill") {
      await precheckManifestReadOnly(session, expectedManifest, expectedOwner);
    }

    let waitedForRoleAbsentMs = 0;
    if (waitForRoleAbsentSeconds > 0) {
      step = "waitForRoleAbsent";
      const waitStartMs = nowFn();
      const deadlineMs = waitStartMs + waitForRoleAbsentSeconds * 1000;
      let armedProgressEmitted = false;
      while (true) {
        const existsRes = await session.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
        if (existsRes.rows.length === 0) {
          waitedForRoleAbsentMs = Math.max(0, nowFn() - waitStartMs);
          break;
        }
        const pollNowMs = nowFn();
        if (pollNowMs >= deadlineMs) {
          throw new RoleValidationError("role_still_exists_timeout_no_changes");
        }
        if (!armedProgressEmitted) {
          armedProgressEmitted = true;
          deps.onProgress?.({
            event: "waiting_for_role_absent",
            tier,
            mode: "recreate-and-grant",
            role,
            armedAt: new Date(pollNowMs).toISOString(),
            deadlineAt: new Date(deadlineMs).toISOString(),
            waitForRoleAbsentSeconds,
          });
        }
        await sleepFn(ROLE_ABSENT_POLL_INTERVAL_MS);
      }
    }

    const absentDetectedAtMs = nowFn();
    step = "preparePasswordAndSsm";
    let passwordString: string;
    let ssmReceipt: {
      name: string;
      before: ParameterVersionStamp | null;
      after?: ParameterVersionStamp;
    };

    if (ssmInputs.tier === "staging") {
      const pwBytes = (deps.generatePasswordBytes ?? generateUrlSafePasswordBytes)();
      passwordString = assertSafePassword(pwBytes);
      await deps.ssm.putSecureParameter(
        ssmInputs.passwordParamName,
        passwordString,
        ssmInputs.stagingKmsKeyId,
      );
      const afterStamp = await deps.ssm.getParameterMetadata(ssmInputs.passwordParamName);
      ssmReceipt = {
        name: ssmInputs.passwordParamName,
        before: ssmInputs.beforeStamp,
        after: afterStamp,
      };
    } else {
      if (waitForRoleAbsentSeconds > 0) {
        const recheckedProdPw = await deps.ssm.getParameterDecrypted(ssmInputs.passwordParamName);
        const cleanedRecheckedPw = recheckedProdPw?.value.replace(/[\r\n]+$/, "") ?? "";
        if (cleanedRecheckedPw.length === 0) {
          throw new ConfigValidationError("Missing existing production CDC password in SSM");
        }
        const recheckedValidPw = assertSafePlaintextRolePassword(cleanedRecheckedPw);
        if (recheckedProdPw!.version !== ssmInputs.beforeStamp.version) {
          throw new RoleValidationError(
            `ssm_password_version_changed_during_wait:${recheckedProdPw!.version}!=${ssmInputs.beforeStamp.version}`,
          );
        }
        passwordString = recheckedValidPw;
      } else {
        passwordString = ssmInputs.prodPasswordString;
      }
      ssmReceipt = {
        name: ssmInputs.passwordParamName,
        before: ssmInputs.beforeStamp,
      };
    }

    const createRoleStatement = buildPaddedCreateCdcRoleStatement(role, passwordString);

    step = "beginRecreateTransaction";
    await session.query("BEGIN");
    await session.query("SET LOCAL lock_timeout = '5s'");
    await session.query("SET LOCAL statement_timeout = '30s'");
    let verifiedPosture: RolePostureSummary;
    let verifiedPrivileges: PrivilegeAssertionSummary;
    try {
      const prePosture = await getRolePosture(session, role);
      if (prePosture.exists) {
        throw new RoleValidationError("role_already_exists_delete_first");
      }

      if (role !== "slock_console_recreate_drill") {
        step = "verifyManifestInTx";
        await inspectAndVerifyPublicationManifest(session, expectedManifest, expectedOwner);
      }

      step = "createRoleSql";
      createRoleIssued = true;
      await session.query(createRoleStatement);

      const roleIdent = quoteIdent(role);
      const dbIdent = quoteIdent(expectedDb);
      await session.query(`REVOKE ALL PRIVILEGES ON DATABASE ${dbIdent} FROM ${roleIdent}`);
      await session.query(`GRANT CONNECT ON DATABASE ${dbIdent} TO ${roleIdent}`);

      if (role !== "slock_console_recreate_drill") {
        step = "grantPublicationSelect";
        await session.query(`GRANT USAGE ON SCHEMA "public" TO ${roleIdent}`);
        for (const item of expectedManifest) {
          const tableIdent = quoteIdent(item.table);
          if (!item.columnFiltered) {
            await session.query(`GRANT SELECT ON TABLE "public".${tableIdent} TO ${roleIdent}`);
          } else {
            const colsList = (item.columns ?? []).map(quoteIdent).join(", ");
            await session.query(
              `GRANT SELECT (${colsList}) ON TABLE "public".${tableIdent} TO ${roleIdent}`,
            );
          }
        }
      }

      step = "assertPostureAndPerColumnSelect";
      const verified = await verifyRoleAndColumnPrivileges(session, tier, role, expectedManifest);
      verifiedPosture = verified.posture;
      verifiedPrivileges = verified.privileges;

      step = "commitRecreateTransaction";
      await session.query("COMMIT");
    } catch (err) {
      await session.query("ROLLBACK").catch(() => {});
      if (createRoleIssued) {
        try {
          const outcome = await scrubRoleCreateStatsWithReconnect(
            session,
            migrationDatabaseUrl,
            deps.connectPg,
            role,
            (fresh) => {
              session = fresh;
            },
          );
          statsScrubStatus = outcome;
          statsScrubbed = outcome === "verified";
        } catch {
          statsScrubStatus = "failed";
          statsScrubbed = false;
        }
      }
      throw err;
    }
    const recreateCommitElapsedMs = Math.max(0, nowFn() - absentDetectedAtMs);

    step = "scrubStats";
    let committedScrubStatus: VerifiedOrMissingStatsScrub;
    try {
      committedScrubStatus = await scrubRoleCreateStatsWithReconnect(
        session,
        migrationDatabaseUrl,
        deps.connectPg,
        role,
        (fresh) => {
          session = fresh;
        },
      );
      statsScrubStatus = committedScrubStatus;
      statsScrubbed = committedScrubStatus === "verified";
    } catch (scrubErr) {
      statsScrubStatus = "failed";
      statsScrubbed = false;
      throw scrubErr;
    }

    step = "verifyLogin";
    const cdcDirectUrl = buildDirectCdcDatabaseUrl(migrationDatabaseUrl, role, passwordString);
    let lastLoginErr: unknown;
    let loginOk = false;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      let cdcSession: PgSession | null = null;
      try {
        cdcSession = await deps.connectPg(cdcDirectUrl);
        const whoRes = await cdcSession.query(
          `SELECT current_user AS current_user,
                  EXISTS (
                    SELECT 1
                      FROM pg_roles
                     WHERE rolname = 'neon_superuser'
                       AND (pg_has_role(current_user, oid, 'USAGE') OR pg_has_role(current_user, oid, 'MEMBER'))
                  ) AS has_neon_superuser,
                  (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypassrls`,
        );
        const who = whoRes.rows[0];
        if (
          !who ||
          who.current_user !== role ||
          Boolean(who.has_neon_superuser) ||
          Boolean(who.bypassrls)
        ) {
          throw new RoleValidationError("direct_login_posture_mismatch");
        }
        loginOk = true;
        break;
      } catch (err) {
        lastLoginErr = err;
        if (attempt < 6) {
          await sleepFn(500);
          continue;
        }
        throw err;
      } finally {
        await cdcSession?.close().catch(() => {});
      }
    }
    if (!loginOk) {
      throw lastLoginErr ?? new RoleValidationError("direct_login_failed");
    }

    let wal2jsonProbe: Wal2jsonProbeReport | undefined;
    if (probeWal2jsonSlot) {
      step = "wal2jsonSlotProbe";
      let probeSession: PgSession | null = null;
      let probeResult: "allowed" | "refused" = "refused";
      let probeSqlstate: string | undefined;
      try {
        probeSession = await deps.connectPg(cdcDirectUrl);
        let slotCreated = false;
        try {
          await probeSession.query("SELECT pg_create_logical_replication_slot($1, 'wal2json')", [
            STAGING_WAL2JSON_PROBE_SLOT,
          ]);
          slotCreated = true;
          probeResult = "allowed";
        } catch (probeErr) {
          // A refusal from Neon/Postgres is a valid probe finding and must NOT fail the run.
          probeResult = "refused";
          probeSqlstate = extractSqlState(probeErr);
        } finally {
          if (slotCreated) {
            await probeSession
              .query("SELECT pg_drop_replication_slot($1)", [STAGING_WAL2JSON_PROBE_SLOT])
              .catch(async () => {
                await session?.query("SELECT pg_drop_replication_slot($1)", [
                  STAGING_WAL2JSON_PROBE_SLOT,
                ]);
              });
          }
        }
      } finally {
        await probeSession?.close().catch(() => {});
      }

      const slotCheck = await session.query(
        "SELECT 1 FROM pg_replication_slots WHERE slot_name = $1",
        [STAGING_WAL2JSON_PROBE_SLOT],
      );
      if (slotCheck.rows.length !== 0) {
        throw new RoleValidationError("probe_slot_still_present");
      }
      wal2jsonProbe = {
        result: probeResult,
        ...(probeSqlstate ? { sqlstate: probeSqlstate } : {}),
        slotAbsentVerified: true,
      };
    }

    const { currentWalLsn, slots } = await listReplicationSlots(session, role);
    return {
      ok: true,
      tier,
      mode,
      role,
      rolePosture: verifiedPosture,
      manifestTableCount: role === "slock_console_recreate_drill" ? 0 : expectedManifest.length,
      privileges: verifiedPrivileges,
      ssmPasswordReceipt: ssmReceipt,
      ...(waitForRoleAbsentSeconds > 0 ? { waitedForRoleAbsentMs } : {}),
      recreateCommitElapsedMs,
      statsScrubbed: committedScrubStatus === "verified",
      statsScrubStatus: committedScrubStatus,
      ...(committedScrubStatus === "verified"
        ? { statsScrubNote: STATS_SCRUB_VERIFIED_NOTE }
        : {}),
      loginVerified: true,
      ...(wal2jsonProbe ? { wal2jsonProbe } : {}),
      currentWalLsn,
      slots,
    };
  } catch (err) {
    const sqlstate = extractSqlState(err);
    const ssmRequestId = extractSsmRequestId(err);
    return {
      ok: false,
      tier,
      mode,
      role,
      step,
      error: sanitizeErrorClass(err),
      ...(sqlstate !== undefined ? { sqlstate } : {}),
      ...extractClosedDiagnosticFields(err),
      ...(createRoleIssued && statsScrubbed !== undefined ? { statsScrubbed } : {}),
      ...(createRoleIssued && statsScrubStatus !== undefined ? { statsScrubStatus } : {}),
      ...(createRoleIssued && statsScrubStatus === "verified"
        ? { statsScrubNote: STATS_SCRUB_VERIFIED_NOTE }
        : {}),
      ...(terminatedWalsenderReport !== undefined
        ? {
            terminatedBackends: 1,
            terminatedWalsender: terminatedWalsenderReport,
          }
        : {}),
      ...(ssmRequestId !== undefined ? { ssmRequestId } : {}),
      ...(err instanceof PublicationManifestDriftError ? { manifestDiff: err.diff } : {}),
      ...(err instanceof RoleValidationError ? { violationDetail: err.detail } : {}),
    };
  } finally {
    await session?.close().catch(() => {});
  }
}

function createAwsSsmPort(region = process.env.AWS_REGION ?? "ap-southeast-1"): SsmPort {
  const client = new SSMClient({ region });
  return {
    async getParameterDecrypted(name: string): Promise<SsmParameterReadResult | null> {
      try {
        const out = await client.send(
          new GetParameterCommand({ Name: name, WithDecryption: true }),
        );
        const p = out.Parameter;
        if (!p || p.Value === undefined || p.Version === undefined || !p.LastModifiedDate) {
          throw new ConfigValidationError("Incomplete SSM GetParameter response");
        }
        const metaOut = await client.send(
          new DescribeParametersCommand({
            ParameterFilters: [{ Key: "Name", Option: "Equals", Values: [name] }],
          }),
        );
        const keyId = metaOut.Parameters?.[0]?.KeyId ?? "alias/aws/ssm";
        return {
          value: p.Value,
          version: p.Version,
          lastModifiedDate: p.LastModifiedDate.toISOString(),
          keyId,
        };
      } catch (err) {
        if (err instanceof ParameterNotFound) {
          return null;
        }
        throw err;
      }
    },
    async putSecureParameter(
      name: string,
      value: string,
      keyId: string,
    ): Promise<{ version: number }> {
      const out = await client.send(
        new PutParameterCommand({
          Name: name,
          Value: value,
          Type: "SecureString",
          KeyId: keyId,
          Overwrite: true,
        }),
      );
      if (out.Version === undefined) {
        throw new ConfigValidationError("Missing PutParameter Version");
      }
      return { version: out.Version };
    },
    async getParameterMetadata(name: string): Promise<ParameterVersionStamp> {
      const out = await client.send(
        new GetParameterCommand({
          Name: name,
          WithDecryption: false,
        }),
      );
      const p = out.Parameter;
      if (!p || p.Version === undefined || !p.LastModifiedDate) {
        throw new ConfigValidationError("Missing GetParameter metadata");
      }
      return {
        version: p.Version,
        lastModifiedDate: p.LastModifiedDate.toISOString(),
      };
    },
  };
}

export async function connectRealPg(connectionString: string): Promise<PgSession> {
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: 15_000,
  });
  client.on("error", () => {});
  await client.connect();
  return {
    async query(text: string, values?: readonly unknown[]) {
      const res = await client.query(text, values ? [...values] : undefined);
      return { rows: res.rows as QueryResultRow[] };
    },
    async close() {
      await client.end();
    },
  };
}

async function fetchFargateTaskFamily(
  metadataBaseUri = process.env.ECS_CONTAINER_METADATA_URI_V4,
): Promise<string | null> {
  if (!metadataBaseUri) {
    return null;
  }
  let parsedUri: URL;
  try {
    parsedUri = new URL(metadataBaseUri);
  } catch {
    throw new ConfigValidationError("Invalid ECS metadata URI");
  }
  if (parsedUri.protocol !== "http:" || parsedUri.hostname !== "169.254.170.2") {
    throw new ConfigValidationError("Unexpected ECS metadata host");
  }
  const taskUrl = `${metadataBaseUri.replace(/\/+$/, "")}/task`;
  const resp = await fetch(taskUrl, { signal: AbortSignal.timeout(5_000) });
  if (!resp.ok) {
    throw new ConfigValidationError("ECS metadata task endpoint failed");
  }
  const body = (await resp.json()) as { Family?: unknown };
  if (typeof body?.Family !== "string" || !SAFE_ECS_FAMILY_RE.test(body.Family)) {
    throw new ConfigValidationError("Invalid ECS task Family metadata");
  }
  return body.Family;
}

async function main(): Promise<void> {
  const out = await runCdcRoleOperation(process.argv.slice(2), {
    migrationDatabaseUrl: process.env.DATABASE_URL,
    ssm: createAwsSsmPort(),
    connectPg: connectRealPg,
    requireEcsTaskFamily: true,
    readEcsTaskFamily: () => fetchFargateTaskFamily(),
    onProgress(event) {
      process.stdout.write(`${JSON.stringify(event)}\n`);
    },
  });
  process.stdout.write(`${JSON.stringify(out)}\n`);
  if (!out.ok) {
    process.exitCode = 1;
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  void main();
}
