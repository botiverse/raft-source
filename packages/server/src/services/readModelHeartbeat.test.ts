import { strict as assert } from "node:assert";
import { RisingWaveOverloadedError } from "../db/risingwave";
import { buildRisingWaveInboxItemsServingQuery } from "./channelService";
import {
  __testReadModelHeartbeat,
  freshHeartbeat,
  heartbeatCovers,
  heartbeatCursor,
  heartbeatFromRow,
  olderSnapshotCursor,
  parseXidSnapshot,
  READ_MODEL_HEARTBEAT_MAX_AGE_MS,
  READ_MODEL_HEARTBEAT_VIEW,
  visibleInSnapshot,
  withBadgeProgress,
  withReadModelHeartbeatView,
  type ReadModelHeartbeat,
} from "./readModelHeartbeat";
import { parseSyncChangesCursor } from "./syncChanges";
import { syncHorizonFromDatabase } from "./syncHorizon";

// services/readModelHeartbeat.ts (#raft-architecture:#70): the pure parts.
// The writer's horizon against real concurrent transactions is
// readModelHeartbeat.realPg.test.ts; the readers are the API tests
// (channels.inbox.syncCursor, syncChanges.inboxRowsV2).

const at = new Date("2026-12-09T12:00:00.000Z");
// The snapshot: 900 and 905 in progress, 906 not started; 901..904 finished.
const heartbeat: ReadModelHeartbeat = {
  logSeq: 100n, messageSeq: 40n, horizon: syncHorizonFromDatabase("900"), snapshot: { xmin: 900n, xmax: 906n, xip: new Set([900n, 905n]) }, createdAt: at,
};

test("the heartbeat's cursor is a no-since pull's shape: log seq and horizon, message seq and the same horizon", () => {
  assert.equal(heartbeatCursor(heartbeat), "c1.100.900.m40.900");
  assert.deepEqual(parseSyncChangesCursor(heartbeatCursor(heartbeat)), {
    seq: 100n, horizon: "900", counted: false, messages: { seq: 40n, horizon: "900" },
  });
});

test("parseXidSnapshot: pg_snapshot's text form; anything else is null", () => {
  assert.deepEqual(parseXidSnapshot("900:906:900,905"), { xmin: 900n, xmax: 906n, xip: new Set([900n, 905n]) });
  assert.deepEqual(parseXidSnapshot("900:900:"), { xmin: 900n, xmax: 900n, xip: new Set() }, "no transaction in progress");
  assert.deepEqual(parseXidSnapshot("9223372036854775000:9223372036854775807:"), { xmin: 9223372036854775000n, xmax: 9223372036854775807n, xip: new Set() }, "64-bit xids");
  for (const bad of [
    null, undefined, 900, "", "900", "900:906", "900:906:900:1", "a:906:", "900:b:", "900:906:x", "900:906:900,", "900:906:,900",
    "-1:906:", " 900:906:", "0900:906:", "906:900:", "900:906:899", "900:906:906", "900:9223372036854775808:",
  ]) {
    assert.equal(parseXidSnapshot(bad), null, `malformed: ${JSON.stringify(bad)}`);
  }
});

test("visibleInSnapshot: below xmin; between xmin and xmax unless in progress; never at or above xmax", () => {
  const snapshot = heartbeat.snapshot!;
  assert.equal(visibleInSnapshot(snapshot, 1n), true, "far below xmin");
  assert.equal(visibleInSnapshot(snapshot, 899n), true, "just below xmin");
  assert.equal(visibleInSnapshot(snapshot, 900n), false, "xmin itself, in progress");
  assert.equal(visibleInSnapshot(snapshot, 901n), true, "between, finished (committed after the oldest open one began)");
  assert.equal(visibleInSnapshot(snapshot, 904n), true);
  assert.equal(visibleInSnapshot(snapshot, 905n), false, "between, in progress");
  assert.equal(visibleInSnapshot(snapshot, 906n), false, "at xmax: not started");
  assert.equal(visibleInSnapshot(snapshot, 9223372036854775807n), false, "a row without its xid (INT8_MAX)");
});

