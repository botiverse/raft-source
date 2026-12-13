// Closed-server purge, the Computers step (closedServerPurgeComputers.ts, run
// by closedServerPurge.ts in its delete phase): a purged server's machines go
// through machineService.deleteMachine (agents unbound, the Computer key and
// the runner credentials it minted revoked, the machine row deleted, the live
// connection dropped), for a server purged in the same run and for one purged
// before; a Computer that can't go is counted, the rest go on, and the next
// run tries it again; nothing is touched in a quiet time, with the flag off,
// or with `delete` from anything but a rule naming the server.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { agentCredentials, agentMigrations, agents, computers, featureFlagRules, featureFlags, integrationAuditEvents, machines, servers } from "../db/schema";
import { setMachineConnectionDropHandler } from "../replicaRouter";
import { close, daysAgo, deleteFor, flag, NOW, run, seedServer } from "../test/closedServerPurgeFixture";
import { dbTest as test } from "../test/integration/dbTest";
import type { createSeed } from "../test/integration/seed";
import { setDefaultTraceTracer } from "../tracing/semanticTrace";
import { createAgent } from "./agentService";
import { findComputerByApiKeyWithReason, generateComputerApiKeyMaterial } from "./computerCredentialService";
import { CLOSED_SERVER_PURGE_COMPUTERS_SERVER_EVENT, CLOSED_SERVER_PURGE_FEATURE_FLAG_KEY, CLOSED_SERVER_PURGE_RUN_EVENT } from "./closedServerPurge";
import { findMachineByApiKey, registerMachine } from "./machineService";

type Seed = ReturnType<typeof createSeed>;

/** A Computer on the server: its machine (with its real key), a live Computer credential, an agent bound to it with a runner credential the machine minted. */
async function seedComputer(serverId: string, userId: string, name: string) {
  const db = getDb();
  const { machine, apiKey } = await registerMachine(serverId, userId, name);
  const [computer] = await db.insert(computers).values({
    serverId, name, machineId: machine.id, apiKeyHash: `h-${randomUUID()}`, apiKeyPrefix: `sk_computer_${randomUUID().slice(0, 8)}`, attachedByUserId: userId,
  }).returning();
  const agent = await createAgent(serverId, `on-${name.toLowerCase()}-${randomUUID().slice(0, 6)}`, { runtime: "codex", machineId: machine.id, creatorType: "user", creatorId: userId });
  const [credential] = await db.insert(agentCredentials).values({
    agentId: agent.id, apiKeyHash: `h-${randomUUID()}`, apiKeyPrefix: `sk_agent_${randomUUID().slice(0, 6)}`, scopes: ["send"], issuedByMachineId: machine.id,
  } as typeof agentCredentials.$inferInsert).returning();
  return { machine, apiKey, computer: computer!, agent, credential: credential! };
}

/** A live Computer key on the server with no machine (machine_id NULL), with its real key. */
async function seedMachinelessKey(serverId: string, userId: string, name: string) {
  const material = await generateComputerApiKeyMaterial();
  const [computer] = await getDb().insert(computers).values({
    serverId, name, apiKeyHash: material.apiKeyHash, apiKeyHmac: material.apiKeyHmac, apiKeyPrefix: material.apiKeyPrefix, attachedByUserId: userId,
  }).returning();
  return { computer: computer!, apiKey: material.apiKey };
}

/** What the handshake (/daemon/connect) and every Computer HTTP route decide for this key (findComputerByApiKeyWithReason). */
async function handshake(apiKey: string) {
  const resolved = await findComputerByApiKeyWithReason(apiKey);
  return resolved.ok ? "accepted" : resolved.reason;
}

/** A closed server already purged (`done`) by an earlier version, with a Computer left on it. */
async function seedDoneServer(seed: Seed) {
  const owner = await seed.human();
  const server = await seed.server({ owner });
  const left = await seedComputer(server.id, owner.id, "Left");
  await close(server.id, daysAgo(40));
  await getDb().update(servers).set({ purgeState: "done", purgedAt: daysAgo(1) }).where(eq(servers.id, server.id));
  return { owner, server, ...left };
}

