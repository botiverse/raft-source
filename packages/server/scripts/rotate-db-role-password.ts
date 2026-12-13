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

export const ALLOWED_MODES = ["monitor", "server-rw", "migration-owner"] as const;
export type RotationMode = (typeof ALLOWED_MODES)[number];

export const ALLOWED_ROLES = ["slock_monitor", "slock_server_rw", "neondb_owner"] as const;
export type AllowedRole = (typeof ALLOWED_ROLES)[number];

export const ALLOWED_TIERS = ["staging", "prod"] as const;
export type EnvironmentTier = (typeof ALLOWED_TIERS)[number];

export interface ModePlan {
  mode: RotationMode;
  tier: EnvironmentTier;
  role: AllowedRole;
  parameters: readonly string[];
  /**
   * When set (for `monitor`), target URLs and KMS KeyId are derived from this primary
   * DATABASE_URL parameter (stripping `-pooler` for the direct Neon endpoint, keeping
   * database & port, and enforcing `sslmode=require`), and a missing target parameter
   * (`ParameterNotFound` on first creation) yields `before: null`.
   */
  primaryTemplateParameter?: string;
}

const MODE_PLANS: Readonly<
  Record<EnvironmentTier, Readonly<Record<RotationMode, Omit<ModePlan, "mode" | "tier">>>>
> = {
  staging: {
    monitor: {
      role: "slock_monitor",
      parameters: ["/slock/aws-staging/MONITOR_DATABASE_URL"],
      primaryTemplateParameter: "/slock/aws-staging/DATABASE_URL",
    },
    "server-rw": {
      role: "slock_server_rw",
      parameters: ["/slock/aws-staging/DATABASE_URL"],
    },
    "migration-owner": {
      role: "neondb_owner",
      parameters: ["/slock/aws-staging/MIGRATION_DATABASE_URL"],
    },
  },
  prod: {
    monitor: {
      role: "slock_monitor",
      parameters: ["/raft/prod/MONITOR_DATABASE_URL"],
      primaryTemplateParameter: "/raft/prod/DATABASE_URL",
    },
    "server-rw": {
      role: "slock_server_rw",
      parameters: ["/raft/prod/DATABASE_URL"],
    },
    "migration-owner": {
      role: "neondb_owner",
      parameters: ["/raft/prod/MIGRATION_DATABASE_URL"],
    },
  },
};

const PROD_READ_REPLICA_PARAMETER = "/raft/prod/DATABASE_URL_READ_REPLICA";

export const VERIFY_LOGIN_MAX_ATTEMPTS = 6;
export const SSM_PUT_MAX_ATTEMPTS = 4;
export const ALTER_ROLE_MIN_COMMENT_BYTES = 1100;
export const XX000_SERVER_MESSAGE_MAX_CHARS = 200;

const ALTER_ROLE_PAD_PREFIX = "/* slock-rotate-db-role-password activity pad: ";
const ALTER_ROLE_PAD_SUFFIX = " */";
export const ALTER_ROLE_ACTIVITY_PAD_COMMENT =
  ALTER_ROLE_PAD_PREFIX +
  "x".repeat(
    Math.max(
      0,
      ALTER_ROLE_MIN_COMMENT_BYTES -
        Buffer.byteLength(ALTER_ROLE_PAD_PREFIX, "utf8") -
        Buffer.byteLength(ALTER_ROLE_PAD_SUFFIX, "utf8") +
        64,
    ),
  ) +
  ALTER_ROLE_PAD_SUFFIX;

const SAFE_URL_SAFE_PASSWORD_RE = /^[A-Za-z0-9_-]{32,128}$/;
const SAFE_ERROR_CLASS_RE = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const SAFE_SQLSTATE_RE = /^[0-9A-Z]{5}$/;
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9-]{1,128}$/;
const OID_TEXT_RE = /^[0-9]{1,10}$/;
const BIGINT_TEXT_RE = /^-?[0-9]{1,20}$/;

export interface ParameterVersionStamp {
  version: number;
  lastModifiedDate: string;
}

export interface ParameterRotationReceipt {
  name: string;
  before: ParameterVersionStamp | null;
  after: ParameterVersionStamp;
}

export interface RotationSuccessOutput {
  ok: true;
  mode: RotationMode;
  role: AllowedRole;
  tier: EnvironmentTier;
  parameters: ParameterRotationReceipt[];
}

export interface RotationFailureOutput {
  ok: false;
  step: RotationStep;
  error: string;
  sqlstate?: string;
  serverMessage?: string;
  ssmRequestId?: string;
  reverted?: boolean;
  statsScrubbed?: boolean;
  putVersion?: number;
  putVersions?: Record<string, number>;
  parameters?: ParameterRotationReceipt[];
}

export type RotationOutput = RotationSuccessOutput | RotationFailureOutput;

