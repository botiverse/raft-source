import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import pg from "pg";
import { afterEach, test } from "vitest";
import { BasicTracer, MemoryTraceSink, noopTracer } from "@botiverse/raft-shared";
import type { Request } from "express";
import { dbPoolCheckoutQueuedTotal, dbPoolCheckoutWait } from "../metrics";
import { requestPoolHolderLabel } from "../middleware/requestObservability";
import { machineWsPoolHolder } from "../routes/daemon";
import { trackActiveSpans } from "../tracing/eventLoopStall";
import { runWithTraceSpan } from "../tracing/semanticTrace";
import { createPool, instrumentPool, setDbTracer, withDbTraceAttributes } from "./index";
import {
  DEFAULT_PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS,
  fixedPoolHolder,
  POOL_QUEUE_SNAPSHOT_PREFIX,
  resolvePoolQueueSnapshotIntervalMs,
  runWithPoolHolder,
  summarizePoolHolders,
  type PoolQueueSnapshot,
} from "./poolQueueSnapshot";

const realDateNow = Date.now;
let now = 1_000_000;
const pools: pg.Pool[] = [];

afterEach(async () => {
  Date.now = realDateNow;
  await Promise.all(pools.splice(0).map((pool) => pool.end().catch(() => {})));
});

// A pg Client that "connects" on the next tick and answers every query with no
// rows, so a real pg-pool (and its real queueing) runs without a database.
class FakePgClient extends EventEmitter {
  private connected = false;
  readonly queries: unknown[][] = [];

  connect(callback: (err?: Error) => void) {
    this.connected = true;
    setImmediate(() => callback());
  }

  isConnected() {
    return this.connected;
  }

  query(...args: unknown[]) {
    this.queries.push(args);
    const callback = args[args.length - 1];
    const result = { rows: [], rowCount: 0, command: "SELECT", fields: [] };
    if (typeof callback === "function") {
      setImmediate(() => callback(undefined, result));
      return undefined;
    }
    return Promise.resolve(result);
  }

  end(callback?: () => void) {
    this.connected = false;
    this.emit("end");
    callback?.();
    return Promise.resolve();
  }
}

function fakePool(label: string, max: number, intervalMs: number): { pool: pg.Pool; lines: string[] } {
  const pool = new pg.Pool({ max, Client: FakePgClient as unknown as typeof pg.Client, connectionTimeoutMillis: 5_000 });
  pools.push(pool);
  const lines: string[] = [];
  instrumentPool(label, pool, { queueSnapshotIntervalMs: intervalMs, logQueueSnapshot: (line) => lines.push(line) });
  return { pool, lines };
}

function parseSnapshot(line: string): PoolQueueSnapshot {
  assert.ok(line.startsWith(`${POOL_QUEUE_SNAPSHOT_PREFIX} `), line);
  return JSON.parse(line.slice(POOL_QUEUE_SNAPSHOT_PREFIX.length + 1)) as PoolQueueSnapshot;
}

async function queuedCount(pool: string): Promise<number> {
  const metric = await dbPoolCheckoutQueuedTotal.get();
  return metric.values.find((value) => value.labels.pool === pool)?.value ?? 0;
}

function holdUnder(holder: string, pool: pg.Pool): Promise<pg.PoolClient> {
  return runWithPoolHolder(fixedPoolHolder(holder), () => pool.connect());
}

test("a queued checkout writes one snapshot naming each holder and how long it has held its connection", async () => {
  Date.now = () => now;
  const { pool, lines } = fakePool("snap-contention", 3, 10_000);

  now = 1_000_000;
  const a = await holdUnder("GET /api/messages/sync", pool);
  now = 1_000_200;
  const b = await holdUnder("GET /api/messages/sync", pool);
  now = 1_000_500;
  const c = await holdUnder("server.agent_push.sweep", pool);
  assert.equal(lines.length, 0, "no line while a checkout does not have to wait");

  now = 1_001_000;
  const waiter = holdUnder("GET /api/sync/changes", pool);
  assert.equal(lines.length, 1);
  const snapshot = parseSnapshot(lines[0]!);
  assert.equal(snapshot.pool, "snap-contention");
  assert.equal(snapshot.total, 3);
  assert.equal(snapshot.idle, 0);
  assert.equal(snapshot.waiting, 1);
  assert.equal(snapshot.max, 3);
  assert.equal(snapshot.checked_out, 3);
  assert.equal(snapshot.connecting, 0);
  assert.equal(snapshot.oldest_held_ms, 1_000);
  assert.equal(snapshot.queued_since_last, 0);
  assert.equal(snapshot.holders, 2);
  assert.deepEqual(snapshot.top_by_count, [
    { holder: "GET /api/messages/sync", n: 2, held_ms: 1_800, max_ms: 1_000 },
    { holder: "server.agent_push.sweep", n: 1, held_ms: 500, max_ms: 500 },
  ]);
  assert.deepEqual(snapshot.top_by_held_ms.map((h) => h.holder), ["GET /api/messages/sync", "server.agent_push.sweep"]);

  a.release();
  (await waiter).release();
  b.release();
  c.release();
});

