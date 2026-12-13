// Ready admission (Tenny, compat148 A1 + D1; enforced after #17193 observed
// it for a week). A machine connection is not a Computer until its `ready` is
// accepted, and an accepted ready needs a Computer version at or above the
// built-in floor AND a well-formed daemonInstanceId:
// - a ready that passes the floor but names no valid instance id is refused
//   through the floor's 4005 path (agentOrchestrator
//   refuseUnsupportedComputerAtReady), counted in
//   slock_machine_ready_instance_id_invalid_total and traced as
//   `server.machine.ready.admission` (outcome `refused`). Exception, until the
//   1.0.x line is retired (#151): a MISSING id from a Computer below 1.25
//   (missingInstanceIdExempt) is accepted, still counted and traced (outcome
//   `exempt`);
// - an inbound frame before an accepted ready that is not on the pre-ready
//   list is dropped (neither handled nor queued), counted in
//   slock_machine_pre_ready_frames_total (disposition `would_drop`, the
//   label value kept from the observe-only change) and traced once per type
//   per connection as `server.machine.frame.before_ready`.
// No agent:start / agent:deliver is sent before an accepted ready either
// (holdsFrameUntilReady).
import { compareComputerVersions, isComputerSemver, type MachineToServerMessage } from "@botiverse/raft-shared";

type MachineFrameType = MachineToServerMessage["type"];

/**
 * Why a frame may arrive before the connection's ready is accepted:
 * - `handshake`: the admission itself and socket liveness.
 * - `connect_edge`: what a current daemon (1.0.53 and later) replays on each
 *   socket open before its ready goes out (daemon core.ts handleConnect, and
 *   connection.ts flushPendingSessionInvalidations at open). The ready is sent
 *   after several awaits, so these always come first; dropping them would lose
 *   a supported Computer's session resync, parked wakes and reminder timers on
 *   every reconnect.
 *   Also the daemon's replies to the server's answers to them: the server
 *   answers an allow-listed request before the ready is accepted, so the reply
 *   can come back before it too.
 * - `machine_context`: what a current daemon sends while handling the
 *   server's `machine:context`, which the server sends at registration, so
 *   before the daemon's ready is accepted (daemon core.ts, case
 *   "machine:context").
 * - `timer`: periodic or on-change reports whose daemon timer is not tied to
 *   the connection's ready, so one can fall between socket open and the
 *   accepted ready.
 */
export type PreReadyAllowedClass = "handshake" | "connect_edge" | "machine_context" | "timer";

// Shipped daemons carry a copy of this list's types (packages/daemon/src/
// preReadyFrames.ts, since #185) and send those before `ready`. REMOVING a type
// here therefore makes already-shipped daemons send that frame before ready,
// and the server drops it. Adding a type is safe. The sync test
// (readyAdmission.daemonPreReadyFrames.test.ts) only guards the current build.
export const PRE_READY_ALLOWED_FRAME_CLASS: ReadonlyMap<MachineFrameType, PreReadyAllowedClass> = new Map<MachineFrameType, PreReadyAllowedClass>([
  ["ready", "handshake"],
  ["ping", "handshake"],
  ["pong", "handshake"],
  // Session ids of running and idle agents, so resume state survives the reconnect.
  ["agent:session", "connect_edge"],
  // Session invalidations queued while disconnected, flushed at socket open.
  ["agent:session:invalidate", "connect_edge"],
  // Runtime profile facts of live launches (`source: "connect"`).
  ["agent:runtime_profile", "connect_edge"],
  // Server wakes parked while offline, resent once per connect edge.
  ["agent:wake:request", "connect_edge"],
  // The outcome of a Computer restart the server asked for before the drop.
  ["computer:restart:done", "connect_edge"],
  // Reminder timers refilled from the server's view of each live agent.
  ["reminder.snapshot.request", "connect_edge"],
  // Replies to the reminder.snapshot the server sends for that request, one per applied reminder (daemon apps/reminder/runtime.ts sendArmOutcome).
  ["reminder.armed", "connect_edge"],
  ["reminder.arm_rejected", "connect_edge"],
  // App config (Cleaner) refilled per live agent, next to reminder.snapshot.request (apps registry.manifest.ts requestSnapshot).
  ["app_config.snapshot.request", "connect_edge"],
  // The runtime readiness snapshot, sent while handling machine:context (core.ts sendRuntimeReadiness).
  ["machine:runtime_readiness", "machine_context"],
  // Delivery holds restated when machine:context says the server reads them (setServerDeliveryHoldCapable).
  ["agent:delivery:hold", "machine_context"],
  // Pending deliveries renewed by the same restatement, and on the host's renew timer.
  ["agent:delivery:pending", "machine_context"],
  // The feature refresh machine:context schedules (serverFeaturesRefresh.schedule, random short delay).
  ["server:features:request", "machine_context"],
  // The Computer page's process list, on change and every few minutes (core.ts scheduleProcJobsSnapshot).
  ["machine:proc_jobs:snapshot", "timer"],
  // Not reminder.fire_request (a daemon due timer, apps/reminder/runtime.ts
  // sendFireRequest): its handler (apps/reminder/fireRequest.ts) reads the
  // capabilities only an accepted ready sets, so before ready it would answer
  // nothing. Dropped, it is retried by the daemon after the ready.
]);

