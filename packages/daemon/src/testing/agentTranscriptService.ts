import type { AgentTranscriptService } from "../agentTranscriptService";

/** The transcript service a legacy host (`AgentProcessManager`) holds (handed one, or its own): session and feedback transcripts, View Context. */
export function transcriptsOf(manager: object): AgentTranscriptService {
  return (manager as { agentTranscriptService: AgentTranscriptService }).agentTranscriptService;
}
