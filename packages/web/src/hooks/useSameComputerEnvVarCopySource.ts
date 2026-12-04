import { useMemo } from "react";
import { useServerPermissions } from "./useServerPermissions";
import { useAgentStore } from "../store/agentStore";
import { useAuthStore } from "../store/authStore";
import { copyableSameComputerEnvVarAgents } from "../components/agent/copyAgentEnvVars";
import type { RuntimeEnvVarsCopySource } from "../components/agent/runtimeEnvVarsCopyContext";

/**
 * #proj-runtime:#99: build the same-Computer copy source for Advanced →
 * Environment Variables. Kept in its own hook so `RuntimeConfigFields` stays
 * store-free for Node-only tests and visual fixtures.
 */
export function useSameComputerEnvVarCopySource({
  machineId,
  machineName,
  targetRuntimeId,
  excludeAgentId,
}: {
  machineId: string | null | undefined;
  machineName: string;
  targetRuntimeId: string;
  excludeAgentId?: string;
}): RuntimeEnvVarsCopySource | null {
  const agents = useAgentStore((s) => s.agents);
  const currentUserId = useAuthStore((s) => s.user?.id);
  const { capabilities } = useServerPermissions();

  return useMemo<RuntimeEnvVarsCopySource | null>(() => {
    if (!machineId) return null;
    const candidates = copyableSameComputerEnvVarAgents({
      agents,
      machineId,
      targetRuntimeId,
      excludeAgentId,
      currentUserId,
      capabilities,
    });
    return {
      candidates,
      computerName: machineName,
      resetKey: `${machineId}:${targetRuntimeId}`,
    };
  }, [agents, capabilities, currentUserId, excludeAgentId, machineId, machineName, targetRuntimeId]);
}