export type RotationStep =
  | "config"
  | "ssmBefore"
  | "parseTargetUrl"
  | "ownerCheck"
  | "loggingCheck"
  | "ssmPreflightPut"
  | "alterRole"
  | "statsScrub"
  | "verifyLogin"
  | "ssmPut"
  | "ssmAfter";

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

export interface SsmParameterMetadataResult {
  version: number;
  lastModifiedDate: string;
}

export interface SsmPutParameterResult {
  version: number;
}

export interface SsmPort {
  getParameterDecrypted(name: string): Promise<SsmParameterReadResult | null>;
  putSecureParameter(name: string, value: string, keyId: string): Promise<SsmPutParameterResult>;
  getParameterMetadata(name: string): Promise<SsmParameterMetadataResult>;
}

export interface RotationDependencies {
  migrationDatabaseUrl: string | undefined;
  expectedSessionOwner?: string;
  ssm: SsmPort;
  connectPg(connectionString: string): Promise<PgSession>;
  generatePasswordBytes?: () => Buffer;
  sleepMs?: (ms: number) => Promise<void>;
}

class ConfigValidationError extends Error {
  constructor() {
    super("Invalid rotation configuration");
    this.name = "ConfigValidationError";
  }
}

class RolePostureError extends Error {
  constructor() {
    super("Role posture validation failed");
    this.name = "RolePostureError";
  }
}

class RoleAlreadyLoginEnabledError extends Error {
  constructor() {
    super("Target role already has LOGIN enabled");
    this.name = "RoleAlreadyLoginEnabledError";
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
    super("Failed to scrub or verify pg_stat_statements entry for ALTER ROLE");
    this.name = "StatsScrubError";
  }
}

class LoginVerificationError extends Error {
  constructor() {
    super("Role login verification failed");
    this.name = "LoginVerificationError";
  }
}

function isAllowedMode(value: string): value is RotationMode {
  return (ALLOWED_MODES as readonly string[]).includes(value);
}

function isAllowedTier(value: string): value is EnvironmentTier {
  return (ALLOWED_TIERS as readonly string[]).includes(value);
}

export function parseRotationArgs(argv: readonly string[]): ModePlan {
  let tier: EnvironmentTier | null = null;
  let mode: RotationMode | null = null;
  let includeReadReplica = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--tier") {
      const next = argv[i + 1];
      if (!next || tier !== null || !isAllowedTier(next)) {
        throw new ConfigValidationError();
      }
      tier = next;
      i += 1;
      continue;
    }
    if (arg === "--mode") {
      const next = argv[i + 1];
      if (!next || mode !== null || !isAllowedMode(next)) {
        throw new ConfigValidationError();
      }
      mode = next;
      i += 1;
      continue;
    }
    if (arg === "--include-read-replica") {
      if (includeReadReplica) {
        throw new ConfigValidationError();
      }
      includeReadReplica = true;
      continue;
    }
    throw new ConfigValidationError();
  }

  if (tier === null || mode === null) {
    throw new ConfigValidationError();
  }
  if (includeReadReplica && !(tier === "prod" && mode === "server-rw")) {
    throw new ConfigValidationError();
  }

  const base = MODE_PLANS[tier][mode];
  const parameters =
    includeReadReplica && tier === "prod" && mode === "server-rw"
      ? [...base.parameters, PROD_READ_REPLICA_PARAMETER]
      : [...base.parameters];

  return {
    mode,
    tier,
    role: base.role,
    parameters,
    ...(base.primaryTemplateParameter
      ? { primaryTemplateParameter: base.primaryTemplateParameter }
      : {}),
  };
}

function assertUrlSafeAsciiPassword(passwordBytes: Buffer): string {
  if (passwordBytes.length < 32 || passwordBytes.length > 128) {
    throw new ConfigValidationError();
  }
  const password = passwordBytes.toString("utf8");
  // Strictly URL-safe [A-Za-z0-9_-]: printable ASCII with zero quotes, backslashes, or spaces.
  if (!SAFE_URL_SAFE_PASSWORD_RE.test(password)) {
    throw new ConfigValidationError();
  }
  return password;
}

export function generateUrlSafePasswordBytes(): Buffer {
  // 32 CSPRNG bytes -> 43 URL-safe ASCII characters ([A-Za-z0-9_-]), 256-bit entropy.
  return Buffer.from(randomBytes(32).toString("base64url"), "utf8");
}

function parseValidatedPostgresUrl(connectionString: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new ConfigValidationError();
  }
  if (
    (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") ||
    parsed.hostname.length === 0 ||
    parsed.pathname.length <= 1
  ) {
    throw new ConfigValidationError();
  }
  return parsed;
}

export function rewriteDatabaseUrlCredentials(
  existingConnectionString: string,
  role: AllowedRole,
  passwordBytes: Buffer,
): string {
  const password = assertUrlSafeAsciiPassword(passwordBytes);
  const parsed = parseValidatedPostgresUrl(existingConnectionString);
  parsed.username = role;
  parsed.password = password;
  return parsed.toString();
}

