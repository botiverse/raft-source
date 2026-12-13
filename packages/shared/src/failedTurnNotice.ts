/**
 * Failed Turn Notice & Retry contract (#proj-runtime:#139, design artifact v5).
 *
 * Keeps the closed failure-class enum, wire DTOs, daemon <-> server control
 * frames, capability constant, retryability rules, and per-viewer projection
 * (including wire-level outsider collapse and strict omission of `rawDetail`)
 * in one shared module so server, daemon, and web cannot drift.
 */

/** Advertised by daemons that emit `agent:turn_failed` and handle `agent:retry_turn`. */
export const DAEMON_CAPABILITY_FAILED_TURN_NOTICE = "agent:failed-turn-notice";

/** Server -> web socket event when a failed-turn notice appears or updates (e.g. blocker cleared -> Retry). */
export const AGENT_TURN_FAILED_SOCKET_EVENT = "agent:turn_failed";

/** Server -> web socket event when a failed-turn notice clears from a conversation. */
export const AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT = "agent:turn_failed_cleared";

/** Lifetime of persisted `agent_failed_turns` rows (filtered on read and swept periodically). */
export const FAILED_TURN_NOTICE_TTL_MS = 24 * 60 * 60_000;

/** Maximum future horizon accepted for a `quota_exhausted` reset timestamp (matches daemon `PROVIDER_LIMIT_RESET_MAX_AHEAD_MS`, 8 days). */
export const FAILED_TURN_RESET_MAX_AHEAD_MS = 8 * 24 * 60 * 60_000;

/**
 * Automatic quota-reset resume timing and safety bounds (#proj-runtime:#151):
 * - Skew buffer: wait 15s past `resets_at` so minor server/provider clock skew
 *   doesn't immediately re-hit the expiring window.
 * - TTL margin: only promise/run auto-resume when `resets_at` lands cleanly
 *   before the row's 24h TTL expires (weekly limits stay on manual Retry).
 * - Per-turn and unattended streak caps prevent infinite cross-window loops.
 */
export const QUOTA_AUTO_RESUME_SKEW_BUFFER_MS = 15_000;
export const QUOTA_AUTO_RESUME_TTL_MARGIN_MS = 60_000;
export const QUOTA_AUTO_RESUME_STAGGER_MS = 5_000;
export const QUOTA_AUTO_RESUME_MAX_PER_TURN = 2;
export const QUOTA_AUTO_RESUME_MAX_UNATTENDED_STREAK = 3;

/** Per-agent manual Retry limit across all callers and conversations: 3 presses per 5 minutes. */
export const FAILED_TURN_RETRY_LIMIT_MAX = 3;
export const FAILED_TURN_RETRY_LIMIT_WINDOW_MS = 5 * 60_000;

/**
 * Duration after which a `retrying` row with no new reply/turn/failure is treated as `failed`
 * again on read and retry, so a dropped or crashed `agent:retry_turn` never hides a notice forever.
 */
export const FAILED_TURN_RETRYING_STALE_MS = 3 * 60_000;

/** Defensive wire bounds for daemon-reported conversation targets. */
export const FAILED_TURN_MAX_TARGETS = 16;
export const FAILED_TURN_MAX_TRIGGER_MESSAGE_IDS_PER_TARGET = 32;

/**
 * Closed set of failure classes stored in `agent_failed_turns`.
 * Matches design artifact v5 sections 3 and 5 (`OperationAbortedError` never creates a record).
 */
export const FAILED_TURN_FAILURE_CLASSES = [
  "ProviderConnectionError",
  "ProviderStreamError",
  "ProviderServerError",
  "TimeoutError",
  "RateLimitError",
  "quota_exhausted",
  "AuthError",
  "BillingError",
  "ModelConfigError",
  "InputTooLargeError",
  "MessageTooLargeError",
  "RuntimeError",
] as const;

export type FailedTurnFailureClass = (typeof FAILED_TURN_FAILURE_CLASSES)[number];

/** Opaque wire class sent to guests and cross-server joint-channel viewers for account-sensitive failures. */
export const FAILED_TURN_OUTSIDER_COLLAPSED_CLASS = "manager_action_required" as const;

export type FailedTurnWireFailureClass =
  | FailedTurnFailureClass
  | typeof FAILED_TURN_OUTSIDER_COLLAPSED_CLASS;

const FAILED_TURN_FAILURE_CLASS_SET: ReadonlySet<string> = new Set(FAILED_TURN_FAILURE_CLASSES);

