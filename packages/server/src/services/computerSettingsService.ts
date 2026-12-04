/**
 * Worker v1 step 2 (1b): a Computer's settings (`daemons.computer_settings`,
 * one key each; shared computerSettings.ts), today one key: `workerRuntimes`,
 * the runtimes its agents' Workers may use besides their own.
 *
 * Who may change it (decideWorkerRuntimesChange, lib/actorPermissions.ts;
 * Warden, Tenny): on an owned Computer its Owner (still a member) and the
 * server's owners and admins; on a Public one any human member who may see
 * it; never an agent credential. Someone who may not see the Computer gets
 * the answer for a missing one (404); someone who sees it but may not
 * change it gets 403 naming who can.
 *
 * Writes (setWorkerRuntimesTurnedOn): one transaction; the actor's and the
 * Owner's member rows FOR SHARE in user-id order, then the machine row FOR
 * UPDATE, the decision made under those locks; the key alone is replaced
 * (`computer_settings || {workerRuntimes}`), never the whole object. Every
 * change is audited (`computer.worker_runtimes_changed`: who, which
 * Computer, what was turned on and off).
 *
 * The list is cleared, in the same transaction, when the Computer's Owner
 * changes (computerOwnerService recordOwnerChange: set, transfer, made
 * Public, handover, cleared when the Owner leaves or deletes their account)
 * or its connector changes (a re-attach by someone else, a key rotated to
 * someone else: computerAdoptionService; a handover's registrant transfer
 * moves the Owner too, or clears it here when it moves only the registrant).
 *
 * After every commit: the read cache is forgotten through the flag read
 * cache's own path (forgetCachedFlags of WORKER_RUNTIMES_CACHE_KEY here, and
 * on every peer replica when the change notifier relays the key), and the
 * server's Computers are told to ask for their features again.
 */
import { and, eq, sql } from "drizzle-orm";
import { readComputerSettings, readComputerSettingsWorkerRuntimes, type ServerRole } from "@botiverse/raft-shared";

import { afterAmbientCommit } from "../db/ambientTransaction";
import { getDb, type DatabaseExecutor } from "../db/index";
import { machines, users } from "../db/schema";
import { decideWorkerRuntimesChange, type ActorContextType } from "../lib/actorPermissions";
import { notifyServerFeatureFlagsChanged } from "./featureFlagChangeNotifier";
import { forgetCachedFlags, onCachedFlagForgotten } from "./featureFlagReadCache";
import { recordIntegrationAuditEvent, serverAuditContextMetadata, type ServerAuditContext } from "./integrationAuditService";

/** The change key a Computer's Worker runtimes are announced and forgotten under (`server:features-changed`, the flag read cache). */
export const WORKER_RUNTIMES_CACHE_KEY = "worker_runtimes";

// ── Read (the Server's per-machine features, agentOrchestrator workerRuntimesTurnedOn) ──

const turnedOnCache = new Map<string, { runtimes: string[]; expiresAt: number }>();
let turnedOnGeneration = 0;
let turnedOnTtlMs = process.env.NODE_ENV === "test" ? 0 : 30_000;

onCachedFlagForgotten(WORKER_RUNTIMES_CACHE_KEY, () => {
  turnedOnGeneration++;
  turnedOnCache.clear();
});

export function __setWorkerRuntimesCacheTtlForTests(ms: number): void {
  turnedOnTtlMs = ms;
  turnedOnCache.clear();
}

/** The runtimes turned on for Workers on this Computer (sorted; none when unset or not in its shape), cached per (Server, machine). */
export async function getWorkerRuntimesTurnedOn(serverId: string, machineId: string): Promise<string[]> {
  const key = `${serverId}:${machineId}`;
  if (turnedOnTtlMs > 0) {
    const cached = turnedOnCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.runtimes;
  }
  const startedAt = turnedOnGeneration;
  const [row] = await getDb()
    .select({ settings: machines.computerSettings })
    .from(machines)
    .where(and(eq(machines.id, machineId), eq(machines.serverId, serverId)))
    .limit(1);
  const runtimes = readComputerSettings(row?.settings).workerRuntimes ?? [];
  if (turnedOnTtlMs > 0 && startedAt === turnedOnGeneration) {
    if (turnedOnCache.size >= 50_000) turnedOnCache.clear();
    turnedOnCache.set(key, { runtimes, expiresAt: Date.now() + turnedOnTtlMs });
  }
  return runtimes;
}

