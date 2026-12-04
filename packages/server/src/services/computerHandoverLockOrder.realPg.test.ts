// Real-PostgreSQL proof for handing over a Computer (#599 PR B, computerHandoverService.ts): a designation takes the
// parties' users rows FOR KEY SHARE, the servers row FOR SHARE, their member rows FOR SHARE, then the Computer row
// FOR UPDATE, then its handover rows (removeMember's order: users -> servers -> member rows -> resource rows).
// - Two designations of one Computer at once serialize on the Computer row: both succeed, the later one cancels the
//   earlier (superseded), and exactly one handover stays open (not a unique-index error).
// - Removing the designee while a designation holds their member row FOR SHARE waits for it (no deadlock); the
//   removal then cancels the handover it committed (designee_left), so it is not live (handover_closed).
// Each race is held at a known point by a session holding the Computer row, and every lock wait is proven to be
// blocked by the expected backend (pg_blocking_pids).
//
// CI: `probe-concurrency-real-pg`, with ACTOR_MEMBERSHIP_FENCE_REAL_PG_URL (shared with the other fence teeth).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import pg from "pg";
import { closeDatabase, getDb, initDatabase } from "../db/index";
import { migrateRealPgTestDatabase } from "../test/integration/realPgMigrate";
import { agentCredentials, computerAttacherHandovers, computers, machines, serverMembers, servers, users } from "../db/schema";
import { COMPUTER_HANDOVER_MIN_COMPUTER_VERSION } from "@botiverse/raft-shared";
import { acceptComputerHandover, designateComputerHandover, handoverLiveRefusal } from "./computerHandoverService";
import { removeMember } from "./serverService";
import { generateComputerApiKeyMaterial } from "./computerCredentialService";
import { approveDeviceAuthorization, createDeviceAuthorization, describeDeviceAuthorization } from "./deviceAuthService";
import { issueAttachToken, oneTimeGrantOf } from "./deviceLoginGrantService";
import { deleteMachine } from "./machineService";
import { withActorMembershipFence } from "../lib/actorMembershipFence";
import { machines as machinesTable } from "../db/schema";
import { createAgent } from "./agentService";
import { mintAgentCredential } from "./agentCredentialService";
import { sql } from "drizzle-orm";

process.env.AGENT_BOOTSTRAP_TOKEN_PEPPER ??= "device-code-test-pepper-0123456789abcdef";

const REAL_PG_URL = process.env.ACTOR_MEMBERSHIP_FENCE_REAL_PG_URL;
const REAL_PG_REQUIRED = process.env.ACTOR_MEMBERSHIP_FENCE_REAL_PG_REQUIRED === "1";
const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));
const TEST_TIMEOUT_MS = 30_000;
const LOCK_WAIT_TIMEOUT_MS = 5_000;

async function withRealPg(run: (observer: pg.Pool) => Promise<void>): Promise<void> {
  if (!REAL_PG_URL) {
    if (REAL_PG_REQUIRED) throw new Error("ACTOR_MEMBERSHIP_FENCE_REAL_PG_REQUIRED=1 but ACTOR_MEMBERSHIP_FENCE_REAL_PG_URL is unset");
    return;
  }
  const pool = new pg.Pool({ connectionString: REAL_PG_URL, max: 4 });
  await migrateRealPgTestDatabase(pool, MIGRATIONS_FOLDER);
  await initDatabase(REAL_PG_URL);
  try {
    await run(pool);
  } finally {
    await closeDatabase();
    await pool.end();
  }
}

async function deadlockCount(observer: pg.Pool): Promise<number> {
  const client = await observer.connect();
  try {
    await client.query("SELECT pg_stat_clear_snapshot()");
    const { rows } = await client.query<{ n: string }>("SELECT deadlocks::text n FROM pg_stat_database WHERE datname = current_database()");
    return Number(rows[0]?.n ?? 0);
  } finally {
    client.release();
  }
}

/**
 * A backend (other than `except`) lock-waiting on a query like `queryLike` behind any of `blockedBy`. A second
 * waiter on one row waits behind the first waiter's tuple lock, so its blocker is that waiter, not the holder.
 */
