import { readAppAgentAccessMode, type AppAgentAccessMode } from "@botiverse/raft-shared";
import { sql } from "drizzle-orm";
import type { DatabaseExecutor } from "../db/index";

/**
 * The range an App's installation on a Server opens to (#proj-apps:#102):
 * `oauth_client_installs.agent_access`, read as readAppAgentAccessMode does
 * (anything but exactly `all` is `selected`). Only a third-party App's
 * installation has one. A server_local App keeps its vouch rule whatever rows
 * it has, and an App without an installation row here has no range: both
 * `null`, which every reader treats as today's `all`.
 */
export function installationAgentAccessMode(input: {
  appType: string;
  /** The installation row's id here, or null when there is none. */
  installId: string | null | undefined;
  agentAccess: unknown;
}): AppAgentAccessMode | null {
  if (input.appType !== "third_party_global" || !input.installId) return null;
  return readAppAgentAccessMode(input.agentAccess);
}

/**
 * The selection rule, the one place it is written: an installation's range
 * reaches an agent when it has no range or is open to `all`, or when the agent
 * has an active grant for the App (a person turned it on). Every TypeScript
 * reader asks this; the agent-facing App list's SQL
 * (oauthService.agentCanReachInstalledAppPredicate) is held to it by
 * installedAppAgentAccess.api.test.ts.
 */
export function rangeReachesAgent(mode: AppAgentAccessMode | null, hasActiveGrant: boolean): boolean {
  return mode !== "selected" || hasActiveGrant;
}

/**
 * One agent's access to one App, serialized (#proj-apps:#102): every write that
 * turns it on or off or grants it without a person (the switch, approve,
 * on-behalf grant, revoke, an App's or agent's request, the Agent JWT's first
 * use) takes this transaction lock first and reads the grants and the block
 * after it. Lock order: the App's row, then its installation row, then this
 * lock, then request, grant and block rows; never a request row before it.
 */
export async function lockAgentAppPair(tx: DatabaseExecutor, agentId: string, clientId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-app-access:${agentId}:${clientId}`}, 0))`);
}
