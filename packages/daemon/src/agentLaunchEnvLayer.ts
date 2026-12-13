// #proj-raft-computer:#166: what the daemon set on each agent's latest
// runtime launch over its own environment (`prepareCliTransport`'s
// `launchEnv`: the agent's configured env vars, provider credentials a driver
// passes in, runtime context, Raft's own variables). `raft proc` jobs with a
// restart policy never save these in their spec; a restart takes them from
// here, so a rotated key or a changed config reaches the restarted job.
//
// Memory only, one entry per agent (a Worker's launch is never recorded: it
// can't run jobs). After a daemon restart an agent has none until its next
// launch on this daemon; a restart that comes due meanwhile waits for it
// (procJobs.ts `agentLaunched`, called from the listener core.ts sets).

const layers = new Map<string, Readonly<Record<string, string>>>();
const listeners = new Set<(agentId: string) => void>();

/** At each launch of the agent's runtime (cliTransport.ts `prepareCliTransport`). */
export function noteAgentLaunchEnvLayer(agentId: string, env: Readonly<Record<string, string>>): void {
  layers.set(agentId, Object.freeze({ ...env }));
  for (const listener of listeners) {
    try {
      listener(agentId);
    } catch {
      // A listener never breaks a launch.
    }
  }
}

/** Called after each recorded launch layer (the agent's id); returns its removal. */
export function onAgentLaunchEnvLayerNoted(listener: (agentId: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The agent's latest launch layer on this daemon, or null when it has had none since the daemon started. */
export function agentLaunchEnvLayer(agentId: string): Readonly<Record<string, string>> | null {
  return layers.get(agentId) ?? null;
}

/** The agent was deleted or moved away. */
export function forgetAgentLaunchEnvLayer(agentId: string): void {
  layers.delete(agentId);
}

export function __resetAgentLaunchEnvLayersForTest(): void {
  layers.clear();
  listeners.clear();
}
