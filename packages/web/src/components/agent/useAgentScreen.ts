import { useEffect, useState } from "react";
import { safeParseAgentScreenReadResponse } from "@botiverse/raft-shared";
import type { AgentScreenReadResponse } from "@botiverse/raft-shared";
import api from "../../api/client";

/** How often the open Screen view reads the agent's screen again (the daemon sends at most one every 10 s). */
export const AGENT_SCREEN_POLL_MS = 10_000;

export type AgentScreenLoad =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; response: AgentScreenReadResponse };

/**
 * The agent's last screen (`GET /api/agents/:id/screen`,
 * docs/contracts/agent-screen.md), read when the view opens and every
 * AGENT_SCREEN_POLL_MS while it stays open: pull only, no socket event. The
 * poll pauses while the page is hidden (`document.hidden`); when it shows
 * again the screen is read at once and the poll resumes. A failed read, or a
 * reply that is not a screen, after a good one keeps the screen shown; the
 * next read retries.
 */
export function useAgentScreen(agentId: string): AgentScreenLoad {
  const [load, setLoad] = useState<{ agentId: string; load: AgentScreenLoad } | null>(null);
  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const read = () => {
      stop();
      inFlight = true;
      // A reply in another shape (a server one release apart) counts as a failed read.
      api.get<unknown>(`/agents/${agentId}/screen`)
        .then(({ data }) => safeParseAgentScreenReadResponse(data), () => null)
        .then((response) => {
          inFlight = false;
          if (cancelled) return;
          // A failed read after a good one keeps what is shown.
          setLoad((current) => (response !== null
            ? { agentId, load: { kind: "ready", response } }
            : current?.agentId === agentId && current.load.kind === "ready" ? current : { agentId, load: { kind: "error" } }));
          // Hidden: no next read until the page shows again.
          if (!document.hidden) timer = setTimeout(read, AGENT_SCREEN_POLL_MS);
        });
    };
    const onVisibility = () => {
      if (document.hidden) stop();
      else if (!inFlight) read();
    };
    document.addEventListener("visibilitychange", onVisibility);
    read();
    return () => {
      cancelled = true;
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [agentId]);
  return load?.agentId === agentId ? load.load : { kind: "loading" };
}