test("covers: a row at or below the log seq whose transaction is visible in the snapshot; a seq taken before the heartbeat by a transaction still in flight is not covered", () => {
  assert.equal(heartbeatCovers(heartbeat, { seq: 100n, xid: 899n }), true);
  assert.equal(heartbeatCovers(heartbeat, { seq: 101n, xid: 899n }), false, "a later seq");
  assert.equal(heartbeatCovers(heartbeat, { seq: 99n, xid: 900n }), false, "an earlier seq whose transaction had not finished at the heartbeat");
  assert.equal(heartbeatCovers(heartbeat, { seq: 99n, xid: 903n }), true, "committed while 900 was still open: covered, not pinned by the horizon");
  assert.equal(heartbeatCovers(heartbeat, { seq: 99n, xid: 905n }), false, "in progress");
  assert.equal(heartbeatCovers(heartbeat, { seq: 99n, xid: 906n }), false, "not started at the heartbeat");
  assert.equal(heartbeatCovers({ ...heartbeat, snapshot: null }, { seq: 1n, xid: 1n }), false, "no (or a malformed) snapshot covers nothing");
});

test("fresh: up to READ_MODEL_HEARTBEAT_MAX_AGE_MS old; older, or none, is null", () => {
  assert.equal(freshHeartbeat(heartbeat, new Date(at.getTime() + READ_MODEL_HEARTBEAT_MAX_AGE_MS)), heartbeat);
  assert.equal(freshHeartbeat(heartbeat, new Date(at.getTime() + READ_MODEL_HEARTBEAT_MAX_AGE_MS + 1)), null);
  assert.equal(freshHeartbeat(null, at), null);
  assert.equal(freshHeartbeat(undefined, at), null);
});

test("olderSnapshotCursor: each part the older of the two; a since without a message part takes the own one; never the .k mark", () => {
  const own = parseSyncChangesCursor("c1.100.900.m40.900")!;
  assert.equal(olderSnapshotCursor(own, parseSyncChangesCursor("c1.50.950.m60.800.k")!), "c1.50.900.m40.800");
  assert.equal(olderSnapshotCursor(own, parseSyncChangesCursor("c1.50.850")!), "c1.50.850.m40.900");
});

test("heartbeatFromRow: the read's columns; an empty view (NULLs) or no row is null", () => {
  assert.deepEqual(
    heartbeatFromRow({ heartbeatLogSeq: "100", heartbeatMessageSeq: "40", heartbeatHorizon: "900", heartbeatSnapshot: "900:906:900,905", heartbeatAt: "2026-12-09 12:00:00.000000+00" }),
    heartbeat,
  );
  const malformed = heartbeatFromRow({ heartbeatLogSeq: "100", heartbeatMessageSeq: "40", heartbeatHorizon: "900", heartbeatSnapshot: "garbage", heartbeatAt: "2026-12-09 12:00:00.000000+00" });
  assert.deepEqual(malformed, { ...heartbeat, snapshot: null }, "a malformed snapshot: the heartbeat (and its cursor) stays, it covers nothing");
  assert.equal(heartbeatFromRow({ heartbeatLogSeq: "100", heartbeatMessageSeq: "40", heartbeatHorizon: "900", heartbeatSnapshot: null, heartbeatAt: "2026-12-09 12:00:00.000000+00" })!.snapshot, null);
  assert.equal(heartbeatFromRow({ heartbeatLogSeq: null, heartbeatMessageSeq: null, heartbeatHorizon: null, heartbeatAt: null }), null);
  assert.equal(heartbeatFromRow(undefined), null);
});

test("the serving query reads the heartbeat in its own statement only when asked, joined so an empty view keeps the rows", () => {
  const asked = buildRisingWaveInboxItemsServingQuery(30, 0, 2, { readModelHeartbeat: true });
  assert.match(asked, new RegExp(`FROM ${READ_MODEL_HEARTBEAT_VIEW} hb`));
  assert.match(asked, /LEFT JOIN heartbeat ON true/);
  assert.match(asked, /heartbeat\."heartbeatHorizon"/);
  assert.match(asked, /heartbeat\."heartbeatSnapshot"/);
  assert.match(asked, /hb\.snapshot::text AS "heartbeatSnapshot"/);
  const rowsOnly = buildRisingWaveInboxItemsServingQuery(3, 0, 2, { readModelHeartbeat: true, rowsOnly: true, rowIdsParam: 8 });
  assert.match(rowsOnly, /LEFT JOIN heartbeat ON true/);
  assert.doesNotMatch(buildRisingWaveInboxItemsServingQuery(30, 0, 2), new RegExp(READ_MODEL_HEARTBEAT_VIEW));
});