export function buildDirectMonitorDatabaseUrl(
  primaryDatabaseUrl: string,
  passwordBytes: Buffer,
): string {
  const password = assertUrlSafeAsciiPassword(passwordBytes);
  const parsed = parseValidatedPostgresUrl(primaryDatabaseUrl);
  // Strip `-pooler` before the first dot so monitor sessions hit the direct Neon primary
  // endpoint while matching `samePrimaryEndpoint(DATABASE_URL, MONITOR_DATABASE_URL)`.
  parsed.hostname = parsed.hostname.replace(/-pooler(?=\.)/, "");
  const queryHost = parsed.searchParams.get("host");
  parsed.search = "";
  if (queryHost) {
    parsed.searchParams.set("host", queryHost.replace(/-pooler(?=\.)/, ""));
  }
  parsed.searchParams.set("sslmode", "require");
  parsed.hash = "";
  parsed.username = "slock_monitor";
  parsed.password = password;
  return parsed.toString();
}

export function buildPaddedAlterRoleStatement(role: AllowedRole, passwordBytes: Buffer): string {
  const password = assertUrlSafeAsciiPassword(passwordBytes);
  if (Buffer.byteLength(ALTER_ROLE_ACTIVITY_PAD_COMMENT, "utf8") < ALTER_ROLE_MIN_COMMENT_BYTES) {
    throw new ConfigValidationError();
  }
  // Leading >= 1,100-byte block comment pushes `ALTER ROLE ... PASSWORD` past PostgreSQL's
  // 1,024-byte `track_activity_query_size` window in `pg_stat_activity`.
  if (role === "slock_monitor") {
    return `${ALTER_ROLE_ACTIVITY_PAD_COMMENT}\nALTER ROLE "slock_monitor" LOGIN PASSWORD '${password}'`;
  }
  if (role === "slock_server_rw") {
    return `${ALTER_ROLE_ACTIVITY_PAD_COMMENT}\nALTER ROLE "slock_server_rw" LOGIN PASSWORD '${password}'`;
  }
  if (role === "neondb_owner") {
    // Omit `LOGIN`: in PostgreSQL 16+, a non-superuser changing its own password may set
    // `PASSWORD` on itself, whereas specifying `LOGIN` requires ADMIN OPTION on self (42501).
    return `${ALTER_ROLE_ACTIVITY_PAD_COMMENT}\nALTER ROLE "neondb_owner" PASSWORD '${password}'`;
  }
  throw new ConfigValidationError();
}

function buildRoleAlterStatsPattern(role: AllowedRole): string {
  if (!(ALLOWED_ROLES as readonly string[]).includes(role)) {
    throw new ConfigValidationError();
  }
  // Matches any `ALTER ROLE` / `ALTER USER` targeting `role`, with or without leading
  // whitespace, `--` line comments, or `/* ... */` padding comments, and never matches `SELECT`.
  return `^\\s*(?:/\\*.*?\\*/\\s*|--[^\\r\\n]*[\\r\\n]+\\s*)*alter\\s+(?:role|user)\\s+"?${role}"?(?:[^a-z0-9_]|$)`;
}

function buildRevertNoLoginStatement(role: "slock_monitor" | "slock_server_rw"): string {
  if (role === "slock_monitor") {
    return `ALTER ROLE "slock_monitor" NOLOGIN`;
  }
  if (role === "slock_server_rw") {
    return `ALTER ROLE "slock_server_rw" NOLOGIN`;
  }
  throw new ConfigValidationError();
}

function extractSqlState(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && SAFE_SQLSTATE_RE.test(code) ? code : undefined;
}

