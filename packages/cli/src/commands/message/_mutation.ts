// What `raft message edit` and `raft message delete` share: the shared
// operation (the SDK's `messages.edit` / `messages.delete`) run with the
// CLI's client, and its failure as a CLI error. The CLI checks nothing itself
// first: whose message it is, the window and the kind of message are the
// Server's.

import type { AgentApiClient, AgentApiClientFailure, AgentApiClientResult, AgentApiRouteKey, MessageMutationFailure } from "@botiverse/raft-shared";

import { apiResponseFromClientResult, createAgentApiContractSurfaceClient } from "../../agentApiPath";
import type { CommandContext } from "../../core/context";
import { cliError } from "../../core/errors";

/**
 * Runs the operation and returns its receipt, or throws its failure as a CLI
 * error. The request that failed is judged after the operation's own second
 * sending of it, not before:
 * - a transport or contract failure and a daemon-proxy 5xx throw as other
 *   commands' requests do;
 * - a Server 5xx is SERVER_5XX (retryable) with the Server's words;
 * - a refusal is the operation's sentence and the refusal's own next step,
 *   with no code (nothing branches on one).
 */
export async function runMessageMutation<T>(
  ctx: CommandContext,
  run: (client: Pick<AgentApiClient, "messages">) => Promise<{ ok: true; data: T } | MessageMutationFailure>,
): Promise<T> {
  const api = createAgentApiContractSurfaceClient(ctx.createApiClient(ctx.loadAgentContext()));
  const failed: AgentApiClientFailure[] = [];
  const kept = <A extends unknown[], K extends AgentApiRouteKey>(request: (...args: A) => Promise<AgentApiClientResult<K>>) =>
    async (...args: A): Promise<AgentApiClientResult<K>> => {
      const result = await request(...args);
      if (!result.ok) failed.push(result);
      return result;
    };
  const outcome = await run({
    messages: {
      ...api.messages,
      // The read that names the conversation refuses nothing: an error the HTTP client throws for it
      // (a read over the budget, a daemon-proxy 5xx) is a read that failed, and the request still goes.
      resolve: (params) => api.messages.resolve(params).catch((cause: unknown): AgentApiClientFailure<"messageResolve"> => (
        { ok: false, routeKey: "messageResolve", error: { kind: "transport", reason: "transport_error", message: "The read of the message failed.", cause } }
      )),
      readForEdit: kept(api.messages.readForEdit),
      edit: kept(api.messages.edit),
      delete: kept(api.messages.delete),
    },
  });
  if (outcome.ok) return outcome.data;
  const { error, refusalNext } = outcome;
  const last = failed.at(-1);
  // No request failed: the operation refused its arguments before sending anything. Both commands check theirs first, so this is a guard.
  if (!last) throw cliError("INVALID_ARG", error.message);
  const refused = apiResponseFromClientResult(last);
  if (refused.status >= 500) throw cliError("SERVER_5XX", refused.error ?? `HTTP ${refused.status}`, { retryable: true });
  throw cliError(undefined, error.message, { retryable: error.retryable, ...(refusalNext ? { suggestedNextAction: refusalNext } : {}) });
}
