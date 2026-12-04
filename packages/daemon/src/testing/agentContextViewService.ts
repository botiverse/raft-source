import type { AgentContextViewService } from "../agentContextView/agentContextViewService";

/** The View Context service a legacy host (`AgentProcessManager`) holds (handed one, or its own): send index, availability and requests. */
export function contextViewOf(manager: object): AgentContextViewService {
  return (manager as { contextView: AgentContextViewService }).contextView;
}
