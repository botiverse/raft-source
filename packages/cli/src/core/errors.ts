import { isRefusalCode, type RefusalCode } from "@botiverse/raft-shared/src/refusalCodes";
import { exceptionText, outside, OutsideSentence, placesFromJournal, type OutsidePlace } from "./outsideText";

// CLI-local errors use SCREAMING_SNAKE_CASE. Server-passthrough codes keep
// their wire casing so callers can branch on the exact server contract.
/**
 * A code is for a program. An error an agent or a person only has to read is
 * its sentence and its next step, and has no code: `new CliError({ message,
 * suggestedNextAction })` prints no `Code:` line and its `--json` form has no
 * `code`.
 *
 * To give an error a code, register it here with the program that acts on
 * it: the file that compares it, and what that file does with it.
 * `errorCodes.test.ts` checks that the file exists and compares the code, so
 * an entry cannot outlive its reader. A code that is only printed is not a
 * reason: say it in the sentence.
 */
export const CLI_ERROR_CODES = {
  BRIDGE_WAKE_STREAM_UNAVAILABLE: { file: "packages/cli/src/commands/agent/bridge.ts", does: "falls back from the wake stream to polling" },
  PROFILE_FILE_UNREADABLE: { file: "packages/cli/src/commands/agent/logout.ts", does: "treats a profile whose credential file is already gone as logged out" },
  INVALID_JSON_RESPONSE: { file: "packages/cli/src/commands/proc/_client.ts", does: "answers that an older Computer has no proc routes" },
  REMINDER_APP_NOT_INSTALLED: { file: "packages/cli/src/commands/reminder/_app.ts", does: "falls back to the Server's own reminders" },
  INTEGRATION_NOT_FOUND: { file: "packages/cli/src/commands/reminder/_triggerApp.ts", does: "answers that the Reminder app is not on this server" },
  RATE_LIMITED: { file: "packages/cli/src/commands/artifact/review.ts", does: "keeps the Server's wait sentence instead of adding its own about images left behind" },
  SERVER_5XX: { file: "packages/cli/src/commands/agent/bridge.ts", does: "retries the bridge loop instead of stopping it" },
  NOT_FOUND: { file: "packages/cli/src/commands/reminder/_app.ts", does: "looks the reminder up in the Reminder app when the Server does not have it" },
  CANCEL_FAILED: { file: "packages/cli/src/commands/reminder/cancel.ts", does: "asks the Reminder app to cancel a reminder the Server refused to" },
} as const satisfies Record<string, { file: string; does: string }>;

/**
 * The codes that existed before the register (2026-11-20), not yet gone
 * through: each either moves to CLI_ERROR_CODES with its reader or loses its
 * code. Frozen: `errorCodes.test.ts` pins how many there are, and the number
 * only goes down. Never add one here.
 */