/**
 * What the gate does with a frame on a connection whose ready is not accepted
 * yet: `allowed` (handled) or `would_drop` (dropped; the label value is the
 * one the observe-only change used, kept so the dashboards keep reading it).
 */
export type PreReadyFrameDisposition = "allowed" | "would_drop";

export function preReadyFrameDisposition(type: string): PreReadyFrameDisposition {
  return PRE_READY_ALLOWED_FRAME_CLASS.has(type as MachineFrameType) ? "allowed" : "would_drop";
}

/**
 * Every machine-to-server frame type. The compiler keeps it complete and exact
 * (`satisfies`), so the label below has a fixed set of values.
 */
const MACHINE_FRAME_TYPES = {
  "agent:activity": true,
  "agent:context_view_availability": true,
  "agent:credential:restored": true,
  "agent:deliver:ack": true,
  "agent:inbox:previews_shown": true,
  "agent:delivery:hold": true,
  "agent:delivery:pending": true,
  "agent:delivery:rejected": true,
  "agent:delivery:terminal_error": true,
  "agent:delivery:transition": true,
  "agent:diagnostic:feedback_diagnostics_bundle_result": true,
  "agent:diagnostic:feedback_transcript_result": true,
  "agent:diagnostic:session_transcript_result": true,
  "agent:inbox:dropped_app_events": true,
  "agent:interrupt-subagent:result": true,
  "agent:interrupt-turn:result": true,
  "agent:model-seen": true,
  "agent:model_limits": true,
  "agent:process_exited": true,
  "agent:process_spawned": true,
  "agent:runtime:outcome": true,
  "agent:runtime:outcome_cross_instance_unknown": true,
  "agent:runtime:outcome_gap": true,
  "agent:runtime:outcome_unreliable": true,
  "agent:runtime:ready": true,
  "agent:runtime_profile": true,
  "agent:runtime_profile:daemon_release_notice:ack": true,
  "agent:runtime_profile:migration:ack": true,
  "agent:runtime_profile:migration_done": true,
  "agent:screen": true,
  "agent:send_intent": true,
  "agent:session": true,
  "agent:session:invalidate": true,
  "agent:side-ask:result": true,
  "agent:voice-worker:start:result": true,
  "agent:codex-realtime:start:result": true,
  "agent:codex-realtime:event": true,
  "agent:skills:list_result": true,
  "agent:start:ack": true,
  "agent:start:outcome": true,
  "agent:status": true,
  "agent:turn:ended": true,
  "agent:turn_failed": true,
  "agent:retry_turn_started": true,
  "agent:wake:request": true,
  "agent:worker:events": true,
  "agent:worker:stop:result": true,
  "agent:workspace:file_content": true,
  "agent:workspace:file_tree": true,
  "app_config.snapshot.request": true,
  "computer:checks:report": true,
  "computer:restart:done": true,
  "computer:upgrade:done": true,
  "computer:upgrade:draining": true,
  "machine:disk_status": true,
  "machine:host_identity": true,
  "machine:installer_repair_hint": true,
  "machine:memory_status": true,
  "machine:migration:source_workspace_archive_result": true,
  "machine:proc_job:stop:result": true,
  "machine:proc_jobs:snapshot": true,
  "machine:runtime:install:result": true,
  "machine:runtime:install_plan:result": true,
  "machine:runtime:preflight:result": true,
  "machine:runtime:upgrade:result": true,
  "machine:runtime_account_usage:limit_reset:result": true,
  "machine:runtime_account_usage:limit_resets:read:result": true,
  "machine:runtime_account_usage:snapshot": true,
  "machine:runtime_auth:connect_provider:result": true,
  "machine:runtime_auth:login:event": true,
  "machine:runtime_auth:login:result": true,
  "machine:runtime_auth:logout:result": true,
  "machine:runtime_auth:providers:result": true,
  "machine:runtime_auth:status": true,
  "machine:runtime_credentials:changed": true,
  "machine:runtime_models:catalog": true,
  "machine:runtime_models:result": true,
  "machine:runtime_readiness": true,
  "machine:scope_attestation:request": true,
  "machine:shutdown": true,
  "machine:workers:snapshot": true,
  "machine:workspace:delete_result": true,
  "machine:workspace:scan_result": true,
  "ping": true,
  "pong": true,
  "ready": true,
  "reminder.arm_rejected": true,
  "reminder.armed": true,
  "reminder.fire_request": true,
  "reminder.snapshot.request": true,
  "server:features:request": true,
} as const satisfies Record<MachineFrameType, true>;

