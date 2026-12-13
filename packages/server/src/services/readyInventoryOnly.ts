import type { MachineToServerMessage } from "@botiverse/raft-shared";

type ReadyMessage = Extract<MachineToServerMessage, { type: "ready" }>;

/**
 * #proj-raft-computer:#188: a daemon that detects runtimes in a child (task
 * #1268) sends two readies per connection: `pending` with no inventory, then
 * `complete` / `incomplete` with it. The second one only needs its inventory
 * written and fanned out; running the reconnect reconcile again (admission
 * slot, agent reload, per-agent pass) doubles the work of every reconnect wave.
 *
 * A ready may skip the reconcile only when everything the reconcile acts on is
 * what this connection's last settled reconcile already acted on. This is the
 * ready minus the fields that are only inventory or host facts (written by the
 * capabilities writer on either path) and the fields only the connection's
 * first ready reads. Every other field, including any added later, is
 * compared: a field this list does not name sends the ready down the full path.
 */
const INVENTORY_OR_FIRST_READY_ONLY_FIELDS = new Set<string>([
  "type",
  // Inventory: the capabilities writer, on both paths.
  "runtimes",
  "runtimeVersions",
  "runtimeCapabilities",
  "runtimeDetection",
  // Host facts: the capabilities writer and the replica meta, on both paths.
  "hostname",
  "os",
  "osVariant",
  "deviceClass",
  "hostProvider",
  "osRelease",
  "osId",
  "osIdLike",
  "installKind",
  "nodeOnPath",
  // Read from a connection's first ready only (#wg-rbac:#27).
  "runnerCredentialIds",
  // A trace attribute only, sent with the first ready after a move.
  "migratedFrom",
]);

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonical(entry);
    }
    return out;
  }
  return value;
}

/** What the reconcile acts on in this ready, as one comparable string. */
export function readyReconcileFingerprint(msg: ReadyMessage): string {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(msg)) {
    if (INVENTORY_OR_FIRST_READY_ONLY_FIELDS.has(key)) continue;
    fields[key] = value;
  }
  // A set: the daemon lists running agents in no defined order.
  fields.runningAgents = [...(msg.runningAgents ?? [])].sort();
  if (Array.isArray(msg.runtimeOutcomeUnreliableAgents)) fields.runtimeOutcomeUnreliableAgents = [...msg.runtimeOutcomeUnreliableAgents].sort();
  // The daemon stamps `observedAt` when it builds each frame; the rest of the
  // transport (lease, role, active leases) is compared.
  if (msg.migrationTransport && typeof msg.migrationTransport === "object") {
    const { observedAt: _observedAt, ...transport } = msg.migrationTransport as unknown as Record<string, unknown>;
    fields.migrationTransport = transport;
  }
  return JSON.stringify(canonical(fields));
}

/** Why a ready that carries an inventory still takes the full path. */
export type ReadyInventoryOnlyRefusal = "no_inventory" | "first_ready" | "not_reconciled" | "changed" | "runtimes_added";

/**
 * Whether this ready takes the inventory-only path. Only an inventory-carrying
 * ready from a detection round (`complete` / `incomplete`), on a connection
 * whose last full reconcile settled (finished, nothing left for a later ready
 * to retry, and no other full reconcile started since) with the same
 * fingerprint, and that reports no runtime the settled reconcile's inventory
 * lacked: a runtime that appeared can lift a `runtime_not_found` wake block
 * (capabilities writer, liftRuntimeUnavailableBlocks), and only the full
 * reconcile retries the wakes such a block stopped. A synchronous daemon's
 * ready (no `runtimeDetection`) and a `pending` ready always reconcile.
 */
export function planReadyInventoryOnly(input: {
  runtimeDetectionStatus: "pending" | "complete" | "incomplete" | null;
  firstReady: boolean;
  settledFingerprint: string | null | undefined;
  fingerprint: string;
  /** The runtimes the settled reconcile ran with; null when unknown. */
  settledRuntimes: readonly string[] | null | undefined;
  /** The runtimes this ready reports as detected. */
  runtimes: readonly string[];
}): { inventoryOnly: true } | { inventoryOnly: false; refusal: ReadyInventoryOnlyRefusal } {
  if (input.runtimeDetectionStatus !== "complete" && input.runtimeDetectionStatus !== "incomplete") return { inventoryOnly: false, refusal: "no_inventory" };
  if (input.firstReady) return { inventoryOnly: false, refusal: "first_ready" };
  if (!input.settledFingerprint) return { inventoryOnly: false, refusal: "not_reconciled" };
  if (input.settledFingerprint !== input.fingerprint) return { inventoryOnly: false, refusal: "changed" };
  const settledRuntimes = input.settledRuntimes;
  if (!settledRuntimes || input.runtimes.some((runtime) => !settledRuntimes.includes(runtime))) return { inventoryOnly: false, refusal: "runtimes_added" };
  return { inventoryOnly: true };
}
