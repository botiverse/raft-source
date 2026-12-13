/**
 * Flipping `mcp_account_model` for a Server changes which Apps and accounts its agents get
 * (#wg-apps-ux:#61): the config fingerprint includes the model while the flag is on, so running
 * agents must get their config again then, not at their next start.
 *
 * Hooked into featureFlagChangeNotifier (`onLocalChanges`), which every replica runs for its own
 * connections after forgetting its cached flag answers: here, for each Computer attached to THIS
 * replica whose Server the change may affect, the running agents on it have their config revision
 * bumped and their config pushed (no restart). Each agent runs on one Computer, attached to one
 * replica, so each is pushed once. The fingerprint tells the daemon whether its tools changed.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { getDb, type DatabaseExecutor } from "../db/index";
import { agents } from "../db/schema";
import { bumpAgentConfigRevision } from "./agentConfigRevision";
import { featureFlagKeysAffecting, type FeatureFlagChanges } from "./featureFlagChangeNotifier";

const BATCH = 200;

export interface McpAccountModelFlagPushDeps {
  /** This replica's attached Computers and their Servers. */
  listLocalMachineServers(): Array<{ machineId: string; serverId: string }>;
  applyAgentConfig(agentId: string): Promise<unknown>;
  db?: () => DatabaseExecutor;
  /** Tests only: agents per batch (default 200). */
  batchSize?: number;
}

/** Returns the agents it pushed (for tests): those whose batch's revision moved. */
export function mcpAccountModelFlagChangeHandler(deps: McpAccountModelFlagPushDeps): (changes: FeatureFlagChanges) => Promise<string[]> {
  return async (changes) => {
    if (!changes.has(MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY)) return [];
    const local = deps.listLocalMachineServers();
    const affected = local.filter((machine) => featureFlagKeysAffecting(changes, { serverId: machine.serverId, userId: null, client: false })
      .includes(MCP_ACCOUNT_MODEL_FEATURE_FLAG_KEY));
    if (affected.length === 0) return [];
    const db = deps.db?.() ?? getDb();
    const rows = await db.select({ id: agents.id }).from(agents).where(and(
      inArray(agents.serverId, [...new Set(affected.map((machine) => machine.serverId))]),
      inArray(agents.machineId, affected.map((machine) => machine.machineId)),
      eq(agents.status, "active"),
      isNull(agents.deletedAt),
    ));
    const ids = rows.map((row) => row.id);
    const size = deps.batchSize ?? BATCH;
    const pushed: string[] = [];
    for (let index = 0; index < ids.length; index += size) {
      const batch = ids.slice(index, index + size);
      // One failed batch must not stop the rest (Tenny 07699945): its agents pick the config up at
      // their next start; the later batches still move now.
      try {
        await bumpAgentConfigRevision(db, batch);
      } catch (error) {
        console.error("[managed-mcp] account-model config revision bump failed:", error instanceof Error ? error.message : "unknown");
        continue;
      }
      pushed.push(...batch);
      for (const agentId of batch) {
        try {
          await deps.applyAgentConfig(agentId);
        } catch (error) {
          console.error("[managed-mcp] account-model config push failed:", error instanceof Error ? error.message : "unknown");
        }
      }
    }
    return pushed;
  };
}
