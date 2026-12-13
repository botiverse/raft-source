// Voice calls through a Worker (#proj-raft-computer:#180, design v5): a call is
// a thread in the caller's DM with the agent. The server posts each question
// there as the caller's message; a Worker of the agent on its Computer answers
// in the thread. One voice Worker per agent serves its calls: the first call
// starts it, later ones are handed to it (`raft worker delegate`), and each
// call's thread is given back when the call ends. The server decides who may
// call (as for a DM); the daemon only starts, hands over and takes back.

/**
 * The daemon answers `agent:voice-worker:start` with
 * `agent:voice-worker:start:result` and reads `agent:voice-worker:end`.
 * Advertised only by a daemon whose OAR host runs Workers; without it the
 * server does not send either (an older Computer keeps the side-ask path).
 */
export const DAEMON_CAPABILITY_AGENT_VOICE_WORKER = "agent:voice-worker:v1";

/**
 * What the machine list (GET /api/servers/:id/machines) says about a
 * Computer's voice Worker: `voiceWorker` is true while it is connected and
 * advertises DAEMON_CAPABILITY_AGENT_VOICE_WORKER, so an agent there on any
 * runtime has a Call button. Absent on older servers (then only Claude).
 */
export interface MachineVoiceWorkerFields {
  voiceWorker?: boolean;
}

/** Who is calling, as the server knows them. */
export interface AgentVoiceWorkerCaller {
  /** Their user id. */
  userId: string;
  /** Their display name: a label they chose, never proof of who they are. */
  displayName: string;
}

/**
 * A call started: hand its thread to the agent's voice Worker (starting one
 * when it has none). `target` is the call thread as an agent names it
 * (`dm:@caller:abcd1234`). `requestId` pairs the answer.
 */
export interface AgentVoiceWorkerStartRequest {
  type: "agent:voice-worker:start";
  agentId: string;
  requestId: string;
  callId: string;
  target: string;
  caller: AgentVoiceWorkerCaller;
}

/**
 * A call ended: the voice Worker is told so and gives the thread back; after
 * a short grace the daemon takes it back itself. The Worker keeps running for
 * the next call. No answer.
 */
export interface AgentVoiceWorkerEndRequest {
  type: "agent:voice-worker:end";
  agentId: string;
  callId: string;
}

/**
 * How a start ended.
 * - `ready`: the call thread is with the voice Worker, which can take its
 *   first message (a new Worker took its brief, or a running one took the
 *   thread).
 * - `agent_not_running`: the agent has no running session here to start a
 *   Worker beside.
 * - `unavailable`: Workers are not available to this agent here (its server
 *   has them off, it runs on the legacy host, or the server cannot show a
 *   Worker holding several conversations).
 * - `busy`: the voice Worker holds as many calls as a Worker may, or the
 *   thread is already with another Worker.
 * - `usage_limited`: the agent's account is at its usage limit.
 * - `failed`: anything else; the Worker did not start or take the thread.
 */
export const AGENT_VOICE_WORKER_START_OUTCOMES = [
  "ready",
  "agent_not_running",
  "unavailable",
  "busy",
  "usage_limited",
  "failed",
] as const;
export type AgentVoiceWorkerStartOutcome = (typeof AGENT_VOICE_WORKER_START_OUTCOMES)[number];

export interface AgentVoiceWorkerStartResult {
  type: "agent:voice-worker:start:result";
  agentId: string;
  requestId: string;
  callId: string;
  outcome: AgentVoiceWorkerStartOutcome;
  /** With `ready`: the voice Worker was started for this call, or a running one took it. */
  workerMode?: "started" | "reused";
}
