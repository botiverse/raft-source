import type { AgentSessionState } from "../agentSessionState";

/** The session state a legacy host (`AgentProcessManager`) holds (handed one, or its own): its spawn config and spec handbacks. */
export function sessionStateOf(manager: object): AgentSessionState {
  return (manager as { sessionState: AgentSessionState }).sessionState;
}