async function computerState(c: Awaited<ReturnType<typeof seedComputer>>) {
  const db = getDb();
  const [machine] = await db.select({ id: machines.id }).from(machines).where(eq(machines.id, c.machine.id));
  const [computer] = await db.select().from(computers).where(eq(computers.id, c.computer.id));
  const [agent] = await db.select({ machineId: agents.machineId, status: agents.status }).from(agents).where(eq(agents.id, c.agent.id));
  const [credential] = await db.select({ revokedAt: agentCredentials.revokedAt }).from(agentCredentials).where(eq(agentCredentials.id, c.credential.id));
  return {
    machine: Boolean(machine),
    keyWorks: Boolean(await findMachineByApiKey(c.apiKey)),
    computerRevoked: computer!.revokedAt !== null,
    computerReason: computer!.revokedReason,
    agentMachineId: agent!.machineId,
    agentStatus: agent!.status,
    // Revoked, or gone with the server's rows (server_rows deletes its agents' credentials).
    runnerCredentialRevoked: !credential || credential.revokedAt !== null,
  };
}

const live = { machine: true, keyWorks: true, computerRevoked: false, computerReason: null, runnerCredentialRevoked: false };

function assertDeleted(state: Awaited<ReturnType<typeof computerState>>) {
  assert.deepEqual(state, {
    machine: false, keyWorks: false, computerRevoked: true, computerReason: "machine_deleted",
    agentMachineId: null, agentStatus: "stopped", runnerCredentialRevoked: true,
  });
}

function assertUntouched(state: Awaited<ReturnType<typeof computerState>>, machineId: string) {
  const { agentMachineId, agentStatus: _status, ...rest } = state;
  assert.deepEqual(rest, live);
  assert.equal(agentMachineId, machineId);
}

async function withTracerAndDrops<T>(work: () => Promise<T>) {
  const sink = new MemoryTraceSink();
  const drops: Array<{ machineId: string; reason: string }> = [];
  setDefaultTraceTracer(new BasicTracer({ sink }));
  setMachineConnectionDropHandler(async (machineId, reason) => {
    drops.push({ machineId, reason });
  });
  try {
    const result = await work();
    return { result, drops, events: (name: string) => sink.getAllLogEvents().filter((event) => event.name === name) };
  } finally {
    setDefaultTraceTracer(null);
    setMachineConnectionDropHandler(null);
  }
}

test("a server purged in the run has its Computers deleted in that run: agents unbound, keys and runner credentials revoked, connections dropped, audited", async ({ seed }) => {
  const base = await seedServer(seed);
  // The receipt's move ended (a move under way keeps its Computers: below).
  await getDb().update(agentMigrations).set({ state: "aborted" }).where(eq(agentMigrations.serverId, base.server.id));
  const box = await seedComputer(base.server.id, base.owner.id, "Box");
  await close(base.server.id, daysAgo(40));
  await deleteFor(base.server.id);

  const { result, drops, events } = await withTracerAndDrops(() => run());
  assert.equal(result.purged.find((entry) => entry.serverId === base.serverId)?.outcome, "done");
  const swept = result.computers.find((entry) => entry.serverId === base.serverId)!;
  assert.equal(swept.outcome, "swept");
  // Box, and seedServer's Source and Target.
  assert.equal(swept.counts.computers_deleted, 3);
  assert.equal(swept.counts.computers_failed, 0);
  assertDeleted(await computerState(box));
  assert.deepEqual(await getDb().select({ id: machines.id }).from(machines).where(eq(machines.serverId, base.server.id)), []);
  assert.ok(drops.some((drop) => drop.machineId === box.machine.id && drop.reason === "credential_revoked"), "the live connection is dropped");
  const audit = await getDb().select().from(integrationAuditEvents).where(and(eq(integrationAuditEvents.serverId, base.server.id), eq(integrationAuditEvents.eventType, "computer.removed")));
  assert.equal(audit.length, 3);
  assert.ok(audit.every((row) => row.actorType === "system"));
  const [serverEvent] = events(CLOSED_SERVER_PURGE_COMPUTERS_SERVER_EVENT);
  assert.equal(serverEvent?.attrs?.computers_deleted, 3);
  const [runEvent] = events(CLOSED_SERVER_PURGE_RUN_EVENT);
  assert.equal(runEvent?.attrs?.computers_deleted, 3);
  assert.equal(runEvent?.attrs?.computers_failed, 0);
  // The lease is released.
  const [row] = await getDb().select({ token: servers.purgeLeaseToken, state: servers.purgeState }).from(servers).where(eq(servers.id, base.server.id));
  assert.deepEqual(row, { token: null, state: "done" });

  // Nothing left: the next run does not claim it.
  const again = await run();
  assert.ok(!again.computers.some((entry) => entry.serverId === base.serverId));
});