function extractSsmRequestId(error: unknown): string | undefined {
  if (!(error instanceof SSMServiceException)) return undefined;
  const reqId = error.$metadata.requestId;
  return typeof reqId === "string" && SAFE_REQUEST_ID_RE.test(reqId) ? reqId : undefined;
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

export function sanitizeXx000ServerMessage(
  rawMessage: unknown,
  redactSecrets: readonly string[] = [],
): string | undefined {
  if (typeof rawMessage !== "string" || rawMessage.length === 0) {
    return undefined;
  }
  let sanitized = rawMessage;
  for (const secret of redactSecrets) {
    if (secret.length > 0) {
      sanitized = sanitized.split(secret).join("");
    }
  }
  // Remove SQL single-quoted literals ('...'), database URLs, and SCRAM verifiers while keeping
  // Neon's control-plane HTTP error text (which is formatted as JSON strings/objects using "...").
  sanitized = sanitized
    .replace(/\bpostgres(?:ql)?:\/\/\S+/gi, "")
    .replace(/SCRAM-SHA-256\$\S+/g, "")
    .replace(/'(?:''|\\'|[^'])*'/g, "");

  // Restrict to single-line printable ASCII and cap at 200 characters.
  sanitized = sanitized
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, XX000_SERVER_MESSAGE_MAX_CHARS);

  return sanitized.length > 0 ? sanitized : undefined;
}

async function verifySessionLoggingPosture(ownerSession: PgSession): Promise<void> {
  const res = await ownerSession.query(
    `SELECT
       current_setting('log_statement') AS log_statement,
       current_setting('log_min_error_statement') AS log_min_error_statement,
       current_setting('log_min_duration_statement') AS log_min_duration_statement`,
  );
  const row = res.rows[0];
  if (
    !row ||
    row.log_statement !== "none" ||
    row.log_min_error_statement !== "panic" ||
    row.log_min_duration_statement !== "-1"
  ) {
    throw new UnsafeLoggingConfigurationError();
  }
}

async function scrubAndVerifyRoleAlterStats(
  session: PgSession,
  role: AllowedRole,
): Promise<void> {
  const pattern = buildRoleAlterStatsPattern(role);
  try {
    const matches = await session.query(
      `SELECT DISTINCT
         userid::text AS userid,
         dbid::text AS dbid,
         queryid::text AS queryid
       FROM pg_stat_statements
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
      await session.query(
        "SELECT pg_stat_statements_reset($1::oid, $2::oid, $3::bigint)",
        [userid, dbid, queryid],
      );
    }

    const remainingRes = await session.query(
      `SELECT count(*)::int AS remaining
         FROM pg_stat_statements
        WHERE query ~* $1`,
      [pattern],
    );
    const remaining = Number(remainingRes.rows[0]?.remaining ?? Number.NaN);
    if (!Number.isInteger(remaining) || remaining !== 0) {
      throw new StatsScrubError();
    }
  } catch (err) {
    if (err instanceof StatsScrubError) {
      throw err;
    }
    throw new StatsScrubError();
  }
}

async function scrubAndVerifyRoleAlterStatsWithReconnect(
  currentSession: PgSession | null,
  migrationUrl: string,
  connectPg: (connectionString: string) => Promise<PgSession>,
  role: AllowedRole,
  onReconnect: (session: PgSession) => void,
): Promise<void> {
  if (currentSession) {
    try {
      await scrubAndVerifyRoleAlterStats(currentSession, role);
      return;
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
  await scrubAndVerifyRoleAlterStats(freshSession, role);
}

async function verifyTargetRolePosture(
  ownerSession: PgSession,
  role: AllowedRole,
  expectedOwner: string,
): Promise<void> {
  const who = await ownerSession.query("SELECT current_user AS current_user");
  const currentUser = who.rows[0]?.current_user;
  if (typeof currentUser !== "string" || currentUser !== expectedOwner) {
    throw new RolePostureError();
  }

  const roleRes = await ownerSession.query(
    `SELECT oid::text AS oid, rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls
       FROM pg_roles
      WHERE rolname = $1`,
    [role],
  );
  const row = roleRes.rows[0];
  if (!row) {
    throw new RolePostureError();
  }

  if (role === "neondb_owner") {
    if (row.rolcanlogin !== true) {
      throw new RolePostureError();
    }
    return;
  }

  if (role === "slock_server_rw" || role === "slock_monitor") {
    // First-time bootstrap only: running server tasks hold the current password until
    // redeployed, so re-running against an already-LOGIN role would lock them out.
    if (row.rolcanlogin !== false) {
      throw new RoleAlreadyLoginEnabledError();
    }
    if (
      row.rolsuper === true ||
      row.rolcreaterole === true ||
      row.rolcreatedb === true ||
      row.rolreplication === true ||
      row.rolbypassrls === true
    ) {
      throw new RolePostureError();
    }
  }

  if (role === "slock_server_rw") {
    // Check `member = $1::oid` (roles granted TO slock_server_rw), not `roleid = $1::oid`
    // (PostgreSQL 16+ automatically grants the creator `ADMIN OPTION` with `INHERIT FALSE`).
    const check = await ownerSession.query(
      `SELECT EXISTS (
         SELECT 1 FROM pg_auth_members WHERE member = $1::oid
       ) AS has_granted_roles,
       EXISTS (
         SELECT 1 FROM pg_shdepend
          WHERE refclassid = 'pg_authid'::regclass
            AND refobjid = $1::oid
            AND deptype = 'o'
       ) AS owns_objects`,
      [row.oid],
    );
    const flags = check.rows[0];
    if (!flags || flags.has_granted_roles === true || flags.owns_objects === true) {
      throw new RolePostureError();
    }
  } else if (role === "slock_monitor") {
    const check = await ownerSession.query(
      `SELECT EXISTS (
         SELECT 1 FROM pg_auth_members
          WHERE member = $1::oid
            AND roleid <> 'pg_monitor'::regrole
       ) AS has_unexpected_roles,
       EXISTS (
         SELECT 1 FROM pg_shdepend
          WHERE refclassid = 'pg_authid'::regclass
            AND refobjid = $1::oid
            AND deptype IN ('o', 'a')
       ) AS owns_or_acl_objects,
       pg_has_role($1::oid, 'pg_read_all_stats', 'USAGE') AS has_stats`,
      [row.oid],
    );
    const flags = check.rows[0];
    if (
      !flags ||
      flags.has_unexpected_roles === true ||
      flags.owns_or_acl_objects === true ||
      flags.has_stats !== true
    ) {
      throw new RolePostureError();
    }
  }
}

async function verifySingleTargetLogin(
  connectPg: (connectionString: string) => Promise<PgSession>,
  connectionString: string,
  expectedRole: AllowedRole,
  maxAttempts: number,
  sleepMs: (ms: number) => Promise<void>,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let session: PgSession | null = null;
    try {
      session = await connectPg(connectionString);
      if (expectedRole === "slock_monitor") {
        // Match pgActivityMonitor.ts runtime check (not in recovery, slock_monitor, pg_read_all_stats).
        const res = await session.query(
          `SELECT NOT pg_is_in_recovery()
             AND current_user = 'slock_monitor'
             AND session_user = current_user
             AND pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') AS ok`,
        );
        if (res.rows[0]?.ok !== true) {
          throw new LoginVerificationError();
        }
      } else {
        const res = await session.query("SELECT current_user AS current_user");
        if (res.rows[0]?.current_user !== expectedRole) {
          throw new LoginVerificationError();
        }
      }
      return;
    } catch (error) {
      lastError = error;
      // Neon's `-pooler` proxy and read replicas may take a moment to observe a newly
      // enabled role (`28000` NOLOGIN / `28P01` password / transient proxy handshake).
      if (attempt < maxAttempts) {
        await sleepMs(500);
        continue;
      }
      throw error;
    } finally {
      if (session) {
        await session.close().catch(() => {});
      }
    }
  }
  throw lastError ?? new LoginVerificationError();
}

