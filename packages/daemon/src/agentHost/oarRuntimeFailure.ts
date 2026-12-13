/**
 * oar#1270: what an OAR `RuntimeFailureError` says about a session that did
 * not open. OAR classifies the failure (`failure`, a closed set such as
 * `model_unavailable` or `auth`), keeps the runtime's own words (`reason`, else
 * `message`) and puts the native call that failed in `cause` (`method` and
 * `native.code`). `message` and `cause` are not enumerable on an Error, so a
 * JSON dump of the error drops them: read them here.
 */

import { redactDiagnosticText, type SpawnFailureReason } from "@botiverse/raft-shared";
import { formatRuntimeLoginRequiredMessage, runtimeDisplayName } from "../runtimeErrorDiagnostics";

const REASON_MAX_CHARS = 300;

/** Runtimes whose OAR `auth` failure still hands back: the legacy host has its own sign-in. */
const AUTH_HANDBACK_RUNTIMES: ReadonlySet<string> = new Set(["cursor", "kimi", "kimi-sdk"]);

export interface OarRuntimeFailureFields {
  /** OAR's class of the failure (`model_unavailable`, `auth`, ...). */
  failure: string;
  /** The runtime's words, bounded. */
  reason?: string;
  /** The native call that failed (`session/set_config_option`). */
  method?: string;
  /** Its native error code (ACP `-32602`). */
  nativeCode?: number;
}

/** The fields of an OAR `RuntimeFailureError`; null for any other error. */
export function oarRuntimeFailureFields(error: unknown): OarRuntimeFailureFields | null {
  if (!(error instanceof Error) || error.name !== "RuntimeFailureError") return null;
  const { failure, reason } = error as { failure?: unknown; reason?: unknown };
  if (typeof failure !== "string" || failure.length === 0) return null;
  const text = typeof reason === "string" && reason ? reason : error.message;
  const cause = error.cause && typeof error.cause === "object" ? error.cause as { method?: unknown; native?: unknown } : null;
  const native = cause?.native && typeof cause.native === "object" ? cause.native as { code?: unknown } : null;
  return {
    failure: failure.slice(0, 64),
    ...(text ? { reason: text.slice(0, REASON_MAX_CHARS) } : {}),
    ...(typeof cause?.method === "string" && cause.method ? { method: cause.method.slice(0, 64) } : {}),
    ...(typeof native?.code === "number" && Number.isFinite(native.code) ? { nativeCode: native.code } : {}),
  };
}

/** One line for the log: `model_unavailable: Invalid params: ... (session/set_config_option -32602)`. */
export function describeOarRuntimeFailure(fields: OarRuntimeFailureFields): string {
  const call = [fields.method, fields.nativeCode !== undefined ? String(fields.nativeCode) : undefined].filter(Boolean).join(" ");
  return `${fields.failure}${fields.reason ? `: ${fields.reason}` : ""}${call ? ` (${call})` : ""}`;
}

/**
 * A session that did not open for a reason the legacy host cannot get past:
 * it starts the same runtime with the same model and the same sign-in, so the
 * start fails on the OAR host with what to fix, instead of a second failure on
 * the legacy host (oar#1270: `model_unavailable` handed back, then the legacy
 * host's "Model unavailable"). Null for every other failure (handed back as before).
 */
export function oarRuntimeFailureStartFailure(
  runtimeId: string,
  model: string | undefined,
  error: unknown,
): { failHere: string; failHereReason: SpawnFailureReason } | null {
  const fields = oarRuntimeFailureFields(error);
  if (!fields) return null;
  if (fields.failure === "model_unavailable") {
    const label = runtimeDisplayName(runtimeId);
    const named = model ? ` "${model.slice(0, 128)}"` : "";
    // Shown to people and sent to the Server: redacted, as the log line is.
    const words = fields.reason ? redactDiagnosticText(fields.reason, { urls: "drop" }).slice(0, 200) : "";
    const why = words ? ` (${words})` : "";
    return {
      failHere: `${label} on this Computer cannot use the agent's model${named}${why}. Choose another model in the agent's settings, then retry.`,
      failHereReason: "model_unsupported",
    };
  }
  // Not Cursor or Kimi: there the legacy host signs in another way than OAR
  // (the Cursor CLI's own login when the SDK's credential is refused, #118;
  // Kimi's CLI credential), so it may still start the agent.
  if (fields.failure === "auth" && !AUTH_HANDBACK_RUNTIMES.has(runtimeId)) {
    return { failHere: formatRuntimeLoginRequiredMessage(runtimeId), failHereReason: "runtime_login_required" };
  }
  return null;
}

/**
 * The closed fields for `daemon.agent.oar.fallback` (the runtime's words
 * already ride `runtime_error_message_excerpt`, redacted). Empty for any other error.
 */
export function oarRuntimeFailureTraceAttrs(error: unknown): { oar_failure?: string; oar_native_method?: string; oar_native_code?: number } {
  const fields = oarRuntimeFailureFields(error);
  if (!fields) return {};
  return {
    oar_failure: fields.failure,
    ...(fields.method ? { oar_native_method: fields.method } : {}),
    ...(fields.nativeCode !== undefined ? { oar_native_code: fields.nativeCode } : {}),
  };
}
