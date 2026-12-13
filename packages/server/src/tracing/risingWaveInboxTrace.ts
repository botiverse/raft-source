import type { TraceAttributes } from "@botiverse/raft-shared";
import {
  getRisingWaveConnectionTimeoutMillis,
  getRisingWavePoolState,
  isRisingWaveInternalResetsError,
  isRisingWaveUnreachableError,
  RisingWaveOverloadedError,
  RisingWaveReadError,
  type RisingWavePoolState,
} from "../db/risingwave";
import { addTraceEvent, errorClassOf } from "./semanticTrace";
import { traceErrorMessage } from "./queryTrace";

export type RisingWaveInboxTraceRoute = "all" | "unread" | "mentions" | "unread_mentions" | "sidebar_summary" | "channel_unread" | "activity_totals";
export type RisingWaveInboxFallbackReason = "rw_error" | "breaker_open";
export type RisingWaveFailureStage = "acquire" | "connect" | "query" | "unknown";
export type RisingWaveErrorKind =
  | "rw_acquire_timeout"
  | "rw_internal_resets"
  | "rw_connect_error"
  | "rw_query_error"
  | "rw_unknown_error";
export type RisingWaveBreakerState = "not_configured" | "closed" | "open" | "half_open";

type DriverCode =
  | "ECONNREFUSED"
  | "ECONNRESET"
  | "ENOTFOUND"
  | "EPIPE"
  | "ETIMEDOUT"
  | "PG_POOL_CONNECT_TIMEOUT"
  | "RW_DRIVER_UNKNOWN";

export interface RisingWaveInboxFailureTraceInput {
  route: RisingWaveInboxTraceRoute;
  error: unknown;
  contractVersion?: number;
  queryName?: string;
  poolState?: RisingWavePoolState;
  breakerState?: RisingWaveBreakerState;
  fallbackReason?: RisingWaveInboxFallbackReason;
  terminalStatus?: 500;
}

/** The overload reason anywhere in the cause chain; undefined for any other failure. */
function overloadReasonOf(error: unknown): string | undefined {
  for (let current = error, depth = 0; current && depth < 5; depth += 1) {
    if (current instanceof RisingWaveOverloadedError) return current.reason;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export function risingWaveInboxFailureAttrs(input: RisingWaveInboxFailureTraceInput): TraceAttributes {
  // RisingWaveReadError only types the route response; classify the driver
  // error it wraps so error_class / error_kind / sqlstate keep their meaning.
  const error = input.error instanceof RisingWaveReadError ? input.error.cause : input.error;
  const classification = classifyRisingWaveError(error);
  const overloadReason = overloadReasonOf(input.error);
  const poolState = input.poolState ?? getRisingWavePoolState();
  return {
    event_kind: "rw_inbox_backend",
    outcome: "error",
    reason: input.fallbackReason ?? "rw_error",
    source: "rw_inbox_trace",
    "db.system": "risingwave",
    db_system: "risingwave",
    "inbox.backend": "rw_mv",
    "inbox.route": input.route,
    "inbox.fallback_reason": input.fallbackReason ?? "rw_error",
    "inbox.contract_version": input.contractVersion,
    inbox_backend: "rw_mv",
    inbox_route: input.route,
    inbox_fallback_reason: input.fallbackReason ?? "rw_error",
    inbox_contract_version: input.contractVersion,
    query_name: input.queryName,
    error_class: errorClass(error),
    error_kind: classification.errorKind,
    // Same field as the stale served/missed events: rw_connect_error also
    // covers other connection failures, so a restart window is counted by this.
    overload_reason: overloadReason,
    error_subkind: classification.failureStage,
    rw_failure_stage: classification.failureStage,
    sqlstate: classification.sqlstate,
    driver_code: classification.driverCode,
    // Scrubbed, not raw: credentials/URLs/query text never reach the trace
    // store; the failure REASON always does. Without this field a breaker open
    // records THAT it opened but not WHY — the raw message was consumed by the
    // classifier above and then discarded.
    error_message: traceErrorMessage(error),
    timeout_ms: getRisingWaveConnectionTimeoutMillis(),
    ...poolState,
    rw_breaker_state: input.breakerState ?? "not_configured",
    fallback_outcome: input.terminalStatus ? "not_attempted" : undefined,
    terminal_status: input.terminalStatus ? String(input.terminalStatus) : undefined,
  };
}

export function recordRisingWaveInboxBackendFailed(input: RisingWaveInboxFailureTraceInput): void {
  addTraceEvent("inbox.backend.failed", risingWaveInboxFailureAttrs(input));
}

function classifyRisingWaveError(error: unknown): {
  errorKind: RisingWaveErrorKind;
  failureStage: RisingWaveFailureStage;
  sqlstate?: string;
  driverCode?: DriverCode;
} {
  const code = errorCode(error);
  const message = errorMessage(error);
  if (message && /timeout exceeded when trying to connect/i.test(message)) {
    return {
      errorKind: "rw_acquire_timeout",
      failureStage: "acquire",
      driverCode: "PG_POOL_CONNECT_TIMEOUT",
    };
  }
  // Classified as rw_overloaded for the response, but kept apart here so the
  // trace says which overload it was.
  if (isRisingWaveInternalResetsError(error)) {
    return { errorKind: "rw_internal_resets", failureStage: "query", ...(code && isSqlState(code) ? { sqlstate: code } : {}) };
  }
  // RisingWave not there (restart window): served as an overload, traced as
  // the connect error it is.
  if (isRisingWaveUnreachableError(error)) {
    return { errorKind: "rw_connect_error", failureStage: "connect", driverCode: code === "ECONNREFUSED" ? "ECONNREFUSED" : "RW_DRIVER_UNKNOWN" };
  }
  if (code && isSqlState(code)) {
    if (isConnectionSqlState(code)) {
      return { errorKind: "rw_connect_error", failureStage: "unknown", sqlstate: code };
    }
    return { errorKind: "rw_query_error", failureStage: "query", sqlstate: code };
  }
  if (code && isDriverCode(code)) {
    return {
      errorKind: "rw_connect_error",
      failureStage: isPreConnectDriverCode(code) ? "connect" : "unknown",
      driverCode: code,
    };
  }
  if (message && /connection|connect|socket|terminated/i.test(message)) {
    return { errorKind: "rw_connect_error", failureStage: "unknown", driverCode: "RW_DRIVER_UNKNOWN" };
  }
  return { errorKind: "rw_unknown_error", failureStage: "unknown" };
}

function errorClass(error: unknown): string {
  return errorClassOf(error);
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code.trim() ? code.trim() : undefined;
}

function errorMessage(error: unknown): string | undefined {
  if (error instanceof Error) return error.message;
  return undefined;
}

function isSqlState(code: string): boolean {
  return /^[0-9A-Z]{5}$/.test(code);
}

function isConnectionSqlState(code: string): boolean {
  return code.startsWith("08") || code === "57P01" || code === "57P02" || code === "57P03" || code === "28P01";
}

function isDriverCode(code: string): code is DriverCode {
  return code === "ECONNREFUSED"
    || code === "ECONNRESET"
    || code === "ENOTFOUND"
    || code === "EPIPE"
    || code === "ETIMEDOUT";
}

function isPreConnectDriverCode(code: DriverCode): boolean {
  return code === "ECONNREFUSED" || code === "ENOTFOUND";
}