test("the snapshot is rate-limited per pool and counts the queued checkouts it skipped", async () => {
  Date.now = () => now;
  const { pool, lines } = fakePool("snap-rate", 1, 10_000);
  const before = await queuedCount("snap-rate");

  now = 2_000_000;
  const held = await pool.connect();
  const waiters = [pool.connect(), pool.connect()];
  now = 2_009_999;
  waiters.push(pool.connect());
  assert.equal(lines.length, 1, "one line per interval, however many checkouts queue");

  now = 2_010_000;
  waiters.push(pool.connect());
  assert.equal(lines.length, 2);
  assert.equal(parseSnapshot(lines[1]!).queued_since_last, 2);
  assert.equal(parseSnapshot(lines[1]!).waiting, 4);
  assert.equal(await queuedCount("snap-rate") - before, 4, "the counter moves on every queued checkout");

  held.release();
  for (const waiter of waiters) (await waiter).release();
});

test("a checkout an idle client is about to serve is not counted as queued", async () => {
  Date.now = () => now;
  const { pool, lines } = fakePool("snap-idle", 2, 10_000);
  const before = await queuedCount("snap-idle");

  const first = await pool.connect();
  const second = await pool.connect();
  first.release();
  // Full pool with one idle client: pg-pool still puts this checkout on its
  // pending queue for a tick, but it does not wait for a connection.
  const third = await pool.connect();
  assert.equal(lines.length, 0);
  assert.equal(await queuedCount("snap-idle") - before, 0);
  second.release();
  third.release();
});

test("the snapshot carries no SQL text, parameters or ids", async () => {
  Date.now = () => now;
  const { pool, lines } = fakePool("snap-private", 1, 10_000);

  const held = await holdUnder("POST /api/channels/:id/messages", pool);
  await held.query("SELECT secret_column FROM users WHERE email = $1 AND id = $2", ["alice@example.com", "user-7f3a"]);
  const waiter = pool.query("UPDATE messages SET body = $1 WHERE id = $2", ["hello private", "msg-91c2"]);
  assert.equal(lines.length, 1);
  for (const forbidden of ["SELECT", "UPDATE", "secret_column", "users", "alice@example.com", "user-7f3a", "hello private", "msg-91c2", "$1"]) {
    assert.ok(!lines[0]!.includes(forbidden), `snapshot leaked ${forbidden}: ${lines[0]}`);
  }
  held.release();
  await waiter;
});

test("holder labels come from the request route, the machine WS message type, and the background span", async () => {
  Date.now = () => now;
  const { pool, lines } = fakePool("snap-labels", 4, 10_000);

  const req = {
    method: "GET",
    baseUrl: "/api/servers",
    route: { path: "/:serverId/machines" },
    originalUrl: "/api/servers/3f1c2a9e-1b2c-4d5e-8f90-123456789abc/machines?cursor=abc",
    url: "/:serverId/machines",
  } as unknown as Request;
  const preRoute = { method: "POST", originalUrl: "/api/agents/3f1c2a9e/wake?x=1", url: "/api/agents/3f1c2a9e/wake" } as unknown as Request;

  const fromRequest = await runWithPoolHolder({ describe: () => requestPoolHolderLabel(req) }, () => pool.connect());
  const beforeRoute = await runWithPoolHolder({ describe: () => requestPoolHolderLabel(preRoute) }, () => pool.connect());
  const fromMachineWs = await runWithPoolHolder(machineWsPoolHolder({ type: "agent:status" }), () => pool.connect());
  const tracer = trackActiveSpans(new BasicTracer({ sink: new MemoryTraceSink() }));
  const span = tracer.startSpan("server.notification.outbox.drain", { surface: "server" });
  const fromJob = await runWithTraceSpan(span, () => pool.connect(), tracer);
  span.end("ok");

  const waiter = pool.connect();
  const holders = parseSnapshot(lines[0]!).top_by_count.map((h) => h.holder).sort();
  assert.deepEqual(holders, [
    "GET /api/servers/:serverId/machines",
    "POST pre-route /api/agents/*",
    "machine_ws:agent:status",
    "server.notification.outbox.drain",
  ]);

  for (const client of [fromRequest, beforeRoute, fromMachineWs, fromJob]) client.release();
  (await waiter).release();
});