test("a server purged before (done) with a Computer left has it deleted by the next run; other servers' Computers are not touched", async ({ seed }) => {
  const done = await seedDoneServer(seed);
  const other = await seedDoneServer(seed);
  const open = await seed.server({ owner: done.owner });
  const openComputer = await seedComputer(open.id, done.owner.id, "Open");
  await deleteFor(done.server.id);

  const result = await run();
  assert.equal(result.computers.find((entry) => entry.serverId === done.server.id)?.counts.computers_deleted, 1);
  assertDeleted(await computerState(done));
  // `other` has no rule naming it; `open` is not closed.
  assert.ok(!result.computers.some((entry) => entry.serverId === other.server.id));
  assertUntouched(await computerState(other), other.machine.id);
  assertUntouched(await computerState(openComputer), openComputer.machine.id);
  const [row] = await getDb().select({ state: servers.purgeState, purgedAt: servers.purgedAt }).from(servers).where(eq(servers.id, done.server.id));
  assert.deepEqual(row, { state: "done", purgedAt: daysAgo(1) });
});

test("a Computer that can't be deleted is counted, the others go on, and the next run tries it again", async ({ seed }) => {
  const done = await seedDoneServer(seed);
  const target = await seedComputer(done.server.id, done.owner.id, "Target");
  const third = await seedComputer(done.server.id, done.owner.id, "Third");
  const deadline = new Date(NOW.getTime() + 3_600_000);
  const [move] = await getDb().insert(agentMigrations).values({
    serverId: done.server.id, agentId: done.agent.id, sourceMachineId: done.machine.id, targetMachineId: target.machine.id, state: "in_transit",
    contractVersion: 2, grantKey: `purge-test:${randomUUID()}`, prepDeadlineAt: deadline, transferDeadlineAt: deadline,
    arrivalDeadlineAt: deadline, sourceMachineNameSnapshot: "Left", targetMachineNameSnapshot: "Target", initiatedByUserId: done.owner.id,
  } as typeof agentMigrations.$inferInsert).returning();
  await deleteFor(done.server.id);

  const { result, events } = await withTracerAndDrops(() => run());
  const swept = result.computers.find((entry) => entry.serverId === done.server.id)!;
  assert.equal(swept.outcome, "swept");
  assert.equal(swept.counts.computers_deleted, 1);
  assert.equal(swept.counts.computers_failed, 2);
  assert.equal(swept.errorCode, "MACHINE_HAS_ACTIVE_MIGRATION");
  assertDeleted(await computerState(third));
  // Rolled back whole: still bound, its key and credentials live.
  assertUntouched(await computerState(done), done.machine.id);
  assertUntouched(await computerState(target), target.machine.id);
  assert.equal(events(CLOSED_SERVER_PURGE_RUN_EVENT)[0]?.attrs?.computers_failed, 2);
  assert.equal(events(CLOSED_SERVER_PURGE_COMPUTERS_SERVER_EVENT)[0]?.attrs?.error_code, "MACHINE_HAS_ACTIVE_MIGRATION");

  // Tried again next run (still under the move).
  const again = await run();
  assert.equal(again.computers.find((entry) => entry.serverId === done.server.id)?.counts.computers_failed, 2);

  // The move ended: the next run deletes both.
  await getDb().update(agentMigrations).set({ state: "aborted" }).where(eq(agentMigrations.id, move!.id));
  const last = await run();
  assert.equal(last.computers.find((entry) => entry.serverId === done.server.id)?.counts.computers_deleted, 2);
  assertDeleted(await computerState(done));
  assert.equal((await computerState(target)).machine, false);
});