/** After the commit: forgotten here and (relayed) on every peer, and the server's Computers ask again. */
function workerRuntimesChanged(serverId: string, machineId: string): void {
  afterAmbientCommit(`worker_runtimes:${serverId}:${machineId}`, () => {
    forgetCachedFlags([WORKER_RUNTIMES_CACHE_KEY]);
    notifyServerFeatureFlagsChanged(serverId, [WORKER_RUNTIMES_CACHE_KEY]);
  });
}

// ── Write ──

export type SetWorkerRuntimesResult =
  | { ok: true; changed: boolean; runtimes: string[] }
  | { ok: false; status: 400; code: "worker_runtimes_invalid" }
  | { ok: false; status: 404; code: "machine_not_found" }
  /** `ownerName`: the Owner who can (with the server's owners and admins), for the one sentence the route answers. */
  | { ok: false; status: 403; code: "worker_runtimes_forbidden"; ownerName: string | null };

/** How many times a write starts over when the Owner changed between its look and its lock (then the member rows it locked are not the Owner's). */
const OWNER_MOVED_RETRIES = 3;

/**
 * Turn on exactly `runtimes` for Workers on the Computer (the whole list:
 * an empty one turns every other runtime off). `runtimes` are Raft runtime
 * ids; any other value is `worker_runtimes_invalid`.
 */
export async function setWorkerRuntimesTurnedOn(input: {
  serverId: string;
  machineId: string;
  actorType: ActorContextType;
  actorUserId: string;
  runtimes: unknown;
}): Promise<SetWorkerRuntimesResult> {
  const runtimes = readComputerSettingsWorkerRuntimes(input.runtimes);
  if (!runtimes) return { ok: false, status: 400, code: "worker_runtimes_invalid" };
  for (let attempt = 0; ; attempt++) {
    const result = await getDb().transaction((tx) => writeWorkerRuntimes(tx, { ...input, runtimes }));
    if (result !== "owner_moved") return result;
    // A transfer landed between the look and the lock: decide again on the new Owner (never locking a member row after the machine row).
    if (attempt + 1 >= OWNER_MOVED_RETRIES) return { ok: false, status: 403, code: "worker_runtimes_forbidden", ownerName: null };
  }
}

async function writeWorkerRuntimes(
  tx: DatabaseExecutor,
  input: { serverId: string; machineId: string; actorType: ActorContextType; actorUserId: string; runtimes: string[] },
): Promise<SetWorkerRuntimesResult | "owner_moved"> {
  const { serverId, machineId, actorUserId, runtimes } = input;
  // An agent credential is refused before anything is read: a person's decision.
  if (input.actorType !== "user") return { ok: false, status: 403, code: "worker_runtimes_forbidden", ownerName: null };
  // Whose member row to lock with the actor's: the Owner as it reads now (checked again under the machine lock).
  const [look] = await tx
    .select({ ownerUserId: machines.ownerUserId })
    .from(machines)
    .where(and(eq(machines.id, machineId), eq(machines.serverId, serverId)));
  const lookedOwner = look?.ownerUserId ?? null;
  const ids = [...new Set([actorUserId, ...(lookedOwner ? [lookedOwner] : [])])].sort();
  // Member rows first (FOR SHARE, user-id order), then the machine row: the lock order of every owner change.
  const memberRows = await tx.execute(sql`
    SELECT user_id, role
    FROM server_members
    WHERE server_id = ${serverId}
      AND user_id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
    ORDER BY user_id
    FOR SHARE
  `);
  const roles = new Map((memberRows.rows as Array<{ user_id: string; role: ServerRole }>).map((row) => [row.user_id, row.role]));
  const actorRole = roles.get(actorUserId) ?? null;
  const [machine] = await tx
    .select({ id: machines.id, name: machines.name, ownerUserId: machines.ownerUserId, settings: machines.computerSettings })
    .from(machines)
    .where(and(eq(machines.id, machineId), eq(machines.serverId, serverId)))
    .for("update");
  // Not visible to the actor (not a member, a Guest) or no such Computer here: one answer, no existence signal.
  const visibility = decideWorkerRuntimesChange({ actorType: "user", actorUserId, actorRole, ownerUserId: null });
  if (!machine || visibility === "not_visible") return { ok: false, status: 404, code: "machine_not_found" };
  if ((machine.ownerUserId ?? null) !== lookedOwner) return "owner_moved";
  // An Owner who is no longer a member reads as Public (as the Computer list shows it).
  const ownerUserId = machine.ownerUserId && roles.has(machine.ownerUserId) ? machine.ownerUserId : null;
  const decision = decideWorkerRuntimesChange({ actorType: "user", actorUserId, actorRole, ownerUserId });
  if (decision === "not_visible") return { ok: false, status: 404, code: "machine_not_found" };
  if (decision === "forbidden") {
    const [owner] = ownerUserId ? await tx.select({ name: users.name }).from(users).where(eq(users.id, ownerUserId)) : [];
    return { ok: false, status: 403, code: "worker_runtimes_forbidden", ownerName: owner?.name ?? null };
  }
  const previous = readComputerSettings(machine.settings).workerRuntimes ?? [];
  if (previous.join(",") === runtimes.join(",")) return { ok: true, changed: false, runtimes };
  await tx
    .update(machines)
    .set({ computerSettings: sql`coalesce(${machines.computerSettings}, '{}'::jsonb) || jsonb_build_object('workerRuntimes', ${JSON.stringify(runtimes)}::jsonb)` })
    .where(eq(machines.id, machineId));
  await recordWorkerRuntimesChange(tx, {
    serverId,
    machine: { id: machineId, name: machine.name },
    previous,
    runtimes,
    reason: "set",
    actorUserId,
    audit: { actorRole },
  });
  return { ok: true, changed: true, runtimes };
}

