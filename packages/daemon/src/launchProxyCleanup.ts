import { unregisterAgentCredentialProxiesForAgent, unregisterAgentCredentialProxyForLaunch } from "./agentCredentialProxy";
import { unregisterManagedMcpRuntimeProxiesForAgent, unregisterManagedMcpRuntimeProxyForLaunch } from "./managedMcpRuntimeProxy";

export function cleanupLaunchProxies(agentId: string): void {
  unregisterAgentCredentialProxiesForAgent(agentId);
  unregisterManagedMcpRuntimeProxiesForAgent(agentId);
}

/** One launch's proxies only, when another launch of the agent may already hold its own. */
export function cleanupLaunchProxiesForLaunch(agentId: string, launchId: string | null): void {
  unregisterAgentCredentialProxyForLaunch({ agentId, launchId });
  unregisterManagedMcpRuntimeProxyForLaunch({ agentId, launchId });
}

/**
 * A Worker's launch (Worker v1): its credential proxy registrations are its
 * own (owned by its key), its managed MCP proxy is its parent's agent id under
 * the Worker's launch id. The parent's own registrations stay.
 */
export function cleanupWorkerLaunchProxies(parentAgentId: string, workerKey: string, launchId: string): void {
  unregisterAgentCredentialProxiesForAgent(workerKey);
  unregisterManagedMcpRuntimeProxyForLaunch({ agentId: parentAgentId, launchId });
}