test("a missing (or unreadable) view is remembered for a minute: the read runs again without it, then skips it until the memo ends", async () => {
  __testReadModelHeartbeat.resetViewMemo();
  let now = 1_000;
  const calls: boolean[] = [];
  const missing = Object.assign(new Error(`table or source not found: ${READ_MODEL_HEARTBEAT_VIEW}`), { code: "42704" });
  const run = async (include: boolean) => {
    calls.push(include);
    if (include) throw missing;
    return "rows";
  };
  assert.equal(await withReadModelHeartbeatView(run, () => now), "rows");
  assert.deepEqual(calls, [true, false]);
  now += 59_000;
  assert.equal(await withReadModelHeartbeatView(run, () => now), "rows");
  assert.deepEqual(calls, [true, false, false], "remembered: no failed round-trip");
  now += 2_000;
  await withReadModelHeartbeatView(run, () => now);
  assert.deepEqual(calls, [true, false, false, true, false], "after the minute it tries the view again");
  // An overload fails the read: no second query.
  now += 120_000;
  const overloaded = new RisingWaveOverloadedError(new Error("busy"));
  let tries = 0;
  await assert.rejects(withReadModelHeartbeatView(async () => { tries += 1; throw overloaded; }, () => now), (error) => error === overloaded);
  assert.equal(tries, 1);
  // Any other failure (a view of another shape): the read runs without the heartbeat, never fails for it.
  const shapes: boolean[] = [];
  assert.equal(await withReadModelHeartbeatView(async (include) => {
    shapes.push(include);
    if (include) throw new Error("column not found: hb.log_seq");
    return "rows";
  }, () => now), "rows");
  assert.deepEqual(shapes, [true, false]);
  __testReadModelHeartbeat.resetViewMemo();
});

test("a failure the heartbeat did not cause (statement timeout, dropped connection) fails the read once: no second query, no memo", async () => {
  __testReadModelHeartbeat.resetViewMemo();
  const now = 1_000;
  for (const failure of [
    Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }),
    new Error("Connection terminated unexpectedly"),
  ]) {
    const calls: boolean[] = [];
    await assert.rejects(withReadModelHeartbeatView(async (include) => { calls.push(include); throw failure; }, () => now), (error) => error === failure);
    assert.deepEqual(calls, [true], "one query only");
  }
  const after: boolean[] = [];
  await withReadModelHeartbeatView(async (include) => { after.push(include); return "rows"; }, () => now);
  assert.deepEqual(after, [true], "no memo: the next read still asks for the heartbeat");
  // A view of another shape by SQLSTATE (also when wrapped) still falls back.
  for (const code of ["42703", "42804", "22P02", "22003"]) {
    __testReadModelHeartbeat.resetViewMemo();
    const shapes: boolean[] = [];
    const wrapped = new Error("query failed", { cause: Object.assign(new Error("bad shape"), { code }) });
    assert.equal(await withReadModelHeartbeatView(async (include) => {
      shapes.push(include);
      if (include) throw wrapped;
      return "rows";
    }, () => now), "rows");
    assert.deepEqual(shapes, [true, false], code);
  }
  __testReadModelHeartbeat.resetViewMemo();
});

test("badge progress shares the totals statement, preserves empty heartbeats and skips non-reconcile reads", async () => {
  __testReadModelHeartbeat.resetViewMemo();
  const sql = "SELECT $1 AS total";
  const observed: number[] = [];
  const calls: string[] = [];
  const observe = (value: number) => observed.push(value);
  for (const value of ["27030857", null, undefined, "malformed", "9007199254740992"]) {
    const result = { result: { rows: [{ total: 3, heartbeatMessageSeq: value }] } };
    assert.equal(await withBadgeProgress(sql, observe, async (text) => {
      calls.push(text);
      return result;
    }), result);
  }
  assert.deepEqual(observed, [27030857]);
  assert.equal(calls.length, 5);
  for (const text of calls) {
    assert.ok(text.includes(sql));
    assert.match(text, /LEFT JOIN rw_read_model_heartbeat_latest AS hb ON true/);
    assert.doesNotMatch(text, /rw_messages/);
  }
  await withBadgeProgress(sql, undefined, async (text) => {
    assert.equal(text, sql);
    return { result: { rows: [] } };
  });
});

test("badge totals survive a missing heartbeat view without fabricating progress", async () => {
  __testReadModelHeartbeat.resetViewMemo();
  try {
    const calls: string[] = [];
    const read = await withBadgeProgress("SELECT 1", () => assert.fail(), async (text) => {
      calls.push(text);
      if (text.includes(READ_MODEL_HEARTBEAT_VIEW)) {
        throw Object.assign(new Error(`table or source not found: ${READ_MODEL_HEARTBEAT_VIEW}`), { code: "42704" });
      }
      return { result: { rows: [{ total: 3 }] } };
    });
    assert.equal(read.result.rows[0]?.total, 3);
    assert.equal(calls.length, 2);
    assert.equal(calls[1], "SELECT 1");
  } finally {
    __testReadModelHeartbeat.resetViewMemo();
  }
});