export function isFailedTurnFailureClass(value: unknown): value is FailedTurnFailureClass {
  return typeof value === "string" && FAILED_TURN_FAILURE_CLASS_SET.has(value);
}

/**
 * Account-sensitive failure classes collapsed on the wire to `manager_action_required`
 * (with `resetsAt: null` and no owner name) for guests and cross-server joint-channel viewers.
 */
export const ACCOUNT_SENSITIVE_FAILED_TURN_CLASSES: ReadonlySet<FailedTurnFailureClass> = new Set([
  "AuthError",
  "BillingError",
  "ModelConfigError",
  "quota_exhausted",
]);

/**
 * Agent-wide account/model blocker classes disproved once the agent's primary
 * runtime completes a turn or the agent migrates to another Computer.
 * Per-conversation/session classes (including `InputTooLargeError` and transient
 * failures) are excluded so success elsewhere or a session-preserving move does
 * not prematurely hide them.
 */
export const AGENT_RECOVERY_CLEARED_FAILED_TURN_CLASSES = [
  "AuthError",
  "BillingError",
  "ModelConfigError",
  "quota_exhausted",
] as const satisfies readonly FailedTurnFailureClass[];

/**
 * Failure classes that are immediately retryable without a prior manager fix.
 * `MessageTooLargeError` is explicitly non-retryable (retrying the same oversized input cannot succeed).
 */
export const RETRYABLE_FAILED_TURN_CLASSES: ReadonlySet<FailedTurnFailureClass> = new Set([
  "ProviderConnectionError",
  "ProviderStreamError",
  "ProviderServerError",
  "TimeoutError",
  "RateLimitError",
  "RuntimeError",
]);

export type FailedTurnRecordState = "failed" | "retrying";

export type FailedTurnClearedReason =
  | "retrying"
  | "agent_replied"
  | "agent_recovered"
  | "new_turn"
  | "migrated"
  | "stopped"
  | "deleted"
  | "reset_session"
  | "removed_from_channel"
  | "expired";

/** One conversation woken by the failed turn (UUIDs only — never message text). */
export interface FailedTurnTarget {
  /** Parent channel (for channels, DMs, task conversations, and threads alike). */
  channelId: string;
  /** Thread root message UUID when the target is a thread; null otherwise. */
  parentMessageId: string | null;
  /** Delivered triggering message UUIDs that woke this turn in this conversation. */
  triggerMessageIds: string[];
}

/** Daemon -> Server frame emitted when a turn ends in failure after any auto-rewake fails or skips. */
export interface AgentTurnFailedFrame {
  type: "agent:turn_failed";
  agentId: string;
  launchId?: string;
  /** Daemon-minted UUID for this runtime turn. */
  turnId: string;
  failureClass: FailedTurnFailureClass;
  /** Optional ISO timestamp, only for `quota_exhausted` when a valid future reset is known. */
  resetsAt?: string | null;
  /** True if the turn produced any visible output or executed any tool call before failing. */
  partialOutput: boolean;
  /** Optional scrubbed diagnostic text; never sent on WebSocket events or written to server logs. */
  rawDetail?: string | null;
  targets: FailedTurnTarget[];
  /** Optional ISO timestamp recorded by the daemon when the turn failed. */
  failedAt?: string;
}

/**
 * Open reason union for `agent:retry_turn` (#proj-runtime:#151).
 * Daemons treat any unrecognized reason string as `"manual"` so future server
 * values remain backwards-compatible without a daemon upgrade.
 */
export type AgentRetryTurnReason = "manual" | "quota_reset" | (string & {});

/** Server -> Daemon control frame instructing the daemon to start a fresh retry turn (bypasses error backoff). */
export interface AgentRetryTurnFrame {
  type: "agent:retry_turn";
  agentId: string;
  turnId: string;
  targets: FailedTurnTarget[];
  /** Optional Raft conversation refs (e.g. `#general`, `#engineering:a1b2c3d4`) for the retry prompt. */
  targetRefs?: string[];
  partialOutput: boolean;
  /** Optional trigger reason (`"manual"` default; `"quota_reset"` for server auto-resume). */
  reason?: AgentRetryTurnReason;
}

/**
 * Daemon -> Server ack sent once the daemon accepts `agent:retry_turn` and
 * starts the retried turn (or observes that a turn is already actively running).
 * The server deletes the `retrying` row on receipt so the 3-minute stale-retrying
 * recovery window only covers lost dispatches, never a healthy long-running retry.
 */
export interface AgentRetryTurnStartedFrame {
  type: "agent:retry_turn_started";
  agentId: string;
  launchId?: string;
  turnId: string;
}