// ── Cleared when the Owner or the connector changes ──

/**
 * The Computer's Owner or connector changed: its Worker runtimes go (in the
 * caller's transaction, which already holds the machine row or is about to
 * write it), audited when there were any. Whoever decides now turns them on
 * again. Returns whether any were cleared.
 */
export async function clearWorkerRuntimesOnHolderChange(tx: DatabaseExecutor, input: {
  serverId: string;
  machineId: string;
  reason: "owner_changed" | "connector_changed";
  actorUserId: string | null;
  audit?: ServerAuditContext;
}): Promise<boolean> {
  const [row] = await tx
    .select({ name: machines.name, settings: machines.computerSettings })
    .from(machines)
    .where(and(eq(machines.id, input.machineId), eq(machines.serverId, input.serverId)));
  if (!row) return false;
  const previous = readComputerSettings(row.settings).workerRuntimes ?? [];
  const hasKey = row.settings && typeof row.settings === "object" && "workerRuntimes" in row.settings;
  if (!hasKey) return false;
  await tx
    .update(machines)
    .set({ computerSettings: sql`coalesce(${machines.computerSettings}, '{}'::jsonb) - 'workerRuntimes'` })
    .where(eq(machines.id, input.machineId));
  if (previous.length > 0) {
    await recordWorkerRuntimesChange(tx, {
      serverId: input.serverId,
      machine: { id: input.machineId, name: row.name },
      previous,
      runtimes: [],
      reason: input.reason,
      actorUserId: input.actorUserId,
      audit: input.audit ?? {},
    });
  }
  return previous.length > 0;
}

async function recordWorkerRuntimesChange(tx: DatabaseExecutor, input: {
  serverId: string;
  machine: { id: string; name: string };
  previous: string[];
  runtimes: string[];
  reason: "set" | "owner_changed" | "connector_changed";
  actorUserId: string | null;
  audit: ServerAuditContext;
}): Promise<void> {
  workerRuntimesChanged(input.serverId, input.machine.id);
  await recordIntegrationAuditEvent({
    serverId: input.serverId,
    eventType: "computer.worker_runtimes_changed",
    outcome: "success",
    source: input.actorUserId ? "web" : "system",
    actor: input.actorUserId ? { type: "human", id: input.actorUserId } : { type: "system" },
    subject: null,
    target: { type: "machine", id: input.machine.id },
    metadata: {
      machineId: input.machine.id,
      machineName: input.machine.name,
      previous: input.previous,
      runtimes: input.runtimes,
      turnedOn: input.runtimes.filter((runtime) => !input.previous.includes(runtime)),
      turnedOff: input.previous.filter((runtime) => !input.runtimes.includes(runtime)),
      reason: input.reason,
      ...serverAuditContextMetadata(input.audit),
    },
  }, tx);
}

/** One sentence for a 403: who can change it (Warden). */
export function workerRuntimesForbiddenText(ownerName: string | null): string {
  return ownerName
    ? `Only @${ownerName}, this Computer's owner, or an owner or admin of this server can change which runtimes Workers may use on it.`
    : "Only an owner or admin of this server can change which runtimes Workers may use on this Computer.";
}
