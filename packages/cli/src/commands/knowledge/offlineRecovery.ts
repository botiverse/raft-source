// When `raft manual get/search` gets no answer from the server, the agent has
// lost the one place that explains how to recover. The CLI carries the
// Manual's `recovery` topic (manual/agent-knowledge/recovery.md, copied into
// @botiverse/raft-shared/src/manualRecoverySnapshot) and prints it instead,
// then fails the command with what went wrong. Only "no answer" counts: the
// request failed in transport (connection refused, timeout), or the agent
// proxy or the server answered 5xx. Every other error (a refusal the server
// meant, a rate limit, a launch that ended, a bug in the CLI) passes through.

import { MANUAL_RECOVERY_PAGE } from "@botiverse/raft-shared/src/manualRecoverySnapshot";

import type { ApiResponse } from "../../client";
import { apiFailureError } from "../../core/apiFailure";
import type { CommandContext } from "../../core/context";
import { CliError } from "../../core/errors";
import { writeText, adoptCliReplyText } from "../../core/renderer";
import { outside, outsideOneLine } from "../../core/outsideText";

/**
 * Runs the Manual request. Returns the response unless the server gave no
 * answer, in which case it prints the offline recovery page to stdout and
 * throws (no code: an agent only reads it).
 */
export async function withOfflineRecovery<R extends ApiResponse<unknown>>(
  ctx: Pick<CommandContext, "io">,
  asked: string,
  request: () => Promise<R>,
): Promise<R> {
  let res: R;
  try {
    res = await request();
  } catch (err) {
    if (err instanceof CliError && gotNoAnswer(err)) throw printOfflineRecovery(ctx, asked, err);
    throw err;
  }
  // The same error the CLI gives any 5xx (proxy diagnostics, the proxy's or
  // server's own next step), kept on the error below.
  if (!res.ok && res.status >= 500) throw printOfflineRecovery(ctx, asked, apiFailureError(res, undefined));
  return res;
}

/**
 * A request that got no answer: the transport failed (agentApiPath.ts
 * cliErrorFromTransportFailure marks it `agent_api_transport`), or the agent
 * proxy or server answered 5xx.
 */
function gotNoAnswer(err: CliError): boolean {
  return err.fault_domain === "agent_api_transport" || err.code === "PROXY_5XX" || err.code === "SERVER_5XX";
}

/** The underlying failure ("fetch failed") rather than the transport wrapper's own sentence. */
function failureReason(err: CliError): string {
  const cause = err.fault_domain === "agent_api_transport" && err.cause instanceof Error ? err.cause : err;
  return cause.message || "the request failed";
}

function printOfflineRecovery(ctx: Pick<CommandContext, "io">, asked: string, failure: CliError): CliError {
  writeText(ctx.io, adoptCliReplyText(MANUAL_RECOVERY_PAGE));
  const followPage = "follow the recovery page above to get a working connection, then run the same command again for what you asked.";
  return new CliError({
    // The reason is an exception's text or the Server's sentence.
    message: outside`Could not get ${asked} from the Raft server (${outsideOneLine(failureReason(failure))}). Printed the CLI's offline copy of the recovery page above instead.`,
    suggestedNextAction: failure.suggestedNextAction
      ? `${failure.suggestedNextAction} If that does not help, ${followPage}`
      : `${followPage.charAt(0).toUpperCase()}${followPage.slice(1)}`,
    cause: failure,
    // Keep what the original carried for a report: the correlation id and
    // the proxy's diagnosis of where the request failed.
    layer: failure.layer,
    correlationId: failure.correlationId,
    proxyFailureClass: failure.proxyFailureClass,
    proxyCauseCode: failure.proxyCauseCode,
    proxyRouteFamily: failure.proxyRouteFamily,
    proxyUpstreamLayer: failure.proxyUpstreamLayer,
    proxyUpstreamStatus: failure.proxyUpstreamStatus,
    proxyResponseStarted: failure.proxyResponseStarted,
    proxyResponseComplete: failure.proxyResponseComplete,
    retryable: failure.retryable,
    faultDomain: failure.fault_domain,
  });
}