export type FailedTurnAuthKind = "machine_sign_in" | "api_key";

/**
 * Server -> Client wire payload for both HTTP conversation reads and WebSocket `agent:turn_failed`.
 * Intentionally omits `rawDetail` — managers read diagnostic detail exclusively via manager-authorized HTTP.
 */
export interface AgentFailedTurnNoticeWire {
  turnId: string;
  agentId: string;
  serverId: string;
  channelId: string;
  parentMessageId: string | null;
  failureClass: FailedTurnWireFailureClass;
  resetsAt: string | null;
  partialOutput: boolean;
  canRetry: boolean;
  canManage: boolean;
  /** Agent owner / admin name for non-manager members on the same server; null for managers and outsiders. */
  managerDisplayName: string | null;
  /** Human-readable provider label (e.g. "Claude", "OpenAI", "Mistral"), when known. */
  providerName: string | null;
  /** Human-readable runtime label (e.g. "Claude Code", "Codex"), when known. */
  runtimeName: string | null;
  /**
   * Only populated on non-collapsed `AuthError` notices: distinguishes a machine-shared
   * CLI sign-in (`machine_sign_in`, Sign in dialog) from an agent-owned API key / custom
   * provider (`api_key`, Open settings). Always omitted for outsiders.
   */
  authKind?: FailedTurnAuthKind | null;
  createdAt: string;
}

/** Server -> Client WebSocket payload for `agent:turn_failed_cleared`. */
export interface AgentFailedTurnClearedWire {
  agentId: string;
  turnId: string;
  channelId: string;
  parentMessageId: string | null;
  reason: FailedTurnClearedReason;
}

export type FailedTurnViewerKind = "manager" | "member" | "outsider";

