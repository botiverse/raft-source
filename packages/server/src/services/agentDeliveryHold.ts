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
 * It is also the only source the server tells clients from whether the
 * agent is held (`deliveryHoldActivityOf`; contract "Server"): it keeps what
 * the activity carrier names that the hold frame does not, and for a daemon
 * that states holds only on activity frames it is written from them
 * (`source: "activity"`: shown, never a gate).
 *
 * Writes are compare-and-set on a version, like the wake crash-loop breaker,
 * so a `held` and a `released` handled by two replicas at once never leave a
 * record neither of them wrote. A cleared record keeps its version (state
 * null), so a stale writer that read the held record cannot bring it back.
 */
import {
  DELIVERY_HOLD_MODEL_MAX_LENGTH,
  isCredentialHoldReason,
  isDeliveryHoldReason,
  isProviderLimitHoldKind,
  isProviderLimitWindow,
  type DeliveryHoldActivityDiagnostic,
  type DeliveryHoldDetail,
  type DeliveryHoldReason,
  type ProviderLimitWindow,
} from "@botiverse/raft-shared";

/**
 * Who wrote the record: `hold_frame`, an `agent:delivery:hold` frame of a
 * Computer that acks on take (the record gates its deliveries); `activity`,
 * the activity carrier of a daemon that states holds only there
 * (DAEMON_CAPABILITY_DELIVERY_HOLD_V1 without ack on take, 1.25.15): shown,
 * never a gate (that daemon keeps custody of what it holds).
 */
export type AgentDeliveryHoldSource = "hold_frame" | "activity";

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
  /**
   * What the daemon's activity carrier says about the hold (it names what the
   * hold frame does not): the sub-reason, and for a provider limit the model
   * whose own window is used up, the window and the reported reset (daemon
   * clock). Null: not named (or a record written before these fields).
   */
  detail: DeliveryHoldDetail | null;
  model: string | null;
  window: ProviderLimitWindow | null;
  resetsAtMs: number | null;
  source: AgentDeliveryHoldSource;
  /**
   * An `activity`-source record re-written as it was, so the store keeps it
   * past its TTL while the hold stands (the server's periodic recheck): when.
   * Absent: never renewed (`heldAtMs` is its last write).
   */
  renewedAtMs?: number;
}

/** The descriptive fields of a hold, from the daemon's activity carrier (none for another reason). */
export type AgentDeliveryHoldDescription = Pick<AgentDeliveryHold, "detail" | "model" | "window" | "resetsAtMs">;

export const NO_DELIVERY_HOLD_DESCRIPTION: AgentDeliveryHoldDescription = { detail: null, model: null, window: null, resetsAtMs: null };

/** The carrier's description of a hold of `reason`; none when the carrier is of another reason (or absent). */
export function deliveryHoldDescription(carrier: DeliveryHoldActivityDiagnostic | null | undefined, reason: DeliveryHoldReason): AgentDeliveryHoldDescription {
  if (!carrier || carrier.reason !== reason) return NO_DELIVERY_HOLD_DESCRIPTION;
  if (carrier.reason === "credential_invalid") return { ...NO_DELIVERY_HOLD_DESCRIPTION, detail: carrier.detail ?? null };
  return { detail: carrier.detail ?? null, model: carrier.model ?? null, window: carrier.window ?? null, resetsAtMs: carrier.resetsAtMs ?? null };
}

/**
 * The hold as clients show it (the activity carrier's shape, on every
 * status surface): `since` is when the server recorded the latest `held`; a
 * provider limit's `untilMs` and `resetsAtMs` are dropped once passed (the
 * agent stays held until the daemon releases it, shown with no end).
 */
