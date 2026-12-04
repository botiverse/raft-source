import type { AgentRuntimeProfileService } from "../agentRuntimeProfileService";

/** The runtime profile service a legacy host (`AgentProcessManager`) holds (handed one, or its own): how a profile is built, and its pushes. */
export function runtimeProfilesOf(manager: object): AgentRuntimeProfileService {
  return (manager as { agentRuntimeProfileService: AgentRuntimeProfileService }).agentRuntimeProfileService;
}