test("nothing is deleted in a quiet time, with the flag off or killed, or with `delete` from anything but a rule naming the server", async ({ seed }) => {
  const done = await seedDoneServer(seed);
  const untouched = async () => assertUntouched(await computerState(done), done.machine.id);

  // No flag.
  assert.equal((await run()).computers.length, 0);
  await untouched();

  // `delete` as the default variant: counted, never deleted.
  await flag("delete");
  assert.equal((await run()).computers.length, 0);
  await untouched();

  // `delete` from a percentage rule.
  await flag(null);
  const [percentage] = await getDb().insert(featureFlagRules).values({
    flagKey: CLOSED_SERVER_PURGE_FEATURE_FLAG_KEY, stage: "percentage", decision: "allow", percentageBasisPoints: 10_000, values: [], variant: "delete",
  }).returning();
  assert.equal((await run()).computers.length, 0);
  await untouched();

  // The server rule, in a quiet time (07:30Z).
  await getDb().delete(featureFlagRules).where(eq(featureFlagRules.id, percentage!.id));
  await deleteFor(done.server.id);
  const quiet = await run({}, new Date("2026-11-09T07:30:00Z"));
  assert.equal(quiet.stoppedReason, "quiet_time");
  assert.equal(quiet.computers.length, 0);
  await untouched();

  // Killed, then disabled.
  await getDb().update(featureFlags).set({ killSwitch: true }).where(eq(featureFlags.key, CLOSED_SERVER_PURGE_FEATURE_FLAG_KEY));
  assert.equal((await run()).computers.length, 0);
  await getDb().update(featureFlags).set({ killSwitch: false, enabled: false }).where(eq(featureFlags.key, CLOSED_SERVER_PURGE_FEATURE_FLAG_KEY));
  assert.equal((await run()).computers.length, 0);
  await untouched();

  // The rule's flag back on: deleted.
  await getDb().update(featureFlags).set({ enabled: true }).where(eq(featureFlags.key, CLOSED_SERVER_PURGE_FEATURE_FLAG_KEY));
  assert.equal((await run()).computers.find((entry) => entry.serverId === done.server.id)?.counts.computers_deleted, 1);
  assertDeleted(await computerState(done));
});