async function putParameterWithRetry(
  ssm: SsmPort,
  name: string,
  value: string,
  keyId: string,
  maxAttempts: number,
  sleepMs: (ms: number) => Promise<void>,
): Promise<SsmPutParameterResult> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await ssm.putSecureParameter(name, value, keyId);
      if (typeof res?.version !== "number" || !Number.isInteger(res.version) || res.version < 1) {
        throw new ConfigValidationError();
      }
      return { version: res.version };
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await sleepMs(250 * 2 ** (attempt - 1));
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? new ConfigValidationError();
}

async function getParameterMetadataWithRetry(
  ssm: SsmPort,
  name: string,
  maxAttempts: number,
  sleepMs: (ms: number) => Promise<void>,
): Promise<SsmParameterMetadataResult> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await ssm.getParameterMetadata(name);
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await sleepMs(250 * 2 ** (attempt - 1));
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? new ConfigValidationError();
}

function collectRedactionTokens(
  passwordBytes: Buffer | null,
  urls: readonly (string | null | undefined)[],
): string[] {
  const tokens: string[] = [];
  if (passwordBytes && passwordBytes.length > 0) {
    tokens.push(passwordBytes.toString("utf8"));
  }
  for (const u of urls) {
    if (!u) continue;
    tokens.push(u);
    try {
      const parsed = new URL(u);
      if (parsed.password) {
        tokens.push(parsed.password);
        tokens.push(decodeURIComponent(parsed.password));
      }
    } catch {
      // ignore malformed URL
    }
  }
  return tokens;
}