test("a checkout with no holder and no span is unattributed; odd machine WS types collapse to other", async () => {
  Date.now = () => now;
  const { pool, lines } = fakePool("snap-unattributed", 1, 10_000);
  assert.equal(machineWsPoolHolder({ type: "x".repeat(80) }).describe(), "machine_ws:other");
  assert.equal(machineWsPoolHolder({ type: "a b" }).describe(), "machine_ws:other");
  assert.equal(machineWsPoolHolder(null).describe(), "machine_ws:other");

  const held = await pool.connect();
  const waiter = pool.connect();
  assert.deepEqual(parseSnapshot(lines[0]!).top_by_count.map((h) => h.holder), ["unattributed"]);
  held.release();
  (await waiter).release();
});

test("an unattributed checkout is labelled by its db_callsite, else by its statement hash", async () => {
  Date.now = () => now;
  const { pool, lines } = fakePool("snap-unattributed-hint", 4, 10_000);
  const bySql = await pool.connect();
  await bySql.query("SELECT id FROM agents WHERE id = $1", ["a"]);
  const bySet = await pool.connect();
  await bySet.query("BEGIN");
  await bySet.query("SET LOCAL lock_timeout = '200ms'");
  const beginOnly = await pool.connect();
  await beginOnly.query("BEGIN");
  const byCallsite = await withDbTraceAttributes({ db_callsite: "agent_service.get_agent" }, () => pool.connect());
  const waiter = pool.connect();
  const holders = parseSnapshot(lines[0]!).top_by_count.map((h) => h.holder).sort();
  assert.equal(holders.length, 4);
  assert.equal(holders[0], "unattributed:begin");
  assert.equal(holders[1], "unattributed:callsite=agent_service.get_agent");
  assert.match(holders[2]!, /^unattributed:sql=[0-9a-f]{16}$/);
  assert.match(holders[3]!, /^unattributed:sql=[0-9a-f]{16}$/);
  assert.notEqual(holders[2], holders[3]);
  for (const client of [bySql, bySet, beginOnly, byCallsite]) client.release();
  (await waiter).release();
});

test("an unattributed label uses the full-statement hash and names the transaction's first statement", async () => {
  Date.now = () => now;
  const { pool, lines } = fakePool("snap-unattributed-exact", 3, 10_000);
  // Two wide selects that differ only after the first 240 characters of their shape.
  const columns = Array.from({ length: 40 }, (_, i) => `"column_number_${i}"`).join(", ");
  const tx = await pool.connect();
  await tx.query("BEGIN");
  await tx.query("SET LOCAL lock_timeout = '200ms'");
  await tx.query(`SELECT ${columns} FROM "channels" WHERE "id" = $1`, ["a"]);
  await tx.query(`SELECT ${columns} FROM "channels" WHERE "server_id" = $1`, ["s"]);
  const other = await pool.connect();
  await other.query(`SELECT ${columns} FROM "channels" WHERE "server_id" = $1`, ["s"]);
  const byId = await pool.connect();
  await byId.query(`SELECT ${columns} FROM "channels" WHERE "id" = $1`, ["b"]);
  const waiter = pool.connect();
  const holders = parseSnapshot(lines[0]!).top_by_count.map((h) => h.holder);
  assert.equal(holders.length, 3);
  const txLabel = holders.find((h) => h.includes(",first="));
  const [otherLabel, byIdLabel] = holders.filter((h) => !h.includes(",first="));
  assert.match(txLabel ?? "", /^unattributed:sql=[0-9a-f]{16},first=[0-9a-f]{16}$/);
  assert.match(otherLabel ?? "", /^unattributed:sql=[0-9a-f]{16}$/);
  // Same last statement on both, so the same sql= hash; the first statement differs from it.
  const [txLast, txFirst] = txLabel!.slice("unattributed:sql=".length).split(",first=");
  assert.notEqual(txFirst, txLast);
  // first= names the first SELECT (not the SET LOCAL before it), sql= the latest one.
  const plainLabels = [otherLabel, byIdLabel].sort();
  assert.deepEqual(plainLabels, [`unattributed:sql=${txFirst}`, `unattributed:sql=${txLast}`].sort());
  for (const client of [tx, other, byId]) client.release();
  (await waiter).release();
});

test("an interval of 0 turns the snapshot off but the queued counter still counts", async () => {
  Date.now = () => now;
  const { pool, lines } = fakePool("snap-off", 1, 0);
  const before = await queuedCount("snap-off");
  const held = await pool.connect();
  const waiter = pool.connect();
  assert.equal(lines.length, 0);
  assert.equal(await queuedCount("snap-off") - before, 1);
  held.release();
  (await waiter).release();
});

