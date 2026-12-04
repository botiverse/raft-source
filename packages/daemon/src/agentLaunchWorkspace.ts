// An agent's workspace before a launch, shared by every agent host
// (AgentProcessManager and the OAR host). Moved verbatim from
// AgentProcessManager.

import path from "node:path";
import type { AgentConfig } from "@botiverse/raft-shared";
import { buildCindyMemoryMd, buildCindySeedFiles } from "./cindy";
import { logger } from "./logger";
import { initializeAgentWorkspace, readWorkspaceOwnerServerId, writeWorkspaceOwnerMarker } from "./workspaces";

const ONBOARDING_MEMORY_SEED_ENV = "SLOCK_ONBOARDING_MEMORY_SEED";
const FIRST_CINDY_SEED_MODE = "first-cindy";

function getOnboardingSeedMode(config: AgentConfig): string {
  return (config.envVars?.[ONBOARDING_MEMORY_SEED_ENV] || "").trim().toLowerCase();
}

export function withLocalRuntimeContext(config: AgentConfig, agentId: string, workspacePath: string): AgentConfig {
  return {
    ...config,
    runtimeContext: {
      ...(config.runtimeContext ?? {}),
      agentId: config.runtimeContext?.agentId ?? agentId,
      workspacePath,
    },
  };
}

function buildInitialMemoryMd(config: AgentConfig): string {
  const agentName = config.displayName || config.name;
  const seedMode = getOnboardingSeedMode(config);
  if (seedMode !== FIRST_CINDY_SEED_MODE) {
    return `# ${agentName}\n\n## Role\n${config.description || "No role defined yet."}\n\n## Key Knowledge\n- No notes yet.\n\n## Active Context\n- First startup.\n`;
  }

  return buildCindyMemoryMd(agentName);
}

/**
 * A launch refused because the agent's workspace belongs to another server's
 * daemon on this Computer (its owner marker names that server). The agents
 * dir is shared by every server's daemon, so a server must not take over (or
 * read, or run code in) another server's agent by naming its id.
 */
export class WorkspaceOwnedByOtherServerError extends Error {
  readonly code = "workspace_owned_by_other_server";
  constructor(readonly agentId: string) {
    super(`Agent ${agentId}'s workspace belongs to another server on this Computer; refusing to launch it here`);
    this.name = "WorkspaceOwnedByOtherServerError";
  }
}

/**
 * Create (or top up) an agent's workspace at `agentDataDir` before a launch.
 * `ownerServerId`: the server this daemon itself logged into (never a value
 * the server sends in the config); null when the daemon does not know it.
 * A workspace whose owner marker names another server is refused
 * (WorkspaceOwnedByOtherServerError) before anything in it is touched.
 */
export async function initializeLaunchWorkspace(agentDataDir: string, agentId: string, config: AgentConfig, ownerServerId: string | null): Promise<void> {
  const agentsDir = path.dirname(agentDataDir);
  const owner = readWorkspaceOwnerServerId(agentsDir, agentId);
  if (owner !== null && owner !== ownerServerId) {
    logger.warn(`[Agent ${agentId}] Refused to launch: its workspace is owned by another server (${ownerServerId === null ? "this daemon's server is not known" : "owner marker mismatch"})`);
    throw new WorkspaceOwnedByOtherServerError(agentId);
  }
  const initialRuntimeConfig = withLocalRuntimeContext(config, agentId, agentDataDir);
  await initializeAgentWorkspace(
    agentDataDir,
    buildInitialMemoryMd(initialRuntimeConfig),
    getOnboardingSeedMode(config) === FIRST_CINDY_SEED_MODE ? buildCindySeedFiles() : [], config.envVars,
  );
  // The server this daemon serves owns the workspace (workspaces.ts,
  // WORKSPACE_OWNER_MARKER_FILE): another server's launch, reset or delete
  // of it is refused. Best effort: a launch never fails on writing it.
  if (ownerServerId) {
    try {
      writeWorkspaceOwnerMarker(agentsDir, agentId, ownerServerId);
    } catch (error) {
      logger.warn(`[Agent ${agentId}] Could not write the workspace owner marker: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
