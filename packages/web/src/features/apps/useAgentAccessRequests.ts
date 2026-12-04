import { useCallback, useEffect, useRef, useState } from "react";
import api from "../../api/client";
import type { AgentAccessRequest } from "./agentAccessRows";

type OverviewItem = { id: string; type: "pending" | "active"; agentId: string; clientId: string; createdAt: string };

/**
 * The agents' own sign-in requests to one App that wait for a person (#proj-apps:#102): the
 * `pending` rows of GET /integrations/overview, which every member of the Server reads. A failed
 * read shows no requests (the list still works). `reload` after an answer (approve / deny) or a
 * range change; a switch doesn't read it again: turning an agent off withdraws its open requests
 * to the App on the server (`withdrawn` drops them here), and turning one on leaves them as they
 * are (an agent that is on shows none). Only the latest read lands. `null`: an App whose agents
 * don't ask (an MCP App): nothing is read.
 */
export function useAgentAccessRequests(clientId: string | null): {
  requests: AgentAccessRequest[];
  reload: () => Promise<void>;
  withdrawn: (agentId: string) => void;
} {
  const [requests, setRequests] = useState<AgentAccessRequest[]>([]);
  const sequence = useRef(0);
  // Each agent turned off here, with the last read sent by then: that read and earlier ones may still hold its withdrawn requests.
  const withdrawnAfter = useRef(new Map<string, number>());
  const reload = useCallback(async () => {
    const id = ++sequence.current;
    if (clientId === null) return;
    try {
      const { data } = await api.get<OverviewItem[]>("/integrations/overview");
      if (id !== sequence.current) return;
      const items = Array.isArray(data) ? data : [];
      setRequests(items
        .filter((item) => item.type === "pending" && item.clientId === clientId && (withdrawnAfter.current.get(item.agentId) ?? 0) < id)
        .map((item) => ({ id: item.id, agentId: item.agentId, clientId: item.clientId, createdAt: item.createdAt })));
    } catch {
      if (id === sequence.current) setRequests([]);
    }
  }, [clientId]);
  const withdrawn = useCallback((agentId: string) => {
    withdrawnAfter.current.set(agentId, sequence.current);
    setRequests((current) => (current.some((request) => request.agentId === agentId)
      ? current.filter((request) => request.agentId !== agentId)
      : current));
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { requests, reload, withdrawn };
}
