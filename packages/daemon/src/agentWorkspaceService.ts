import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  errorClassOf,
  hydrateRuntimeConfig as hydrateSideAskRuntimeConfig,
  runtimeConfigToLaunchFields as sideAskLaunchFields,
  type AgentConfig,
  type FileNode,
  type WorkspaceDirectoryInfo,
} from "@botiverse/raft-shared";
import type { AgentSessionState } from "./agentSessionState";
import { listWorkspaceDirectory, readWorkspaceFile, type WorkspaceFileRead } from "./agentWorkspaceViewer";
import { logger } from "./logger";
import type { OarSkillCatalog, RuntimeSkillLists } from "./runtimeSkills/oarSkills";
import { deleteWorkspaceDirectory, WorkspaceScanCache, workspaceResetRefusal } from "./workspaces";

/** What the workspace requests need from the legacy host (`bindHost`). */
export interface AgentWorkspaceHost {
  /**
   * Whether the host runs or is starting the agent, or holds a session of
   * another host (the OAR host) for it: its workspace is not deleted.
   */
  holdsAgent: (agentId: string) => boolean;
  /** The agent's config the host holds: its running process's, else its restart snapshot's. */
  agentConfig: (agentId: string) => AgentConfig | null;
  /** A deleted workspace's agent is gone here: the host forgets what it keeps per agent (provider quota). */
  forgetDeletedAgent: (agentId: string) => void;
  /** A full reset: the host forgets the session hints it keeps per agent (session summary, last launch). */
  forgetResetAgent: (agentId: string) => void;
  recordEvent: (name: string, attrs: Record<string, unknown>, status?: "ok" | "error") => void;
}

/**
 * The agent workspaces every agent host shares, on this daemon's data
 * directory (`<dataDir>/<agentId>`), whichever host runs the agent:
 * - `machine:workspace:scan` / `machine:workspace:delete`: this server's
 *   workspaces, bounded and cached (workspaces.ts), and deleting one;
 * - `agent:workspace:list` / `agent:workspace:read`: browsing its files
 *   (agentWorkspaceViewer.ts);
 * - `agent:skills:list`: its skills, from OAR's skills inventory;
 * - `agent:reset-workspace`: a full reset (the workspace and the agent's
 *   session continuity hints).
 *
 * core.ts creates one; a legacy host constructed on its own (tests) makes its
 * own. The legacy host binds what it holds of each agent (running or
 * starting, its config, its per-agent memory) and its trace (`bindHost`), so
 * the requests answer and report as they did when they lived there.
 */
export class AgentWorkspaceService {
  private readonly dataDir: string;
  private readonly slockHome: string;
  private readonly connectedServerId: () => string | null;
  /** Skills from OAR's inventory (runtimeSkills/oarSkills.ts); null: none listed. */
  private readonly oarSkills: OarSkillCatalog | null;
  /** The per-agent session state both hosts share: a full reset clears the agent's continuity hints there. */
  private readonly sessionState: AgentSessionState;
  /** `machine:workspace:scan` answers (workspaces.ts WorkspaceScanCache). */
  private workspaceScans: WorkspaceScanCache | null = null;
  /**
   * Null until `bindHost`. Unbound, nothing is known of which agents run here:
   * a delete is refused (never "nobody holds it"); the other requests read no
   * host state (no config, nothing to forget, no trace).
   */
  private host: AgentWorkspaceHost | null = null;

  constructor(options: {
    dataDir: string;
    slockHome: string;
    /** The server this daemon is connected to (its `machine:context`); null until known. */
    connectedServerId: () => string | null;
    oarSkills: OarSkillCatalog | null;
    sessionState: AgentSessionState;
  }) {
    this.dataDir = options.dataDir;
    this.slockHome = options.slockHome;
    this.connectedServerId = options.connectedServerId;
    this.oarSkills = options.oarSkills;
    this.sessionState = options.sessionState;
  }

  /** The legacy host's agents, per-agent memory and trace, read at each request. */
  bindHost(host: AgentWorkspaceHost): void {
    this.host = host;
  }

