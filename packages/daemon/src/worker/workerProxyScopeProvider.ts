// Worker v1, phase 1c: what the agent proxy scopes each request by
// (agentCredentialProxy.ts `setAgentProxyWorkerScope`), built from one
// WorkerHost: a Worker is kept to its object and parents out of delegated
// ones, and the proxy tells the host what landed (sends, reactions, Focus).
// Built once here, for the daemon's core and the tests alike.

import type { AgentProxyWorkerScopeProvider } from "../agentCredentialProxy";
import { handleWorkerApiRequest } from "./workerApi";
import type { WorkerFocus } from "./workerFocus";
import type { WorkerHost } from "./workerHost";

/**
 * The proxy's view of `host`. `focus` is read when the parent touches its
 * Focus (null: none, so nothing is forgotten), as core's `this.workerFocus?`.
 */
export function workerProxyScopeProvider(host: WorkerHost, focus: () => Pick<WorkerFocus, "parentTouched"> | null = () => null): AgentProxyWorkerScopeProvider {
  return {
    scopeFor: (owner, agentId) => host.scopeFor(owner, agentId),
    endedWorker: (owner) => host.endedWorker(owner),
    workerApi: (request) => handleWorkerApiRequest(host, request),
    workerSent: (owner, sent) => host.noteWorkerSent(owner, sent),
    workerReacted: (owner, messageId) => host.noteWorkerReacted(owner, messageId),
    workerTaskStatus: (owner, target) => host.noteWorkerTaskStatus(owner, target),
    parentSent: (agentId, sent) => host.noteParentSent(agentId, sent),
    parentReacted: (agentId, messageId) => host.noteParentReacted(agentId, messageId),
    workerNote: (agentId) => ({ noteFor: (target) => host.parentInbox.noteFor(agentId, target), seen: (target) => { host.parentInbox.noteSeen(agentId, target); } }),
    workerInbox: (agentId) => ({ rows: () => host.parentInbox.rows(agentId), read: (target) => host.parentInbox.read(agentId, target) }),
    workerFocusTouched: (agentId, targets) => { void focus()?.parentTouched(agentId, targets); },
  };
}