export const LEGACY_CLI_ERROR_CODES = [
  "MISSING_AGENT_ID",
  "MISSING_SERVER_URL",
  "MISSING_AGENT_PROXY_URL",
  "MULTIPLE_AGENT_PROXY_TOKENS",
  "MISSING_AGENT_PROXY_TOKEN",
  "MISSING_TOKEN",
  "CHECK_FAILED",
  "ARCHIVE_FAILED",
  "AMEND_FAILED",
  "COMMENTS_FAILED",
  "CREATE_FAILED",
  "RECEIPT_FAILED",
  "INBOX_CHECK_FAILED",
  "INBOX_UNAVAILABLE",
  // RFC 081 `raft inbox read` / `raft inbox dismiss` refusals (shared AGENT_INBOX_ERROR_CODES) and their fallbacks.
  "INBOX_ITEMS_DISABLED",
  "INBOX_READ_FAILED",
  "INBOX_DISMISS_FAILED",
  "EXPIRED",
  "INVALID_CURSOR",
  "NEEDS_ACK",
  "MESSAGE_CHECK_REMOVED",
  "INVALID_BEFORE",
  "BEFORE_TOO_RECENT",
  "TOKEN_FILE_UNREADABLE",
  "TOKEN_FILE_EMPTY",
  "PROFILE_FILE_INVALID",
  "PROFILE_MANAGED_CONTEXT_CONFLICT",
  "MANAGED_WRAPPER_UNAVAILABLE",
  "MANAGED_WRAPPER_REQUIRED",
  "MANAGED_WRAPPER_FORWARD_FAILED",
  // The daemon proxy refused a request whose launch has ended (shared cliStableEntry.ts LOCAL_PROXY_LIFECYCLE_CODES).
  "LAUNCH_SUPERSEDED",
  "AGENT_NOT_RUNNING",
  "AGENT_ID_MISMATCH",
  "BRIDGE_EXPECTED_AGENT_REQUIRED",
  "BRIDGE_IDENTITY_MISMATCH",
  "SEND_HELD_AS_DRAFT",
  "ATTACHMENT_ID_INVALID",
  "SEND_HELD",
  // A task write (create/claim/assign/unassign/unclaim/update/amend) held for unseen messages: nothing was applied (commands/freshness/_taskHold.ts).
  "TASK_WRITE_HELD",
  "GUIDANCE_DELIVERED",
  // A continuation's answer was refused, or its store failed (commands/continuation).
  "CONTINUATION_REFUSED",
  "CONTINUATION_STORE_FAILED",
  "SEND_DRAFT_NOT_FOUND",
  "SEND_DRAFT_EXPIRED",
  "THREAD_CONTEXT_TARGET_CONFIRMATION_REQUIRED",
  "INVALID_ARG",
  // `raft action prepare`: the card JSON has no `type`, or the Server refused the card.
  "INVALID_ACTION",
  // `raft action prepare`: a refusal without a well-formed code from the Server (its sentence and next step). A code in REFUSAL_CODES is copied through instead.
  "PREPARE_FAILED",
  // `raft action withdraw`: a refusal without a well-formed code from the Server. A code in REFUSAL_CODES (ALREADY_ANSWERED) is copied through instead.
  "WITHDRAW_FAILED",
  "INVALID_SCOPE",
  "INVALID_TARGET",
  "IDENTITY_MISMATCH",
  "PROMPT_UNAVAILABLE",
  "WHOAMI_FAILED",
  "INFO_FAILED",
  "INTEGRATION_SESSION_HANDOFF_FAILED",
  // `raft reminder` on a server whose reminders live in the Reminder app: the app refused (4xx; its own code in details.app_code),
  // failed or gave no answer; or whether the reminders moved there could not be read.
  "REMINDER_APP_REFUSED",
  "REMINDER_APP_FAILED",
  "REMINDER_APP_UNKNOWN",
  "HISTORY_FAILED",
  "HISTORY_LIMITED",
  "UNSUPPORTED_BY_SERVER",
  "JOIN_FAILED",
  "KNOWLEDGE_GET_FAILED",
  "KNOWLEDGE_SEARCH_FAILED",
  "KNOWLEDGE_CONTEXT_INVALID",
  "LAST_MEMBER",
  "LEAVE_FAILED",
  "LIST_FAILED",
  "MEMBERS_FAILED",
  "MUTE_FAILED",
  "MENTION_ACTION_FAILED",
  "AMBIGUOUS_ID",
  "BRIDGE_ALREADY_RUNNING",
  "BRIDGE_WAKE_HINTS_FAILED",
  "BRIDGE_WAKE_STREAM_FAILED",
  "BRIDGE_ACTIVITY_DRAIN_FAILED",
  "BRIDGE_ACTIVITY_FORWARD_FAILED",
  "BRIDGE_REQUIRES_PROFILE",
  // Workspace Artifacts (`raft artifact …`): the codes the CLI itself makes. The Server's own are copied
  // through only when REFUSAL_CODES lists them (serverRefusalCode).
  "INVALID_PATH",
  "TARGET_REQUIRED",
  "FILE_TOO_LARGE",
  "ARTIFACT_FAILED",
  "ARTIFACT_DIR_CONFLICT",
  // The Server refusing a CLI too old for the route (426; Artifacts' minimum CLI version): the Server's code, shown as it is.
  "CLIENT_UPGRADE_REQUIRED",
  "PROFILE_SHOW_FAILED",
  "READ_FAILED",
  "SEARCH_FAILED",
  // `raft context search|read` when the Server's refusal carries no code of its own.
  "CONTEXT_QUERY_FAILED",
  "SCOPE_DENIED",
  "QUERY_TOO_BROAD",
  "SEARCH_TIMEOUT",
  "SEARCH_UNAVAILABLE",
  "PROXY_5XX",
  "UNFOLLOW_FAILED",
  "UNARCHIVE_FAILED",
  "UNMUTE_FAILED",
  "UNCLAIM_FAILED",
  "CLAIM_FAILED",
  "CLAIM_CONFLICT",
  "ASSIGN_FAILED",
  "DELETE_FAILED",
  "CONVERT_FAILED",
  "UPDATE_FAILED",
  // `raft channel set-role`: a refusal whose code is not in REFUSAL_CODES.
  "SET_ROLE_FAILED",
  // Channel announcements (`raft artifact push --announcement`): refused before the push, or the set after it.
  "CHANNEL_ANNOUNCEMENT_DISABLED",
  "CHANNEL_ANNOUNCEMENT_FORBIDDEN",
  "CHANNEL_ANNOUNCEMENT_NOT_SET",
  "VIEW_FAILED",
  "VERSION_UNAVAILABLE",
  "WAIT_FAILED",
  "LOCAL_WRITE_FAILED",
  "LOCAL_WRITE_SOURCE_FAILED",
  "LOCAL_WRITE_DESTINATION_FAILED",
  "LOCAL_WRITE_PARTIAL_FAILED",
  "LOCAL_WRITE_POST_COMMIT_FAILED",
  "LOCAL_WRITE_SIZE_EXCEEDED",
  "INTERNAL_BUG",
  "knowledge_agent_missing",
  "knowledge_internal_error",
  "knowledge_intent_invalid",
  "knowledge_language_unsupported",
  "knowledge_not_found",
  "knowledge_query_invalid",
  "knowledge_reason_invalid",
  "knowledge_scope_invalid",
  "knowledge_source_invalid",
  "knowledge_topic_invalid",
  "knowledge_trace_id_invalid",
  "knowledge_turn_id_invalid",
  "unsupported_capability",
  "task_v2_use_create",
  "task_target_use_task_command",
  "FOLLOW_FAILED",
  // `raft focus` / `raft unfocus`: a refusal whose code is not in REFUSAL_CODES.
  "FOCUS_FAILED",
  "UNFOCUS_FAILED",
  "REPLY_FAILED",
  // `raft proc`: this Computer's daemon runs no jobs (older, Windows, not daemon-managed), and the daemon's refusals.
  "PROC_UNSUPPORTED",
  "PROC_INVALID_NAME",
  "PROC_NAME_TAKEN",
  "PROC_LIMIT",
  "PROC_NOT_FOUND",
  "PROC_SCOPE_UNCONFIRMED",
  "PROC_RUNTIME_RESTRICTED",
  "PROC_FAILED",
  // `raft migration retry`: a refusal outside the Server's AGENT_MIGRATION_RETRY_REFUSAL_CODES (those have their own sentence and no code).
  "MIGRATION_RETRY_FAILED",
] as const;

