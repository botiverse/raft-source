import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { getDb } from "../db/index";
import * as schema from "../db/schema";
import {
  channelConversionJobs, channelExternalInvites, channelHumans, channels, featureFlagRules, featureFlags, jointChannelMembers, messages, serverMembers, servers, users,
} from "../db/schema";
import { dbTest as test } from "../test/integration/dbTest";
import { openTestApp as startTestApp } from "../test/integration/app";
import {
  assertChannelWritableInTransaction, CHANNEL_WRITER_GATE_RETRY_MS, ChannelConversionDrainGateError, lockChannelConversionResourceSharedInTransaction,
  onlineDrainGateHolds, setDrainGateWaitObserverForTest, withChannelConversionResourceTryLock, withChannelWriterFence,
} from "./channelConversionFenceService";
import {
  finishOnlineMoveSwitch, getChannelConversionJob, runOnlineMoveJob, setBeforeOnlineMoveSwitchCommitForTest, startChannelToJointConversion,
} from "./channelConversionService";
import { addHuman, createChannel, getMessageStorageChannelIdWithExecutor, getOrCreateThread, getOrCreateThreadForChannel } from "./channelService";
import { CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY } from "./featureFlagService";
import { lockJointUsersFirst } from "./jointHumanMembershipMirror";
import { createMessage } from "./messageService";
import { revokeExternalInvite } from "./externalInviteService";
import { executeCompatibilityReadMutation } from "./readMutationSequencer";
import { createServer as createServerService, executeMemberRemoval, prepareMemberRemoval, removeMember, softDeleteServerInTransaction } from "./serverService";

// The online move's switch (channel_conversion_online_move_v1, step 5,
// finishOnlineMoveSwitch) on a real multi-connection Postgres:
//  (a) a late writer: one that chose the channel's local id before the switch
//      and writes after it commits is stored in canonical storage (retried
//      onto the new route), never on the joint face;
//  (b) a writer holding the conversion lock shared: the switch gives up (busy)
//      within its budget, nothing changed, and switches on the next try;
//  (c) the lock order against a member's removal from the server and against
//      the server's deletion, both orders: the switch is the side that gives
//      up, the removal and the deletion always finish, no deadlock;
//  (d) mark-read (thread then source, and the whole-scope read) running
//      against switches: no deadlock, no read fails;
//  (e) a thread created across the switch's commit is a joint thread;
//  (f) the switch's hand-off of an external connect riding the move
//      (handOffExternalConnect, its last step: the invite row is its last
//      lock) against a writer of that invite row, both orders: a writer
//      holding it first (revoke, the worker's settle, a lapse all lock the row
//      and nothing after it the switch holds): the switch gives up busy within
//      its budget, nothing committed (channel, job, invite); the switch first:
//      a revoke waits on the row, the switch commits, the revoke then sees the
//      invite in its connection step and revokes it. No deadlock.

const REAL_PG_URL_ENV = "CHANNEL_CONVERSION_REAL_PG_URL";
const REAL_PG_URL = process.env[REAL_PG_URL_ENV];
const REAL_PG_REQUIRED = process.env.CHANNEL_CONVERSION_REAL_PG_REQUIRED === "1";
const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