/**
 * A frame type as a metric label: a real machine-to-server frame type, else
 * `other`. The socket's `msg.type` is unchecked (routes/daemon.ts only parses
 * JSON), so an unknown type must not add label values or traced types.
 */
export function preReadyFrameTypeLabel(type: unknown): MachineFrameType | "other" {
  return typeof type === "string" && Object.hasOwn(MACHINE_FRAME_TYPES, type) ? type as MachineFrameType : "other";
}

/**
 * A `ready`'s `daemonInstanceId` as the server keeps it: the daemon sends a
 * UUID (randomUUID per process); anything else that is not a short token (at
 * most 64 characters of letters, digits and `._:-`) is no instance id. It is
 * compared, stored (machine_daemon_instances) and traced.
 */
const DAEMON_INSTANCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export function isWellFormedDaemonInstanceId(value: unknown): value is string {
  return typeof value === "string" && DAEMON_INSTANCE_ID_PATTERN.test(value);
}

/** Why the instance id of a ready would not be admissible, or null when it is. */
export function daemonInstanceIdProblem(value: unknown): "missing" | "malformed" | null {
  if (value === undefined || value === null || value === "") return "missing";
  return isWellFormedDaemonInstanceId(value) ? null : "malformed";
}

/**
 * #151 (remove with it): a ready with NO instance id from a Computer below
 * this line is still accepted. The 1.0.x Computers predate the id (prod saw
 * Computer 1.0.53 / daemon 1.0.17 send none). Read off `computerVersion`, the
 * field the version floor (refusesAtConnect) reads; the release part only, so
 * 1.25.0-rc.1 is not exempt. A malformed id is never exempt.
 */
export const MISSING_INSTANCE_ID_EXEMPT_BELOW_COMPUTER_VERSION = "1.25.0";

export function missingInstanceIdExempt(computerVersion: string | null | undefined): boolean {
  const trimmed = computerVersion?.trim();
  if (!trimmed || !isComputerSemver(trimmed)) return false;
  const release = trimmed.split("+", 1)[0]!.split("-", 1)[0]!;
  return compareComputerVersions(release, MISSING_INSTANCE_ID_EXEMPT_BELOW_COMPUTER_VERSION) < 0;
}

/** What the gate does with the admitting ready's instance id: null when it is valid. */
export function readyInstanceIdAdmission(
  daemonInstanceId: unknown,
  computerVersion: string | null | undefined,
): { problem: "missing" | "malformed"; outcome: "refused" | "exempt" } | null {
  const problem = daemonInstanceIdProblem(daemonInstanceId);
  if (!problem) return null;
  return { problem, outcome: problem === "missing" && missingInstanceIdExempt(computerVersion) ? "exempt" : "refused" };
}
