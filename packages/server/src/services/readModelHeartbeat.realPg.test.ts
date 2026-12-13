import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { migrateRealPgTestDatabase } from "../test/integration/realPgMigrate";
import pg from "pg";

import { closeDatabase, getDb, initDatabase } from "../db/index";
import { users } from "../db/schema";
import { CREATE_INSERT_XID_INDEX_SQL } from "../../scripts/messages-insert-xid-index";
import { addHuman, createChannel } from "./channelService";
import { syncMessagesWithHorizon } from "./messageService";
import { heartbeatCovers, heartbeatCursor, parseXidSnapshot, readLatestPostgresHeartbeat, visibleInSnapshot, writeReadModelHeartbeat, type ReadModelHeartbeat } from "./readModelHeartbeat";
import { createServer } from "./serverService";
import { parseSyncChangesCursor, readSyncChanges } from "./syncChanges";
import { __setSyncInboxHoldMsForTests, withSyncInboxRows } from "./syncInboxRows";
import { asServerId, type SyncChange } from "@botiverse/raft-shared";

// The read-model heartbeat's horizon (#raft-architecture:#70; Ray's check,
// #70 msg 7411d4d7): a seq taken before the heartbeat by a transaction that
// commits after it is NOT covered by the heartbeat's cursor, and the sync
// late-row paths deliver it from that cursor. Two real connections (PGlite
// runs one transaction at a time). The horizon is the cluster-wide snapshot
// xmin: run this alone on its PostgreSQL, as syncHorizon.realPg.test.ts.
//
// Coverage is visibility in the heartbeat's snapshot, not xid < horizon
// (Tenny, #70 msg 68af37cf): a transaction held open across the heartbeat
// delays only its own rows; a change committed while it is open is covered.

const REAL_PG_URL_ENV = "READ_MODEL_HEARTBEAT_REAL_PG_URL";
const DATABASE_URL = process.env[REAL_PG_URL_ENV];
const REQUIRED = process.env.READ_MODEL_HEARTBEAT_REAL_PG_REQUIRED === "1";
const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