  /** `agent:reset-workspace`: false when refused (workspaceResetRefusal: another server's, or not an agent's). */
  async resetWorkspace(agentId: string): Promise<boolean> {
    const refusal = workspaceResetRefusal(this.dataDir, agentId, this.connectedServerId());
    if (refusal) {
      logger.warn(`[Agent ${agentId.slice(0, 80)}] Refused to reset workspace: ${refusal}`);
      this.host?.recordEvent("daemon.agent.workspace_reset.refused", { agentId: agentId.slice(0, 80), reason: refusal }, "error");
      return false;
    }
    this.sessionState.wakeRecycleFailures.clear(agentId);
    const agentDataDir = path.join(this.dataDir, agentId);
    // #proj-runtime:#80: full reset clears prior session continuity hints so
    // the next start does not reconstruct state from before the full reset.
    this.sessionState.lastSessions.delete(agentId);
    this.sessionState.interruptedTurns.delete(agentId);
    this.sessionState.sessionSpecs.forget(agentId);
    this.host?.forgetResetAgent(agentId);
    try {
      await rm(agentDataDir, { recursive: true, force: true });
      logger.info(`[Agent ${agentId}] Workspace reset complete (${agentDataDir})`);
      this.workspaceScans?.invalidate();
      return true;
    } catch (err) {
      logger.error(`[Agent ${agentId}] Workspace reset failed`, err);
      this.host?.recordEvent("daemon.agent.workspace_reset_failed", {
        agentId,
        outcome: "error",
        reason: "workspace_reset_threw",
        error_class: errorClassOf(err),
      }, "error");
      return false;
    }
  }

  // Machine-level workspace scanning

  /**
   * This daemon's server's workspaces (another server's agents' are skipped
   * by their owner marker), bounded and cached: workspaces.ts
   * `scanWorkspaceDirectories` and `WorkspaceScanCache`. `refresh`: skip the
   * cached answer. `agentIds`: only those agents' workspaces.
   */
  async scanAllWorkspaces(options: { refresh?: boolean; agentIds?: readonly string[] } = {}): Promise<WorkspaceDirectoryInfo[]> {
    this.workspaceScans ??= new WorkspaceScanCache(this.dataDir);
    return this.workspaceScans.get(this.connectedServerId(), options);
  }

  /**
   * Delete an agent's workspace for the server (workspaces.ts,
   * `workspaceDeleteRefusal`): refused unless the name is an agent id, no
   * agent of it runs or starts here, and its owner marker (if any) names
   * this daemon's server. `isRunningElsewhere`: the core's other agent
   * hosts (the OAR host) in this process. Refused while no legacy host is
   * bound (`bindHost`): whether it runs the agent is unknown.
   */
  async deleteWorkspaceDirectory(directoryName: string, isRunningElsewhere: (agentId: string) => boolean = () => false): Promise<boolean> {
    const host = this.host;
    if (!host) {
      logger.warn(`[Workspace] Refused to delete ${directoryName.slice(0, 80)}: no agent host bound`);
      return false;
    }
    const deleted = await deleteWorkspaceDirectory(this.dataDir, directoryName, {
      serverId: this.connectedServerId(),
      isAgentRunning: (agentId) => host.holdsAgent(agentId)
        || isRunningElsewhere(agentId),
    });
    // A workspace directory is named by its agent id: the agent is gone here.
    if (deleted) {
      host.forgetDeletedAgent(directoryName);
      this.workspaceScans?.invalidate();
    }
    return deleted;
  }

  // Workspace file browsing

  async getFileTree(agentId: string, dirPath?: string, includeHidden = false): Promise<FileNode[]> {
    return listWorkspaceDirectory(path.join(this.dataDir, agentId), dirPath, includeHidden);
  }

  async readFile(agentId: string, filePath: string): Promise<WorkspaceFileRead> {
    return readWorkspaceFile(path.join(this.dataDir, agentId), filePath);
  }

  // Skill scanning

  /**
   * The agent's skills, from OAR's skills inventory only
   * (runtimeSkills/oarSkills.ts; xxchan, #oar-raft:7e06ebc9): Raft reads no
   * runtime folders itself. A runtime OAR's reader does not cover lists
   * nothing; a failed read says why (`unavailable`) with empty lists.
   */
  async listSkills(agentId: string, runtimeHint?: string): Promise<RuntimeSkillLists> {
    const config = this.host?.agentConfig(agentId) ?? null;
    if (!this.oarSkills) return { global: [], workspace: [] };
    let envVars: Record<string, string> | null | undefined;
    try {
      envVars = config ? sideAskLaunchFields(hydrateSideAskRuntimeConfig(config)).envVars : undefined;
    } catch {
      envVars = undefined;
    }
    const outcome = await this.oarSkills.list({
      agentId,
      runtime: runtimeHint || config?.runtime || "claude",
      workspaceDir: path.join(this.dataDir, agentId),
      homeDir: os.homedir(),
      slockHome: this.slockHome,
      ...(envVars && Object.keys(envVars).length > 0 ? { env: { ...envVars } } : {}),
    });
    if (!outcome) return { global: [], workspace: [] };
    return outcome.kind === "ok" ? outcome.lists : { global: [], workspace: [], unavailable: { reason: outcome.reason } };
  }
}