function toEpochMs(value: string | Date | null | undefined): number | null {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Whether a `quota_exhausted` notice has auto-expired because its known quota
 * reset time has arrived (and no manager blocker-clear turned it into an
 * actionable Retry on a new model/config).
 */
export function isFailedTurnQuotaResetElapsed(
  input: {
    failureClass: string;
    resetsAt?: string | Date | null;
    blockerClearedAt?: string | Date | null;
  },
  nowMs: number = Date.now(),
): boolean {
  if (input.failureClass !== "quota_exhausted") return false;
  if (toEpochMs(input.blockerClearedAt) !== null) return false;
  const resetsAtMs = toEpochMs(input.resetsAt);
  return resetsAtMs !== null && nowMs >= resetsAtMs;
}

/**
 * Whether a `quota_exhausted` failed-turn row is eligible for automatic
 * continuation when `quota_reset_auto_resume_v0` is enabled (#proj-runtime:#151):
 * - Must be `quota_exhausted` with no manager `blockerClearedAt`
 * - Must have a valid `resetsAt` that lands before the row's 24h TTL expires
 *   (with `QUOTA_AUTO_RESUME_TTL_MARGIN_MS` headroom), so multi-day / weekly
 *   limits never promise an automatic resume that the 24h TTL would expire first.
 */
export function isQuotaAutoResumeEligible(input: {
  failureClass: string;
  resetsAt?: string | Date | null;
  createdAt?: string | Date | null;
  blockerClearedAt?: string | Date | null;
}): boolean {
  if (input.failureClass !== "quota_exhausted") return false;
  if (toEpochMs(input.blockerClearedAt) !== null) return false;
  const resetsAtMs = toEpochMs(input.resetsAt);
  const createdAtMs = toEpochMs(input.createdAt);
  if (resetsAtMs === null || createdAtMs === null) return false;
  return resetsAtMs + QUOTA_AUTO_RESUME_TTL_MARGIN_MS < createdAtMs + FAILED_TURN_NOTICE_TTL_MS;
}

/**
 * Whether Retry is currently permitted for a failed-turn record:
 * - Immediately retryable classes (`RETRYABLE_FAILED_TURN_CLASSES`)
 * - A non-retryable blocker that has been cleared (`blockerClearedAt != null`)
 *
 * `quota_exhausted` notices with a known `resetsAt` auto-expire once `resetsAt`
 * passes rather than staying around as a Retry prompt.
 */
export function isFailedTurnRetryPermitted(
  input: {
    failureClass: FailedTurnFailureClass;
    resetsAt?: string | Date | null;
    blockerClearedAt?: string | Date | null;
    /**
     * #proj-runtime:#151: when `quota_reset_auto_resume_v0` keeps an eligible
     * `quota_exhausted` row alive past `resetsAt` (e.g. during cooldown, 30m
     * cap, or Redis unavailability), allow manual Retry immediately.
     */
    allowElapsedQuotaRetry?: boolean;
  },
  nowMs: number = Date.now(),
): boolean {
  if (RETRYABLE_FAILED_TURN_CLASSES.has(input.failureClass)) return true;
  if (toEpochMs(input.blockerClearedAt) !== null) return true;
  if (input.allowElapsedQuotaRetry === true && isFailedTurnQuotaResetElapsed(input, nowMs)) return true;
  return false;
}

export interface ProjectFailedTurnInput {
  turnId: string;
  agentId: string;
  serverId: string;
  channelId: string;
  parentMessageId: string | null;
  failureClass: FailedTurnFailureClass;
  resetsAt: string | Date | null;
  partialOutput: boolean;
  blockerClearedAt: string | Date | null;
  /**
   * Whether the viewer passes `canUserPostToChannel` for every stored target of
   * this turn (defaults to `true`). Managers always bypass this check; non-managers
   * with `false` receive `canRetry: false` (matching 403 `retry_needs_manager`).
   */
  callerCanRetryTargets?: boolean;
  managerDisplayName: string | null;
  providerName: string | null;
  runtimeName: string | null;
  authKind?: FailedTurnAuthKind | null;
  /** #proj-runtime:#151: permit manual Retry once `resetsAt` has elapsed while auto-resume is holding the row. */
  allowElapsedQuotaRetry?: boolean;
  createdAt: string | Date;
}

/**
 * Pure per-viewer wire projection for a failed-turn notice.
 * - Never includes `rawDetail`.
 * - For `outsider` (guests on the agent's server or cross-server joint-channel viewers):
 *   collapses account-sensitive classes (`AuthError`, `BillingError`, `ModelConfigError`, `quota_exhausted`)
 *   to `manager_action_required`, strips `resetsAt`, `providerName`, `runtimeName`, and `authKind`,
 *   sets `canManage: false`, and always strips `managerDisplayName` and `runtimeName`.
 *   Non-account-sensitive failures keep `providerName` so temporary errors match the design table
 *   (e.g. "Claude had a problem") while still withholding `managerDisplayName` and `runtimeName`.
 * - For `member` (non-manager member on the agent's own server): keeps full class, `resetsAt`, and `managerDisplayName`
 *   (or null when the server hides its human directory from members).
 * - For `manager` (`editAgents` / creator / assistant owner on the agent's own server): sets `canManage: true` and `managerDisplayName: null`.
 */
export function projectFailedTurnForViewer(
  input: ProjectFailedTurnInput,
  viewer: FailedTurnViewerKind,
  nowMs: number = Date.now(),
): AgentFailedTurnNoticeWire {
  const canRetry = isFailedTurnRetryPermitted(
    {
      failureClass: input.failureClass,
      resetsAt: input.resetsAt,
      blockerClearedAt: input.blockerClearedAt,
      allowElapsedQuotaRetry: input.allowElapsedQuotaRetry,
    },
    nowMs,
  ) && (viewer === "manager" || input.callerCanRetryTargets !== false);
  const collapseForOutsider = viewer === "outsider" && ACCOUNT_SENSITIVE_FAILED_TURN_CLASSES.has(input.failureClass);
  const resetsAtIso = input.resetsAt instanceof Date
    ? input.resetsAt.toISOString()
    : typeof input.resetsAt === "string"
      ? input.resetsAt
      : null;
  const createdAtIso = input.createdAt instanceof Date ? input.createdAt.toISOString() : input.createdAt;

  return {
    turnId: input.turnId,
    agentId: input.agentId,
    serverId: input.serverId,
    channelId: input.channelId,
    parentMessageId: input.parentMessageId,
    failureClass: collapseForOutsider ? FAILED_TURN_OUTSIDER_COLLAPSED_CLASS : input.failureClass,
    resetsAt: collapseForOutsider || input.blockerClearedAt != null ? null : resetsAtIso,
    partialOutput: input.partialOutput,
    canRetry,
    canManage: viewer === "manager",
    managerDisplayName: viewer === "member" ? input.managerDisplayName : null,
    providerName: collapseForOutsider ? null : input.providerName,
    runtimeName: viewer === "outsider" ? null : input.runtimeName,
    ...(!collapseForOutsider && viewer !== "outsider" && input.failureClass === "AuthError" && input.authKind ? { authKind: input.authKind } : {}),
    createdAt: createdAtIso,
  };
}