async function waitForLockWaiter(observer: pg.Pool, queryLike: string, blockedBy: readonly number[], except: readonly number[] = []): Promise<number> {
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { rows } = await observer.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
       WHERE wait_event_type = 'Lock' AND query ILIKE $1 AND pg_blocking_pids(pid) && $2::int[] AND NOT (pid = ANY($3::int[]))
       LIMIT 1`,
      [queryLike, blockedBy, except],
    );
    if (rows[0]) return rows[0].pid;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`no backend waited on a lock for ${queryLike} behind ${blockedBy.join(", ")} within ${LOCK_WAIT_TIMEOUT_MS}ms`);
}

function trackSettled<T>(promise: Promise<T>) {
  const state = { settled: false };
  const tracked = promise.finally(() => { state.settled = true; });
  tracked.catch(() => undefined);
  return { tracked, state };
}

async function seedUser(label: string) {
  const suffix = randomUUID().slice(0, 8);
  const [user] = await getDb().insert(users).values({
    email: `handover-${label}-${suffix}@raft.test`,
    name: `handover-${label}-${suffix}`,
    displayName: `handover-${label}`,
    passwordHash: "x",
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return user!;
}

/** A server: its owner, the Attached by (a member), two admins, and the Attached by's Computer. */
async function seed() {
  const owner = await seedUser("owner");
  const attacher = await seedUser("attacher");
  const adminA = await seedUser("admin-a");
  const adminB = await seedUser("admin-b");
  const suffix = randomUUID().slice(0, 8);
  const [server] = await getDb().insert(servers).values({ name: `handover-server-${suffix}`, slug: `handover-${suffix}`, ownerId: owner.id }).returning();
  await getDb().insert(serverMembers).values([
    { serverId: server!.id, userId: owner.id, role: "owner" },
    { serverId: server!.id, userId: attacher.id, role: "member" },
    { serverId: server!.id, userId: adminA.id, role: "admin" },
    { serverId: server!.id, userId: adminB.id, role: "admin" },
  ]);
  const [machine] = await getDb().insert(machines).values({
    serverId: server!.id, userId: attacher.id, name: "studio-mac", apiKeyHash: `hash-${suffix}`, computerVersion: COMPUTER_HANDOVER_MIN_COMPUTER_VERSION,
  }).returning();
  const material = await generateComputerApiKeyMaterial();
  const [computer] = await getDb().insert(computers).values({
    serverId: server!.id, name: "studio-mac", machineId: machine!.id, apiKeyHash: material.apiKeyHash, apiKeyHmac: material.apiKeyHmac, apiKeyPrefix: material.apiKeyPrefix, attachedByUserId: attacher.id,
  }).returning();
  // What requireComputerAuth hands accept for this key.
  const computerKey = { computerId: computer!.id, serverId: server!.id, keyHash: material.apiKeyHash };
  return { owner, attacher, adminA, adminB, server: server!, machine: machine!, computer: computer!, computerKey };
}

/** Holds the Computer row FOR UPDATE in its own session. */
async function holdComputerRow(observer: pg.Pool, computerId: string) {
  const session = await observer.connect();
  await session.query("BEGIN");
  await session.query("SELECT id FROM computers WHERE id = $1 FOR UPDATE", [computerId]);
  const { rows } = await session.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  return { session, pid: rows[0]!.pid };
}

test("two designations of one Computer at once serialize on its row: both succeed, one stays open", { timeout: TEST_TIMEOUT_MS }, async () => {
  await withRealPg(async (observer) => {
    const seeded = await seed();
    const deadlocksBefore = await deadlockCount(observer);
    const holder = await holdComputerRow(observer, seeded.computer.id);
    let first: ReturnType<typeof trackSettled<Awaited<ReturnType<typeof designateComputerHandover>>>> | undefined;
    let second: typeof first;
    try {
      first = trackSettled(designateComputerHandover({ serverId: seeded.server.id, machineId: seeded.machine.id, actorUserId: seeded.owner.id, toUserId: seeded.adminA.id }));
      second = trackSettled(designateComputerHandover({ serverId: seeded.server.id, machineId: seeded.machine.id, actorUserId: seeded.attacher.id, toUserId: seeded.adminB.id }));
      const firstPid = await waitForLockWaiter(observer, "%from \"computers\"%for update%", [holder.pid]);
      await waitForLockWaiter(observer, "%from \"computers\"%for update%", [holder.pid, firstPid], [firstPid]);
      assert.equal(first.state.settled || second.state.settled, false, "both wait on the held Computer row");
    } finally {
      await holder.session.query("ROLLBACK");
      holder.session.release();
    }
    const results = await Promise.all([first!.tracked, second!.tracked]);
    assert.deepEqual(results.map((result) => result.ok), [true, true]);
    const rows = await getDb().select().from(computerAttacherHandovers).where(eq(computerAttacherHandovers.computerId, seeded.computer.id));
    assert.equal(rows.length, 2);
    assert.equal(rows.filter((row) => row.canceledAt === null && row.consumedAt === null).length, 1);
    assert.equal(rows.filter((row) => row.cancelReason === "superseded").length, 1);
    assert.equal(await deadlockCount(observer), deadlocksBefore);
  });
});

test("removing the designee while a designation holds their member row waits for it, and the handover is then not live", { timeout: TEST_TIMEOUT_MS }, async () => {
  await withRealPg(async (observer) => {
    const seeded = await seed();
    const deadlocksBefore = await deadlockCount(observer);
    const holder = await holdComputerRow(observer, seeded.computer.id);
    let designation: ReturnType<typeof trackSettled<Awaited<ReturnType<typeof designateComputerHandover>>>> | undefined;
    let removal: ReturnType<typeof trackSettled<Awaited<ReturnType<typeof removeMember>>>> | undefined;
    try {
      // The designation holds the designee's member row FOR SHARE and waits on the Computer row.
      designation = trackSettled(designateComputerHandover({ serverId: seeded.server.id, machineId: seeded.machine.id, actorUserId: seeded.owner.id, toUserId: seeded.adminA.id }));
      const designationPid = await waitForLockWaiter(observer, "%from \"computers\"%for update%", [holder.pid]);
      // The removal then waits on the designation (the designee's member row), not on the holder.
      removal = trackSettled(removeMember(seeded.server.id, seeded.adminA.id, { reason: "removed", actorUserId: seeded.owner.id }));
      await waitForLockWaiter(observer, "%server_members%", [designationPid]);
      assert.equal(removal.state.settled, false);
    } finally {
      await holder.session.query("ROLLBACK");
      holder.session.release();
    }
    const designated = await designation!.tracked;
    assert.equal(designated.ok, true, JSON.stringify(designated));
    await removal!.tracked;
    assert.equal(await deadlockCount(observer), deadlocksBefore);

    const [row] = await getDb().select().from(computerAttacherHandovers).where(eq(computerAttacherHandovers.computerId, seeded.computer.id));
    const [computer] = await getDb().select().from(computers).where(eq(computers.id, seeded.computer.id));
    const members = await getDb().select({ userId: serverMembers.userId, role: serverMembers.role }).from(serverMembers).where(eq(serverMembers.serverId, seeded.server.id));
    const roles = new Map(members.map((member) => [member.userId, member.role]));
    // The removal cancels the handover to the departed designee in its own transaction (designee_left).
    assert.equal(row!.cancelReason, "designee_left");
    assert.equal(handoverLiveRefusal({ handover: row!, computer: computer!, roles, now: new Date() }), "handover_closed");
  });
});

type Seeded = Awaited<ReturnType<typeof seed>>;

/** A handover from the attacher to admin A, and admin A's approved migrate token bound to it (as `handover accept` gets it). */
async function pendingHandoverWithToken(seeded: Seeded): Promise<string> {
  const designated = await designateComputerHandover({ serverId: seeded.server.id, machineId: seeded.machine.id, actorUserId: seeded.attacher.id, toUserId: seeded.adminA.id });
  assert.ok(designated.ok, JSON.stringify(designated));
  const created = await createDeviceAuthorization({
    clientName: "raft-computer",
    grant: { kind: "computer_migrate", machineName: "studio-mac", hostname: null, os: null, agentId: null, handover: { handoverId: designated.handover.id, computerId: seeded.computer.id } },
  });
  const described = await describeDeviceAuthorization({ userCode: created.userCode, userId: seeded.adminA.id });
  assert.ok(described.ok, JSON.stringify(described));
  const approved = await approveDeviceAuthorization({ userCode: created.userCode, userId: seeded.adminA.id, approve: true, approvalTicket: described.approvalTicket, selection: { serverId: seeded.server.id } });
  assert.ok(approved.ok, JSON.stringify(approved));
  const grant = await oneTimeGrantOf(created.authorizationId);
  const issued = await issueAttachToken(grant!);
  assert.ok(issued.ok, JSON.stringify(issued));
  return issued.attachToken;
}

test("accept racing the removal of its designee: the removal cancels the handover first, accept then refuses, no deadlock", { timeout: TEST_TIMEOUT_MS }, async () => {
  await withRealPg(async (observer) => {
    const seeded = await seed();
    const token = await pendingHandoverWithToken(seeded);
    const deadlocksBefore = await deadlockCount(observer);
    // Hold the handover row: the removal locks the designee's member row FOR UPDATE, then waits here to cancel it.
    const holder = await observer.connect();
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM computer_attacher_handovers WHERE computer_id = $1 FOR UPDATE", [seeded.computer.id]);
    const { rows } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    const holderPid = rows[0]!.pid;
    let removal: ReturnType<typeof trackSettled<Awaited<ReturnType<typeof removeMember>>>> | undefined;
    let accept: ReturnType<typeof trackSettled<Awaited<ReturnType<typeof acceptComputerHandover>>>> | undefined;
    try {
      removal = trackSettled(removeMember(seeded.server.id, seeded.adminA.id, { reason: "removed", actorUserId: seeded.owner.id }));
      const removalPid = await waitForLockWaiter(observer, "%computer_attacher_handovers%", [holderPid]);
      // Accept then waits on the designee's member row, behind the removal.
      accept = trackSettled(acceptComputerHandover({ computerKey: seeded.computerKey, migrateToken: token }));
      await waitForLockWaiter(observer, "%server_members%", [removalPid]);
      assert.equal(accept.state.settled, false);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    await removal!.tracked;
    const accepted = await accept!.tracked;
    assert.equal(accepted.ok, false, "accept refuses a handover its designee left");
    assert.equal((accepted as { reason: string }).reason, "handover_closed");
    assert.equal(await deadlockCount(observer), deadlocksBefore);
    const [computer] = await getDb().select().from(computers).where(eq(computers.id, seeded.computer.id));
    assert.equal(computer!.attachedByUserId, seeded.attacher.id, "nothing changed hands");
    assert.equal(computer!.apiKeyHash, seeded.computerKey.keyHash, "the key was not rotated");
  });
});

test("accept racing DELETE of the same Computer's machine: they serialize on the machine row, no deadlock, never a half-accepted Computer", { timeout: TEST_TIMEOUT_MS }, async () => {
  await withRealPg(async (observer) => {
    const seeded = await seed();
    const token = await pendingHandoverWithToken(seeded);
    const deadlocksBefore = await deadlockCount(observer);
    const holder = await holdComputerRow(observer, seeded.computer.id);
    // DELETE /api/servers/:id/machines/:machineId's transaction: the remover's member row, the machine row, deleteMachine.
    const deleteAsRoute = () => withActorMembershipFence(seeded.server.id, seeded.owner.id, async (tx) => {
      await tx.select({ id: machinesTable.id }).from(machinesTable).where(eq(machinesTable.id, seeded.machine.id)).for("update");
      return deleteMachine(seeded.machine.id, { executor: tx });
    });
    let deletion: ReturnType<typeof trackSettled<unknown>> | undefined;
    let accept: ReturnType<typeof trackSettled<Awaited<ReturnType<typeof acceptComputerHandover>>>> | undefined;
    try {
      deletion = trackSettled(deleteAsRoute());
      const deletionPid = await waitForLockWaiter(observer, "%", [holder.pid]);
      accept = trackSettled(acceptComputerHandover({ computerKey: seeded.computerKey, migrateToken: token }));
      // Accept locks the machine row before the Computer row (DELETE's order), so it waits behind the delete.
      await waitForLockWaiter(observer, "%", [holder.pid, deletionPid], [deletionPid]);
    } finally {
      await holder.session.query("ROLLBACK");
      holder.session.release();
    }
    const [deleted, accepted] = await Promise.allSettled([deletion!.tracked, accept!.tracked]);
    assert.equal(deleted.status, "fulfilled", JSON.stringify(deleted));
    assert.equal(accepted.status, "fulfilled", JSON.stringify(accepted));
    assert.equal(await deadlockCount(observer), deadlocksBefore);
    const [machine] = await getDb().select({ id: machinesTable.id }).from(machinesTable).where(eq(machinesTable.id, seeded.machine.id));
    assert.equal(machine, undefined, "the machine is deleted");
    const result = (accepted as PromiseFulfilledResult<Awaited<ReturnType<typeof acceptComputerHandover>>>).value;
    assert.equal(result.ok, false, `the delete went first: accept refuses (${JSON.stringify(result)})`);
    const [computer] = await getDb().select().from(computers).where(eq(computers.id, seeded.computer.id));
    assert.equal(computer!.attachedByUserId, seeded.attacher.id, "nothing changed hands");
    const [handover] = await getDb().select().from(computerAttacherHandovers).where(eq(computerAttacherHandovers.computerId, seeded.computer.id));
    assert.equal(handover!.consumedAt, null);
  });
});

test("accept racing a runner credential mint that holds the Computer row FOR SHARE: both complete, no deadlock", { timeout: TEST_TIMEOUT_MS }, async () => {
  await withRealPg(async (observer) => {
    const seeded = await seed();
    const agent = await createAgent(seeded.server.id, "studio-bot", { runtime: "claude", model: "sonnet", machineId: seeded.machine.id, creatorType: "user", creatorId: seeded.attacher.id });
    const token = await pendingHandoverWithToken(seeded);
    const deadlocksBefore = await deadlockCount(observer);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let mintPid!: number;
    let locked!: () => void;
    const shareLocked = new Promise<void>((resolve) => { locked = resolve; });
    // The mint route's transaction: the Computer row FOR SHARE (on its key), then the credential insert, whose
    // foreign key to the machine takes FOR KEY SHARE on the machine row.
    const mint = trackSettled(getDb().transaction(async (tx) => {
      const { rows } = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
      mintPid = Number((rows[0] as { pid: number }).pid);
      await tx.select({ id: computers.id }).from(computers).where(eq(computers.id, seeded.computer.id)).for("share");
      locked();
      await gate;
      return mintAgentCredential({
        agentId: agent.id, scopes: ["read"], name: "runner:race", issuedVia: "computer", issuedByMachineId: seeded.machine.id, createdByUserId: null,
        expiresAt: new Date(Date.now() + 86_400_000),
      }, { executor: tx });
    }));
    await shareLocked;
    // Accept takes the machine row, then waits on the Computer row behind the mint's share lock.
    const accept = trackSettled(acceptComputerHandover({ computerKey: seeded.computerKey, migrateToken: token }));
    await waitForLockWaiter(observer, "%from \"computers\"%for update%", [mintPid]);
    // Now the mint inserts its credential: its FOR KEY SHARE on the machine row must not wait on accept.
    release();
    const [minted, accepted] = await Promise.allSettled([mint.tracked, accept.tracked]);
    assert.equal(minted.status, "fulfilled", JSON.stringify(minted));
    assert.equal(accepted.status, "fulfilled", JSON.stringify(accepted));
    const result = (accepted as PromiseFulfilledResult<Awaited<ReturnType<typeof acceptComputerHandover>>>).value;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(await deadlockCount(observer), deadlocksBefore, "no deadlock");
    // The credential minted first is in the accept's 5-minute expiry.
    const credentialId = (minted as PromiseFulfilledResult<{ credentialId: string }>).value.credentialId;
    const [row] = await getDb().select({ expiresAt: agentCredentials.expiresAt }).from(agentCredentials).where(eq(agentCredentials.id, credentialId));
    assert.ok(row!.expiresAt!.getTime() <= Date.now() + 5 * 60_000 + 5_000, "shortened by the accept");
  });
});