export type CliErrorCode = keyof typeof CLI_ERROR_CODES | typeof LEGACY_CLI_ERROR_CODES[number];

const LISTED_CLI_ERROR_CODES: ReadonlySet<string> = new Set([...Object.keys(CLI_ERROR_CODES), ...LEGACY_CLI_ERROR_CODES]);

/**
 * For a code another CLI error class holds as a string (a bootstrap error, an
 * argument error): it is kept only when it is a listed CLI code. Any other name
 * is dropped, and the error is then its sentence and its next step.
 */
export function listedCliErrorCode(name: string | null | undefined): CliErrorCode | undefined {
  return name != null && LISTED_CLI_ERROR_CODES.has(name) ? (name as CliErrorCode) : undefined;
}

/** What a CliError may carry: a code the CLI itself makes or reads, or one of the Server's closed list. */
export type CliErrorCodeOrRefusal = CliErrorCode | RefusalCode;

/**
 * The Server's code is copied onto the CLI error exactly when it is in the Server's
 * closed list (REFUSAL_CODES): those are the codes a program may act on, so a script
 * reading `--json` sees what the SDK sees. Any other name the Server sends is for
 * reading: the error is then its sentence and its next step.
 */
export function serverRefusalCode(name: string | null | undefined): RefusalCode | ServerCodeReadHere | undefined {
  if (isRefusalCode(name)) return name;
  return (SERVER_CODES_READ_HERE as readonly (string | null | undefined)[]).includes(name) ? (name as ServerCodeReadHere) : undefined;
}