test("PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS: default 10 s, 0 off, floor 1 s, junk falls back", () => {
  assert.equal(DEFAULT_PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS, 10_000);
  assert.equal(resolvePoolQueueSnapshotIntervalMs({}), 10_000);
  assert.equal(resolvePoolQueueSnapshotIntervalMs({ PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS: " " }), 10_000);
  assert.equal(resolvePoolQueueSnapshotIntervalMs({ PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS: "0" }), 0);
  assert.equal(resolvePoolQueueSnapshotIntervalMs({ PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS: "250" }), 1_000);
  assert.equal(resolvePoolQueueSnapshotIntervalMs({ PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS: "30000" }), 30_000);
  assert.equal(resolvePoolQueueSnapshotIntervalMs({ PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS: "-1" }), 10_000);
  assert.equal(resolvePoolQueueSnapshotIntervalMs({ PG_POOL_QUEUE_SNAPSHOT_INTERVAL_MS: "soon" }), 10_000);
});

test("holder rankings are capped at the top 10 by count and by held time", () => {
  const connections = Array.from({ length: 15 }, (_, i) => ({ holder: `GET /api/r${i}`, heldMs: i * 10 }));
  connections.push({ holder: "GET /api/r0", heldMs: 1 });
  const { holders, byCount, byHeldMs } = summarizePoolHolders(connections);
  assert.equal(holders, 15);
  assert.equal(byCount.length, 10);
  assert.equal(byHeldMs.length, 10);
  assert.equal(byCount[0]!.holder, "GET /api/r0");
  assert.equal(byHeldMs[0]!.holder, "GET /api/r14");
});

test("a dropped checked-out connection is logged under the pool's own name, not [pg]", () => {
  const originalError = console.error;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  try {
    const pool = createPool("postgres://user:pass@127.0.0.1:1/db", { label: "search" });
    pools.push(pool);
    const client = new EventEmitter();
    pool.emit("connect", client as unknown as pg.PoolClient);
    client.emit("error", new Error("Connection terminated unexpectedly"));
  } finally {
    console.error = originalError;
  }
  const line = errors.find((e) => e.includes("pg client error on a checked-out connection"));
  assert.ok(line, errors.join("\n"));
  assert.ok(line.startsWith("[search] "), line);
});


test("queued primary wait follows the waiter across callback and promise checkout, independent of hold time", async () => {
  Date.now = () => now;
  const sink = new MemoryTraceSink();
  const tracer = new BasicTracer({ sink });
  const span = tracer.startSpan("server.http.request", { surface: "server", kind: "server" });
  const { pool } = fakePool("primary", 1, 0);
  dbPoolCheckoutWait.reset();
  setDbTracer(tracer);
  try {
    const holder = await pool.connect();
    const first = runWithTraceSpan(span, () => pool.query("SELECT 1"), tracer);
    now += 100;
    holder.release();
    await first;

    const other = await pool.connect();
    const second = runWithTraceSpan(span, () => new Promise<void>((resolve, reject) => {
      pool.connect((err, _client, release) => {
        if (err) return reject(err);
        release();
        resolve();
      });
    }), tracer);
    now += 101;
    other.release();
    await second;
    const { values } = await dbPoolCheckoutWait.get();
    assert.equal(values.find(v => v.metricName?.endsWith("_count"))?.value, 2);
    assert.equal(values.find(v => "le" in v.labels && v.labels.le === 0.1)?.value, 1);
    const events = sink.getAllLogEvents().filter(e => e.name === "server.db.pool.checkout_wait");
    assert.equal(events.length, 1);
    assert.equal(events[0]!.context?.spanId, span.context.spanId);
    assert.deepEqual(events[0]!.attrs, { pool: "primary", wait_ms: 101, outcome: "acquired" });
  } finally {
    setDbTracer(noopTracer);
    dbPoolCheckoutWait.reset();
  }
});

test("failed queued primary acquisition is counted once, other pools are excluded", async () => {
  const { pool } = fakePool("primary", 1, 0);
  const { pool: search } = fakePool("search", 1, 0);
  dbPoolCheckoutWait.reset();
  try {
    const client = await search.connect();
    const pending = search.connect();
    client.release();
    (await pending).release();
    const holder = await pool.connect();
    pool.options.connectionTimeoutMillis = 10;
    try {
      await assert.rejects(pool.connect(), /timeout/i);
    } finally {
      holder.release();
    }
    const { values } = await dbPoolCheckoutWait.get();
    const counts = values.filter(v => v.metricName?.endsWith("_count"));
    assert.deepEqual(counts.map(v => [v.labels.pool, v.value]), [["primary", 1]]);
  } finally {
    dbPoolCheckoutWait.reset();
  }
});
