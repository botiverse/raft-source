import { useCallback, useMemo } from "react";
import { useAgentStore } from "../../../store/agentStore";

/**
 * An agent's display name where this server's agent list has it, the name the
 * server sent otherwise; and its avatar.
 */
export function useAgentLabels() {
  const agents = useAgentStore((s) => s.agents);
  const byId = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const label = useCallback(
    (ref: { id: string; name: string }) => byId.get(ref.id)?.displayName || byId.get(ref.id)?.name || ref.name,
    [byId],
  );
  const avatarUrl = useCallback((id: string) => byId.get(id)?.avatarUrl ?? null, [byId]);
  return { agents, label, avatarUrl, byId };
}
