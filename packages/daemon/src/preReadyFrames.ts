// #proj-raft-computer:#185: which daemon->server frames may go on a socket
// before this daemon's `ready` has gone out on it.
//
// The server drops (counts and traces, never handles) a frame that arrives
// before the connection's ready is accepted unless its type is on its
// pre-ready list (packages/server/src/services/readyAdmission.ts
// PRE_READY_ALLOWED_FRAME_CLASS). DaemonConnection.send therefore holds every
// other frame until the ready is sent on the socket, then flushes it.
//
// This is a copy of the server list's keys, not an import: the daemon ships
// without the server package. packages/server/src/services/
// readyAdmission.daemonPreReadyFrames.test.ts fails when the two differ.
import type { MachineToServerMessage } from "@botiverse/raft-shared";

type MachineFrameType = MachineToServerMessage["type"];

/** Frame types the server handles before an accepted ready: sent at once. Everything else waits for `ready`. */
export const DAEMON_PRE_READY_ALLOWED_FRAME_TYPES: ReadonlySet<MachineFrameType> = new Set<MachineFrameType>([
  "ready",
  "ping",
  "pong",
  "agent:session",
  "agent:session:invalidate",
  "agent:runtime_profile",
  "agent:wake:request",
  "computer:restart:done",
  "reminder.snapshot.request",
  "reminder.armed",
  "reminder.arm_rejected",
  "app_config.snapshot.request",
  "machine:runtime_readiness",
  "agent:delivery:hold",
  "agent:delivery:pending",
  "server:features:request",
  "machine:proc_jobs:snapshot",
]);

/**
 * Held frames that are kept for the next socket when this one closes before
 * its ready went out, queued (not dropped) while there is no socket, and put
 * back in the hold when a write throws during the flush.
 * Each is sent once, nothing else on the daemon sends it again, and losing it
 * costs the server something it cannot get back from the next ready:
 * - `agent:deliver:ack`: without it the server redelivers the message;
 * - `computer:upgrade:done`: the one report of an upgrade's outcome (a
 *   one-shot watch per process).
 * Every other held frame is dropped (counted, traced) at such a close: it is
 * either resent by its owner on the next connection (runtime outcome outbox,
 * Worker events, the connect edge), a periodic snapshot the next timer tick
 * replaces, or an answer to a request of the closed connection.
 */
export const PRE_READY_CARRIED_FRAME_TYPES: ReadonlySet<MachineFrameType> = new Set<MachineFrameType>([
  "agent:deliver:ack",
  "computer:upgrade:done",
]);

export function sendsBeforeReady(type: MachineFrameType): boolean {
  return DAEMON_PRE_READY_ALLOWED_FRAME_TYPES.has(type);
}

export function carriedAcrossReconnect(type: MachineFrameType): boolean {
  return PRE_READY_CARRIED_FRAME_TYPES.has(type);
}