function databaseUrlFor(adminUrl: string, databaseName: string): string {
  const parsed = new URL(adminUrl);
  assert.match(parsed.protocol, /^postgres(?:ql)?:$/, `${REAL_PG_URL_ENV} must be a PostgreSQL URL`);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

function quoteIdentifier(identifier: string): string {
  assert.match(identifier, /^[a-z0-9_]+$/);
  return `"${identifier}"`;
}

type Fixture = {
  testUrl: string;
  server: { id: string };
  channel: { id: string };
  owner: { id: string };
  viewer: { userId: string; serverId: ReturnType<typeof asServerId>; isGuest: boolean };
  connect(name: string): Promise<pg.Client>;
  /** A server-scope change_log row (an agent upsert the viewer's pull reads) in `client`'s transaction. */
  logRow(client: pg.Client): Promise<{ entityId: string; seq: bigint; xid: bigint }>;
  messageRow(client: pg.Client, content: string): Promise<{ id: string; seq: bigint; xid: bigint }>;
};

/** A fresh migrated database with a server, a channel and its owner; extra connections closed after `run`. */
async function withRealPgFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  assert.ok(DATABASE_URL, `${REAL_PG_URL_ENV} is required`);
  const databaseName = `slock_rm_heartbeat_${process.pid}_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: DATABASE_URL, application_name: "read-model-heartbeat-real-pg-admin" });
  const clients: pg.Client[] = [];
  let databaseOpen = false;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${quoteIdentifier(databaseName)}`);
    const testUrl = databaseUrlFor(DATABASE_URL, databaseName);
    const setupPool = new pg.Pool({ connectionString: testUrl, application_name: "read-model-heartbeat-real-pg-setup", max: 1 });
    try {
      await migrateRealPgTestDatabase(setupPool, MIGRATIONS_FOLDER);
      await setupPool.query(CREATE_INSERT_XID_INDEX_SQL);
    } finally {
      await setupPool.end();
    }
    await initDatabase(testUrl);
    databaseOpen = true;
    const db = getDb();
    const suffix = randomUUID().slice(0, 8);
    const [owner] = await db.insert(users).values({
      email: `rm-heartbeat-${suffix}@slock.test`,
      name: `rm-heartbeat-${suffix}`,
      displayName: "Heartbeat Owner",
      passwordHash: "x",
      emailVerified: true,
      profileSetupCompletedAt: new Date(),
    }).returning();
    const server = await createServer("Heartbeat", `rm-heartbeat-${suffix}`, owner!.id);
    const channel = await createChannel(server.id, `rm-heartbeat-${suffix}`);
    await addHuman(channel.id, owner!.id);
    const viewer = { userId: owner!.id, serverId: asServerId(server.id), isGuest: false };
    await run({
      testUrl,
      server,
      channel,
      owner: owner!,
      viewer,
      async connect(name) {
        const client = new pg.Client({ connectionString: testUrl, application_name: `read-model-heartbeat-real-pg-${name}` });
        await client.connect();
        clients.push(client);
        return client;
      },
      async logRow(client) {
        const entityId = randomUUID();
        const row = (await client.query<{ seq: string; xid: string }>(
          `INSERT INTO change_log (server_id, scope_kind, scope_id, entity, entity_id, op)
           VALUES ($1, 'server', $1, 'agent', $2, 'upsert') RETURNING seq::text AS seq, xid::text AS xid`,
          [server.id, entityId],
        )).rows[0]!;
        return { entityId, seq: BigInt(row.seq), xid: BigInt(row.xid) };
      },
      async messageRow(client, content) {
        const row = (await client.query<{ id: string; seq: string; insert_xid: string }>(
          `INSERT INTO messages (id, channel_id, sender_type, sender_id, content) VALUES ($1, $2, 'user', $3, $4)
           RETURNING id, seq::text AS seq, insert_xid::text AS insert_xid`,
          [randomUUID(), channel.id, owner!.id, content],
        )).rows[0]!;
        return { id: row.id, seq: BigInt(row.seq), xid: BigInt(row.insert_xid) };
      },
    });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
    if (databaseOpen) await closeDatabase();
    await admin.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(databaseName)} WITH (FORCE)`).catch(() => {});
    await admin.end();
  }
}

/** The newest heartbeat row's snapshot as Postgres wrote it. */
async function latestSnapshotText(client: pg.Client): Promise<string> {
  return (await client.query<{ snapshot: string }>("SELECT snapshot FROM read_model_heartbeats ORDER BY id DESC LIMIT 1")).rows[0]!.snapshot;
}

test(
  "real PG: a seq taken before the heartbeat and committed after it is not covered, a change committed while it was open is; the late-row paths deliver it from the heartbeat's cursor",
  { skip: !(DATABASE_URL || REQUIRED), timeout: 180_000 },
  () => withRealPgFixture(async ({ server, channel, owner, viewer, connect, logRow, messageRow }) => {
    const txA = await connect("writer-a");
    const txB = await connect("writer-b");

    // Committed before the heartbeat: covered.
    await txB.query("BEGIN");
    const before = await logRow(txB);
    await txB.query("COMMIT");
    // A takes its seqs and stays open across the heartbeat.
    await txA.query("BEGIN");
    const late = await logRow(txA);
    const lateMessage = await messageRow(txA, "taken before the heartbeat, committed after");
    // B takes a later seq and commits while A is open (so the newest finished
    // transaction is past A's: only the snapshot xmin, not xmax, stays at or below A).
    await txB.query("BEGIN");
    const after = await logRow(txB);
    await txB.query("COMMIT");
    assert.ok(after.seq > late.seq && after.xid > late.xid);

    assert.equal(await writeReadModelHeartbeat({ minGapMs: 0 }), true);
    const heartbeat = await readLatestPostgresHeartbeat();
    assert.ok(heartbeat?.snapshot);
    assert.ok(heartbeat.logSeq >= late.seq, "the heartbeat's log seq includes the in-flight seq");
    assert.ok(heartbeat.messageSeq >= lateMessage.seq, "and its message seq the in-flight message's");
    assert.ok(BigInt(heartbeat.horizon) <= late.xid, "the in-flight transaction is not below the horizon");
    assert.equal(heartbeat.snapshot.xmin, BigInt(heartbeat.horizon), "the horizon is the snapshot's own xmin (one pg_current_snapshot())");
    assert.ok(after.xid >= BigInt(heartbeat.horizon), "control: B's row is not below the horizon A pins");
    assert.equal(heartbeatCovers(heartbeat, before), true, "a row committed before the heartbeat is covered");
    assert.equal(heartbeatCovers(heartbeat, after), true, "B's later row committed before the heartbeat, while A was open: visible in its snapshot, covered");
    assert.equal(heartbeatCovers(heartbeat, late), false, "the in-flight one is not, though its seq is below the heartbeat's");
    assert.ok(lateMessage.xid >= BigInt(heartbeat.horizon), "nor is its message below the message cursor's horizon (its late path delivers it below)");

    // The app's visibility rule is Postgres's own (pg_visible_in_snapshot), at every edge.
    const snapshotText = await latestSnapshotText(txB);
    assert.deepEqual(parseXidSnapshot(snapshotText), heartbeat.snapshot);
    const { xmin, xmax } = heartbeat.snapshot;
    for (const xid of new Set([1n, before.xid, xmin - 1n, xmin, late.xid, after.xid, xmax - 1n, xmax, xmax + 1n, xmax + 1000n])) {
      const pgVisible = (await txB.query<{ visible: boolean }>("SELECT pg_visible_in_snapshot($1::text::xid8, $2::pg_snapshot) AS visible", [xid.toString(), snapshotText])).rows[0]!.visible;
      assert.equal(visibleInSnapshot(heartbeat.snapshot, xid), pgVisible, `xid ${xid} in ${snapshotText}`);
    }

    // A heartbeat while A is still open still does not cover A's row.
    assert.equal(await writeReadModelHeartbeat({ minGapMs: 0 }), true);
    assert.equal(heartbeatCovers((await readLatestPostgresHeartbeat())!, late), false, "A's own row stays uncovered while A is open");

    await txA.query("COMMIT");

    // Once A has committed, the next heartbeat covers its row.
    assert.equal(await writeReadModelHeartbeat({ minGapMs: 0 }), true);
    assert.equal(heartbeatCovers((await readLatestPostgresHeartbeat())!, late), true, "covered by the first heartbeat after A's commit");

    // From the first heartbeat's cursor, both late-row paths deliver A's rows.
    const cursor = parseSyncChangesCursor(heartbeatCursor(heartbeat))!;
    const pull = await readSyncChanges({ viewer, since: cursor, limit: 100 });
    assert.equal(pull.reset, null);
    assert.ok(pull.changes.some((change) => change.entity === "agent" && change.id === late.entityId), `the late change_log row comes: ${JSON.stringify(pull.changes)}`);
    assert.ok(pull.stats.lateRows >= 1);
    const messages = await syncMessagesWithHorizon(
      Number(heartbeat.messageSeq), channel.id, 200, server.id, undefined, owner.id, server.id, { sinceHorizon: heartbeat.horizon },
    );
    assert.deepEqual(messages.messages.map((m) => m.id), [lateMessage.id], "the late message comes");
    assert.equal(messages.lateCount, 1);

    // Writers deduplicate: a second write within the gap adds nothing.
    assert.equal(await writeReadModelHeartbeat(), false);
  }),
);

test(
  "real PG: a transaction held open past the hold does not gate, nor reset, a v2 pull of changes committed while it was open (Tenny #70 msg 68af37cf)",
  { skip: !(DATABASE_URL || REQUIRED), timeout: 180_000 },
  () => withRealPgFixture(async ({ channel, viewer, connect, logRow }) => {
    const long = await connect("long");
    const writer = await connect("writer");

    // The client's position: a heartbeat's cursor (as a first window gives it).
    assert.equal(await writeReadModelHeartbeat({ minGapMs: 0 }), true);
    const since = parseSyncChangesCursor(heartbeatCursor((await readLatestPostgresHeartbeat())!))!;

    // A long transaction (a backfill elsewhere) holds an xid; it writes nothing this viewer reads.
    await long.query("BEGIN");
    const longXid = BigInt((await long.query<{ xid: string }>("SELECT pg_current_xact_id()::text AS xid")).rows[0]!.xid);
    // A change the viewer reads commits while it is open.
    await writer.query("BEGIN");
    const change = await logRow(writer);
    await writer.query("COMMIT");
    assert.ok(change.xid > longXid);

    // While it is open, the log itself waits (its own horizon is pinned too): nothing to gate.
    const pinned = await readSyncChanges({ viewer, since, limit: 100, inboxRows: true, subConversations: true });
    assert.ok(!pinned.changes.some((row) => row.entity === "agent" && row.id === change.entityId), "the log holds the change while the long transaction is open");

    // The read model's latest heartbeat is from while it was open: its horizon is pinned below the change.
    assert.equal(await writeReadModelHeartbeat({ minGapMs: 0 }), true);
    const heartbeat = (await readLatestPostgresHeartbeat())!;
    assert.ok(BigInt(heartbeat.horizon) <= longXid && change.xid >= BigInt(heartbeat.horizon), "control: an xmin-only test would leave the change uncovered");
    assert.equal(heartbeatCovers(heartbeat, change), true);

    // The long transaction ends; the pull comes before any newer heartbeat reached the read model.
    await long.query("COMMIT");
    const read = await readSyncChanges({ viewer, since, limit: 100, inboxRows: true, subConversations: true });
    const position = read.rowPositions.find((row) => row.seq === change.seq);
    assert.ok(position && position.xid === change.xid, `the change is delivered now: ${JSON.stringify(read.rowPositions, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    // The change triggers a re-read of the channel's row (as a channel change does).
    const changes = [{ seq: Number(change.seq), entity: "channel", id: channel.id, op: "upsert", row: {} } as unknown as SyncChange];
    const asked: Array<ReadModelHeartbeat | undefined> = [];
    __setSyncInboxHoldMsForTests(0);
    try {
      const result = await withSyncInboxRows({
        viewer,
        since,
        read,
        changes,
        // RisingWave's answer: the read model's heartbeat is the one taken while the long transaction was open.
        readRows: async (_ids, options) => {
          asked.push(options?.readModelHeartbeat ? heartbeat : undefined);
          return { backend: "risingwave", items: [], ...(options?.readModelHeartbeat ? { readModelHeartbeat: heartbeat } : {}) };
        },
        version: 2,
        historyCutoff: null,
        // Every row is past the (zero) hold: any uncovered row would reset held_too_long.
        now: new Date(Date.now() + 2_000),
      });
      assert.ok(asked.includes(heartbeat), "control: the log arm read the heartbeat with its rows");
      assert.equal(result.inboxReset, null, "no held_too_long: the change is covered");
      assert.equal(result.stats.gated, 0);
      assert.equal(result.retryAfterMs, null);
      assert.equal(parseSyncChangesCursor(result.cursor)!.seq >= change.seq, true, "the log moves past the change");
    } finally {
      __setSyncInboxHoldMsForTests(null);
    }
  }),
);
