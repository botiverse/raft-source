import type { RaftOpError } from "@botiverse/raft-shared";
import { agentApiRateLimitedSentence, localProxyLifecycleCliCode, parseAgentApiRateLimitedBody } from "@botiverse/raft-shared/src/agentCliSurface";

import type { ApiProxyDiagnostics, ApiResponse } from "../client";
import { CliError, serverRefusalCode, type CliErrorCode } from "./errors";
import { oneLineValue } from "./outsideText";

/**
 * Core's 429 RATE_LIMITED (a first-party app's writes over the agent's
 * budget; shared agentApiRateLimit.ts) as a CliError: the Server's sentence
 * (which writes, the limit, the wait), then the wait and `again`, the command
 * to run once it is over (core/commandLine.ts). The CLI never retries it
 * itself: the agent decides, so a write is not posted twice behind its back.
 */
export function rateLimitedCliError(
  error: Pick<RaftOpError, "message"> & { retryAfterSeconds: number },
  again: string | null | undefined,
  /** What the refusal left behind, said before the wait (a push: nothing pushed, files already sent kept). */
  leftBehind?: string,
): CliError {
  const seconds = error.retryAfterSeconds;
  const waitFor = `${seconds} second${seconds === 1 ? "" : "s"}`;
  const wait = leftBehind
    ? `${leftBehind} Wait ${waitFor}, then run the same command again`
    : `Wait ${waitFor}, then run the same command again (the refused request changed nothing)`;
  return new CliError({
    code: "RATE_LIMITED",
    message: error.message,
    retryable: true,
    suggestedNextAction: again ? `${wait}:\n${again}` : `${wait}.`,
  });
}

/**
 * A response that is core's 429 RATE_LIMITED (the agent's or the Server's
 * write budget, shared agentApiRateLimit.ts: an app's writes, or core's
 * writes that post or fan out): the sentence to show and the wait, else null.
 */
export function rateLimitedResponse(
  response: Pick<ApiResponse<unknown>, "status" | "errorBody">,
): { message: string; retryAfterSeconds: number } | null {
  if (response.status !== 429) return null;
  const body = parseAgentApiRateLimitedBody(response.errorBody);
  if (!body) return null;
  return { message: agentApiRateLimitedSentence(body), retryAfterSeconds: body.details.retryAfterSeconds };
}

/**
 * rateLimitedResponse as rateLimitedCliError, else null. Commands call it
 * before their own refusal code, so every budgeted write says how long to
 * wait and is marked retryable, whatever the command.
 */
export function rateLimitedResponseError(
  response: Pick<ApiResponse<unknown>, "status" | "errorBody">,
  again?: string | null,
  leftBehind?: string,
): CliError | null {
  const limited = rateLimitedResponse(response);
  return limited ? rateLimitedCliError(limited, again, leftBehind) : null;
}

/**
 * #triage:#707: core's 429 RATE_LIMITED for a read over the agent's read
 * budget (the Server's agentApiReadBudget: per agent and route, a minute),
 * as rateLimitedCliError: the Server's sentence (that this was read too often,
 * the limit, the wait; it names no route key), retryable, and the wait. Its body is the write budgets' shape, but
 * the stand-in sentence (a Server sentence that is not one short line) names
 * reads, never writes. Null for any other response.
 */
export function readRateLimitedResponseError(
  response: Pick<ApiResponse<unknown>, "status" | "errorBody">,
): CliError | null {
  if (response.status !== 429) return null;
  const body = parseAgentApiRateLimitedBody(response.errorBody);
  if (!body) return null;
  const { limit, windowSeconds, retryAfterSeconds } = body.details;
  // Several lines (CR, LF): the stand-in, as before. Any other break character becomes a space, so the Server's wording is kept.
  const sentence = /[\r\n]/.test(body.error.trim()) ? "" : oneLineValue(body.error.trim());
  const message = sentence && sentence.length <= READ_RATE_LIMITED_SENTENCE_MAX_CHARS
    ? sentence
    : `Too many reads of this kind: the limit is ${limit} per ${windowSeconds} seconds. Retry in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? "" : "s"}.`;
  return rateLimitedCliError({ message, retryAfterSeconds }, null);
}

/** The longest Server sentence shown as it is: shared agentApiRateLimit.ts RATE_LIMITED_SENTENCE_MAX_CHARS, kept equal. */
const READ_RATE_LIMITED_SENTENCE_MAX_CHARS = 300;

/**
 * The daemon proxy's refusal of a request it can no longer serve
 * (#proj-raft-computer:#58): the launch this CLI ran from has ended and a
 * newer session replaced it (LAUNCH_SUPERSEDED), the agent has no running
 * session (AGENT_NOT_RUNNING), or a stable-entry request named another agent
 * (AGENT_ID_MISMATCH). The proxy's sentence and next action (which name only
 * the agent's stable entry) are shown as it sent them. Nothing reached the
 * Server, so nothing was done. Null for any other response.
 */
