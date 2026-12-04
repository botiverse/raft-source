// Platform entry point: which agents can use an App now (core's
// oauthAppAgentAccess, the agent's switch for the App: an active grant, or an
// installation open to all agents that nobody turned it off on). For an app
// whose notices about an agent's access must stop once that access changed
// again. Pass `executor` to read inside the caller's transaction.
import type { ServerId } from "@botiverse/raft-shared";
import type { DatabaseExecutor } from "../db/index";
import { oauthAppAgentAccess } from "../services/oauthService";

/** The agents of `serverId` that can use each of these Apps (by App id) now; an App not offered there has none. */
export async function agentsWithAppAccess(
  serverId: ServerId,
  appIds: readonly string[],
  opts?: { executor?: DatabaseExecutor },
): Promise<Map<string, ReadonlySet<string>>> {
  const distinct = [...new Set(appIds)];
  const access = await oauthAppAgentAccess(serverId, distinct, { executor: opts?.executor });
  return new Map(distinct.map((appId) => [appId, new Set(access.get(appId)?.agentIds ?? [])]));
}