test("a purged server's live Computer keys with no machine are revoked (server_purged) and refused as revoked at the handshake; an open server's are not touched", async ({ seed }) => {
  const done = await seedDoneServer(seed);
  const doneKey = await seedMachinelessKey(done.server.id, done.owner.id, "Keyless");
  // A purged server with only a machine-less key (no machine at all).
  const keyOnly = await seed.server({ owner: done.owner });
  const keyOnlyKey = await seedMachinelessKey(keyOnly.id, done.owner.id, "Only key");
  await close(keyOnly.id, daysAgo(40));
  await getDb().update(servers).set({ purgeState: "done", purgedAt: daysAgo(1) }).where(eq(servers.id, keyOnly.id));
  // A purged server with no rule naming it, and an open server.
  const noRule = await seed.server({ owner: done.owner });
  const noRuleKey = await seedMachinelessKey(noRule.id, done.owner.id, "No rule");
  await close(noRule.id, daysAgo(40));
  await getDb().update(servers).set({ purgeState: "done", purgedAt: daysAgo(1) }).where(eq(servers.id, noRule.id));
  const open = await seed.server({ owner: done.owner });
  const openKey = await seedMachinelessKey(open.id, done.owner.id, "Open key");
  await deleteFor(done.server.id, keyOnly.id);

  // Before: unlinked, not revoked.
  for (const key of [doneKey, keyOnlyKey, noRuleKey, openKey]) assert.equal(await handshake(key.apiKey), "computer_machine_unlinked");

  const { result, events } = await withTracerAndDrops(() => run());
  const swept = result.computers.find((entry) => entry.serverId === done.server.id)!;
  assert.equal(swept.outcome, "swept");
  assert.equal(swept.counts.computers_deleted, 1);
  assert.equal(swept.counts.computers_keys_revoked, 1);
  assert.equal(result.computers.find((entry) => entry.serverId === keyOnly.id)?.counts.computers_keys_revoked, 1);
  assert.ok(!result.computers.some((entry) => entry.serverId === noRule.id || entry.serverId === open.id));
  assertDeleted(await computerState(done));

  // The purged servers' keys: refused as revoked at the handshake, with the cause recorded.
  for (const key of [doneKey, keyOnlyKey]) {
    assert.equal(await handshake(key.apiKey), "computer_revoked");
    const [row] = await getDb().select().from(computers).where(eq(computers.id, key.computer.id));
    assert.deepEqual(
      { revoked: row!.revokedAt !== null, reason: row!.revokedReason, via: row!.revokedVia, by: row!.revokedByUserId, operation: row!.revokedOperationId !== null },
      { revoked: true, reason: "server_purged", via: "server_purged", by: null, operation: true },
    );
    const audit = await getDb().select().from(integrationAuditEvents).where(and(eq(integrationAuditEvents.eventType, "computer.key_revoked"), eq(integrationAuditEvents.targetId, key.computer.id)));
    assert.equal(audit.length, 1);
    assert.equal(audit[0]!.actorType, "system");
    assert.equal(audit[0]!.metadata.via, "server_purged");
  }
  // Not touched: no rule naming it, or open.
  for (const key of [noRuleKey, openKey]) {
    assert.equal(await handshake(key.apiKey), "computer_machine_unlinked");
    const [row] = await getDb().select({ revokedAt: computers.revokedAt }).from(computers).where(eq(computers.id, key.computer.id));
    assert.equal(row!.revokedAt, null);
  }
  const [runEvent] = events(CLOSED_SERVER_PURGE_RUN_EVENT);
  assert.equal(runEvent?.attrs?.computers_keys_revoked, 2);
  assert.equal(runEvent?.attrs?.computers_keys_failed, 0);
  assert.equal(events(CLOSED_SERVER_PURGE_COMPUTERS_SERVER_EVENT).find((event) => event.attrs?.server_id === keyOnly.id)?.attrs?.computers_keys_revoked, 1);

  // Nothing left: the next run claims neither.
  const again = await run();
  assert.ok(!again.computers.some((entry) => entry.serverId === done.server.id || entry.serverId === keyOnly.id));
});

test("a purged server's machine-less key is left in a quiet time and with the rule gone", async ({ seed }) => {
  const done = await seedDoneServer(seed);
  const key = await seedMachinelessKey(done.server.id, done.owner.id, "Keyless");
  await flag(null);
  const quiet = await run({}, new Date("2026-11-09T07:30:00Z"));
  assert.equal(quiet.computers.length, 0);
  assert.equal(await handshake(key.apiKey), "computer_machine_unlinked");
  await deleteFor(done.server.id);
  const quiet2 = await run({}, new Date("2026-11-09T07:30:00Z"));
  assert.equal(quiet2.stoppedReason, "quiet_time");
  assert.equal(quiet2.computers.length, 0);
  assert.equal(await handshake(key.apiKey), "computer_machine_unlinked");
  assert.equal((await run()).computers.find((entry) => entry.serverId === done.server.id)?.counts.computers_keys_revoked, 1);
  assert.equal(await handshake(key.apiKey), "computer_revoked");
});
