/**
 * The server's record of a daemon holding an agent's deliveries
 * (`agent:delivery:hold`, docs/contracts/agent-delivery-hold.md), one per
 * agent, shared by every replica (Redis, or in-process without it) so a
 * Computer that reconnects to another replica stays held.
 *
 * The record names the machine that stated it: it holds the agent only while
 * the agent is still assigned to that machine and that machine's daemon
 * advertises DAEMON_CAPABILITY_DELIVER_ACK_ON_TAKE_V1 (the orchestrator
 * checks the capability). An agent that moved has no hold (its stale record
 * is ignored, and cleared by the parked-delivery probe). The record also names
 * the daemon instance that stated it: a `ready` from another instance (a
 * restarted Computer, which holds nothing yet) clears it, and the new daemon
 * states its real holds again.
 *
 * Writes are compare-and-set on a version, like the wake crash-loop breaker,
 * so a `held` and a `released` handled by two replicas at once never leave a
 * record neither of them wrote. A cleared record keeps its version (state
 * null), so a stale writer that read the held record cannot bring it back.
 */
import { isDeliveryHoldReason, type DeliveryHoldReason } from "@botiverse/raft-shared";

export interface AgentDeliveryHold {
  machineId: string;
  /** The daemon process (`ready.daemonInstanceId`) that stated it, if it sent one. */
  daemonInstanceId: string | null;
  /** The launch the daemon named, if any (trace only: a hold is the login's, not the launch's). */
  launchId: string | null;
  reason: DeliveryHoldReason;
  /** When a provider-limit wait ends, if the daemon knows (daemon clock). */
  untilMs: number | null;
  /** When the daemon next tries a held delivery (daemon clock): the server sends it the oldest one then. */
  nextTrialAtMs: number | null;
  /** When this server recorded the latest `held` (server clock). */
  heldAtMs: number;
}

export interface AgentDeliveryHoldRecord {
  /** Null once released (the version stays). */
  hold: AgentDeliveryHold | null;
  version: number;
}

export interface AgentDeliveryHoldStore {
  getAgentDeliveryHold(agentId: string): Promise<AgentDeliveryHoldRecord | null>;
  /** Writes only when the stored version equals `expectedVersion` (0 when absent). */
  compareAndSetAgentDeliveryHold(agentId: string, expectedVersion: number, hold: AgentDeliveryHold | null): Promise<boolean>;
}

/** The hold in force for an agent now assigned to `machineId`, if the record is that machine's. */
export function deliveryHoldForMachine(record: AgentDeliveryHoldRecord | null, machineId: string | null): AgentDeliveryHold | null {
  const hold = record?.hold ?? null;
  return hold && machineId && hold.machineId === machineId ? hold : null;
}

/**
 * Whether the daemon's next trial is due: the server then lets the gate open
 * (one trial delivery is sent; the daemon returns or takes it and re-states).
 * The times are the daemon's clock; skew is accepted, as for `untilMs` on Web.
 */
export function isDeliveryHoldTrialDue(hold: AgentDeliveryHold, nowMs: number): boolean {
  return hold.nextTrialAtMs !== null && nowMs >= hold.nextTrialAtMs;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** The stored form of a hold; `decodeAgentDeliveryHold` is its inverse. */
export function encodeAgentDeliveryHold(hold: AgentDeliveryHold | null): string {
  return JSON.stringify(hold);
}

/**
 * Decode a stored hold. Undefined when the stored value is unreadable (the
 * caller counts it as no hold and overwrites it at its version); null when
 * it was released.
 */
export function decodeAgentDeliveryHold(raw: unknown): AgentDeliveryHold | null | undefined {
  if (typeof raw !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null) return null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const heldAtMs = finiteOrNull(record.heldAtMs);
  if (typeof record.machineId !== "string" || !record.machineId || !isDeliveryHoldReason(record.reason) || heldAtMs === null) {
    return undefined;
  }
  return {
    machineId: record.machineId,
    // Absent on a record stated without one: no instance matches it, so the next `ready` clears it.
    daemonInstanceId: typeof record.daemonInstanceId === "string" && record.daemonInstanceId ? record.daemonInstanceId : null,
    launchId: typeof record.launchId === "string" && record.launchId ? record.launchId : null,
    reason: record.reason,
    untilMs: finiteOrNull(record.untilMs),
    nextTrialAtMs: finiteOrNull(record.nextTrialAtMs),
    heldAtMs,
  };
}

/** No-Redis fallback and test store: a single process keeps the records (still CAS-shaped). */
export class InMemoryAgentDeliveryHoldStore implements AgentDeliveryHoldStore {
  private readonly records = new Map<string, AgentDeliveryHoldRecord>();

  async getAgentDeliveryHold(agentId: string): Promise<AgentDeliveryHoldRecord | null> {
    const record = this.records.get(agentId);
    return record ? { hold: record.hold && { ...record.hold }, version: record.version } : null;
  }

  async compareAndSetAgentDeliveryHold(agentId: string, expectedVersion: number, hold: AgentDeliveryHold | null): Promise<boolean> {
    const current = this.records.get(agentId)?.version ?? 0;
    if (current !== expectedVersion) return false;
    this.records.set(agentId, { hold: hold && { ...hold }, version: current + 1 });
    return true;
  }
}

const CAS_MAX_ATTEMPTS = 8;

/**
 * Read → change → compare-and-set until it lands (or nothing changes).
 * `change` returns the next hold, or `undefined` to leave the record as it is.
 * True when this call wrote.
 */
export async function updateAgentDeliveryHold(
  store: AgentDeliveryHoldStore,
  agentId: string,
  change: (current: AgentDeliveryHold | null) => AgentDeliveryHold | null | undefined,
): Promise<boolean> {
  for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt += 1) {
    const record = await store.getAgentDeliveryHold(agentId);
    const next = change(record?.hold ?? null);
    if (next === undefined) return false;
    if (await store.compareAndSetAgentDeliveryHold(agentId, record?.version ?? 0, next)) return true;
  }
  throw new Error(`agent delivery hold for ${agentId}: compare-and-set did not land after ${CAS_MAX_ATTEMPTS} attempts`);
}