export function localProxyLifecycleError(
  response: Pick<ApiResponse<unknown>, "status" | "errorCode" | "suggestedNextAction" | "errorBody"> & { error?: string | null },
): CliError | null {
  if (response.status !== 410 && response.status !== 403) return null;
  const code = localProxyLifecycleCliCode(response.errorCode);
  if (!code) return null;
  const body = response.errorBody && typeof response.errorBody === "object" ? response.errorBody as Record<string, unknown> : {};
  const stableEntry = typeof body.stableEntry === "string" ? body.stableEntry : undefined;
  return new CliError({
    code,
    message: response.error ?? `HTTP ${response.status}`,
    effect: "not_executed",
    retryable: false,
    ...(response.suggestedNextAction ? { suggestedNextAction: response.suggestedNextAction } : {}),
    ...(stableEntry ? { details: { stableEntry } } : {}),
  });
}

/**
 * The Server's answers for an agent key it will not take again
 * (#proj-o11y:#47): 401 `agent_credential_revoked` (the key was revoked, its
 * agent deleted, or it left the Machine that minted it), 401
 * `agent_credential_unknown` (no such key), and 429
 * `agent_credential_refusals_limited` (the key was refused so often that the
 * Server stops checking it for a while). Only `agent_credential_expired` is
 * renewed, and that is the daemon's job, never the CLI's.
 */
export const AGENT_CREDENTIAL_REFUSED_CODES = [
  "agent_credential_revoked",
  "agent_credential_unknown",
  "agent_credential_refusals_limited",
] as const;

/**
 * Exit status of a command whose agent credential the Server refused for good
 * (sysexits EX_NOPERM). A wrapper or supervisor that restarts `raft` (a bridge
 * under a supervisor, a polling script) stops on it instead of looping: every
 * later command would be refused the same way.
 */
export const AGENT_CREDENTIAL_REFUSED_EXIT_CODE = 77;

/**
 * A response that refuses this agent's credential for good, as a CliError
 * that is not retryable and exits AGENT_CREDENTIAL_REFUSED_EXIT_CODE; null for
 * any other response. The next step depends on who holds the key: a managed
 * runner's is the daemon's (a current one re-mints it once before relaying a
 * refusal: runnerCredentialRenewal.ts), a profile's was written by `raft agent login`.
 */
export function agentCredentialRefusedError(
  response: Pick<ApiResponse<unknown>, "status" | "errorCode" | "errorBody">,
  holder: { clientMode: "managed-runner" | "self-hosted-runner"; profileSlug?: string },
): CliError | null {
  const code = response.errorCode;
  const refused = (response.status === 401 && (code === "agent_credential_revoked" || code === "agent_credential_unknown"))
    || (response.status === 429 && code === "agent_credential_refusals_limited");
  if (!refused || !code) return null;
  const why = code === "agent_credential_revoked"
    ? "The Raft server refused this agent's credential: it was revoked (or its agent was deleted or moved to another Computer)."
    : code === "agent_credential_unknown"
      ? "The Raft server refused this agent's credential: the server does not know this key."
      : "The Raft server refused this agent's credential too many times in a row and no longer checks it for now.";
  const body = response.errorBody && typeof response.errorBody === "object" ? response.errorBody as Record<string, unknown> : {};
  const retryAfterSeconds = typeof body.retryAfterSeconds === "number" && Number.isFinite(body.retryAfterSeconds)
    ? body.retryAfterSeconds
    : undefined;
  const next = holder.clientMode === "managed-runner"
    ? "Do not retry this or any other raft command: each one will be refused the same way. "
      + "The agent was deleted or moved to another Computer, or its owner needs to restart it to give it a new credential."
    : "Do not retry: each command with this credential will be refused the same way. "
      + `Ask the agent's owner for access again and log in anew with \`raft agent login --profile-slug ${oneLineValue(holder.profileSlug ?? "<slug>")}\`.`;
  return new CliError({
    code: serverRefusalCode(code),
    message: why,
    exitCode: AGENT_CREDENTIAL_REFUSED_EXIT_CODE,
    effect: "not_executed",
    retryable: false,
    suggestedNextAction: next,
    ...(retryAfterSeconds !== undefined ? { details: { retryAfterSeconds } } : {}),
  });
}

/**
 * Whether an error is agentCredentialRefusedError's: the Server will not take
 * this agent's key again, so nothing else may be sent with it (not even a
 * report of the failure) and the command exits AGENT_CREDENTIAL_REFUSED_EXIT_CODE.
 */
export function isAgentCredentialRefusal(err: unknown): err is CliError {
  return err instanceof CliError
    && err.exitCode === AGENT_CREDENTIAL_REFUSED_EXIT_CODE
    && (AGENT_CREDENTIAL_REFUSED_CODES as readonly (string | undefined)[]).includes(err.code);
}

type ApiFailure = Pick<ApiResponse<unknown>, "status" | "errorCode" | "suggestedNextAction" | "proxy" | "errorBody"> & {
  error?: string | null;
};

