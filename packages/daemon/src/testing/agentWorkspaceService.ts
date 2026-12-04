import type { AgentWorkspaceService } from "../agentWorkspaceService";

/** The workspace service a legacy host (`AgentProcessManager`) holds (handed one, or its own): scan, delete, reset, files and skills. */
export function workspacesOf(manager: object): AgentWorkspaceService {
  return (manager as { agentWorkspaceService: AgentWorkspaceService }).agentWorkspaceService;
}