export async function runRolePasswordRotation(
  rawArgv: readonly string[],
  deps: RotationDependencies,
): Promise<RotationOutput> {
  let step: RotationStep = "config";
  let passwordBytes: Buffer | null = null;
  let ownerSession: PgSession | null = null;
  let activePlan: ModePlan | null = null;
  let activeMigrationUrl: string | null = null;
  let newOwnerUrlForScrub: string | null = null;
  let alterApplied = false;
  let allSsmWritesSucceeded = false;
  let ownerStatsScrubResult: boolean | null = null;
  let committedReceipts: ParameterRotationReceipt[] | null = null;
  const committedPutVersions: Array<{ name: string; version: number }> = [];
  const knownUrls: string[] = [];
  const writtenTargets: Array<{ name: string; originalValue: string; keyId: string }> = [];
  const sleepFn =
    deps.sleepMs ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  try {
    const plan = parseRotationArgs(rawArgv);
    activePlan = plan;
    const migrationUrl = deps.migrationDatabaseUrl;
    if (!migrationUrl) {
      throw new ConfigValidationError();
    }
    parseValidatedPostgresUrl(migrationUrl);
    activeMigrationUrl = migrationUrl;
    knownUrls.push(migrationUrl);

    passwordBytes = (deps.generatePasswordBytes ?? generateUrlSafePasswordBytes)();
    assertUrlSafeAsciiPassword(passwordBytes);

    step = "ssmBefore";
    let primaryTemplateRead: SsmParameterReadResult | null = null;
    if (plan.primaryTemplateParameter) {
      const tpl = await deps.ssm.getParameterDecrypted(plan.primaryTemplateParameter);
      if (!tpl) {
        throw new ConfigValidationError();
      }
      primaryTemplateRead = tpl;
      knownUrls.push(tpl.value);
    }

    const beforeReads: Array<{
      name: string;
      before: ParameterVersionStamp | null;
      originalValue: string | null;
      templateUrl: string;
      keyId: string;
      isMonitorDirect: boolean;
    }> = [];
    for (const name of plan.parameters) {
      const read = await deps.ssm.getParameterDecrypted(name);
      if (plan.primaryTemplateParameter && primaryTemplateRead !== null) {
        if (read !== null) {
          // Monitor mode is first-time bootstrap only; existing parameter must not be overwritten.
          throw new RoleAlreadyLoginEnabledError();
        }
        beforeReads.push({
          name,
          before: null,
          originalValue: null,
          templateUrl: primaryTemplateRead.value,
          keyId: primaryTemplateRead.keyId,
          isMonitorDirect: true,
        });
      } else {
        if (!read) {
          throw new ConfigValidationError();
        }
        knownUrls.push(read.value);
        beforeReads.push({
          name,
          before: { version: read.version, lastModifiedDate: read.lastModifiedDate },
          originalValue: read.value,
          templateUrl: read.value,
          keyId: read.keyId,
          isMonitorDirect: false,
        });
      }
    }

    step = "parseTargetUrl";
    const rewrittenTargets: Array<{
      name: string;
      before: ParameterVersionStamp | null;
      originalValue: string | null;
      rewrittenUrl: string;
      keyId: string;
    }> = [];
    for (const item of beforeReads) {
      const rewrittenUrl = item.isMonitorDirect
        ? buildDirectMonitorDatabaseUrl(item.templateUrl, passwordBytes)
        : rewriteDatabaseUrlCredentials(item.templateUrl, plan.role, passwordBytes);
      knownUrls.push(rewrittenUrl);
      rewrittenTargets.push({
        name: item.name,
        before: item.before,
        originalValue: item.originalValue,
        rewrittenUrl,
        keyId: item.keyId,
      });
    }
    if (plan.mode === "migration-owner") {
      newOwnerUrlForScrub = rewrittenTargets[0]?.rewrittenUrl ?? null;
    }

    step = "ownerCheck";
    const expectedOwner = deps.expectedSessionOwner ?? "neondb_owner";
    ownerSession = await deps.connectPg(migrationUrl);
    await verifyTargetRolePosture(ownerSession, plan.role, expectedOwner);

    step = "loggingCheck";
    await verifySessionLoggingPosture(ownerSession);

    // For migration-owner, rotating neondb_owner invalidates the current owner password
    // immediately. Prove SSM PutParameter + KMS encrypt works BEFORE executing ALTER ROLE
    // by writing the current value back unchanged, and refresh `before` to that rollback version.
    if (plan.mode === "migration-owner") {
      step = "ssmPreflightPut";
      for (const target of rewrittenTargets) {
        if (target.originalValue === null) {
          throw new ConfigValidationError();
        }
        const preflightPut = await deps.ssm.putSecureParameter(
          target.name,
          target.originalValue,
          target.keyId,
        );
        if (
          typeof preflightPut?.version !== "number" ||
          !Number.isInteger(preflightPut.version) ||
          preflightPut.version < 1
        ) {
          throw new ConfigValidationError();
        }
        const preflightMeta = await deps.ssm.getParameterMetadata(target.name);
        target.before = {
          version: preflightMeta.version,
          lastModifiedDate: preflightMeta.lastModifiedDate,
        };
      }
    }

    step = "alterRole";
    const alterSql = buildPaddedAlterRoleStatement(plan.role, passwordBytes);
    // `pg_stat_statements` records utility statements even when `ALTER ROLE` fails or
    // rolls back at PRE_COMMIT.
    // - If `ALTER ROLE` fails (any mode): the new password never took effect, so scrub
    //   immediately using the existing session / old migration URL, then fail at `alterRole`.
    // - If `ALTER ROLE` succeeds on `monitor` or `server-rw`: scrub immediately before
    //   `verifyLogin` / `ssmPut`; any scrub failure reverts the role to `NOLOGIN`.
    // - If `ALTER ROLE` succeeds on `migration-owner`: there is no `NOLOGIN` revert and the
    //   old migration URL is now invalid, so verify login and persist the new URL to SSM +
    //   read `ssmAfter` receipts FIRST, then scrub (reconnecting with the NEW owner URL if
    //   needed). If that scrub fails, report `step: "statsScrub"` WITH `parameters` receipts
    //   so SSM retains the live owner password and operators can record the receipt.
    let alterFailure: unknown = null;
    try {
      await ownerSession.query(alterSql);
      alterApplied = true;
    } catch (err) {
      alterFailure = err;
    }

    if (alterFailure !== null && plan.mode === "migration-owner" && newOwnerUrlForScrub !== null) {
      // If the connection dropped at commit after Neon applied the new owner password, the old
      // URL is now invalid. Probe login with the new URL: if it succeeds, the ALTER took effect
      // and we continue as applied so the new password is saved to SSM and scrubbed.
      try {
        await verifySingleTargetLogin(
          deps.connectPg,
          newOwnerUrlForScrub,
          plan.role,
          VERIFY_LOGIN_MAX_ATTEMPTS,
          sleepFn,
        );
        await ownerSession.close().catch(() => {});
        ownerSession = null;
        alterApplied = true;
        alterFailure = null;
      } catch {
        // New URL did not authenticate; treat ALTER as unapplied and scrub via old URL below.
      }
    }

    if (alterFailure !== null) {
      step = "statsScrub";
      await scrubAndVerifyRoleAlterStatsWithReconnect(
        ownerSession,
        migrationUrl,
        deps.connectPg,
        plan.role,
        (fresh) => {
          ownerSession = fresh;
        },
      );
      step = "alterRole";
      throw alterFailure;
    }

    if (plan.mode !== "migration-owner") {
      step = "statsScrub";
      await scrubAndVerifyRoleAlterStatsWithReconnect(
        ownerSession,
        migrationUrl,
        deps.connectPg,
        plan.role,
        (fresh) => {
          ownerSession = fresh;
        },
      );
    }

    step = "verifyLogin";
    for (const target of rewrittenTargets) {
      await verifySingleTargetLogin(
        deps.connectPg,
        target.rewrittenUrl,
        plan.role,
        VERIFY_LOGIN_MAX_ATTEMPTS,
        sleepFn,
      );
    }

    step = "ssmPut";
    for (const target of rewrittenTargets) {
      const putRes = await putParameterWithRetry(
        deps.ssm,
        target.name,
        target.rewrittenUrl,
        target.keyId,
        SSM_PUT_MAX_ATTEMPTS,
        sleepFn,
      );
      committedPutVersions.push({ name: target.name, version: putRes.version });
      if (target.originalValue !== null) {
        writtenTargets.push({
          name: target.name,
          originalValue: target.originalValue,
          keyId: target.keyId,
        });
      }
    }
    allSsmWritesSucceeded = true;

    step = "ssmAfter";
    const receipts: ParameterRotationReceipt[] = [];
    for (const target of rewrittenTargets) {
      const afterMeta = await getParameterMetadataWithRetry(
        deps.ssm,
        target.name,
        SSM_PUT_MAX_ATTEMPTS,
        sleepFn,
      );
      receipts.push({
        name: target.name,
        before: target.before,
        after: {
          version: afterMeta.version,
          lastModifiedDate: afterMeta.lastModifiedDate,
        },
      });
    }
    committedReceipts = receipts;

    if (plan.mode === "migration-owner") {
      step = "statsScrub";
      if (!newOwnerUrlForScrub) {
        ownerStatsScrubResult = false;
        throw new ConfigValidationError();
      }
      try {
        await scrubAndVerifyRoleAlterStatsWithReconnect(
          ownerSession,
          newOwnerUrlForScrub,
          deps.connectPg,
          plan.role,
          (fresh) => {
            ownerSession = fresh;
          },
        );
        ownerStatsScrubResult = true;
      } catch (scrubErr) {
        ownerStatsScrubResult = false;
        throw scrubErr;
      }
    }

    await ownerSession?.close().catch(() => {});
    ownerSession = null;

    return {
      ok: true,
      mode: plan.mode,
      role: plan.role,
      tier: plan.tier,
      parameters: receipts,
    };
  } catch (error) {
    const failure: RotationFailureOutput = {
      ok: false,
      step,
      error: sanitizeErrorClass(error),
    };
    const sqlstate = extractSqlState(error);
    if (sqlstate) {
      failure.sqlstate = sqlstate;
      if (sqlstate === "XX000" && error instanceof Error) {
        const redactTokens = collectRedactionTokens(passwordBytes, knownUrls);
        const serverMessage = sanitizeXx000ServerMessage(error.message, redactTokens);
        if (serverMessage) {
          failure.serverMessage = serverMessage;
        }
      }
    }
    const ssmRequestId = extractSsmRequestId(error);
    if (ssmRequestId) failure.ssmRequestId = ssmRequestId;
    if (allSsmWritesSucceeded && committedReceipts !== null) {
      failure.parameters = committedReceipts;
    } else if (allSsmWritesSucceeded && committedPutVersions.length > 0) {
      failure.putVersion = committedPutVersions[0]!.version;
      if (committedPutVersions.length > 1) {
        failure.putVersions = Object.fromEntries(
          committedPutVersions.map((entry) => [entry.name, entry.version]),
        );
      }
    }

    if (alterApplied && activePlan !== null && activePlan.mode === "migration-owner") {
      if (ownerStatsScrubResult === null) {
        if (newOwnerUrlForScrub) {
          try {
            await scrubAndVerifyRoleAlterStatsWithReconnect(
              ownerSession,
              newOwnerUrlForScrub,
              deps.connectPg,
              activePlan.role,
              (fresh) => {
                ownerSession = fresh;
              },
            );
            ownerStatsScrubResult = true;
          } catch {
            ownerStatsScrubResult = false;
          }
        } else {
          ownerStatsScrubResult = false;
        }
      }
      failure.statsScrubbed = ownerStatsScrubResult;
    }

    if (
      alterApplied &&
      !allSsmWritesSucceeded &&
      activePlan !== null &&
      (activePlan.role === "slock_server_rw" || activePlan.role === "slock_monitor")
    ) {
      const revertSql = buildRevertNoLoginStatement(activePlan.role);
      try {
        for (let i = writtenTargets.length - 1; i >= 0; i -= 1) {
          const wt = writtenTargets[i];
          await putParameterWithRetry(
            deps.ssm,
            wt.name,
            wt.originalValue,
            wt.keyId,
            SSM_PUT_MAX_ATTEMPTS,
            sleepFn,
          );
        }
        if (ownerSession) {
          try {
            await ownerSession.query(revertSql);
          } catch {
            await ownerSession.close().catch(() => {});
            ownerSession = null;
            if (!activeMigrationUrl) {
              throw new ConfigValidationError();
            }
            ownerSession = await deps.connectPg(activeMigrationUrl);
            await ownerSession.query(revertSql);
          }
        } else {
          if (!activeMigrationUrl) {
            throw new ConfigValidationError();
          }
          ownerSession = await deps.connectPg(activeMigrationUrl);
          await ownerSession.query(revertSql);
        }
        // Best-effort cleanup of the harmless `ALTER ROLE ... NOLOGIN` entry too.
        await scrubAndVerifyRoleAlterStats(ownerSession, activePlan.role).catch(() => {});
        failure.reverted = true;
      } catch {
        failure.reverted = false;
      }
    }

    return failure;
  } finally {
    passwordBytes?.fill(0);
    if (ownerSession) {
      await ownerSession.close().catch(() => {});
    }
  }
}