export function apiFailureError(
  response: ApiFailure,
  fallbackCode: CliErrorCode | undefined,
  options: {
    server5xxCode?: CliErrorCode;
    suggestedNextAction?: string;
  } = {},
): CliError {
  const rateLimited = rateLimitedResponseError(response);
  if (rateLimited) return rateLimited;
  const lifecycle = localProxyLifecycleError(response);
  if (lifecycle) return lifecycle;
  const proxyFailure = response.status >= 500 && response.errorCode === "agent_proxy_failed";
  const code = response.status >= 500
    ? proxyFailure
      ? "PROXY_5XX"
      : serverRefusalCode(response.errorCode) ?? options.server5xxCode ?? "SERVER_5XX"
    : serverRefusalCode(response.errorCode) ?? fallbackCode;
  return new CliError({
    code,
    message: response.error ?? `HTTP ${response.status}`,
    suggestedNextAction: options.suggestedNextAction
      ?? response.suggestedNextAction
      ?? (proxyFailure ? proxyFailureNextAction(response.proxy) : undefined),
    ...proxyCliErrorOptions(response.proxy),
  });
}

/**
 * Default `Next action` for a 5xx envelope generated by the local daemon proxy
 * (`code: agent_proxy_failed`), chosen by the proxy's own `failure_class`.
 *
 * The daemon writes a transport log line and span for every proxy failure, but
 * what that record contains differs by class:
 *
 * - `upstream_http_response`: the upstream answered with a 5xx that is not a
 *   deliberate answer (one with its own `error` and `code`, which the proxy
 *   relays as is). The proxy reads the upstream body and discards it; its log
 *   and span keep only the status and failure codes. The transport log therefore cannot show what the server
 *   said. The correlation id is minted by the daemon and returned downstream
 *   only; the server saw the daemon's `traceparent`, so the server-side join
 *   key is the trace id carried by the daemon proxy span that records this
 *   correlation id.
 * - `post_response_local`: the upstream response arrived in full and the local
 *   daemon then failed while processing it (task #369). Neither the network nor
 *   the server failed, so the next step is the daemon's own log, not the server.
 * - transport classes (`pre_response_transport`, `mid_response_transport`) and
 *   unknown/missing diagnostics: the proxy log records the underlying transport
 *   error and its cause, which the receipt does not carry, so inspecting it is
 *   the right first step.
 *
 * The agent reading this cannot open daemon logs or traces, so every class
 * starts with what it can do (retry once, without doing a write twice; then
 * hand the correlation id to the Computer's owner), and the diagnosis above
 * follows for whoever investigates.
 */
const PROXY_FAILURE_AGENT_STEP =
  "Retry once in a few seconds; if the command writes something, first check whether it already took effect, so it is not done twice. "
  + "If it keeps failing, tell your Computer's owner and include the correlation id. For whoever investigates: ";

export function proxyFailureNextAction(proxy: ApiProxyDiagnostics | null | undefined): string {
  return PROXY_FAILURE_AGENT_STEP + proxyFailureDiagnosis(proxy);
}

function proxyFailureDiagnosis(proxy: ApiProxyDiagnostics | null | undefined): string {
  if (proxy?.failureClass === "upstream_http_response") {
    const status = typeof proxy.upstreamStatus === "number" ? `HTTP ${proxy.upstreamStatus}` : "a 5xx";
    return `The local daemon proxy relayed ${status} from upstream and discarded the upstream response body; `
      + "its transport log records only the status and failure class. The correlation id is local to this daemon: "
      + "find the daemon proxy span that carries it, take that span's trace id, and read the server-side trace "
      + "for the request before attributing this to the server; if no such trace is found, the attribution stays unknown.";
  }
  if (proxy?.failureClass === "post_response_local") {
    return "The upstream response arrived in full; the local daemon then failed while processing it. "
      + "This is a local daemon fault, not a server or network failure: use the correlation id to find the "
      + "daemon proxy log line, whose error message names the local step that failed.";
  }
  return "This 5xx was generated by the local daemon proxy; use the correlation id to inspect daemon proxy transport logs before attributing it to the server.";
}

export function proxyCliErrorOptions(proxy: ApiProxyDiagnostics | null | undefined): {
  layer?: string;
  correlationId?: string;
  proxyFailureClass?: string;
  proxyCauseCode?: string;
  proxyRouteFamily?: string;
  proxyUpstreamLayer?: string;
  proxyUpstreamStatus?: number;
  proxyResponseStarted?: boolean | null;
  proxyResponseComplete?: boolean | null;
} {
  if (!proxy) return {};
  return {
    layer: proxy.layer ?? undefined,
    correlationId: proxy.correlationId ?? undefined,
    proxyFailureClass: proxy.failureClass ?? undefined,
    proxyCauseCode: proxy.causeCode ?? undefined,
    proxyRouteFamily: proxy.routeFamily ?? undefined,
    proxyUpstreamLayer: proxy.upstreamLayer ?? undefined,
    proxyUpstreamStatus: proxy.upstreamStatus ?? undefined,
    proxyResponseStarted: proxy.responseStarted ?? undefined,
    proxyResponseComplete: proxy.responseComplete ?? undefined,
  };
}