export function deliveryHoldActivityOf(hold: AgentDeliveryHold, nowMs: number): DeliveryHoldActivityDiagnostic {
  if (hold.reason === "credential_invalid") {
    return { reason: "credential_invalid", ...(isCredentialHoldReason(hold.detail) ? { detail: hold.detail } : {}), since: hold.heldAtMs };
  }
  const untilMs = hold.untilMs !== null && hold.untilMs > nowMs ? hold.untilMs : null;
  const resetsAtMs = hold.resetsAtMs !== null && hold.resetsAtMs > nowMs ? hold.resetsAtMs : null;
  return {
    reason: "provider_limit",
    ...(isProviderLimitHoldKind(hold.detail) ? { detail: hold.detail } : {}),
    ...(untilMs !== null ? { untilMs } : {}),
    since: hold.heldAtMs,
    ...(hold.model ? { model: hold.model } : {}),
    ...(hold.window ? { window: hold.window } : {}),
    ...(resetsAtMs !== null ? { resetsAtMs } : {}),
  };
}

/**
 * Whether `next` is another hold than `previous` for the agent's activity
 * log (a "Paused" row): it starts one (none before, or another machine's),
 * or names another cause (reason, or a sub-reason, model or window both name
 * differently). A re-statement (a later trial, a new end) is the same hold,
 * and so is one that only names what the earlier left unnamed (the activity
 * carrier arriving after the hold frame).
 */
export function isNewDeliveryHold(previous: AgentDeliveryHold | null, next: AgentDeliveryHold): boolean {
  if (!previous || previous.machineId !== next.machineId || previous.reason !== next.reason) return true;
  const differs = <T>(a: T | null, b: T | null) => a !== null && b !== null && a !== b;
  return differs(previous.detail, next.detail) || differs(previous.model, next.model) || differs(previous.window, next.window);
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

function detailOrNull(reason: DeliveryHoldReason, value: unknown): DeliveryHoldDetail | null {
  if (reason === "credential_invalid") return isCredentialHoldReason(value) ? value : null;
  return isProviderLimitHoldKind(value) ? value : null;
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
  const providerLimit = record.reason === "provider_limit";
  const model = providerLimit && typeof record.model === "string" && record.model && record.model.length <= DELIVERY_HOLD_MODEL_MAX_LENGTH ? record.model : null;
  return {
    machineId: record.machineId,
    // Absent on a record stated without one: no instance matches it, so the next `ready` clears it.
    daemonInstanceId: typeof record.daemonInstanceId === "string" && record.daemonInstanceId ? record.daemonInstanceId : null,
    launchId: typeof record.launchId === "string" && record.launchId ? record.launchId : null,
    reason: record.reason,
    untilMs: finiteOrNull(record.untilMs),
    nextTrialAtMs: finiteOrNull(record.nextTrialAtMs),
    heldAtMs,
    // A record written before these fields names none of them; only hold frames wrote records then.
    detail: detailOrNull(record.reason, record.detail),
    model,
    window: providerLimit && isProviderLimitWindow(record.window) ? record.window : null,
    resetsAtMs: providerLimit ? finiteOrNull(record.resetsAtMs) : null,
    source: record.source === "activity" ? "activity" : "hold_frame",
    ...(finiteOrNull(record.renewedAtMs) !== null ? { renewedAtMs: finiteOrNull(record.renewedAtMs)! } : {}),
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

/** What a write changed: the hold before and after it, and the record's version after it. */
export interface AgentDeliveryHoldWrite {
  previous: AgentDeliveryHold | null;
  next: AgentDeliveryHold | null;
  version: number;
}

/**
 * Read → change → compare-and-set until it lands (or nothing changes).
 * `change` returns the next hold, or `undefined` to leave the record as it is.
 * What this call wrote, or null when it wrote nothing.
 */
export async function updateAgentDeliveryHold(
  store: AgentDeliveryHoldStore,
  agentId: string,
  change: (current: AgentDeliveryHold | null) => AgentDeliveryHold | null | undefined,
): Promise<AgentDeliveryHoldWrite | null> {
  for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt += 1) {
    const record = await store.getAgentDeliveryHold(agentId);
    const previous = record?.hold ?? null;
    const next = change(previous);
    if (next === undefined) return null;
    const version = record?.version ?? 0;
    if (await store.compareAndSetAgentDeliveryHold(agentId, version, next)) return { previous, next, version: version + 1 };
  }
  throw new Error(`agent delivery hold for ${agentId}: compare-and-set did not land after ${CAS_MAX_ATTEMPTS} attempts`);
}