function databaseUrlFor(adminUrl: string, databaseName: string): string {
  const parsed = new URL(adminUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

async function settleWithin<T>(promise: Promise<T>, label: string, timeoutMs = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} did not settle within ${timeoutMs}ms`)), timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function deadlocks(observer: pg.Pool): Promise<number> {
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  await observer.query("SELECT pg_stat_clear_snapshot()");
  const result = await observer.query<{ deadlocks: string }>("SELECT deadlocks::text FROM pg_stat_database WHERE datname = current_database()");
  return Number(result.rows[0]!.deadlocks);
}

/** Whether some backend is waiting on a lock right now (the paused side has made the other wait). */
async function someoneWaits(observer: pg.Pool): Promise<boolean> {
  const result = await observer.query<{ waiting: string }>(`SELECT count(*)::text AS waiting FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock'`);
  return Number(result.rows[0]!.waiting) > 0;
}

async function untilWaiting(observer: pg.Pool, label: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await someoneWaits(observer)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${label}: nobody waited`);
}

async function seedWorld(prefix: string) {
  const db = getDb();
  const person = async (label: string) => (await db.insert(users).values({
    email: `${prefix}-${label}@slock.test`, name: `${prefix}-${label}`, displayName: label,
    passwordHash: "not-used-by-this-test", emailVerified: true, profileSetupCompletedAt: new Date(),
  }).returning())[0]!;
  const owner = await person("owner");
  const reader = await person("reader");
  const server = await createServerService(`${prefix} host`, `${prefix}-host`, owner.id);
  await db.update(servers).set({ plan: "founder" }).where(eq(servers.id, server.id));
  await db.insert(serverMembers).values({ serverId: server.id, userId: reader.id, role: "member" });
  await db.insert(featureFlags).values({
    key: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: false, randomizationUnit: "server", salt: "switch-real-pg",
  }).onConflictDoNothing();
  await db.insert(featureFlagRules).values({ flagKey: CHANNEL_CONVERSION_ONLINE_MOVE_FEATURE_FLAG_KEY, stage: "server", decision: "allow", values: [server.id] });
  /** A channel with both people in it, a few roots and `threads` threads, moved and parked before its switch. */
  const moved = async (name: string, threads = 2) => {
    const channel = await createChannel(server.id, `${prefix}-${name}`, "online switch", "channel");
    await addHuman(channel.id, owner.id);
    await addHuman(channel.id, reader.id);
    for (let index = 0; index < 4; index += 1) await createMessage(channel.id, "user", owner.id, `root ${index}`);
    const threadIds: string[] = [];
    const parents: string[] = [];
    for (let index = 0; index < threads; index += 1) {
      const parent = await createMessage(channel.id, "user", owner.id, `parent ${index}`);
      const thread = await getOrCreateThread(parent.id, owner.id, "user");
      await createMessage(thread.id, "user", reader.id, `reply ${index}`);
      threadIds.push(thread.id);
      parents.push(parent.id);
    }
    const spare = await createMessage(channel.id, "user", owner.id, "a parent for a thread made across the switch");
    const job = await startChannelToJointConversion({ serverId: server.id, sourceChannelId: channel.id, createdByUserId: owner.id });
    for (let pass = 0; pass < 50; pass += 1) {
      const current = await runOnlineMoveJob(job.id, { throttleMs: 0, stopBefore: "switch" });
      if (current?.phase === "online_moved") return { channel, threadIds, parents, spare, jobId: job.id, canonicalId: current.canonicalChannelId!, jointId: current.jointChannelId! };
    }
    throw new Error("the move did not finish");
  };
  return { owner, reader, server, moved };
}

/** An external connect's reservation riding the moved job, as reserveConnection writes it (no production path does this for an online job yet). */
async function reserveOnMovedJob(w: Awaited<ReturnType<typeof seedWorld>>, m: { channel: { id: string }; jobId: string }) {
  const generation = randomUUID();
  const target = await createServerService(`joiner ${generation.slice(0, 6)}`, `joiner-${generation.slice(0, 8)}`, w.reader.id);
  const [invite] = await getDb().insert(channelExternalInvites).values({
    channelId: m.channel.id, hostServerId: w.server.id, email: `joiner-${generation.slice(0, 8)}@slock.test`, tokenHash: generation,
    invitedByUserId: w.owner.id, expiresAt: new Date(Date.now() + 86_400_000), origin: "external_invite",
    status: "connecting", connectPhase: "conversion", connectServerId: target.id, connectJoinerUserId: w.reader.id, connectAuthorizerUserId: w.reader.id,
    connectConversionJobId: m.jobId, connectGeneration: generation, connectOutcome: "server", sourceState: "awaiting_joint_creation",
  }).returning({ id: channelExternalInvites.id });
  await getDb().update(channelConversionJobs).set({ externalConnectGeneration: generation }).where(eq(channelConversionJobs.id, m.jobId));
  return invite!.id;
}

async function inviteState(inviteId: string) {
  const [row] = await getDb().select({ status: channelExternalInvites.status, connectPhase: channelExternalInvites.connectPhase, sourceState: channelExternalInvites.sourceState })
    .from(channelExternalInvites).where(eq(channelExternalInvites.id, inviteId));
  return row!;
}

async function jointMemberIds(jointId: string) {
  return (await getDb().select({ userId: jointChannelMembers.userId }).from(jointChannelMembers).where(eq(jointChannelMembers.jointChannelId, jointId))).map((row) => row.userId).sort();
}

test.skipIf(!REAL_PG_URL && !REAL_PG_REQUIRED)(
  "real PostgreSQL: the online switch against a late writer, a writer holding the lock, a member's removal and the server's deletion (both orders), mark-read, and a thread made across it",
  async () => {
    assert.ok(REAL_PG_URL, `${REAL_PG_URL_ENV} is required`);
    const databaseName = `slock_online_switch_${process.pid}_${randomBytes(4).toString("hex")}`;
    const admin = new pg.Client({ connectionString: REAL_PG_URL });
    let observer: pg.Pool | undefined;
    let app: Awaited<ReturnType<typeof startTestApp>> | undefined;
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      const testUrl = databaseUrlFor(REAL_PG_URL, databaseName);
      const setupPool = new pg.Pool({ connectionString: testUrl, max: 2 });
      await migrate(drizzle(setupPool, { schema }), { migrationsFolder: MIGRATIONS_FOLDER });
      await setupPool.end();
      app = await startTestApp(testUrl, 0, { humanActivityMuteFlagDefaultEnabled: true });
      observer = new pg.Pool({ connectionString: testUrl, max: 2 });
      const w = await seedWorld(`switch-${randomUUID().slice(0, 8)}`);
      const deadlocksBefore = await deadlocks(observer);

      // (a) A late writer. The switch is paused before its commit (holding the
      //     conversion lock exclusively); a notice for the channel by its local
      //     id (broadcastSystemMessage's createMessage: it looked at the channel
      //     while it was an ordinary one) waits on the lock, the switch
      //     commits, and the notice is stored in canonical storage.
      {
        const m = await w.moved("late-writer");
        const paused = gate();
        const release = gate();
        setBeforeOnlineMoveSwitchCommitForTest(async () => { paused.open(); await release.opened; });
        let switching: Promise<string> | undefined;
        let writing: Promise<{ id: string; channelId: string }> | undefined;
        try {
          switching = finishOnlineMoveSwitch(m.jobId);
          void switching.catch(() => {});
          await settleWithin(paused.opened, "the switch reaching its commit");
          // The writer's choice (the channel's local id) is made now, before the switch commits.
          const [before] = await getDb().select({ type: channels.type }).from(channels).where(eq(channels.id, m.channel.id));
          assert.equal(before!.type, "channel", "outside the switch the channel is still an ordinary one");
          writing = createMessage(m.channel.id, "user", "system", "a notice chosen before the switch", "system");
          void writing.catch(() => {});
          await untilWaiting(observer, "the late writer waiting on the switch");
        } finally {
          setBeforeOnlineMoveSwitchCommitForTest(null);
          release.open();
        }
        assert.equal(await settleWithin(switching!, "switch"), "switched");
        const written = await settleWithin(writing!, "late writer");
        assert.equal(written.channelId, m.canonicalId, "the late write went to canonical storage (retried onto the new route)");
        assert.deepEqual(await getDb().select({ id: messages.id }).from(messages).where(eq(messages.channelId, m.channel.id)), [], "nothing on the joint face");
        // A writer that resolved the route under the step-2 lock before the switch (canonical) and wrote after it: the same id.
        assert.equal(await getMessageStorageChannelIdWithExecutor(getDb(), m.channel.id), m.canonicalId);
      }

      // (b) A writer holding the conversion lock shared: the switch waits at
      //     most its lock wait and gives up; nothing changed. Then it switches.
      {
        const m = await w.moved("writer-holds");
        const holding = gate();
        const release = gate();
        const writer = withChannelWriterFence(m.channel.id, async () => { holding.open(); await release.opened; });
        void writer.catch(() => {});
        try {
          await settleWithin(holding.opened, "the writer holding the lock");
          const startedAt = performance.now();
          assert.equal(await settleWithin(finishOnlineMoveSwitch(m.jobId), "the switch behind a writer"), "busy");
          assert.ok(performance.now() - startedAt < 5_500, "within its budget");
          assert.equal((await getChannelConversionJob(m.jobId))!.phase, "online_moved", "nothing changed");
          const [source] = await getDb().select({ type: channels.type }).from(channels).where(eq(channels.id, m.channel.id));
          assert.equal(source!.type, "channel");
        } finally {
          release.open();
        }
        await settleWithin(writer, "writer");
        assert.equal(await finishOnlineMoveSwitch(m.jobId), "switched");
      }

      // (c1) A member's removal from the server first (its member row FOR
      //      UPDATE and the joint's J, prepareMemberRemoval): the switch waits
      //      on that member row and gives up; the removal finishes. The next
      //      switch leaves the removed person out of the joint.
      {
        const m = await w.moved("removal-first");
        const prepared = gate();
        const release = gate();
        const removal = getDb().transaction(async (tx) => {
          await lockJointUsersFirst(tx, { userIds: [w.reader.id, w.owner.id] });
          const plan = await prepareMemberRemoval(tx, w.server.id, w.reader.id, { reason: "removed", actorUserId: w.owner.id });
          prepared.open();
          await release.opened;
          return executeMemberRemoval(tx, plan!);
        });
        void removal.catch(() => {});
        try {
          await settleWithin(prepared.opened, "the removal holding its locks");
          assert.equal(await settleWithin(finishOnlineMoveSwitch(m.jobId), "the switch behind a removal"), "busy", "the switch gives up, not the removal");
        } finally {
          release.open();
        }
        await settleWithin(removal, "the removal");
        assert.equal(await finishOnlineMoveSwitch(m.jobId), "switched");
        assert.deepEqual(await jointMemberIds(m.jointId), [w.owner.id], "the removed member is not a joint member");
        await getDb().insert(serverMembers).values({ serverId: w.server.id, userId: w.reader.id, role: "member" });
      }

      // (c2) The switch first (paused before its commit, holding the member
      //      rows KEY SHARE): the removal waits; the switch commits; the
      //      removal ends the joint membership the switch just wrote.
      {
        const m = await w.moved("switch-first");
        const paused = gate();
        const release = gate();
        setBeforeOnlineMoveSwitchCommitForTest(async () => { paused.open(); await release.opened; });
        let switching: Promise<string> | undefined;
        let removal: Promise<unknown> | undefined;
        try {
          switching = finishOnlineMoveSwitch(m.jobId);
          void switching.catch(() => {});
          await settleWithin(paused.opened, "the switch reaching its commit");
          removal = removeMember(w.server.id, w.reader.id, { reason: "removed", actorUserId: w.owner.id });
          void removal.catch(() => {});
          await untilWaiting(observer, "the removal waiting on the switch");
        } finally {
          setBeforeOnlineMoveSwitchCommitForTest(null);
          release.open();
        }
        assert.equal(await settleWithin(switching!, "switch"), "switched");
        await settleWithin(removal!, "the removal after the switch");
        assert.deepEqual(await jointMemberIds(m.jointId), [w.owner.id], "the removal ended the joint membership the switch wrote");
        await getDb().insert(serverMembers).values({ serverId: w.server.id, userId: w.reader.id, role: "member" });
      }

      // (c3) The server's deletion first (servers FOR UPDATE): the switch waits
      //      on the server row and gives up. (The deletion itself then fails
      //      on the channel still moving: its retire mirror reaches the
      //      channel's projection, which is not joint yet, "Joint channel not
      //      found". Not the switch's: a server with a conversion under way,
      //      fenced or online, cannot be deleted today.)
      // (c4) The switch first: the deletion waits; both finish.
      {
        const second = await seedWorld(`switch-del-${randomUUID().slice(0, 8)}`);
        const m = await second.moved("delete-first");
        const locked = gate();
        const release = gate();
        const deletion = getDb().transaction(async (tx) => {
          await tx.execute(sql`SELECT id FROM servers WHERE id = ${second.server.id}::uuid FOR UPDATE`);
          locked.open();
          await release.opened;
          return softDeleteServerInTransaction(tx, second.server.id);
        });
        void deletion.catch(() => {});
        try {
          await settleWithin(locked.opened, "the deletion holding the server row");
          assert.equal(await settleWithin(finishOnlineMoveSwitch(m.jobId), "the switch behind a deletion"), "busy");
        } finally {
          release.open();
        }
        await assert.rejects(settleWithin(deletion, "the deletion"), /Joint channel not found/);
        const paused = gate();
        const resume = gate();
        setBeforeOnlineMoveSwitchCommitForTest(async () => { paused.open(); await resume.opened; });
        let switching: Promise<string> | undefined;
        let deleting: Promise<unknown> | undefined;
        try {
          switching = finishOnlineMoveSwitch(m.jobId);
          void switching.catch(() => {});
          await settleWithin(paused.opened, "the switch reaching its commit");
          deleting = getDb().transaction((tx) => softDeleteServerInTransaction(tx, second.server.id));
          void deleting.catch(() => {});
          await untilWaiting(observer, "the deletion waiting on the switch");
        } finally {
          setBeforeOnlineMoveSwitchCommitForTest(null);
          resume.open();
        }
        assert.equal(await settleWithin(switching!, "switch"), "switched");
        await settleWithin(deleting!, "the deletion after the switch");
      }

      // (d) Mark-read against switches, concurrently: the reader's thread reads
      //     (thread, then its parent channel) and whole-scope reads (roots,
      //     then threads) while switches run. No deadlock, no read fails; a
      //     switch that meets a reader gives up and is tried again.
      {
        const targets = await Promise.all([w.moved("read-1", 4), w.moved("read-2", 4), w.moved("read-3", 4)]);
        const reads = async () => {
          for (let round = 0; round < 15; round += 1) {
            const [latest] = await getDb().select({ seq: sql<string>`max(${messages.seq})::text` }).from(messages);
            for (const target of targets) {
              for (const threadId of target.threadIds.slice(0, 2)) {
                await executeCompatibilityReadMutation({ serverId: w.server.id, principalId: w.reader.id, mutation: { kind: "row_read", scopeId: threadId, throughSeq: Number(latest!.seq) } });
              }
              await executeCompatibilityReadMutation({ serverId: w.server.id, principalId: w.reader.id, mutation: { kind: "row_read", scopeId: target.channel.id, throughSeq: Number(latest!.seq) } });
            }
            await executeCompatibilityReadMutation({ serverId: w.server.id, principalId: w.reader.id, mutation: { kind: "global_read_all" } });
          }
        };
        const switching = (async () => {
          for (const target of targets) {
            let outcome = "busy";
            for (let attempt = 0; attempt < 20 && outcome !== "switched"; attempt += 1) outcome = await finishOnlineMoveSwitch(target.jobId);
            assert.equal(outcome, "switched");
          }
        })();
        await settleWithin(Promise.all([reads(), switching]), "switches and reads together", 90_000);
      }

      // (e) A thread created across the switch's commit is a joint thread: the
      //     creator either commits before the switch reads the threads or comes
      //     after it; either way its local face has a joint projection and
      //     replies are stored in the canonical thread.
      {
        const m = await w.moved("thread-across");
        const paused = gate();
        const release = gate();
        setBeforeOnlineMoveSwitchCommitForTest(async () => { paused.open(); await release.opened; });
        let switching: Promise<string> | undefined;
        let creating: Promise<{ id: string }> | undefined;
        try {
          switching = finishOnlineMoveSwitch(m.jobId);
          void switching.catch(() => {});
          await settleWithin(paused.opened, "the switch reaching its commit");
          // As the route opens a thread from the channel (POST /channels/:id/threads): through the source's id.
          creating = getOrCreateThreadForChannel(m.channel.id, m.spare.id, w.owner.id, "user");
          void creating.catch(() => {});
          await new Promise((resolve) => setTimeout(resolve, 300));
        } finally {
          setBeforeOnlineMoveSwitchCommitForTest(null);
          release.open();
        }
        assert.equal(await settleWithin(switching!, "switch"), "switched");
        const thread = await settleWithin(creating!, "thread creation across the switch");
        // Whichever shape it got (made under the move's route, or after the
        // switch: a canonical thread whose face is made on first open, as in
        // any joint channel), the channel's id opens it through the host's face.
        const projection = (await getDb().execute<{ local_id: string; canonical_id: string }>(sql`
          SELECT p.local_channel_id::text AS local_id, j.canonical_channel_id::text AS canonical_id
            FROM joint_channel_servers p JOIN joint_channels j ON j.id = p.joint_channel_id
           WHERE p.server_id = ${w.server.id}::uuid AND p.status = 'active'
             AND (p.local_channel_id = ${thread.id}::uuid OR j.canonical_channel_id = ${thread.id}::uuid)`)).rows;
        assert.equal(projection.length, 1, `the new thread is a joint thread with the host's local face: ${JSON.stringify(projection)}`);
        const face = projection[0]!.local_id;
        assert.equal(await getMessageStorageChannelIdWithExecutor(getDb(), face), projection[0]!.canonical_id, "its face stores in the canonical thread");
        const reply = await createMessage(face, "user", w.owner.id, "a reply after the switch");
        assert.equal(reply.channelId, projection[0]!.canonical_id, "a reply by the face's id is stored in the canonical thread");
        const facesHoldNothing = await getDb().select({ id: messages.id }).from(messages).where(inArray(messages.channelId, [m.channel.id, ...m.threadIds, face]));
        assert.deepEqual(facesHoldNothing, []);
        const humans = await getDb().select({ userId: channelHumans.userId }).from(channelHumans).where(eq(channelHumans.channelId, m.channel.id));
        assert.ok(humans.length > 0);
      }

      // (f1) A writer of the reservation's invite row first (FOR UPDATE, as
      //      revokeExternalInvite, settleConnecting and lapseInvite take it):
      //      the switch's last step waits at most its lock wait and gives up,
      //      and the whole switch rolls back with it.
      {
        const m = await w.moved("handoff-invite-held");
        const inviteId = await reserveOnMovedJob(w, m);
        const holding = gate();
        const release = gate();
        const writer = getDb().transaction(async (tx) => {
          await tx.select({ id: channelExternalInvites.id }).from(channelExternalInvites).where(eq(channelExternalInvites.id, inviteId)).for("update");
          holding.open();
          await release.opened;
        });
        void writer.catch(() => {});
        try {
          await settleWithin(holding.opened, "the writer holding the invite row");
          const startedAt = performance.now();
          assert.equal(await settleWithin(finishOnlineMoveSwitch(m.jobId), "the switch behind the invite's writer"), "busy");
          assert.ok(performance.now() - startedAt < 5_500, "within its budget");
          assert.equal((await getChannelConversionJob(m.jobId))!.phase, "online_moved", "the job is back with the mover");
          const [source] = await getDb().select({ type: channels.type }).from(channels).where(eq(channels.id, m.channel.id));
          assert.equal(source!.type, "channel", "the channel is not joint");
          assert.deepEqual(await jointMemberIds(m.jointId), [], "no joint member committed");
          assert.deepEqual(await inviteState(inviteId), { status: "connecting", connectPhase: "conversion", sourceState: "awaiting_joint_creation" });
        } finally {
          release.open();
        }
        await settleWithin(writer, "the invite's writer");
        assert.equal(await finishOnlineMoveSwitch(m.jobId), "switched");
        assert.deepEqual(await inviteState(inviteId), { status: "connecting", connectPhase: "connection", sourceState: "member_at_start" });
      }

      // (f2) The switch first (paused before its commit, holding the invite
      //      row): a revoke by the host's owner waits on the row; the switch
      //      commits; the revoke reads the invite in its connection step
      //      (revocable now) and revokes it.
      {
        const m = await w.moved("handoff-switch-first");
        const inviteId = await reserveOnMovedJob(w, m);
        const paused = gate();
        const release = gate();
        setBeforeOnlineMoveSwitchCommitForTest(async () => { paused.open(); await release.opened; });
        let switching: Promise<string> | undefined;
        let revoking: Promise<void> | undefined;
        try {
          switching = finishOnlineMoveSwitch(m.jobId);
          void switching.catch(() => {});
          await settleWithin(paused.opened, "the switch reaching its commit");
          revoking = revokeExternalInvite(m.channel.id, inviteId, w.owner.id);
          void revoking.catch(() => {});
          await untilWaiting(observer, "the revoke waiting on the switch");
        } finally {
          setBeforeOnlineMoveSwitchCommitForTest(null);
          release.open();
        }
        assert.equal(await settleWithin(switching!, "switch"), "switched");
        await settleWithin(revoking!, "the revoke after the switch");
        assert.equal((await inviteState(inviteId)).status, "revoked");
      }

      assert.equal(await deadlocks(observer), deadlocksBefore, "no deadlock anywhere above");
    } finally {
      setBeforeOnlineMoveSwitchCommitForTest(null);
      if (app) await app.close();
      if (observer) await observer.end();
      await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`).catch(() => undefined);
      await admin.end();
    }
  },
  300_000,
);

/** Sets (or clears) the gated switch's writer gate on a moved job, as finishOnlineMoveSwitch's gate commit writes it. */
async function setDrainGate(jobId: string, held: boolean) {
  const [job] = await getDb().select().from(channelConversionJobs).where(eq(channelConversionJobs.id, jobId));
  const { onlineDrainGate: _gate, ...progress } = job!.progress as Record<string, unknown> & { onlineMover?: { finishedAt?: string } };
  const next = held
    ? { ...progress, onlineDrainGate: { epoch: randomUUID(), setAt: new Date().toISOString(), moverFinishedAt: progress.onlineMover?.finishedAt ?? null, lateRows: 0, verifyTransactions: 0 } }
    : progress;
  const [updated] = await getDb().update(channelConversionJobs).set({ progress: next }).where(eq(channelConversionJobs.id, jobId)).returning();
  assert.equal(onlineDrainGateHolds(updated!), held, `the gate ${held ? "holds" : "is clear"}`);
}

/** A writer that owns its transaction (an attachment projection, a transfer intent, a workflow task...): the in-transaction guard, then a statement. */
async function guardedWriter(channelId: string, before?: (tx: Parameters<typeof assertChannelWritableInTransaction>[0]) => Promise<void>) {
  const startedAt = performance.now();
  try {
    await getDb().transaction(async (tx) => {
      if (before) await before(tx);
      await assertChannelWritableInTransaction(tx, channelId);
      await tx.execute(sql`SELECT 1`);
    });
    return { ok: true as const, ms: performance.now() - startedAt };
  } catch (error) {
    return { ok: false as const, error, ms: performance.now() - startedAt };
  }
}

// The writer gate against writers that own their transaction
// (assertChannelWritableInTransaction), as withChannelWriterFence's writers:
//  (h1) arriving while the gate holds, the writer waits (polls) and goes
//       through once the gate clears within CHANNEL_WRITER_GATE_RETRY_MS;
//  (h2) a gate that stays: the 409 channel_conversion_in_progress after it;
//  (h3) while it polls it holds no lock: an exclusive try-lock on the
//       conversion lock succeeds;
//  (h4) a transaction already holding the shared lock is never made to wait
//       (the 409 at once, as before).
test.skipIf(!REAL_PG_URL && !REAL_PG_REQUIRED)(
  "real PostgreSQL: a writer guarding its own transaction waits out the gated switch's writer gate without holding the conversion lock",
  async () => {
    assert.ok(REAL_PG_URL, `${REAL_PG_URL_ENV} is required`);
    const databaseName = `slock_gate_wait_${process.pid}_${randomBytes(4).toString("hex")}`;
    const admin = new pg.Client({ connectionString: REAL_PG_URL });
    let app: Awaited<ReturnType<typeof startTestApp>> | undefined;
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      const testUrl = databaseUrlFor(REAL_PG_URL, databaseName);
      const setupPool = new pg.Pool({ connectionString: testUrl, max: 2 });
      await migrate(drizzle(setupPool, { schema }), { migrationsFolder: MIGRATIONS_FOLDER });
      await setupPool.end();
      app = await startTestApp(testUrl, 0, { humanActivityMuteFlagDefaultEnabled: true });
      const w = await seedWorld(`gate-wait-${randomUUID().slice(0, 8)}`);
      const m = await w.moved("gate-wait", 1);

      // (h1) + (h3): the gate clears after ~400 ms; meanwhile an exclusive try-lock gets the lock.
      {
        await setDrainGate(m.jobId, true);
        const events: string[] = [];
        let exclusiveWhilePolling: boolean | undefined;
        setDrainGateWaitObserverForTest(async (event) => {
          events.push(event);
          if (event !== "waiting") return;
          setTimeout(() => {
            void (async () => {
              exclusiveWhilePolling = (await withChannelConversionResourceTryLock(w.server.id, m.channel.id, async () => true)).acquired;
              await new Promise((resolve) => setTimeout(resolve, 200));
              await setDrainGate(m.jobId, false);
            })();
          }, 200);
        });
        try {
          const wrote = await settleWithin(guardedWriter(m.channel.id), "the writer waiting out the gate");
          assert.equal(wrote.ok, true, `the writer went through once the gate cleared: ${!wrote.ok && String(wrote.error)}`);
          assert.ok(wrote.ms >= 300 && wrote.ms < CHANNEL_WRITER_GATE_RETRY_MS, `it waited for the gate (${Math.round(wrote.ms)}ms)`);
          assert.deepEqual(events, ["waiting", "cleared"]);
          assert.equal(exclusiveWhilePolling, true, "no lock held while it polls: the exclusive try-lock got the conversion lock");
        } finally {
          setDrainGateWaitObserverForTest(null);
        }
      }

      // (h2) A gate that stays: the 409 after the bound.
      {
        await setDrainGate(m.jobId, true);
        const events: string[] = [];
        setDrainGateWaitObserverForTest((event) => { events.push(event); });
        try {
          const refused = await settleWithin(guardedWriter(m.channel.id), "the writer giving up");
          assert.equal(refused.ok, false);
          assert.ok(!refused.ok && refused.error instanceof ChannelConversionDrainGateError, `${!refused.ok && String(refused.error)}`);
          assert.equal(!refused.ok && (refused.error as ChannelConversionDrainGateError).status, 409);
          assert.equal(!refused.ok && (refused.error as ChannelConversionDrainGateError).refusal.code, "channel_conversion_in_progress");
          assert.ok(refused.ms >= CHANNEL_WRITER_GATE_RETRY_MS - 200 && refused.ms < CHANNEL_WRITER_GATE_RETRY_MS + 1_000, `gave up after the bound (${Math.round(refused.ms)}ms)`);
          assert.deepEqual(events, ["waiting", "gave_up"]);
        } finally {
          setDrainGateWaitObserverForTest(null);
        }
      }

      // (h4) Holding the shared lock already: never waits, the 409 at once.
      {
        const events: string[] = [];
        setDrainGateWaitObserverForTest((event) => { events.push(event); });
        try {
          const refused = await settleWithin(guardedWriter(m.channel.id, (tx) => lockChannelConversionResourceSharedInTransaction(tx, w.server.id, m.channel.id)), "the writer holding the lock");
          assert.equal(refused.ok, false);
          assert.ok(!refused.ok && refused.error instanceof ChannelConversionDrainGateError);
          assert.ok(refused.ms < 1_000, `refused at once (${Math.round(refused.ms)}ms)`);
          assert.deepEqual(events, ["not_waited"]);
        } finally {
          setDrainGateWaitObserverForTest(null);
        }
      }
      await setDrainGate(m.jobId, false);
    } finally {
      setDrainGateWaitObserverForTest(null);
      if (app) await app.close();
      await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`).catch(() => undefined);
      await admin.end();
    }
  },
  120_000,
);
