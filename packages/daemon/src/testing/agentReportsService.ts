import type { AgentReportsService } from "../agentReportsService";

/** The reports service a legacy host (`AgentProcessManager`) holds (handed one, or its own): idle sessions, runtime profiles, limits re-send, live CLI versions. */
export function reportsOf(manager: object): AgentReportsService {
  return (manager as { agentReportsService: AgentReportsService }).agentReportsService;
}

/** For a test double of the legacy host: binds core's reports service to a host that holds no agent (the reports a double without agents answered). */
export function bindNoAgentsReportsHost(service: AgentReportsService | undefined): void {
  service?.bindHost({
    processes: () => [],
    isRunning: () => false,
    restartSnapshots: () => [],
    hostedAgentIds: () => [],
    runtimeProfileReport: () => null,
  });
}