/**
 * The one Server code the CLI reads that REFUSAL_CODES does not list: the
 * generic not-found of the Server's own reminders, which the reminder commands
 * answer by asking the Reminder app. Listing it would make every route's
 * not-found a code programs may act on. It goes away with the Server's own
 * legacy reminders.
 */
const SERVER_CODES_READ_HERE = ["NOT_FOUND"] as const satisfies readonly (keyof typeof CLI_ERROR_CODES)[];
type ServerCodeReadHere = typeof SERVER_CODES_READ_HERE[number];

export interface FileWriteEffectState {
  targetPath: string;
  targetCommitted: boolean;
  bytesWritten?: number;
  created?: boolean;
  overwritten?: boolean;
  unknown?: boolean;
  dirCreated?: boolean;
  dirCreatedPath?: string;
  dirCleaned?: boolean;
  tempDirCreated?: boolean;
  tempDirCleaned?: boolean;
  cleanupFailed?: boolean;
  retainedParentDirs?: string[];
  retainedTempArtifacts?: string[];
  tempFileCreated?: boolean;
  tempFilePath?: string;
}

export type CliEffect = "draft_saved" | "message_queued" | "not_executed";

/**
 * Text-only presentation intent. When set, the text renderer omits the labelled
 * lines that merely restate what the command already printed in full above
 * (Effect / Draft saved / Next action). `Error`, `Code` and `Retryable` carry the
 * classification and are never omitted. JSON output is unaffected.
 */
export type CliTextDetailMode = "omit_restated_lines";

export interface CliErrorOptions {
  /** Only when a program acts on it (CLI_ERROR_CODES). Absent: the error is its sentence and its next step. */
  code?: CliErrorCodeOrRefusal;
  /** A sentence built with the `outside` tag (core/outsideText.ts) when it embeds a value that is not Raft's. */
  message: string | OutsideSentence;
  exitCode?: number;
  cause?: unknown;
  suggestedNextAction?: string | OutsideSentence;
  textDetailMode?: CliTextDetailMode;
  draftSaved?: boolean;
  effect?: CliEffect;
  details?: Record<string, unknown>;
  layer?: string;
  correlationId?: string;
  proxyFailureClass?: string;
  proxyCauseCode?: string;
  proxyRouteFamily?: string;
  proxyUpstreamLayer?: string;
  proxyUpstreamStatus?: number;
  proxyResponseStarted?: boolean | null;
  proxyResponseComplete?: boolean | null;
  retryable?: boolean | null;
  faultDomain?: string;
  effectState?: FileWriteEffectState;
  outputMode?: "text" | "json";
}