export function createAwsSsmPort(client: SSMClient): SsmPort {
  return {
    async getParameterDecrypted(name: string): Promise<SsmParameterReadResult | null> {
      let rawValue: string;
      let version: number;
      let lastModifiedDate: string;
      try {
        const res = await client.send(
          new GetParameterCommand({
            Name: name,
            WithDecryption: true,
          }),
        );
        const param = res.Parameter;
        if (
          !param ||
          typeof param.Value !== "string" ||
          typeof param.Version !== "number" ||
          !(param.LastModifiedDate instanceof Date)
        ) {
          throw new ConfigValidationError();
        }
        rawValue = param.Value;
        version = param.Version;
        lastModifiedDate = param.LastModifiedDate.toISOString();
      } catch (error) {
        if (error instanceof ParameterNotFound) {
          return null;
        }
        throw error;
      }

      const desc = await client.send(
        new DescribeParametersCommand({
          ParameterFilters: [
            {
              Key: "Name",
              Option: "Equals",
              Values: [name],
            },
          ],
        }),
      );
      const keyId = desc.Parameters?.[0]?.KeyId;
      if (typeof keyId !== "string" || keyId.length === 0) {
        throw new ConfigValidationError();
      }

      return {
        value: rawValue,
        version,
        lastModifiedDate,
        keyId,
      };
    },
    async putSecureParameter(
      name: string,
      value: string,
      keyId: string,
    ): Promise<SsmPutParameterResult> {
      const res = await client.send(
        new PutParameterCommand({
          Name: name,
          Value: value,
          Type: "SecureString",
          Overwrite: true,
          KeyId: keyId,
        }),
      );
      if (typeof res.Version !== "number" || !Number.isInteger(res.Version) || res.Version < 1) {
        throw new ConfigValidationError();
      }
      return { version: res.Version };
    },
    async getParameterMetadata(name: string): Promise<SsmParameterMetadataResult> {
      const res = await client.send(
        new GetParameterCommand({
          Name: name,
          WithDecryption: false,
        }),
      );
      const param = res.Parameter;
      if (
        !param ||
        typeof param.Version !== "number" ||
        !(param.LastModifiedDate instanceof Date)
      ) {
        throw new ConfigValidationError();
      }
      return {
        version: param.Version,
        lastModifiedDate: param.LastModifiedDate.toISOString(),
      };
    },
  };
}

export async function connectNodePostgres(connectionString: string): Promise<PgSession> {
  const client = new pg.Client({ connectionString });
  // Swallow async socket error payloads so raw connection details never print.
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

async function main(): Promise<void> {
  const ssmClient = new SSMClient({ region: "ap-southeast-1", maxAttempts: 2 });
  try {
    const output = await runRolePasswordRotation(process.argv.slice(2), {
      migrationDatabaseUrl: process.env.DATABASE_URL,
      ssm: createAwsSsmPort(ssmClient),
      connectPg: connectNodePostgres,
    });
    console.log(JSON.stringify(output));
    if (!output.ok) {
      process.exitCode = 1;
    }
  } finally {
    ssmClient.destroy();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isEntrypoint) {
  await main();
}
