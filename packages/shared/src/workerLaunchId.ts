/**
 * Worker v1: a Worker's own launch id. The Computer mints it when it starts a
 * Worker (daemon worker/workerHost.ts) and its credential proxy forwards it as
 * `X-Agent-Launch-Id` on every request the Worker makes with its parent's
 * credential (agentCredentialProxy.ts).
 *
 * The Server depends on the prefix: a send whose launch id starts with it is a
 * Worker's, posted as the parent, and does not count as the parent's own last
 * post in that conversation (task #raft-airwing-1:#5). Do not change the prefix
 * without changing that check: Computers already released send `worker-`.
 */
export const WORKER_LAUNCH_ID_PREFIX = "worker-";

/** The launch id for Worker `name` (`w1`) of one start: `worker-w1-<uuid>`. */
export function workerLaunchId(name: string, uuid: string): string {
  return `${WORKER_LAUNCH_ID_PREFIX}${name}-${uuid}`;
}

/** Whether a launch id (e.g. a request's `X-Agent-Launch-Id`) is a Worker's. */
export function isWorkerLaunchId(launchId: string | null | undefined): boolean {
  return typeof launchId === "string" && launchId.startsWith(WORKER_LAUNCH_ID_PREFIX);
}