export class CliError extends Error {
  /** Absent for an error that is only read (CliErrorOptions.code). */
  readonly code: CliErrorCodeOrRefusal | undefined;
  readonly exitCode: number;
  readonly suggestedNextAction?: string;
  readonly textDetailMode?: CliTextDetailMode;
  readonly draftSaved?: boolean;
  readonly effect?: CliEffect;
  readonly details?: Record<string, unknown>;
  readonly layer?: string;
  readonly correlationId?: string;
  readonly proxyFailureClass?: string;
  readonly proxyCauseCode?: string;
  readonly proxyRouteFamily?: string;
  readonly proxyUpstreamLayer?: string;
  readonly proxyUpstreamStatus?: number;
  readonly proxyResponseStarted?: boolean | null;
  readonly proxyResponseComplete?: boolean | null;
  readonly retryable?: boolean | null;
  readonly fault_domain?: string;
  readonly effect_state?: FileWriteEffectState;
  readonly next_action?: string;
  /**
   * Where the outside values stand in `message` and `suggestedNextAction`
   * (core/outsideText.ts). Both strings are raw; only the text envelope reads
   * this, to show those values safely.
   */
  readonly outside?: { readonly message?: readonly OutsidePlace[]; readonly suggestedNextAction?: readonly OutsidePlace[] };
  outputMode?: "text" | "json";

  constructor(options: CliErrorOptions) {
    super(typeof options.message === "string" ? options.message : options.message.raw);
    this.name = "CliError";
    this.code = options.code;
    this.exitCode = options.exitCode ?? 1;
    this.cause = options.cause;
    const step = options.suggestedNextAction;
    this.suggestedNextAction = step instanceof OutsideSentence ? step.raw : step;
    const messagePlaces = options.message instanceof OutsideSentence ? options.message.places : [];
    const stepPlaces = step instanceof OutsideSentence ? step.places : [];
    if (messagePlaces.length > 0 || stepPlaces.length > 0) {
      this.outside = { ...(messagePlaces.length > 0 ? { message: messagePlaces } : {}), ...(stepPlaces.length > 0 ? { suggestedNextAction: stepPlaces } : {}) };
    }
    this.textDetailMode = options.textDetailMode;
    this.draftSaved = options.draftSaved;
    this.effect = options.effect;
    this.details = options.details;
    this.layer = options.layer;
    this.correlationId = options.correlationId;
    this.proxyFailureClass = options.proxyFailureClass;
    this.proxyCauseCode = options.proxyCauseCode;
    this.proxyRouteFamily = options.proxyRouteFamily;
    this.proxyUpstreamLayer = options.proxyUpstreamLayer;
    this.proxyUpstreamStatus = options.proxyUpstreamStatus;
    this.proxyResponseStarted = options.proxyResponseStarted;
    this.proxyResponseComplete = options.proxyResponseComplete;
    this.retryable = options.retryable;
    this.fault_domain = options.faultDomain ?? options.layer;
    this.effect_state = options.effectState;
    this.next_action = this.suggestedNextAction;
    this.outputMode = options.outputMode;
  }
}

export class CliExit extends Error {
  constructor(public readonly exitCode: number) {
    super(`CliExit(${exitCode})`);
    this.name = "CliExit";
  }
}

export class InternalBugError extends CliError {
  constructor(cause: unknown) {
    super({
      code: "INTERNAL_BUG",
      message: outside`Unexpected error: ${exceptionText(cause)}`,
      cause,
    });
    this.name = "InternalBugError";
  }
}

export function cliError(
  code: CliErrorCodeOrRefusal | undefined,
  message: string | OutsideSentence,
  options: {
    suggestedNextAction?: string | OutsideSentence;
    textDetailMode?: CliTextDetailMode;
    cause?: unknown;
    exitCode?: number;
    draftSaved?: boolean;
    effect?: CliEffect;
    details?: Record<string, unknown>;
    layer?: string;
    correlationId?: string;
    proxyFailureClass?: string;
    proxyCauseCode?: string;
    proxyRouteFamily?: string;
    proxyUpstreamLayer?: string;
    proxyUpstreamStatus?: number;
    proxyResponseStarted?: boolean | null;
    proxyResponseComplete?: boolean | null;
    retryable?: boolean | null;
    faultDomain?: string;
    effectState?: FileWriteEffectState;
    outputMode?: "text" | "json";
  } = {},
): CliError {
  return new CliError({
    code,
    message,
    exitCode: options.exitCode,
    cause: options.cause,
    suggestedNextAction: options.suggestedNextAction,
    textDetailMode: options.textDetailMode,
    draftSaved: options.draftSaved,
    effect: options.effect,
    details: options.details,
    layer: options.layer,
    correlationId: options.correlationId,
    proxyFailureClass: options.proxyFailureClass,
    proxyCauseCode: options.proxyCauseCode,
    proxyRouteFamily: options.proxyRouteFamily,
    proxyUpstreamLayer: options.proxyUpstreamLayer,
    proxyUpstreamStatus: options.proxyUpstreamStatus,
    proxyResponseStarted: options.proxyResponseStarted,
    proxyResponseComplete: options.proxyResponseComplete,
    retryable: options.retryable,
    faultDomain: options.faultDomain,
    effectState: options.effectState,
    outputMode: options.outputMode,
  });
}

export function toCliError(err: unknown): CliError {
  if (err instanceof CliError) return err;
  return new InternalBugError(err);
}

/**
 * An error's sentence or next step, with the places of its outside values, for a new error that carries it whole in the
 * same field (a copy of the error with other flags). Without this the copy would print those values raw.
 */
export function carriedText(err: CliError, field: "message" | "suggestedNextAction"): string | OutsideSentence | undefined {
  const text = field === "message" ? err.message : err.suggestedNextAction;
  const places = err.outside?.[field];
  return text === undefined || !places || places.length === 0 ? text : new OutsideSentence(text, places);
}

/** A CliError as a continuation's journal keeps it (JSON): its code, its raw sentence and next step, and where their outside values stand. */
export type JournaledCliError = {
  code: string | null;
  message: string;
  suggestedNextAction: string | null;
  outside?: { message?: JournaledPlace[]; suggestedNextAction?: JournaledPlace[] };
};
/** An OutsidePlace as plain JSON. */
type JournaledPlace = { at: number; raw: string; shown: string };

export function journalCliError(error: CliError): JournaledCliError {
  return {
    code: error.code ?? null,
    message: error.message,
    suggestedNextAction: error.suggestedNextAction ?? null,
    ...(error.outside ? { outside: { ...(error.outside.message ? { message: error.outside.message.map((place) => ({ ...place })) } : {}), ...(error.outside.suggestedNextAction ? { suggestedNextAction: error.outside.suggestedNextAction.map((place) => ({ ...place })) } : {}) } } : {}),
  };
}

/** The error a journal entry stands for, with its outside values shown as safely as when it was first thrown. */
export function cliErrorFromJournal(json: JournaledCliError): CliError {
  const code = listedCliErrorCode(json.code);
  return new CliError({
    ...(code ? { code } : {}),
    message: new OutsideSentence(json.message, placesFromJournal(json.outside?.message)),
    ...(json.suggestedNextAction ? { suggestedNextAction: new OutsideSentence(json.suggestedNextAction, placesFromJournal(json.outside?.suggestedNextAction)) } : {}),
  });
}

/**
 * The answer for a command that held itself once (`RaftOpError.heldOnce`):
 * its sentence and its next step, with no code.
 */
export function heldOnceCliError(error: { message: string; nextAction: string }): CliError {
  return new CliError({ message: error.message, suggestedNextAction: error.nextAction });
}
