import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it, vi } from "vitest";
import pg from "pg";
import { BasicTracer, MemoryTraceSink } from "@botiverse/raft-shared";
import { __testRisingWaveReadTarget } from "./risingwaveReadTarget";
import { setDefaultTraceTracer } from "../tracing/semanticTrace";
import {
  __setRisingWaveShadowReadEnabledForTests,
  ACTIVITY_DIFF_MAX_ROWS,
  bucketShadowServerCount,
  buildActivityProgressQuery,
  closeRisingWaveShadowPool,
  compareShadowRows,
  extractInboxFilterFromParams,
  extractReceiverIdFromParams,
  getPrimarySettlePoolForTests,
  getRisingWaveShadowConfig,
  getShadowInFlightForTests,
  getShadowSettleInFlightForTests,
  getShadowSettleSqlInFlightForTests,
  hasTopLevelOrderBy,
  inferShadowQueryName,
  isRisingWaveShadowPool,
  MAX_SHADOW_SETTLE_IN_FLIGHT,
  MAX_SHADOW_SETTLE_PENDING,
  maybeScheduleRisingWaveShadowRead,
  runWithShadowQueryMetadata,
  runWithShadowQueryName,
  SHADOW_SETTLE_LADDER_MS,
  type ShadowReadEventAttrs,
  type ShadowReadSettleEventAttrs,
} from "./risingwaveShadow";
import {
  risingWaveShadowActivityDurationSeconds,
  risingWaveShadowActivityReadsTotal,
} from "../metrics";
import {
  buildActivityUnreadTotalsDerivationQuery,
  buildRisingWaveInboxItemsServingQuery,
  MAX_INLINE_ACTIVITY_SERVER_PARAMS,
} from "../services/channelService";
import { untracedDbQuery } from "../tracing/dbQueryTrace";

const RECEIVER_UUID = "11111111-2222-3333-4444-555555555555";
const SERVER_UUID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

describe("risingwaveShadow config & bounds", () => {
  it("stays off by default or when shadow URL matches primary URL", () => {
    assert.equal(getRisingWaveShadowConfig({}), null);
    assert.equal(
      getRisingWaveShadowConfig({
        RISINGWAVE_SHADOW_DATABASE_URL: "postgresql://u:p@new:4566/dev",
      }),
      null,
    );
    assert.equal(
      getRisingWaveShadowConfig({
        RISINGWAVE_DATABASE_URL: "postgresql://u:p@same:4566/dev",
        RISINGWAVE_SHADOW_DATABASE_URL: "postgresql://u:p@same:4566/dev",
        RISINGWAVE_SHADOW_SAMPLE_RATE: "0.05",
      }),
      null,
    );
  });

  it("preserves the half and full shadow windows without raising concurrency", () => {
    for (const rate of ["0.50", "1.0"]) {
      const cfg = getRisingWaveShadowConfig({
        RISINGWAVE_SHADOW_DATABASE_URL: "postgresql://u:p@new:4566/dev",
        RISINGWAVE_SHADOW_SAMPLE_RATE: rate,
      });
      assert.ok(cfg);
      assert.equal(cfg.sampleRate, Number(rate));
      assert.equal(cfg.poolMax, 2);
      assert.equal(cfg.maxInFlight, 4);
      assert.equal(cfg.settleRecheckEnabled, false);
    }
  });

  it("clamps sample rate (<=100%), poolMax (<=2), maxInFlight (<=8), and timeoutMs (<=2000)", () => {
    const cfg = getRisingWaveShadowConfig({
      RISINGWAVE_DATABASE_URL: "postgresql://u:p@old:4566/dev",
      RISINGWAVE_SHADOW_DATABASE_URL: "postgresql://u:p@new:4566/dev",
      RISINGWAVE_SHADOW_SAMPLE_RATE: "1.25",
      RISINGWAVE_SHADOW_POOL_MAX: "20",
      RISINGWAVE_SHADOW_MAX_IN_FLIGHT: "100",
      RISINGWAVE_SHADOW_TIMEOUT_MS: "30000",
    });
    assert.deepEqual(cfg, {
      databaseUrl: "postgresql://u:p@new:4566/dev",
      sampleRate: 1,
      poolMax: 2,
      maxInFlight: 8,
      timeoutMs: 2_000,
      sameTargetTest: false,
      settleRecheckEnabled: false,
      settleDelayMs: 2_000,
    });

    const rampCfg = getRisingWaveShadowConfig({
      RISINGWAVE_DATABASE_URL: "postgresql://u:p@old:4566/dev",
      RISINGWAVE_SHADOW_DATABASE_URL: "postgresql://u:p@new:4566/dev",
      RISINGWAVE_SHADOW_SAMPLE_RATE: "0.20",
    });
    assert.ok(rampCfg);
    assert.equal(rampCfg.sampleRate, 0.2);
    assert.equal(rampCfg.poolMax, 2);

    const settleCfg = getRisingWaveShadowConfig({
      RISINGWAVE_DATABASE_URL: "postgresql://u:p@old:4566/dev",
      RISINGWAVE_SHADOW_DATABASE_URL: "postgresql://u:p@new:4566/dev",
      RISINGWAVE_SHADOW_SAMPLE_RATE: "0.01",
      RISINGWAVE_SHADOW_SETTLE_RECHECK_ENABLED: "true",
      RISINGWAVE_SHADOW_SETTLE_DELAY_MS: "99999",
    });
    assert.ok(settleCfg);
    assert.equal(settleCfg.settleRecheckEnabled, true);
    assert.equal(settleCfg.settleDelayMs, 5_000);
  });
});

describe("hasTopLevelOrderBy & compareShadowRows", () => {
  it("detects top-level ORDER BY while ignoring CTE/subquery and string literals", () => {
    assert.equal(
      hasTopLevelOrderBy("SELECT * FROM rw_inbox_serving_v9 WHERE receiver_id = $1 ORDER BY activity_at DESC LIMIT 50"),
      true,
    );
    assert.equal(
      hasTopLevelOrderBy("WITH x AS (SELECT * FROM rw_a ORDER BY seq DESC) SELECT * FROM x WHERE id = $1"),
      false,
    );
    assert.equal(
      hasTopLevelOrderBy("SELECT 'ORDER BY x' FROM rw_conversation_unread_v4 WHERE receiver_id = $1"),
      false,
    );
  });

  it("ignores SQL -- line comments and /* */ block comments (including apostrophes and commented ORDER BY)", () => {
    // Real channels.inbox_items_by_user SQL text from buildRisingWaveInboxItemsServingQuery,
    // whose -- comments contain an odd count of apostrophes (receiver's, mention's, RisingWave's).
    const realInboxSqlV3 = buildRisingWaveInboxItemsServingQuery(30, 0, 3);
    assert.equal(hasTopLevelOrderBy(realInboxSqlV3), true);
    assert.equal(
      extractInboxFilterFromParams(realInboxSqlV3, [SERVER_UUID, RECEIVER_UUID, "unread"]),
      "unread",
    );

    const realInboxSqlV2 = buildRisingWaveInboxItemsServingQuery(30, 0, 2);
    assert.equal(hasTopLevelOrderBy(realInboxSqlV2), true);
    assert.equal(
      extractInboxFilterFromParams(realInboxSqlV2, [SERVER_UUID, RECEIVER_UUID, "mentions"]),
      "mentions",
    );

    assert.equal(
      hasTopLevelOrderBy(`
        SELECT * FROM rw_inbox_serving_v9
        /* block comment with ' apostrophe and /* nested ORDER BY x */ still comment */
        WHERE receiver_id = $1
        -- ORDER BY activity_at DESC
      `),
      false,
    );

    assert.equal(
      hasTopLevelOrderBy(`
        SELECT * FROM rw_inbox_serving_v9/*comment*/ORDER BY activity_at DESC
      `),
      true,
    );
  });

  it("orders every array_agg in buildRisingWaveInboxItemsServingQuery deterministically across clusters (#411)", () => {
    const extractArrayAggCalls = (sql: string): string[] => {
      const calls: string[] = [];
      const re = /\barray_agg\s*\(/gi;
      let match: RegExpExecArray | null;
      while ((match = re.exec(sql)) !== null) {
        let depth = 1;
        let i = match.index + match[0].length;
        while (i < sql.length && depth > 0) {
          if (sql[i] === "(") depth += 1;
          else if (sql[i] === ")") depth -= 1;
          i += 1;
        }
        calls.push(sql.slice(match.index, i));
      }
      return calls;
    };

    const pagedSql = buildRisingWaveInboxItemsServingQuery(30, 0, 3);
    const rowsOnlySql = buildRisingWaveInboxItemsServingQuery(30, 0, 3, {
      rowsOnly: true,
      rowIdsParam: 8,
      sourceStateIdsParam: 9,
    });

    const pagedCalls = extractArrayAggCalls(pagedSql);
    const rowsOnlyCalls = extractArrayAggCalls(rowsOnlySql);
    assert.ok(pagedCalls.length >= 6, "expected group_totals + thread_parents array_agg calls");
    assert.ok(rowsOnlyCalls.length >= 5, "expected thread_parents + target_latest + sourceState array_agg calls");
    assert.match(
      pagedSql,
      /array_agg\(DISTINCT i\.parent_channel_id ORDER BY i\.parent_channel_id\) AS "threadParentChannelIds"/,
    );
    for (const call of [...pagedCalls, ...rowsOnlyCalls]) {
      assert.match(call, /\bORDER\s+BY\b/i, `missing deterministic ORDER BY inside ${call}`);
    }
  });

  it("extracts only allowlisted inbox filter enum values from bound params", () => {
    const sql = "SELECT * FROM rw_inbox_serving_v9 WHERE server_id = $1 AND receiver_id = $2 AND ($3::text = 'all' OR $3::text = 'unread')";
    assert.equal(extractInboxFilterFromParams(sql, [SERVER_UUID, RECEIVER_UUID, "all"]), "all");
    assert.equal(extractInboxFilterFromParams(sql, [SERVER_UUID, RECEIVER_UUID, "unread"]), "unread");
    assert.equal(extractInboxFilterFromParams(sql, [SERVER_UUID, RECEIVER_UUID, "mentions"]), "mentions");
    assert.equal(extractInboxFilterFromParams(sql, [SERVER_UUID, RECEIVER_UUID, "unread_mentions"]), "unread_mentions");
    assert.equal(extractInboxFilterFromParams(sql, [SERVER_UUID, RECEIVER_UUID, "secret user query"]), undefined);
    assert.equal(extractInboxFilterFromParams("SELECT * FROM rw_servers WHERE id = $1", ["all"]), undefined);
  });

  it("does not compare the read-model heartbeat columns: each cluster has its own CDC position (#raft-architecture:#70)", () => {
    const primary = [{ id: "1", heartbeatLogSeq: "10", heartbeatMessageSeq: "4", heartbeatHorizon: "90", heartbeatSnapshot: "90:92:90", heartbeatAt: "2026-12-09 12:00:00.000000+00" }];
    const shadow = [{ id: "1", heartbeatLogSeq: "12", heartbeatMessageSeq: "5", heartbeatHorizon: "95", heartbeatSnapshot: "95:97:", heartbeatAt: "2026-12-09 12:00:01.000000+00" }];
    assert.deepEqual(compareShadowRows(primary, shadow, true), { outcome: "match", mode: "ordered" });
    assert.deepEqual(compareShadowRows(primary, [{ ...shadow[0]!, id: "2" }], true), {
      outcome: "digest_mismatch",
      mode: "ordered",
      orderOnlyDiff: false,
      diffColumns: ["id"],
    });
  });

  it("compares ordered vs order-independent hashes under 500 rows and count-only above 500 rows", () => {
    const a = [{ id: "1", count: 2 }, { id: "2", count: 5 }];
    const bSwapped = [{ id: "2", count: 5 }, { id: "1", count: 2 }];
    const bDiff = [{ id: "1", count: 3 }, { id: "2", count: 5 }];

    assert.deepEqual(compareShadowRows(a, bSwapped, true), {
      outcome: "digest_mismatch",
      mode: "ordered",
      orderOnlyDiff: true,
    });
    assert.deepEqual(compareShadowRows(a, bSwapped, false), {
      outcome: "match",
      mode: "order_independent",
    });
    assert.deepEqual(compareShadowRows(a, bDiff, false), {
      outcome: "digest_mismatch",
      mode: "order_independent",
      diffColumns: ["count"],
    });

    const bigPrimary = Array.from({ length: 501 }, (_, i) => ({ id: String(i), v: "old" }));
    const bigShadow = Array.from({ length: 501 }, (_, i) => ({ id: String(i), v: "new" }));
    assert.deepEqual(compareShadowRows(bigPrimary, bigShadow, false), {
      outcome: "match",
      mode: "count_only",
    });
    assert.deepEqual(compareShadowRows(bigPrimary, bigShadow.slice(0, 500), false), {
      outcome: "row_count_mismatch",
      mode: "count_only",
    });
  });

  it("computes order_only_diff, sorted diff_columns (names only), and seq_delta without leaking row values", () => {
    // 1. Ordered value diff with differing latestActivitySeq -> negative seq_delta (shadow behind).
    const inboxPrimary = [
      { id: "c1", lastMessagePreview: "SECRET_PRIMARY_BODY", unreadCount: 3, latestActivitySeq: "26142771", heartbeatLogSeq: "100" },
      { id: "c2", lastMessagePreview: "OTHER_BODY", unreadCount: 1, latestActivitySeq: "26142700", heartbeatLogSeq: "100" },
    ];
    const inboxShadowLag = [
      { id: "c1", lastMessagePreview: "SECRET_SHADOW_BODY", unreadCount: 2, latestActivitySeq: "26142765", heartbeatLogSeq: "999" },
      { id: "c2", lastMessagePreview: "OTHER_BODY", unreadCount: 1, latestActivitySeq: "26142700", heartbeatLogSeq: "999" },
    ];
    const cmpLag = compareShadowRows(inboxPrimary, inboxShadowLag, true);
    assert.deepEqual(cmpLag, {
      outcome: "digest_mismatch",
      mode: "ordered",
      orderOnlyDiff: false,
      diffColumns: ["lastMessagePreview", "latestActivitySeq", "unreadCount"],
      seqDelta: -6,
    });
    assert.equal(JSON.stringify(cmpLag).includes("SECRET_PRIMARY_BODY"), false);
    assert.equal(JSON.stringify(cmpLag).includes("26142771"), false);

    // 2. When latestActivitySeq matches but maxReadSeq differs, seq_delta follows the differing seq column.
    const cursorPrimary = [
      { id: "c1", latestActivitySeq: "500", maxReadSeq: "480", unreadCount: 1 },
    ];
    const cursorShadow = [
      { id: "c1", latestActivitySeq: "500", maxReadSeq: "470", unreadCount: 2 },
    ];
    assert.deepEqual(compareShadowRows(cursorPrimary, cursorShadow, true), {
      outcome: "digest_mismatch",
      mode: "ordered",
      orderOnlyDiff: false,
      diffColumns: ["maxReadSeq", "unreadCount"],
      seqDelta: -10,
    });

    // 3. Order-only diff on ordered query: orderOnlyDiff=true, no diffColumns, seqDelta=0.
    const orderPrimary = [
      { id: "c1", latestActivitySeq: "500", unreadCount: 1 },
      { id: "c2", latestActivitySeq: "500", unreadCount: 2 },
    ];
    const orderShadow = [orderPrimary[1]!, orderPrimary[0]!];
    assert.deepEqual(compareShadowRows(orderPrimary, orderShadow, true), {
      outcome: "digest_mismatch",
      mode: "ordered",
      orderOnlyDiff: true,
      seqDelta: 0,
    });

    // 4. Order-independent totals derivation query (readSeq present on read_seq arm, null on total arm).
    const totalsPrimary = [
      { arm: "total", serverId: SERVER_UUID, unreadCount: 5, readSeq: null },
      { arm: "read_seq", serverId: SERVER_UUID, unreadCount: null, readSeq: "9001" },
    ];
    const totalsShadow = [
      { arm: "read_seq", serverId: SERVER_UUID, unreadCount: null, readSeq: "9004" },
      { arm: "total", serverId: SERVER_UUID, unreadCount: 4, readSeq: null },
    ];
    assert.deepEqual(compareShadowRows(totalsPrimary, totalsShadow, false), {
      outcome: "digest_mismatch",
      mode: "order_independent",
      diffColumns: ["readSeq", "unreadCount"],
      seqDelta: 3,
    });

    // 5. Row count mismatch still reports seq_delta when both sides have seq rows.
    assert.deepEqual(
      compareShadowRows(
        [{ id: "c1", latestActivitySeq: "100" }, { id: "c2", latestActivitySeq: "108" }],
        [{ id: "c1", latestActivitySeq: "100" }],
        true,
      ),
      {
        outcome: "row_count_mismatch",
        mode: "ordered",
        seqDelta: -8,
      },
    );
  });

  it("extracts only valid UUID receiver_id from bound params", () => {
    assert.equal(
      extractReceiverIdFromParams(
        "SELECT * FROM rw_inbox_serving_v9 WHERE receiver_id = $1 AND server_id = $2",
        [RECEIVER_UUID, SERVER_UUID],
      ),
      RECEIVER_UUID,
    );
    assert.equal(
      extractReceiverIdFromParams(
        "SELECT * FROM rw_inbox_serving_v9 WHERE receiver_id = $1",
        ["not-a-uuid"],
      ),
      undefined,
    );
    assert.equal(
      inferShadowQueryName("SELECT * FROM public.rw_conversation_unread_v4 WHERE receiver_id = $1"),
      "rw_conversation_unread_v4",
    );
  });
});

describe("maybeScheduleRisingWaveShadowRead execution & safety", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    RISINGWAVE_DATABASE_URL: "postgresql://u:p@old:4566/dev",
    RISINGWAVE_SHADOW_DATABASE_URL: "postgresql://u:p@new:4566/dev",
    RISINGWAVE_SHADOW_SAMPLE_RATE: "0.1",
    RISINGWAVE_SHADOW_MAX_IN_FLIGHT: "1",
  };
  const fakePrimaryPool = {} as pg.Pool;

  function makeFakePool(handler: (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>) {
    return {
      connect: async () => ({
        query: handler,
        release: () => {},
      }),
    } as unknown as pg.Pool;
  }

  it("only reads Activity diagnostic keys on mismatch and reports duplicate keys", async () => {
    for (const mismatch of [false, true]) {
      const events: ShadowReadEventAttrs[] = [];
      let reads = 0;
      const row = { arm: "total", serverId: SERVER_UUID };
      Object.defineProperty(row, "parentChannelId", { get() { reads++; return null; } });
      // Probe the shadow row: the primary copy contains only enumerable pg fields.
      const shadow = makeFakePool(async () => ({ rows: mismatch ? [row] : [row, row] }));
      runWithShadowQueryName("channels.activity_unread_totals_batch_by_user.derivation", () =>
        maybeScheduleRisingWaveShadowRead(fakePrimaryPool, "SELECT * FROM rw_inbox_serving_v9", [],
          [row, row], 1, {
            env: baseEnv, random: () => 0, isFlagEnabled: () => true, getPool: () => shadow,
            schedule: fn => fn(), emitEvent: e => events.push(e),
          }));
      await new Promise(r => setTimeout(r, 30));
      assert.equal(events[0]?.outcome, mismatch ? "row_count_mismatch" : "match");
      assert.equal(events[0]?.activity_diff_ambiguous, mismatch ? true : undefined);
      assert.equal(reads > 0, mismatch);
    }
  });

  it("bounds Activity keys, prioritizes trigger/total ahead of parent, isolates trigger seq, and re-snapshots both sides across settle ladder", async () => {
    const initial: ShadowReadEventAttrs[] = [];
    const settled: ShadowReadSettleEventAttrs[] = [];
    const revision = (readSeq: string) => ({ arm: "read_seq", serverId: SERVER_UUID, readSeq });
    const extra = Array.from({ length: ACTIVITY_DIFF_MAX_ROWS + 3 }, (_, i) => ({
      arm: "parent",
      serverId: SERVER_UUID,
      parentChannelId: SERVER_UUID.slice(0, -2) + i.toString(16).padStart(2, "0"),
      unreadCount: i + 1,
      preview: "private",
    }));
    const trigger = { arm: "trigger_row", parentChannelId: "private", readSeq: "9007199254740993", mentionOnly: false };
    const pool = makeFakePool(async () => ({ rows: [revision("9"), trigger] }));
    let n = 0;
    const shadow = makeFakePool(async () => ({ rows: ++n === 1 ? [] : [revision("9")] }));
    runWithShadowQueryName("channels.activity_unread_totals_batch_by_user.derivation", () =>
      maybeScheduleRisingWaveShadowRead(fakePrimaryPool, "SELECT * FROM rw_inbox_serving_v9 WHERE receiver_id = $1",
        [RECEIVER_UUID, RECEIVER_UUID, SERVER_UUID], [revision("8"), ...extra, trigger], 1, {
          env: { ...baseEnv, RISINGWAVE_SHADOW_SETTLE_RECHECK_ENABLED: "true" },
          random: () => 0, isFlagEnabled: () => true, getPool: () => shadow, getPrimarySettlePool: () => pool,
          schedule: fn => fn(), sleep: async () => {},
          emitEvent: e => initial.push(e), emitSettleEvent: e => settled.push(e),
        }));
    await new Promise(r => setTimeout(r, 30));
    assert.equal(initial[0]?.activity_diff_truncated, true);
    const initialRows = JSON.parse(initial[0]!.activity_diff_rows!);
    assert.equal(initialRows.length, ACTIVITY_DIFF_MAX_ROWS);
    // trigger_row and read_seq MUST come first ahead of parent rows so trigger diffs are never truncated.
    assert.equal(initialRows[0]?.key, `trigger_row:${SERVER_UUID}:${RECEIVER_UUID}:-`);
    assert.equal(initialRows[1]?.key, `read_seq:${SERVER_UUID}:-:-`);
    assert.doesNotMatch(JSON.stringify([initial, settled]), /private/);
    assert.equal(settled.length, SHADOW_SETTLE_LADDER_MS.length);
    assert.deepEqual(settled.map((s) => s.settle_tier_ms), [...SHADOW_SETTLE_LADDER_MS]);
    assert.deepEqual(JSON.parse(settled[0]!.activity_diff_rows!), [{
      key: `trigger_row:${SERVER_UUID}:${RECEIVER_UUID}:-`, side: "primary",
      primary_revision: "9", shadow_revision: "9", primary_seq: "9007199254740993", shadow_seq: null,
      primary_mention_only: false, shadow_mention_only: null,
    }]);
  });

  it("reuses primary rows, emits match without receiver_id, and never mirrors non-SELECT", async () => {
    const events: ShadowReadEventAttrs[] = [];
    const tasks: Array<() => void> = [];

    const nonSelect = maybeScheduleRisingWaveShadowRead(
      fakePrimaryPool,
      "SET statement_timeout = '5s'",
      [],
      [],
      5,
      { env: baseEnv, random: () => 0.0, emitEvent: (e) => events.push(e) },
    );
    assert.equal(nonSelect, false);

    const scheduled = runWithShadowQueryName("channels.inbox_items_by_user", () =>
      maybeScheduleRisingWaveShadowRead(
        fakePrimaryPool,
        "SELECT id, preview FROM rw_inbox_serving_v9 WHERE receiver_id = $1 ORDER BY activity_at DESC",
        [RECEIVER_UUID],
        [{ id: "m1", preview: "secret message body" }],
        12,
        {
          env: baseEnv,
          random: () => 0.01,
          getPool: () => makeFakePool(async () => ({ rows: [{ id: "m1", preview: "secret message body" }] })),
          emitEvent: (e) => events.push(e),
          schedule: (fn) => tasks.push(fn),
        },
      ),
    );
    assert.equal(scheduled, true);
    assert.equal(tasks.length, 1);
    tasks[0]!();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(events.length, 1);
    assert.equal(events[0]!.query_name, "channels.inbox_items_by_user");
    assert.equal(events[0]!.outcome, "match");
    assert.equal(events[0]!.comparison_mode, "ordered");
    assert.equal(events[0]!.receiver_id, undefined);
    assert.equal(JSON.stringify(events).includes("secret message body"), false);
    assert.equal(getShadowInFlightForTests(), 0);
  });

  it("reports receiver_id (never row content) on mismatch and counts missing_relation separately", async () => {
    const events: ShadowReadEventAttrs[] = [];
    const tasks: Array<() => void> = [];

    maybeScheduleRisingWaveShadowRead(
      fakePrimaryPool,
      "SELECT id, preview FROM rw_inbox_serving_v9 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [{ id: "m1", preview: "SENSITIVE_CANARY_TEXT" }],
      15,
      {
        env: baseEnv,
        random: () => 0.01,
        getPool: () => makeFakePool(async () => ({ rows: [{ id: "m1", preview: "DIFFERENT_TEXT" }] })),
        emitEvent: (e) => events.push(e),
        schedule: (fn) => tasks.push(fn),
      },
    );
    tasks.pop()!();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(events[0]!.outcome, "digest_mismatch");
    assert.equal(events[0]!.receiver_id, RECEIVER_UUID);
    assert.deepEqual(events[0]!.diff_columns, ["preview"]);
    assert.equal(JSON.stringify(events[0]).includes("SENSITIVE_CANARY_TEXT"), false);
    assert.equal(JSON.stringify(events[0]).includes("DIFFERENT_TEXT"), false);

    // Missing relation (42704) counted separately as missing_relation
    maybeScheduleRisingWaveShadowRead(
      fakePrimaryPool,
      "SELECT * FROM rw_followed_threads_v5 WHERE user_id = $1",
      [RECEIVER_UUID],
      [],
      8,
      {
        env: baseEnv,
        random: () => 0.01,
        getPool: () =>
          makeFakePool(async () => {
            const err = new Error("table or source not found: rw_followed_threads_v5") as Error & { code?: string };
            err.code = "42704";
            throw err;
          }),
        emitEvent: (e) => events.push(e),
        schedule: (fn) => tasks.push(fn),
      },
    );
    tasks.pop()!();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(events[1]!.outcome, "missing_relation");
    assert.equal(getShadowInFlightForTests(), 0);
  });

  it("drops immediately with dropped_in_flight when maxInFlight cap is reached", async () => {
    const events: ShadowReadEventAttrs[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let connectCount = 0;

    const firstScheduled = maybeScheduleRisingWaveShadowRead(
      fakePrimaryPool,
      "SELECT * FROM rw_inbox_serving_v9 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [],
      10,
      {
        env: baseEnv,
        random: () => 0.01,
        getPool: () =>
          makeFakePool(async () => {
            connectCount += 1;
            await firstGate;
            return { rows: [] };
          }),
        emitEvent: (e) => events.push(e),
        schedule: (fn) => fn(),
      },
    );
    assert.equal(firstScheduled, true);

    // Second concurrent call hits maxInFlight=1 -> dropped immediately!
    const secondScheduled = maybeScheduleRisingWaveShadowRead(
      fakePrimaryPool,
      "SELECT * FROM rw_inbox_serving_v9 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [],
      10,
      {
        env: baseEnv,
        random: () => 0.01,
        getPool: () => {
          throw new Error("must not touch pool when dropped");
        },
        emitEvent: (e) => events.push(e),
        schedule: (fn) => fn(),
      },
    );
    assert.equal(secondScheduled, false);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.outcome, "dropped_in_flight");

    releaseFirst();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(connectCount, 1);
    assert.equal(events.length, 2);
    assert.equal(events[1]!.outcome, "match");
    assert.equal(getShadowInFlightForTests(), 0);
  });

  it("returns false and never throws if a synchronous dependency throws", () => {
    const res1 = maybeScheduleRisingWaveShadowRead(
      fakePrimaryPool,
      "SELECT * FROM rw_inbox_serving_v9 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [],
      10,
      {
        env: baseEnv,
        random: () => {
          throw new Error("sync random boom");
        },
      },
    );
    assert.equal(res1, false);
    assert.equal(getShadowInFlightForTests(), 0);

    const res2 = maybeScheduleRisingWaveShadowRead(
      fakePrimaryPool,
      "SELECT * FROM rw_inbox_serving_v9 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [],
      10,
      {
        env: baseEnv,
        random: () => 0.01,
        schedule: () => {
          throw new Error("sync schedule boom");
        },
      },
    );
    assert.equal(res2, false);
    assert.equal(getShadowInFlightForTests(), 0);
  });

  it("never double-decrements in-flight when emit throws and separates acquire wait from query duration", async () => {
    // Hold 1 slot open while a 2nd concurrent slot fails both query AND emit;
    // in-flight must decrement by exactly 1 (to 1, not 0!).
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const envTwo: NodeJS.ProcessEnv = { ...baseEnv, RISINGWAVE_SHADOW_MAX_IN_FLIGHT: "2" };
    const events: ShadowReadEventAttrs[] = [];

    maybeScheduleRisingWaveShadowRead(
      fakePrimaryPool,
      "SELECT * FROM rw_inbox_serving_v9 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [],
      10,
      {
        env: envTwo,
        random: () => 0.01,
        getPool: () =>
          ({
            connect: async () => {
              await new Promise((r) => setTimeout(r, 35));
              return {
                query: async () => {
                  await firstGate;
                  return { rows: [] };
                },
                release: () => {},
              };
            },
          }) as unknown as pg.Pool,
        emitEvent: (e) => events.push(e),
        schedule: (fn) => fn(),
      },
    );

    maybeScheduleRisingWaveShadowRead(
      fakePrimaryPool,
      "SELECT * FROM rw_inbox_serving_v9 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [],
      10,
      {
        env: envTwo,
        random: () => 0.01,
        getPool: () =>
          makeFakePool(async () => {
            throw new Error("shadow query failed");
          }),
        emitEvent: () => {
          throw new Error("telemetry sink boom");
        },
        schedule: (fn) => fn(),
      },
    );

    await new Promise((r) => setTimeout(r, 50));
    // Slot 2 finished with throwing emit -> must be 1 (only slot 1 in-flight), NEVER 0!
    assert.equal(getShadowInFlightForTests(), 1);

    releaseFirst();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(getShadowInFlightForTests(), 0);
    assert.equal(events.length, 1);
    assert.equal(typeof events[0]!.shadow_acquire_wait_ms, "number");
    assert.ok(events[0]!.shadow_acquire_wait_ms! >= 25);
    assert.equal(typeof events[0]!.shadow_duration_ms, "number");
  });

  it("allows same-target shadow read ONLY in staging with explicit opt-in and tags same_target_test", async () => {
    const sameUrl = "postgresql://slock_serving:pw@rw-staging:4566/dev";
    // Refused in production even if opt-in is set.
    assert.equal(
      getRisingWaveShadowConfig({
        DEPLOYMENT_ENV: "production",
        RISINGWAVE_DATABASE_URL: sameUrl,
        RISINGWAVE_SHADOW_DATABASE_URL: sameUrl,
        RISINGWAVE_SHADOW_ALLOW_SAME_URL_STAGING: "1",
        RISINGWAVE_SHADOW_SAMPLE_RATE: "0.1",
      }),
      null,
    );
    // Refused when DEPLOYMENT_ENV is unset.
    assert.equal(
      getRisingWaveShadowConfig({
        RISINGWAVE_DATABASE_URL: sameUrl,
        RISINGWAVE_SHADOW_DATABASE_URL: sameUrl,
        RISINGWAVE_SHADOW_ALLOW_SAME_URL_STAGING: "1",
        RISINGWAVE_SHADOW_SAMPLE_RATE: "0.1",
      }),
      null,
    );
    // Refused in staging without explicit opt-in.
    assert.equal(
      getRisingWaveShadowConfig({
        DEPLOYMENT_ENV: "staging",
        RISINGWAVE_DATABASE_URL: sameUrl,
        RISINGWAVE_SHADOW_DATABASE_URL: sameUrl,
        RISINGWAVE_SHADOW_SAMPLE_RATE: "0.1",
      }),
      null,
    );
    // Allowed in staging with explicit opt-in, and every emitted event carries same_target_test: true.
    const stagingEnv: NodeJS.ProcessEnv = {
      DEPLOYMENT_ENV: "staging",
      RISINGWAVE_DATABASE_URL: sameUrl,
      RISINGWAVE_SHADOW_DATABASE_URL: sameUrl,
      RISINGWAVE_SHADOW_ALLOW_SAME_URL_STAGING: "1",
      RISINGWAVE_SHADOW_SAMPLE_RATE: "0.1",
    };
    const cfg = getRisingWaveShadowConfig(stagingEnv);
    assert.ok(cfg);
    assert.equal(cfg.sameTargetTest, true);

    const events: ShadowReadEventAttrs[] = [];
    const scheduled = maybeScheduleRisingWaveShadowRead(
      fakePrimaryPool,
      "SELECT * FROM rw_inbox_serving_v9 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [{ id: 1 }],
      8,
      {
        env: stagingEnv,
        random: () => 0.01,
        getPool: () => makeFakePool(async () => ({ rows: [{ id: 1 }] })),
        emitEvent: (e) => events.push(e),
        schedule: (fn) => fn(),
      },
    );
    assert.equal(scheduled, true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(events.length, 1);
    assert.equal(events[0]!.outcome, "match");
    assert.equal(events[0]!.same_target_test, true);
  });

  it("defers hashing but preserves nested pg values as they were at scheduling", async () => {
    const row = () => ({
      tags: [{ id: 7n }], bytes: Buffer.from([1, 2]), at: new Date("2026-01-01T00:00:00Z"),
    });
    const original = row();
    const jobs: Array<() => void> = [];
    const events: ShadowReadEventAttrs[] = [];
    const hash = vi.spyOn(crypto, "createHash");
    try {
      assert.ok(maybeScheduleRisingWaveShadowRead(fakePrimaryPool, "SELECT * FROM rw_servers",
        [], [original], 1, {
          env: baseEnv, random: () => 0, isFlagEnabled: () => true,
          getPool: () => makeFakePool(async () => ({ rows: [row()] })),
          schedule: fn => jobs.push(fn), emitEvent: e => events.push(e),
        }));
      const synchronousHashes = hash.mock.calls.length;
      original.tags[0]!.id = 8n;
      original.bytes[0] = 3;
      original.at.setTime(0);
      jobs[0]!();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(events[0]?.outcome, "match");
      assert.equal(synchronousHashes, 0);
      assert.ok(hash.mock.calls.length > 0);
    } finally {
      hash.mockRestore();
    }
  });

  it("captures only the count above the row cap, even when the caller clears the result", async () => {
    const row = { get ignored() { throw new Error("count-only must not inspect row fields"); } };
    const rows = Array.from({ length: 501 }, () => row);
    const jobs: Array<() => void> = [];
    const events: ShadowReadEventAttrs[] = [];
    assert.ok(maybeScheduleRisingWaveShadowRead(fakePrimaryPool, "SELECT * FROM rw_servers",
      [], rows, 1, {
        env: baseEnv, random: () => 0, isFlagEnabled: () => true,
        getPool: () => makeFakePool(async () => ({ rows: Array.from({ length: 501 }, () => ({})) })),
        schedule: fn => jobs.push(fn), emitEvent: e => events.push(e),
      }));
    rows.length = 0;
    jobs[0]!();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(events[0]?.outcome, "match");
    assert.equal(events[0]?.comparison_mode, "count_only");
    assert.equal(events[0]?.primary_row_count, 501);
    assert.equal(getShadowInFlightForTests(), 0);
  });

  it("releases the shadow client once before digest work and recovers the slot on digest failure", async () => {
    let releases = 0;
    let releasesAtComparison = 0;
    const events: ShadowReadEventAttrs[] = [];
    const shadow = {
      connect: async () => ({
        query: async () => ({ rows: [{
          get id() {
            releasesAtComparison = releases;
            throw new Error("private row");
          },
        }] }),
        release: () => { releases++; },
      }),
    } as unknown as pg.Pool;
    assert.ok(maybeScheduleRisingWaveShadowRead(fakePrimaryPool, "SELECT * FROM rw_servers",
      [], [{ id: 1 }], 1, {
        env: baseEnv, random: () => 0, isFlagEnabled: () => true,
        getPool: () => shadow, schedule: fn => fn(), emitEvent: e => events.push(e),
      }));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(releasesAtComparison, 1);
    assert.equal(releases, 1);
    assert.equal(getShadowInFlightForTests(), 0);
    assert.equal(events[0]?.outcome, "error");
    assert.ok(!JSON.stringify(events).includes("private row"));
  });

  it("preserves inbox rows across caller mutations before deferred comparison", async () => {
    const events: ShadowReadEventAttrs[] = [];
    const tasks: Array<() => void> = [];
    const primaryRows: Record<string, unknown>[] = [
      { id: "r1", lastMessageSenderName: null, firstMentionMessageId: null },
      { id: "r2", lastMessageSenderName: null, firstMentionMessageId: null },
      { id: "r3", lastMessageSenderName: null, firstMentionMessageId: null },
    ];
    const inboxSql = `
      WITH filtered AS (
        -- Every thread parent this receiver's rows hang below.
        SELECT * FROM rw_inbox_serving_v9
        WHERE server_id = $1 AND receiver_id = $2 AND ($3::text = 'all' OR $3::text = 'unread')
      )
      SELECT * FROM filtered
      ORDER BY id ASC
    `;

    const scheduled = runWithShadowQueryName("channels.inbox_items_by_user", () =>
      maybeScheduleRisingWaveShadowRead(
        fakePrimaryPool,
        inboxSql,
        [SERVER_UUID, RECEIVER_UUID, "unread"],
        primaryRows,
        14,
        {
          env: baseEnv,
          random: () => 0.01,
          getPool: () =>
            makeFakePool(async () => ({
              rows: [
                { id: "r1", lastMessageSenderName: null, firstMentionMessageId: null },
                { id: "r2", lastMessageSenderName: null, firstMentionMessageId: null },
                { id: "r3", lastMessageSenderName: null, firstMentionMessageId: null },
              ],
            })),
          emitEvent: (e) => events.push(e),
          schedule: (fn) => tasks.push(fn),
        },
      ),
    );
    assert.equal(scheduled, true);

    // Simulate channelService.ts mutating result.rows in place BEFORE setImmediate fires.
    for (const row of primaryRows) {
      row.markedUnread = false;
      row.lastMessageSenderName = "Alice";
      row.firstMentionMessageId = "msg-1";
    }
    primaryRows.pop();

    tasks.pop()!();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(events.length, 1);
    assert.equal(events[0]!.outcome, "match");
    assert.equal(events[0]!.comparison_mode, "ordered");
    assert.equal(events[0]!.filter, "unread");
    assert.equal(events[0]!.primary_row_count, 3);
    assert.equal(events[0]!.shadow_row_count, 3);
    assert.equal(getShadowInFlightForTests(), 0);
  });

  it("propagates logical query_name through untracedDbQuery (e.g. badge and push derivation paths)", async () => {
    const events: ShadowReadEventAttrs[] = [];
    const scheduled = await untracedDbQuery(
      "channels.activity_unread_totals_batch_by_user.derivation",
      async () =>
        maybeScheduleRisingWaveShadowRead(
          fakePrimaryPool,
          "SELECT server_id, unread_count FROM rw_activity_totals_v7 WHERE user_id = $1",
          [RECEIVER_UUID],
          [{ server_id: SERVER_UUID, unread_count: 5 }],
          6,
          {
            env: baseEnv,
            random: () => 0.01,
            getPool: () =>
              makeFakePool(async () => ({
                rows: [{ server_id: SERVER_UUID, unread_count: 5 }],
              })),
            emitEvent: (e) => events.push(e),
            schedule: (fn) => fn(),
          },
        ),
    );
    assert.equal(scheduled, true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(events.length, 1);
    assert.equal(events[0]!.query_name, "channels.activity_unread_totals_batch_by_user.derivation");
    assert.equal(events[0]!.outcome, "match");
    assert.equal(getShadowInFlightForTests(), 0);
  });

  it("emits zero-query mismatch fields by default and never triggers settle re-check while switch is off", async () => {
    const events: ShadowReadEventAttrs[] = [];
    const settleEvents: ShadowReadSettleEventAttrs[] = [];
    let primaryQueries = 0;
    const primaryPool = makeFakePool(async () => {
      primaryQueries += 1;
      return { rows: [] };
    });

    maybeScheduleRisingWaveShadowRead(
      primaryPool,
      "SELECT id, preview, latest_activity_seq FROM rw_inbox_serving_v9 WHERE receiver_id = $1 ORDER BY id ASC",
      [RECEIVER_UUID],
      [
        { id: "c1", preview: "PRIVATE_TEXT_A", latest_activity_seq: "200" },
        { id: "c2", preview: "PRIVATE_TEXT_B", latest_activity_seq: "190" },
      ],
      11,
      {
        env: baseEnv,
        random: () => 0.01,
        getPool: () =>
          makeFakePool(async () => ({
            rows: [
              { id: "c2", preview: "PRIVATE_TEXT_B", latest_activity_seq: "190" },
              { id: "c1", preview: "PRIVATE_TEXT_A", latest_activity_seq: "200" },
            ],
          })),
        emitEvent: (e) => events.push(e),
        emitSettleEvent: (e) => settleEvents.push(e),
        schedule: (fn) => fn(),
      },
    );

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(primaryQueries, 0);
    assert.equal(events.length, 1);
    assert.equal(settleEvents.length, 0);
    assert.equal(events[0]!.outcome, "digest_mismatch");
    assert.equal(events[0]!.order_only_diff, true);
    assert.equal(events[0]!.diff_columns, undefined);
    assert.equal(events[0]!.seq_delta, 0);
    assert.equal(JSON.stringify(events[0]).includes("PRIVATE_TEXT"), false);
    assert.equal(getShadowSettleInFlightForTests(), 0);
  });

  it("emits initial mismatch immediately, emits settle as separate event with settle diff_columns, and distinguishes lag vs persistent diff", async () => {
    const settleEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      RISINGWAVE_SHADOW_MAX_IN_FLIGHT: "4",
      RISINGWAVE_SHADOW_SETTLE_RECHECK_ENABLED: "true",
    };

    // 1. Match must NEVER trigger settle re-check.
    const matchEvents: ShadowReadEventAttrs[] = [];
    const matchSettleEvents: ShadowReadSettleEventAttrs[] = [];
    let matchPrimaryCalls = 0;
    maybeScheduleRisingWaveShadowRead(
      makeFakePool(async () => {
        matchPrimaryCalls += 1;
        return { rows: [{ id: "1" }] };
      }),
      "SELECT id FROM rw_inbox_serving_v9 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [{ id: "1" }],
      8,
      {
        env: settleEnv,
        random: () => 0.01,
        getPool: () => makeFakePool(async () => ({ rows: [{ id: "1" }] })),
        emitEvent: (e) => matchEvents.push(e),
        emitSettleEvent: (e) => matchSettleEvents.push(e),
        schedule: (fn) => fn(),
        sleep: async () => {
          throw new Error("sleep must not run on match");
        },
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(matchPrimaryCalls, 0);
    assert.equal(matchEvents.length, 1);
    assert.equal(matchSettleEvents.length, 0);
    assert.equal(matchEvents[0]!.outcome, "match");

    // 2. Transient lag: initial mismatch emits BEFORE sleep completes; settle event resolves to match.
    const lagEvents: ShadowReadEventAttrs[] = [];
    const lagSettleEvents: ShadowReadSettleEventAttrs[] = [];
    let lagPrimaryCalls = 0;
    let lagShadowCalls = 0;
    const sleepArgs: number[] = [];
    let releaseLagSleep!: () => void;
    const settledRows = [{ id: "c1", unreadCount: 3, latestActivitySeq: "500" }];
    const lagPrimarySettlePool = makeFakePool(async () => {
      lagPrimaryCalls += 1;
      return { rows: settledRows };
    });
    maybeScheduleRisingWaveShadowRead(
      fakePrimaryPool,
      "SELECT id, unreadCount, latestActivitySeq FROM rw_inbox_serving_v9 WHERE receiver_id = $1 ORDER BY id ASC",
      [RECEIVER_UUID],
      settledRows,
      10,
      {
        env: settleEnv,
        random: () => 0.01,
        getPrimarySettlePool: () => lagPrimarySettlePool,
        getPool: () =>
          makeFakePool(async () => {
            lagShadowCalls += 1;
            if (lagShadowCalls === 1) {
              return { rows: [{ id: "c1", unreadCount: 2, latestActivitySeq: "498" }] };
            }
            return { rows: settledRows };
          }),
        emitEvent: (e) => lagEvents.push(e),
        emitSettleEvent: (e) => lagSettleEvents.push(e),
        schedule: (fn) => fn(),
        sleep: (ms) => {
          sleepArgs.push(ms);
          return new Promise<void>((resolve) => {
            releaseLagSleep = resolve;
          });
        },
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    // Initial event MUST already be emitted while settle sleep is still pending.
    assert.equal(lagEvents.length, 1);
    assert.equal(lagSettleEvents.length, 0);
    assert.equal(lagEvents[0]!.outcome, "digest_mismatch");
    assert.equal(lagEvents[0]!.order_only_diff, false);
    assert.deepEqual(lagEvents[0]!.diff_columns, ["latestActivitySeq", "unreadCount"]);
    assert.equal(lagEvents[0]!.seq_delta, -2);
    assert.equal(getShadowInFlightForTests(), 0);
    assert.equal(getShadowSettleInFlightForTests(), 1);

    releaseLagSleep();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(sleepArgs, [2_000]);
    assert.equal(lagPrimaryCalls, 1);
    assert.equal(lagShadowCalls, 2);
    assert.equal(lagEvents.length, 1);
    assert.equal(lagSettleEvents.length, 1);
    assert.equal(lagSettleEvents[0]!.initial_outcome, "digest_mismatch");
    assert.equal(lagSettleEvents[0]!.settle_outcome, "match");
    assert.equal(lagSettleEvents[0]!.receiver_id, RECEIVER_UUID);
    assert.equal(lagSettleEvents[0]!.diff_columns, undefined);
    assert.equal(typeof lagSettleEvents[0]!.settle_delay_ms, "number");
    assert.equal(getShadowInFlightForTests(), 0);
    assert.equal(getShadowSettleInFlightForTests(), 0);

    // 3. Persistent diff: walks all 5 ladder tiers (2s..120s), logs settle diff_columns + seq_delta + read seq progress (no row values), and marks only final tier settle_final=true.
    const persistEvents: ShadowReadEventAttrs[] = [];
    const persistSettleEvents: ShadowReadSettleEventAttrs[] = [];
    const persistSleepArgs: number[] = [];
    const persistPrimarySettlePool = makeFakePool(async () => ({
      rows: [{ id: "c1", unreadCount: 3, preview: "SECRET_SETTLE_A", readSeq: "900", latestActivitySeq: "955" }],
    }));
    maybeScheduleRisingWaveShadowRead(
      fakePrimaryPool,
      "SELECT id, unreadCount, preview, readSeq, latestActivitySeq FROM rw_activity_totals_v7 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [{ id: "c1", unreadCount: 3, preview: "SECRET_SETTLE_A", readSeq: "900", latestActivitySeq: "955" }],
      9,
      {
        env: settleEnv,
        random: () => 0.01,
        getPrimarySettlePool: () => persistPrimarySettlePool,
        getPool: () =>
          makeFakePool(async () => ({ rows: [{ id: "c1", unreadCount: 1, preview: "SECRET_SETTLE_A", readSeq: "900", latestActivitySeq: "950" }] })),
        emitEvent: (e) => persistEvents.push(e),
        emitSettleEvent: (e) => persistSettleEvents.push(e),
        schedule: (fn) => fn(),
        sleep: async (ms) => {
          persistSleepArgs.push(ms);
        },
      },
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(persistEvents.length, 1);
    assert.equal(persistSettleEvents.length, 5);
    assert.deepEqual(persistSettleEvents.map((e) => e.settle_tier_ms), [2_000, 10_000, 30_000, 60_000, 120_000]);
    assert.deepEqual(persistSettleEvents.map((e) => e.settle_attempt), [1, 2, 3, 4, 5]);
    assert.deepEqual(persistSettleEvents.map((e) => e.settle_final), [false, false, false, false, true]);
    assert.equal(new Set(persistSettleEvents.map((e) => e.settle_correlation_id)).size, 1);
    assert.equal(persistEvents[0]!.outcome, "digest_mismatch");
    for (const ev of persistSettleEvents) {
      assert.equal(ev.initial_outcome, "digest_mismatch");
      assert.equal(ev.settle_outcome, "digest_mismatch");
      assert.deepEqual(ev.diff_columns, ["latestActivitySeq", "unreadCount"]);
      assert.equal(ev.seq_delta, -5);
      assert.equal(ev.primary_max_read_seq, "900");
      assert.equal(ev.shadow_max_read_seq, "900");
      assert.equal(ev.primary_max_msg_seq, "955");
      assert.equal(ev.shadow_max_msg_seq, "950");
      assert.equal(JSON.stringify(ev).includes("SECRET_SETTLE_A"), false);
    }
    assert.equal(getShadowSettleInFlightForTests(), 0);
  });

  it("separates settle wait queue (cap 64, drop-on-full) from post-sleep SQL concurrency (cap 2)", async () => {
    assert.equal(MAX_SHADOW_SETTLE_PENDING, 64);
    assert.equal(MAX_SHADOW_SETTLE_IN_FLIGHT, 2);
    const settleEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      RISINGWAVE_SHADOW_MAX_IN_FLIGHT: "8",
      RISINGWAVE_SHADOW_SETTLE_RECHECK_ENABLED: "1",
    };
    const releaseSleepers: Array<() => void> = [];
    const releasePrimaryQueries: Array<() => void> = [];
    const events: ShadowReadEventAttrs[] = [];
    const settleEvents: ShadowReadSettleEventAttrs[] = [];
    let activePrimarySql = 0;
    let peakPrimarySql = 0;
    let activeShadowSettleSql = 0;
    let peakShadowSettleSql = 0;
    let totalPrimarySettleCalls = 0;

    const triggerMismatch = () => {
      let shadowCallForSample = 0;
      const samplePrimarySettlePool = makeFakePool(async () => {
        totalPrimarySettleCalls += 1;
        activePrimarySql += 1;
        peakPrimarySql = Math.max(peakPrimarySql, activePrimarySql);
        await new Promise<void>((resolve) => {
          releasePrimaryQueries.push(resolve);
        });
        activePrimarySql -= 1;
        return { rows: [{ id: "1", unreadCount: 5 }] };
      });
      return maybeScheduleRisingWaveShadowRead(
        fakePrimaryPool,
        "SELECT id, unreadCount FROM rw_activity_totals_v7 WHERE receiver_id = $1",
        [RECEIVER_UUID],
        [{ id: "1", unreadCount: 5 }],
        10,
        {
          env: settleEnv,
          random: () => 0.01,
          getPrimarySettlePool: () => samplePrimarySettlePool,
          getPool: () =>
            makeFakePool(async () => {
              shadowCallForSample += 1;
              if (shadowCallForSample === 1) {
                return { rows: [{ id: "1", unreadCount: 4 }] };
              }
              activeShadowSettleSql += 1;
              peakShadowSettleSql = Math.max(peakShadowSettleSql, activeShadowSettleSql);
              await new Promise((r) => setTimeout(r, 2));
              activeShadowSettleSql -= 1;
              return { rows: [{ id: "1", unreadCount: 5 }] };
            }),
          emitEvent: (e) => events.push(e),
          emitSettleEvent: (e) => settleEvents.push(e),
          schedule: (fn) => fn(),
          sleep: () =>
            new Promise<void>((resolve) => {
              releaseSleepers.push(resolve);
            }),
        },
      );
    };

    // 1. Burst up to 64 sleeping settle timers (sent in 8 waves of 8 within initial maxInFlight=8):
    //    none are dropped while waiting in the sleep window, and 0 settle SQL runs while sleeping.
    for (let wave = 0; wave < 8; wave += 1) {
      for (let i = 0; i < 8; i += 1) triggerMismatch();
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.equal(getShadowInFlightForTests(), 0);
    assert.equal(getShadowSettleInFlightForTests(), 64);
    assert.equal(getShadowSettleSqlInFlightForTests(), 0);
    assert.equal(releaseSleepers.length, 64);
    assert.equal(events.length, 64);
    assert.equal(settleEvents.length, 0);
    assert.equal(totalPrimarySettleCalls, 0);

    // 2. 65th mismatch when pending queue is full (64/64) drops immediately and counts dropped_in_flight.
    triggerMismatch();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(getShadowSettleInFlightForTests(), 64);
    assert.equal(releaseSleepers.length, 64);
    assert.equal(events.length, 65);
    assert.equal(settleEvents.length, 1);
    assert.equal(settleEvents[0]!.initial_outcome, "digest_mismatch");
    assert.equal(settleEvents[0]!.settle_outcome, "dropped_in_flight");
    assert.equal(settleEvents[0]!.settle_delay_ms, undefined);
    assert.equal(totalPrimarySettleCalls, 0);

    // 3. Wake all 64 sleepers at once: post-sleep SQL concurrency MUST never exceed 2.
    for (const releaseSleep of releaseSleepers) releaseSleep();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(getShadowSettleSqlInFlightForTests(), 2);
    assert.equal(activePrimarySql, 2);
    assert.equal(releasePrimaryQueries.length, 2);
    assert.ok(peakPrimarySql <= 2, `expected peak primary settle SQL <= 2, got ${peakPrimarySql}`);
    assert.ok(peakShadowSettleSql <= 2, `expected peak shadow settle SQL <= 2, got ${peakShadowSettleSql}`);

    // Drain the 64 queued SQL pairs in waves, verifying concurrency stays <= 2 throughout.
    while (releasePrimaryQueries.length > 0) {
      assert.ok(getShadowSettleSqlInFlightForTests() <= 2);
      assert.ok(activePrimarySql <= 2);
      const batch = releasePrimaryQueries.splice(0, releasePrimaryQueries.length);
      for (const releaseQuery of batch) releaseQuery();
      await new Promise((r) => setTimeout(r, 8));
    }

    assert.equal(totalPrimarySettleCalls, 64);
    assert.ok(peakPrimarySql <= 2);
    assert.ok(peakShadowSettleSql <= 2);
    assert.equal(events.length, 65);
    assert.equal(settleEvents.length, 65);
    assert.equal(
      settleEvents.filter((e) => e.settle_outcome === "dropped_in_flight").length,
      1,
    );
    assert.equal(
      settleEvents.filter((e) => e.settle_outcome === "match").length,
      64,
    );
    assert.equal(getShadowSettleSqlInFlightForTests(), 0);
    assert.equal(getShadowSettleInFlightForTests(), 0);
  });

  it("destroys client on in-flight query timeout, but releases normally when timeout wins during pool.connect()", async () => {
    const settleEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      RISINGWAVE_SHADOW_TIMEOUT_MS: "200",
      RISINGWAVE_SHADOW_SETTLE_RECHECK_ENABLED: "true",
    };

    // Case 1: query already running when timeout fires -> release(true) destroys hung socket.
    const queryTimeoutSettleEvents: ShadowReadSettleEventAttrs[] = [];
    let queryTimeoutReleaseArg: boolean | undefined;
    const hangingQueryPrimaryPool = {
      connect: async () => ({
        query: () => new Promise(() => {}),
        release: (destroy?: boolean) => {
          queryTimeoutReleaseArg = destroy;
        },
      }),
    } as unknown as pg.Pool;

    maybeScheduleRisingWaveShadowRead(
      fakePrimaryPool,
      "SELECT id, unreadCount FROM rw_activity_totals_v7 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [{ id: "1", unreadCount: 5 }],
      10,
      {
        env: settleEnv,
        random: () => 0.01,
        getPrimarySettlePool: () => hangingQueryPrimaryPool,
        getPool: () => makeFakePool(async () => ({ rows: [{ id: "1", unreadCount: 4 }] })),
        emitEvent: () => {},
        emitSettleEvent: (e) => queryTimeoutSettleEvents.push(e),
        schedule: (fn) => fn(),
        sleep: async () => {},
      },
    );

    await new Promise((r) => setTimeout(r, 260));
    assert.equal(queryTimeoutSettleEvents.length, 1);
    assert.equal(queryTimeoutSettleEvents[0]!.settle_outcome, "timeout");
    assert.equal(queryTimeoutReleaseArg, true);
    assert.equal(getShadowSettleInFlightForTests(), 0);

    // Case 2: timeout wins while pool.connect() is still waiting -> late connection
    // never ran a query and MUST be released normally (destroy !== true).
    const connectTimeoutSettleEvents: ShadowReadSettleEventAttrs[] = [];
    let resolveLateConnect!: (client: pg.PoolClient) => void;
    let lateReleaseCalled = false;
    let lateReleaseDestroyArg: boolean | undefined;
    let lateQueryCalled = false;
    const slowConnectPrimaryPool = {
      connect: () =>
        new Promise<pg.PoolClient>((resolve) => {
          resolveLateConnect = resolve;
        }),
    } as unknown as pg.Pool;

    maybeScheduleRisingWaveShadowRead(
      fakePrimaryPool,
      "SELECT id, unreadCount FROM rw_activity_totals_v7 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [{ id: "1", unreadCount: 5 }],
      10,
      {
        env: settleEnv,
        random: () => 0.01,
        getPrimarySettlePool: () => slowConnectPrimaryPool,
        getPool: () => makeFakePool(async () => ({ rows: [{ id: "1", unreadCount: 4 }] })),
        emitEvent: () => {},
        emitSettleEvent: (e) => connectTimeoutSettleEvents.push(e),
        schedule: (fn) => fn(),
        sleep: async () => {},
      },
    );

    await new Promise((r) => setTimeout(r, 260));
    assert.equal(connectTimeoutSettleEvents.length, 1);
    assert.equal(connectTimeoutSettleEvents[0]!.settle_outcome, "timeout");

    // Simulate pool.connect() completing after the timeout already won.
    resolveLateConnect({
      query: async () => {
        lateQueryCalled = true;
        return { rows: [] };
      },
      release: (destroy?: boolean) => {
        lateReleaseCalled = true;
        lateReleaseDestroyArg = destroy;
      },
    } as unknown as pg.PoolClient);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(lateQueryCalled, false);
    assert.equal(lateReleaseCalled, true);
    assert.equal(lateReleaseDestroyArg, undefined);
    assert.equal(getShadowSettleInFlightForTests(), 0);
  });

  it("instant global kill switch stops shadow reads without a deploy (sync, async, and test override)", async () => {
    const env: NodeJS.ProcessEnv = {
      RISINGWAVE_DATABASE_URL: "postgresql://u:p@old:4566/dev",
      RISINGWAVE_SHADOW_DATABASE_URL: "postgresql://u:p@new:4566/dev",
      RISINGWAVE_SHADOW_SAMPLE_RATE: "0.20",
    };
    const fakePrimary = makeFakePool(async () => ({ rows: [] }));
    let poolCalled = 0;
    let scheduled = 0;
    const events: ShadowReadEventAttrs[] = [];

    // 1. Sync test override off: skips before sampling/scheduling.
    __setRisingWaveShadowReadEnabledForTests(false);
    try {
      let randomCalled = false;
      const ok = maybeScheduleRisingWaveShadowRead(
        fakePrimary,
        "SELECT 1 FROM rw_inbox_serving_v9 WHERE receiver_id = $1",
        [RECEIVER_UUID],
        [{ id: "1" }],
        5,
        {
          env,
          random: () => {
            randomCalled = true;
            return 0.01;
          },
          getPool: () => {
            poolCalled += 1;
            return makeFakePool(async () => ({ rows: [{ id: "1" }] }));
          },
          emitEvent: (e) => events.push(e),
          schedule: (fn) => {
            scheduled += 1;
            fn();
          },
        },
      );
      assert.equal(ok, false);
      assert.equal(randomCalled, false);
      assert.equal(scheduled, 0);
      assert.equal(poolCalled, 0);
      assert.equal(events.length, 0);
    } finally {
      __setRisingWaveShadowReadEnabledForTests(null);
    }

    // 2. Sync isFlagEnabled=false: skips before scheduling or pool access.
    const syncOff = maybeScheduleRisingWaveShadowRead(
      fakePrimary,
      "SELECT 1 FROM rw_inbox_serving_v9 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [{ id: "1" }],
      5,
      {
        env,
        random: () => 0.01,
        isFlagEnabled: () => false,
        getPool: () => {
          poolCalled += 1;
          return makeFakePool(async () => ({ rows: [{ id: "1" }] }));
        },
        emitEvent: (e) => events.push(e),
        schedule: (fn) => {
          scheduled += 1;
          fn();
        },
      },
    );
    assert.equal(syncOff, false);
    assert.equal(scheduled, 0);
    assert.equal(poolCalled, 0);

    // 3. Async isFlagEnabled=false (and rejecting): never connects to shadow pool, emits nothing, releases in-flight.
    for (const check of [async () => false, async () => { throw new Error("db down"); }]) {
      const asyncOff = maybeScheduleRisingWaveShadowRead(
        fakePrimary,
        "SELECT 1 FROM rw_inbox_serving_v9 WHERE receiver_id = $1",
        [RECEIVER_UUID],
        [{ id: "1" }],
        5,
        {
          env,
          random: () => 0.01,
          isFlagEnabled: check,
          getPool: () => {
            poolCalled += 1;
            return makeFakePool(async () => ({ rows: [{ id: "1" }] }));
          },
          emitEvent: (e) => events.push(e),
          schedule: (fn) => fn(),
        },
      );
      assert.equal(asyncOff, true);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(poolCalled, 0);
      assert.equal(events.length, 0);
      assert.equal(getShadowInFlightForTests(), 0);
    }

    // 4. Async isFlagEnabled=true: executes shadow read normally.
    maybeScheduleRisingWaveShadowRead(
      fakePrimary,
      "SELECT 1 FROM rw_inbox_serving_v9 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [{ id: "1" }],
      5,
      {
        env,
        random: () => 0.01,
        isFlagEnabled: async () => true,
        getPool: () => {
          poolCalled += 1;
          return makeFakePool(async () => ({ rows: [{ id: "1" }] }));
        },
        emitEvent: (e) => events.push(e),
        schedule: (fn) => fn(),
      },
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(poolCalled, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.outcome, "match");
    assert.equal(getShadowInFlightForTests(), 0);
  });

  it("tags activity derivation shadow reads with constructed sql_shape and server_count across match, mismatch/settle, timeout, error, and dropped_in_flight", async () => {
    assert.equal(bucketShadowServerCount(1), "1");
    assert.equal(bucketShadowServerCount(2), "2_5");
    assert.equal(bucketShadowServerCount(5), "2_5");
    assert.equal(bucketShadowServerCount(6), "6_plus");
    assert.equal(bucketShadowServerCount(14), "6_plus");

    const servers1 = [SERVER_UUID];
    const servers3 = [SERVER_UUID, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "cccccccc-cccc-4ccc-8ccc-cccccccccccc"];
    const servers6 = [
      ...servers3,
      "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      "ffffffff-ffff-4fff-8fff-ffffffffffff",
    ];
    const trigger = { serverId: SERVER_UUID, targetId: "22222222-3333-4444-8555-666666666666", seq: 42 };

    const q2 = buildActivityUnreadTotalsDerivationQuery({
      userId: RECEIVER_UUID,
      serverIds: servers1,
      withReadSeq: false,
    });
    assert.equal(q2.sqlShape, "2arm");
    assert.equal(q2.serverCount, 1);
    assert.equal(q2.sql.split(/\bUNION ALL\b/).length, 2);

    const q3 = buildActivityUnreadTotalsDerivationQuery({
      userId: RECEIVER_UUID,
      serverIds: servers3,
      withReadSeq: true,
    });
    assert.equal(q3.sqlShape, "3arm");
    assert.equal(q3.serverCount, 3);
    assert.equal(q3.sql.split(/\bUNION ALL\b/).length, 3);

    const q4 = buildActivityUnreadTotalsDerivationQuery({
      userId: RECEIVER_UUID,
      serverIds: servers3,
      withReadSeq: false,
      trigger,
    });
    assert.equal(q4.sqlShape, "4arm");
    assert.equal(q4.serverCount, 3);
    assert.equal(q4.sql.split(/\bUNION ALL\b/).length, 4);

    const q5 = buildActivityUnreadTotalsDerivationQuery({
      userId: RECEIVER_UUID,
      serverIds: servers6,
      withReadSeq: true,
      trigger,
    });
    assert.equal(q5.sqlShape, "5arm");
    assert.equal(q5.serverCount, 6);
    assert.equal(q5.sql.split(/\bUNION ALL\b/).length, 5);
    assert.match(q5.sql, /t\.server_id IN \(\$2, \$3, \$4, \$5, \$6, \$7\)/);
    assert.match(q5.sql, /p\.server_id IN \(\$2, \$3, \$4, \$5, \$6, \$7\)/);
    assert.match(q5.sql, /r\.server_id IN \(\$2, \$3, \$4, \$5, \$6, \$7\)/);
    assert.match(q5.sql, /tl\.target_id = \$8/);
    assert.match(q5.sql, /i\.server_id = \$9/);
    assert.deepEqual(q5.params, [RECEIVER_UUID, ...servers6, trigger.targetId, trigger.serverId]);

    const qEmpty = buildActivityUnreadTotalsDerivationQuery({
      userId: RECEIVER_UUID,
      serverIds: [],
      withReadSeq: true,
    });
    assert.doesNotMatch(qEmpty.sql, /\bIN \(\)/);
    assert.match(qEmpty.sql, /AND FALSE/);
    assert.deepEqual(qEmpty.params, [RECEIVER_UUID]);

    const hugeServers = Array.from({ length: MAX_INLINE_ACTIVITY_SERVER_PARAMS + 1 }, (_, i) => `srv-${i}`);
    const qHuge = buildActivityUnreadTotalsDerivationQuery({
      userId: RECEIVER_UUID,
      serverIds: hugeServers,
      withReadSeq: true,
      trigger,
    });
    assert.match(qHuge.sql, /t\.server_id = ANY\(\$2\)/);
    assert.match(qHuge.sql, /r\.server_id = ANY\(\$2\)/);
    assert.match(qHuge.sql, /tl\.target_id = \$3/);
    assert.match(qHuge.sql, /i\.server_id = \$4/);
    assert.deepEqual(qHuge.params, [RECEIVER_UUID, hugeServers, trigger.targetId, trigger.serverId]);

    const env: NodeJS.ProcessEnv = {
      RISINGWAVE_DATABASE_URL: "postgresql://u:p@old:4566/dev",
      RISINGWAVE_SHADOW_DATABASE_URL: "postgresql://u:p@new:4566/dev",
      RISINGWAVE_SHADOW_SAMPLE_RATE: "1.0",
      RISINGWAVE_SHADOW_MAX_IN_FLIGHT: "1",
      RISINGWAVE_SHADOW_SETTLE_RECHECK_ENABLED: "true",
      RISINGWAVE_SHADOW_TIMEOUT_MS: "200",
    };

    const events: ShadowReadEventAttrs[] = [];
    const settleEvents: ShadowReadSettleEventAttrs[] = [];

    // 1. Timeout on 5arm / 6 servers using default metric emission as well as custom inspection.
    const beforeTimeoutCounter =
      (await risingWaveShadowActivityReadsTotal.get()).values.find(
        (v) =>
          v.labels.sql_shape === "5arm"
          && v.labels.server_count_bucket === "6_plus"
          && v.labels.outcome === "timeout",
      )?.value ?? 0;
    const beforeTimeoutHistCount =
      (await risingWaveShadowActivityDurationSeconds.get()).values.find(
        (v) =>
          v.metricName === "slock_rw_shadow_activity_duration_seconds_count"
          && v.labels.sql_shape === "5arm"
          && v.labels.server_count_bucket === "6_plus"
          && v.labels.outcome === "timeout",
      )?.value ?? 0;

    runWithShadowQueryName("channels.activity_unread_totals_batch_by_user.derivation", () =>
      runWithShadowQueryMetadata({ sqlShape: q5.sqlShape, serverCount: q5.serverCount }, () =>
        maybeScheduleRisingWaveShadowRead(
          fakePrimaryPool,
          q5.sql,
          q5.params,
          [{ arm: "total", serverId: SERVER_UUID, parentChannelId: null, unreadCount: 3, readSeq: null, mentionOnly: null }],
          35,
          {
            env,
            random: () => 0.0,
            isFlagEnabled: () => true,
            getPool: () =>
              makeFakePool(async () => {
                throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
              }),
            schedule: (fn) => fn(),
          },
        ),
      ),
    );
    await new Promise((r) => setTimeout(r, 20));

    const afterTimeoutCounter =
      (await risingWaveShadowActivityReadsTotal.get()).values.find(
        (v) =>
          v.labels.sql_shape === "5arm"
          && v.labels.server_count_bucket === "6_plus"
          && v.labels.outcome === "timeout",
      )?.value ?? 0;
    const afterTimeoutHistCount =
      (await risingWaveShadowActivityDurationSeconds.get()).values.find(
        (v) =>
          v.metricName === "slock_rw_shadow_activity_duration_seconds_count"
          && v.labels.sql_shape === "5arm"
          && v.labels.server_count_bucket === "6_plus"
          && v.labels.outcome === "timeout",
      )?.value ?? 0;
    assert.equal(afterTimeoutCounter, beforeTimeoutCounter + 1);
    assert.equal(afterTimeoutHistCount, beforeTimeoutHistCount + 1);

    // 1b. Connect timeout before query runs (4arm / 3 servers -> 2_5 bucket) increments timeout counter
    // without polluting the SQL execution duration histogram.
    const beforeConnectTimeoutCounter =
      (await risingWaveShadowActivityReadsTotal.get()).values.find(
        (v) =>
          v.labels.sql_shape === "4arm"
          && v.labels.server_count_bucket === "2_5"
          && v.labels.outcome === "timeout",
      )?.value ?? 0;
    const beforeConnectTimeoutHistCount =
      (await risingWaveShadowActivityDurationSeconds.get()).values.find(
        (v) =>
          v.metricName === "slock_rw_shadow_activity_duration_seconds_count"
          && v.labels.sql_shape === "4arm"
          && v.labels.server_count_bucket === "2_5"
          && v.labels.outcome === "timeout",
      )?.value ?? 0;
    let connectTimeoutSqlCalls = 0;

    runWithShadowQueryName("channels.activity_unread_totals_batch_by_user.derivation", () =>
      runWithShadowQueryMetadata({ sqlShape: q4.sqlShape, serverCount: q4.serverCount }, () =>
        maybeScheduleRisingWaveShadowRead(
          fakePrimaryPool,
          q4.sql,
          q4.params,
          [{ arm: "total", serverId: SERVER_UUID, parentChannelId: null, unreadCount: 1, readSeq: null, mentionOnly: null }],
          20,
          {
            env,
            random: () => 0.0,
            isFlagEnabled: () => true,
            getPool: () =>
              ({
                connect: async () => {
                  throw new Error("timeout exceeded when trying to connect");
                },
                query: async () => {
                  connectTimeoutSqlCalls += 1;
                  return { rows: [] };
                },
              }) as unknown as pg.Pool,
            schedule: (fn) => fn(),
          },
        ),
      ),
    );
    await new Promise((r) => setTimeout(r, 20));

    const afterConnectTimeoutCounter =
      (await risingWaveShadowActivityReadsTotal.get()).values.find(
        (v) =>
          v.labels.sql_shape === "4arm"
          && v.labels.server_count_bucket === "2_5"
          && v.labels.outcome === "timeout",
      )?.value ?? 0;
    const afterConnectTimeoutHistCount =
      (await risingWaveShadowActivityDurationSeconds.get()).values.find(
        (v) =>
          v.metricName === "slock_rw_shadow_activity_duration_seconds_count"
          && v.labels.sql_shape === "4arm"
          && v.labels.server_count_bucket === "2_5"
          && v.labels.outcome === "timeout",
      )?.value ?? 0;
    assert.equal(connectTimeoutSqlCalls, 0);
    assert.equal(afterConnectTimeoutCounter, beforeConnectTimeoutCounter + 1);
    assert.equal(afterConnectTimeoutHistCount, beforeConnectTimeoutHistCount);

    // 2. Mismatch + settle + dropped_in_flight on 3arm / 3 servers preserve exact server_count=3 in events.
    let releaseBlocked!: () => void;
    const blockedGate = new Promise<void>((resolve) => {
      releaseBlocked = resolve;
    });
    const primaryForSettle = makeFakePool(async () => ({
      rows: [{ arm: "total", serverId: SERVER_UUID, parentChannelId: null, unreadCount: 2, readSeq: null }],
    }));

    runWithShadowQueryName("channels.activity_unread_totals_batch_by_user.derivation", () =>
      runWithShadowQueryMetadata({ sqlShape: q3.sqlShape, serverCount: q3.serverCount }, () => {
        // First read occupies the single maxInFlight slot.
        maybeScheduleRisingWaveShadowRead(
          fakePrimaryPool,
          q3.sql,
          q3.params,
          [{ arm: "total", serverId: SERVER_UUID, parentChannelId: null, unreadCount: 1, readSeq: null }],
          18,
          {
            env,
            random: () => 0.0,
            isFlagEnabled: () => true,
            getPrimarySettlePool: () => primaryForSettle,
            getPool: () =>
              makeFakePool(async () => {
                await blockedGate;
                return {
                  rows: [{ arm: "total", serverId: SERVER_UUID, parentChannelId: null, unreadCount: 2, readSeq: null }],
                };
              }),
            emitEvent: (e) => events.push(e),
            emitSettleEvent: (e) => settleEvents.push(e),
            schedule: (fn) => fn(),
            sleep: async () => {},
          },
        );
        // Second read while maxInFlight=1 is full -> dropped_in_flight MUST still carry sql_shape and server_count.
        maybeScheduleRisingWaveShadowRead(
          primaryForSettle,
          q3.sql,
          q3.params,
          [{ arm: "total", serverId: SERVER_UUID, parentChannelId: null, unreadCount: 1, readSeq: null }],
          18,
          {
            env,
            random: () => 0.0,
            isFlagEnabled: () => true,
            emitEvent: (e) => events.push(e),
            schedule: (fn) => fn(),
          },
        );
      }),
    );

    assert.equal(events.length, 1);
    assert.equal(events[0]!.outcome, "dropped_in_flight");
    assert.equal(events[0]!.sql_shape, "3arm");
    assert.equal(events[0]!.server_count, 3);

    releaseBlocked();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(events.length, 2);
    assert.equal(events[1]!.outcome, "digest_mismatch");
    assert.equal(events[1]!.sql_shape, "3arm");
    assert.equal(events[1]!.server_count, 3);
    assert.equal(settleEvents.length, 1);
    assert.equal(settleEvents[0]!.settle_outcome, "match");
    assert.equal(settleEvents[0]!.sql_shape, "3arm");
    assert.equal(settleEvents[0]!.server_count, 3);
  });

  it("executes shadowQueryOverride (inline primary vs narrow 084 shadow) on initial read and settle recheck, and propagates variants + shadow_correlation_id without metric labels", async () => {
    const CORR_ID = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
    const servers = [SERVER_UUID, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"];
    const inlineQ = buildActivityUnreadTotalsDerivationQuery({
      userId: RECEIVER_UUID,
      serverIds: servers,
      withReadSeq: true,
      useThreadParentsView: false,
      useReadSeqView: false,
    });
    const narrowQ = buildActivityUnreadTotalsDerivationQuery({
      userId: RECEIVER_UUID,
      serverIds: servers,
      withReadSeq: true,
      useThreadParentsView: true,
      useReadSeqView: true,
    });
    assert.doesNotMatch(inlineQ.sql, /rw_activity_thread_parents_v1|rw_user_server_read_seq_v1/);
    assert.match(narrowQ.sql, /FROM rw_activity_thread_parents_v1 p/);
    assert.match(narrowQ.sql, /FROM rw_user_server_read_seq_v1 r/);

    const settleEnv: NodeJS.ProcessEnv = {
      RISINGWAVE_DATABASE_URL: "postgresql://u:p@cloud:4566/dev",
      RISINGWAVE_SHADOW_DATABASE_URL: "postgresql://u:p@self-hosted:4566/dev",
      RISINGWAVE_SHADOW_SAMPLE_RATE: "1.0",
      RISINGWAVE_SHADOW_MAX_IN_FLIGHT: "2",
      RISINGWAVE_SHADOW_SETTLE_RECHECK_ENABLED: "true",
    };

    const sink = new MemoryTraceSink();
    setDefaultTraceTracer(new BasicTracer({ sink }));
    try {
      const primaryQueries: Array<{ sql: string; values?: unknown[] }> = [];
      const shadowQueries: Array<{ sql: string; values?: unknown[] }> = [];
      const matchedRows = [
        { arm: "total", serverId: SERVER_UUID, parentChannelId: null, unreadCount: 5, readSeq: null },
        { arm: "parent", serverId: SERVER_UUID, parentChannelId: "chan-1", unreadCount: 2, readSeq: null },
        { arm: "read_seq", serverId: SERVER_UUID, parentChannelId: null, unreadCount: null, readSeq: "104" },
      ];
      const laggingShadowRows = [
        { arm: "read_seq", serverId: SERVER_UUID, parentChannelId: null, unreadCount: null, readSeq: "101" },
        { arm: "total", serverId: SERVER_UUID, parentChannelId: null, unreadCount: 4, readSeq: null },
        { arm: "parent", serverId: SERVER_UUID, parentChannelId: "chan-1", unreadCount: 2, readSeq: null },
      ];

      let shadowCall = 0;
      const primaryPool = makeFakePool(async (sql, values) => {
        primaryQueries.push({ sql, values });
        return { rows: matchedRows };
      });
      const shadowPool = makeFakePool(async (sql, values) => {
        shadowCall += 1;
        shadowQueries.push({ sql, values });
        // Initial read lags; settle recheck catches up (returned in different row order to prove order_independent match).
        return { rows: shadowCall === 1 ? laggingShadowRows : [...matchedRows].reverse() };
      });

      runWithShadowQueryName("channels.activity_unread_totals_batch_by_user.derivation", () =>
        runWithShadowQueryMetadata(
          {
            sqlShape: inlineQ.sqlShape,
            serverCount: inlineQ.serverCount,
            primarySqlVariant: "inline",
            shadowSqlVariant: "narrow",
            shadowCorrelationId: CORR_ID.toUpperCase(),
            shadowQueryOverride: { text: narrowQ.sql, values: narrowQ.params },
          },
          () =>
            maybeScheduleRisingWaveShadowRead(
              fakePrimaryPool,
              inlineQ.sql,
              inlineQ.params,
              matchedRows,
              28,
              {
                env: settleEnv,
                random: () => 0.0,
                isFlagEnabled: () => true,
                getPrimarySettlePool: () => primaryPool,
                getPool: () => shadowPool,
                schedule: (fn) => fn(),
                sleep: async () => {},
              },
            ),
        ),
      );

      await new Promise((r) => setTimeout(r, 30));

      // Initial shadow read AND settle recheck on shadow MUST run narrowQ.sql; primary settle recheck MUST run inlineQ.sql.
      assert.equal(shadowQueries.length, 2);
      assert.equal(shadowQueries[0]!.sql, narrowQ.sql);
      assert.deepEqual(shadowQueries[0]!.values, narrowQ.params);
      assert.equal(shadowQueries[1]!.sql, narrowQ.sql);
      assert.deepEqual(shadowQueries[1]!.values, narrowQ.params);
      assert.equal(primaryQueries.length, 1);
      assert.equal(primaryQueries[0]!.sql, inlineQ.sql);
      assert.deepEqual(primaryQueries[0]!.values, inlineQ.params);

      const logEvents = sink.getAllLogEvents();
      const initialLog = logEvents.find((e) => e.name === "db.risingwave.shadow_read");
      const settleLog = logEvents.find((e) => e.name === "db.risingwave.shadow_read_settle");
      assert.ok(initialLog);
      assert.equal(initialLog.attrs?.outcome, "digest_mismatch");
      assert.equal(initialLog.attrs?.comparison_mode, "order_independent");
      assert.equal(initialLog.attrs?.primary_sql_variant, "inline");
      assert.equal(initialLog.attrs?.shadow_sql_variant, "narrow");
      assert.equal(initialLog.attrs?.shadow_correlation_id, CORR_ID);
      assert.equal(initialLog.attrs?.receiver_id, RECEIVER_UUID);
      const diagnostics = JSON.parse(String(initialLog.attrs?.activity_diff_rows));
      assert.deepEqual(diagnostics, [
        {
          key: `read_seq:${SERVER_UUID}:-:-`,
          side: "both",
          primary_revision: "104",
          shadow_revision: "101",
          primary_seq: "104",
          shadow_seq: "101",
        },
        {
          key: `total:${SERVER_UUID}:-:-`,
          side: "both",
          primary_revision: "104",
          shadow_revision: "101",
          primary_seq: null,
          shadow_seq: null,
          primary_unread: 5,
          shadow_unread: 4,
        },
      ]);
      assert.equal(initialLog.attrs?.activity_diff_truncated, false);
      assert.equal(settleLog?.attrs?.activity_diff_rows, undefined);

      assert.ok(settleLog);
      assert.equal(settleLog.attrs?.initial_outcome, "digest_mismatch");
      assert.equal(settleLog.attrs?.settle_outcome, "match");
      assert.equal(settleLog.attrs?.comparison_mode, "order_independent");
      assert.equal(settleLog.attrs?.primary_sql_variant, "inline");
      assert.equal(settleLog.attrs?.shadow_sql_variant, "narrow");
      assert.equal(settleLog.attrs?.shadow_correlation_id, CORR_ID);

      // Prometheus metrics must NEVER carry shadow_correlation_id as a high-cardinality label.
      const metricSample = await risingWaveShadowActivityReadsTotal.get();
      for (const sample of metricSample.values) {
        assert.equal("shadow_correlation_id" in sample.labels, false);
      }
    } finally {
      setDefaultTraceTracer(null);
    }
  });

  it("suppresses shadowQueryOverride when sameTargetTest is true OR main-read target is alternate, and rejects non-SELECT overrides", async () => {
    const inlineSql = "SELECT arm, unread_count FROM rw_inbox_serving_v9 WHERE receiver_id = $1";
    const narrowSql = "SELECT arm, unread_count FROM rw_activity_thread_parents_v1 WHERE receiver_id = $1";

    // 1. sameTargetTest === true (staging same-URL test): executes inlineSql on shadow (initial + settle) and reports shadow_sql_variant="inline".
    const sameUrl = "postgresql://slock_serving:pw@rw-staging:4566/dev";
    const stagingSameEnv: NodeJS.ProcessEnv = {
      DEPLOYMENT_ENV: "staging",
      RISINGWAVE_DATABASE_URL: sameUrl,
      RISINGWAVE_SHADOW_DATABASE_URL: sameUrl,
      RISINGWAVE_SHADOW_ALLOW_SAME_URL_STAGING: "1",
      RISINGWAVE_SHADOW_SAMPLE_RATE: "1.0",
      RISINGWAVE_SHADOW_SETTLE_RECHECK_ENABLED: "true",
    };
    const sameTargetShadowSqls: string[] = [];
    const sameEvents: ShadowReadEventAttrs[] = [];
    const sameSettleEvents: ShadowReadSettleEventAttrs[] = [];

    runWithShadowQueryMetadata(
      {
        sqlShape: "2arm",
        serverCount: 1,
        primarySqlVariant: "inline",
        shadowSqlVariant: "narrow",
        shadowCorrelationId: "not-a-valid-uuid",
        shadowQueryOverride: { text: narrowSql, values: [RECEIVER_UUID] },
      },
      () =>
        maybeScheduleRisingWaveShadowRead(
          fakePrimaryPool,
          inlineSql,
          [RECEIVER_UUID],
          [{ arm: "parent", unread_count: 3 }],
          10,
          {
            env: stagingSameEnv,
            random: () => 0.0,
            isFlagEnabled: () => true,
            getPrimarySettlePool: () => makeFakePool(async () => ({ rows: [{ arm: "parent", unread_count: 3 }] })),
            getPool: () =>
              makeFakePool(async (sql) => {
                sameTargetShadowSqls.push(sql);
                return { rows: [{ arm: "parent", unread_count: sameTargetShadowSqls.length === 1 ? 2 : 3 }] };
              }),
            emitEvent: (e) => sameEvents.push(e),
            emitSettleEvent: (e) => sameSettleEvents.push(e),
            schedule: (fn) => fn(),
            sleep: async () => {},
          },
        ),
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(sameTargetShadowSqls, [inlineSql, inlineSql]);
    assert.equal(sameEvents[0]!.same_target_test, true);
    assert.equal(sameEvents[0]!.primary_sql_variant, "inline");
    assert.equal(sameEvents[0]!.shadow_sql_variant, "inline");
    assert.equal(sameEvents[0]!.shadow_correlation_id, undefined, "invalid UUID correlation IDs are dropped");
    assert.equal(sameSettleEvents[0]!.same_target_test, true);
    assert.equal(sameSettleEvents[0]!.primary_sql_variant, "inline");
    assert.equal(sameSettleEvents[0]!.shadow_sql_variant, "inline");
    assert.equal(sameSettleEvents[0]!.settle_outcome, "match");

    // 2. main-read target === "alternate": defense-in-depth suppresses shadowQueryOverride.
    __testRisingWaveReadTarget.set("alternate");
    try {
      const altEnv: NodeJS.ProcessEnv = {
        ...baseEnv,
        RISINGWAVE_ALTERNATE_DATABASE_URL: "postgresql://u:p@new:4566/dev",
        RISINGWAVE_SHADOW_SAMPLE_RATE: "1.0",
      };
      const altShadowSqls: string[] = [];
      const altEvents: ShadowReadEventAttrs[] = [];
      runWithShadowQueryMetadata(
        {
          primarySqlVariant: "narrow",
          shadowSqlVariant: "narrow",
          shadowQueryOverride: { text: "SELECT 'should_not_run' FROM rw_activity_thread_parents_v1", values: [] },
        },
        () =>
          maybeScheduleRisingWaveShadowRead(
            fakePrimaryPool,
            narrowSql,
            [RECEIVER_UUID],
            [{ arm: "parent", unread_count: 1 }],
            7,
            {
              env: altEnv,
              random: () => 0.0,
              isFlagEnabled: () => true,
              getPool: () =>
                makeFakePool(async (sql) => {
                  altShadowSqls.push(sql);
                  return { rows: [{ arm: "parent", unread_count: 1 }] };
                }),
              emitEvent: (e) => altEvents.push(e),
              schedule: (fn) => fn(),
            },
          ),
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(altShadowSqls, [narrowSql]);
      assert.equal(altEvents[0]!.primary_sql_variant, "narrow");
      assert.equal(altEvents[0]!.shadow_sql_variant, "narrow");

      // 2b. Pinned primaryReadTarget="env" overrides a mid-flight flip to "alternate":
      // if the primary read ran on the "env" pool and currentRisingWaveReadTarget() flipped
      // to "alternate" before the primary query finished, shadow read still honors shadowQueryOverride.
      const flippedToAltShadowSqls: string[] = [];
      const flippedToAltEvents: ShadowReadEventAttrs[] = [];
      runWithShadowQueryMetadata(
        {
          primaryReadTarget: "env",
          primarySqlVariant: "inline",
          shadowSqlVariant: "narrow",
          shadowQueryOverride: { text: narrowSql, values: [RECEIVER_UUID] },
        },
        () =>
          maybeScheduleRisingWaveShadowRead(
            fakePrimaryPool,
            inlineSql,
            [RECEIVER_UUID],
            [{ arm: "parent", unread_count: 1 }],
            7,
            {
              env: altEnv,
              random: () => 0.0,
              isFlagEnabled: () => true,
              getPool: () =>
                makeFakePool(async (sql) => {
                  flippedToAltShadowSqls.push(sql);
                  return { rows: [{ arm: "parent", unread_count: 1 }] };
                }),
              emitEvent: (e) => flippedToAltEvents.push(e),
              schedule: (fn) => fn(),
            },
          ),
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(flippedToAltShadowSqls, [narrowSql]);
      assert.equal(flippedToAltEvents[0]!.primary_sql_variant, "inline");
      assert.equal(flippedToAltEvents[0]!.shadow_sql_variant, "narrow");

      // 2c. Pinned primaryReadTarget="alternate" overrides a mid-flight flip back to "env":
      // suppresses shadowQueryOverride even after currentRisingWaveReadTarget() resets to "env".
      __testRisingWaveReadTarget.set("env");
      const flippedToEnvShadowSqls: string[] = [];
      runWithShadowQueryMetadata(
        {
          primaryReadTarget: "alternate",
          primarySqlVariant: "narrow",
          shadowSqlVariant: "narrow",
          shadowQueryOverride: { text: "SELECT 'should_not_run' FROM rw_activity_thread_parents_v1", values: [] },
        },
        () =>
          maybeScheduleRisingWaveShadowRead(
            fakePrimaryPool,
            narrowSql,
            [RECEIVER_UUID],
            [{ arm: "parent", unread_count: 1 }],
            7,
            {
              env: altEnv,
              random: () => 0.0,
              isFlagEnabled: () => true,
              getPool: () =>
                makeFakePool(async (sql) => {
                  flippedToEnvShadowSqls.push(sql);
                  return { rows: [{ arm: "parent", unread_count: 1 }] };
                }),
              emitEvent: () => {},
              schedule: (fn) => fn(),
            },
          ),
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(flippedToEnvShadowSqls, [narrowSql]);
    } finally {
      __testRisingWaveReadTarget.reset();
    }

    // 3. Read-only guard: non-SELECT shadowQueryOverride is stripped and falls back safely to primary SELECT.
    const guardShadowSqls: string[] = [];
    runWithShadowQueryMetadata(
      {
        primarySqlVariant: "inline",
        shadowQueryOverride: { text: "DELETE FROM rw_activity_thread_parents_v1", values: [] },
      },
      () =>
        maybeScheduleRisingWaveShadowRead(
          fakePrimaryPool,
          inlineSql,
          [RECEIVER_UUID],
          [],
          5,
          {
            env: { ...baseEnv, RISINGWAVE_SHADOW_SAMPLE_RATE: "1.0" },
            random: () => 0.0,
            isFlagEnabled: () => true,
            getPool: () =>
              makeFakePool(async (sql) => {
                guardShadowSqls.push(sql);
                return { rows: [] };
              }),
            emitEvent: () => {},
            schedule: (fn) => fn(),
          },
        ),
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(guardShadowSqls, [inlineSql]);
  });

  it("walks settle ladder (2s->10s->30s->60s->120s), stops at first matching tier, records 5-arm raw values + channel message progress, and never borrows from the user primaryPool", async () => {
    const PARENT_UUID = "cccccccc-1111-4222-8333-444444444444";
    const TRIGGER_TARGET_UUID = "dddddddd-1111-4222-8333-444444444444";
    const trigger = { serverId: SERVER_UUID, targetId: TRIGGER_TARGET_UUID, seq: 88123 };

    const inline5 = buildActivityUnreadTotalsDerivationQuery({
      userId: RECEIVER_UUID,
      serverIds: [SERVER_UUID],
      withReadSeq: true,
      trigger,
      useThreadParentsView: false,
      useReadSeqView: false,
    });
    const narrow5 = buildActivityUnreadTotalsDerivationQuery({
      userId: RECEIVER_UUID,
      serverIds: [SERVER_UUID],
      withReadSeq: true,
      trigger,
      useThreadParentsView: true,
      useReadSeqView: true,
    });

    const settleEnv: NodeJS.ProcessEnv = {
      RISINGWAVE_DATABASE_URL: "postgresql://u:p@127.0.0.1:1/cloud_primary",
      RISINGWAVE_SHADOW_DATABASE_URL: "postgresql://u:p@127.0.0.1:1/self_hosted_shadow",
      RISINGWAVE_SHADOW_SAMPLE_RATE: "1.0",
      RISINGWAVE_SHADOW_MAX_IN_FLIGHT: "4",
      RISINGWAVE_SHADOW_SETTLE_RECHECK_ENABLED: "true",
    };

    // Real pg.Pool representing the user-serving Cloud primaryPool: connect() MUST NEVER be called.
    const realUserPrimaryPool = new pg.Pool({
      connectionString: "postgresql://u:p@127.0.0.1:1/user_primary_never_touch",
      max: 5,
    });
    let userPrimaryConnectCalls = 0;
    realUserPrimaryPool.connect = (async () => {
      userPrimaryConnectCalls += 1;
      throw new Error("settle must NEVER borrow from the user-serving primaryPool");
    }) as unknown as typeof realUserPrimaryPool.connect;

    const fullPrimary5Arm = [
      { arm: "total", serverId: SERVER_UUID, parentChannelId: null, unreadCount: 7, readSeq: null, mentionOnly: null },
      { arm: "parent", serverId: SERVER_UUID, parentChannelId: PARENT_UUID, unreadCount: 3, readSeq: null, mentionOnly: null },
      { arm: "read_seq", serverId: SERVER_UUID, parentChannelId: null, unreadCount: null, readSeq: "50000", mentionOnly: null },
      { arm: "trigger_latest", serverId: null, parentChannelId: null, unreadCount: null, readSeq: "88123", mentionOnly: null },
      { arm: "trigger_row", serverId: null, parentChannelId: PARENT_UUID, unreadCount: null, readSeq: "88100", mentionOnly: false },
    ];
    // Equal read_seq ("50000") on both sides, while shadow lags on message ingestion at t=0, t=2s, t=10s, then converges at t=30s (attempt 3)!
    const laggingShadowAt2s = [
      { arm: "total", serverId: SERVER_UUID, parentChannelId: null, unreadCount: 6, readSeq: null, mentionOnly: null },
      { arm: "parent", serverId: SERVER_UUID, parentChannelId: PARENT_UUID, unreadCount: 2, readSeq: null, mentionOnly: null },
      { arm: "read_seq", serverId: SERVER_UUID, parentChannelId: null, unreadCount: null, readSeq: "50000", mentionOnly: null },
      { arm: "trigger_latest", serverId: null, parentChannelId: null, unreadCount: null, readSeq: "88120", mentionOnly: null },
    ];
    const laggingShadowAt10s = [
      { arm: "total", serverId: SERVER_UUID, parentChannelId: null, unreadCount: 6, readSeq: null, mentionOnly: null },
      { arm: "parent", serverId: SERVER_UUID, parentChannelId: PARENT_UUID, unreadCount: 2, readSeq: null, mentionOnly: null },
      { arm: "read_seq", serverId: SERVER_UUID, parentChannelId: null, unreadCount: null, readSeq: "50000", mentionOnly: null },
      { arm: "trigger_latest", serverId: null, parentChannelId: null, unreadCount: null, readSeq: "88122", mentionOnly: null },
      { arm: "trigger_row", serverId: null, parentChannelId: PARENT_UUID, unreadCount: null, readSeq: "88100", mentionOnly: true },
    ];

    let isolatedPrimaryCalls = 0;
    let shadowMainCalls = 0;
    let progressSqlCalls = 0;
    const isolatedPrimarySettlePool = makeFakePool(async (sql) => {
      if (sql.includes('"progressKind"')) {
        progressSqlCalls += 1;
        return {
          rows: [
            { progressKind: "server_msg", scopeId: SERVER_UUID, subScopeId: null, maxSeq: "88123" },
            { progressKind: "parent_msg", scopeId: SERVER_UUID, subScopeId: PARENT_UUID, maxSeq: "88123" },
            { progressKind: "channel_latest", scopeId: PARENT_UUID, subScopeId: null, maxSeq: "88050" },
            { progressKind: "channel_latest", scopeId: TRIGGER_TARGET_UUID, subScopeId: null, maxSeq: "88123" },
          ],
        };
      }
      isolatedPrimaryCalls += 1;
      return { rows: fullPrimary5Arm };
    });

    const shadowPool = makeFakePool(async (sql) => {
      if (sql.includes('"progressKind"')) {
        progressSqlCalls += 1;
        const lagSeq = shadowMainCalls <= 2 ? "88120" : "88122";
        return {
          rows: [
            { progressKind: "server_msg", scopeId: SERVER_UUID, subScopeId: null, maxSeq: lagSeq },
            { progressKind: "parent_msg", scopeId: SERVER_UUID, subScopeId: PARENT_UUID, maxSeq: lagSeq },
            { progressKind: "channel_latest", scopeId: PARENT_UUID, subScopeId: null, maxSeq: "88050" },
            { progressKind: "channel_latest", scopeId: TRIGGER_TARGET_UUID, subScopeId: null, maxSeq: lagSeq },
          ],
        };
      }
      shadowMainCalls += 1;
      if (shadowMainCalls === 1 || shadowMainCalls === 2) return { rows: laggingShadowAt2s };
      if (shadowMainCalls === 3) return { rows: laggingShadowAt10s };
      return { rows: fullPrimary5Arm };
    });

    const initialEvents: ShadowReadEventAttrs[] = [];
    const settleEvents: ShadowReadSettleEventAttrs[] = [];
    const sleepSteps: number[] = [];
    const sqlSlotsDuringSleep: number[] = [];

    try {
      runWithShadowQueryName("channels.activity_unread_totals_batch_by_user.derivation", () =>
        runWithShadowQueryMetadata(
          {
            sqlShape: inline5.sqlShape,
            serverCount: inline5.serverCount,
            primarySqlVariant: "inline",
            shadowSqlVariant: "narrow",
            shadowCorrelationId: "77777777-8888-4999-8aaa-bbbbbbbbbbbb",
            shadowQueryOverride: { text: narrow5.sql, values: narrow5.params },
          },
          () =>
            maybeScheduleRisingWaveShadowRead(
              realUserPrimaryPool,
              inline5.sql,
              inline5.params,
              fullPrimary5Arm,
              15,
              {
                env: settleEnv,
                random: () => 0.0,
                isFlagEnabled: () => true,
                getPool: () => shadowPool,
                getPrimarySettlePool: () => isolatedPrimarySettlePool,
                emitEvent: (e) => initialEvents.push(e),
                emitSettleEvent: (e) => settleEvents.push(e),
                schedule: (fn) => fn(),
                sleep: async (ms) => {
                  sleepSteps.push(ms);
                  // SQL concurrency slot MUST be released before sleeping for any ladder step!
                  sqlSlotsDuringSleep.push(getShadowSettleSqlInFlightForTests());
                },
              },
            ),
        ),
      );

      await new Promise((r) => setTimeout(r, 40));

      assert.equal(userPrimaryConnectCalls, 0, "user primaryPool must NEVER be touched by settle re-reads");
      assert.deepEqual(sqlSlotsDuringSleep, [0, 0, 0]);
      // Stopped at 30s tier (2_000, +8_000=10s, +20_000=30s) without running 60s or 120s!
      assert.equal(sleepSteps.length, 3);
      assert.equal(sleepSteps[0], 2_000);
      assert.ok(sleepSteps[1]! <= 8_000 && sleepSteps[1]! >= 7_900);
      assert.ok(sleepSteps[2]! <= 20_000 && sleepSteps[2]! >= 19_900);
      assert.equal(isolatedPrimaryCalls, 3);
      assert.equal(shadowMainCalls, 4); // 1 initial + 3 ladder steps (2s, 10s, 30s)
      assert.equal(progressSqlCalls, 4); // 2 pools × 2 mismatching settle steps (2s and 10s; 0 on 30s match!)

      assert.equal(settleEvents.length, 3);
      assert.deepEqual(settleEvents.map((e) => e.settle_tier_ms), [2_000, 10_000, 30_000]);
      assert.deepEqual(settleEvents.map((e) => e.settle_attempt), [1, 2, 3]);
      assert.deepEqual(settleEvents.map((e) => e.settle_final), [false, false, true]);
      assert.deepEqual(settleEvents.map((e) => e.settle_outcome), ["row_count_mismatch", "digest_mismatch", "match"]);

      // Attempt 1 (2s): equal read_seq ("50000"), missing trigger_row on shadow, raw unreadCount + channel max msg seqs recorded!
      const tier2sRows = JSON.parse(settleEvents[0]!.activity_diff_rows!);
      assert.deepEqual(
        tier2sRows.map((r: { key: string }) => r.key.split(":")[0]),
        ["trigger_latest", "trigger_row", "total", "parent"],
      );
      const total2s = tier2sRows.find((r: { key: string }) => r.key.startsWith("total:"));
      assert.equal(total2s.primary_revision, "50000");
      assert.equal(total2s.shadow_revision, "50000");
      assert.equal(total2s.primary_unread, 7);
      assert.equal(total2s.shadow_unread, 6);
      assert.equal(total2s.primary_server_max_msg_seq, "88123");
      assert.equal(total2s.shadow_server_max_msg_seq, "88120");

      const parent2s = tier2sRows.find((r: { key: string }) => r.key.startsWith("parent:"));
      assert.equal(parent2s.primary_unread, 3);
      assert.equal(parent2s.shadow_unread, 2);
      assert.equal(parent2s.primary_parent_max_msg_seq, "88123");
      assert.equal(parent2s.shadow_parent_max_msg_seq, "88120");
      assert.equal(parent2s.primary_channel_max_msg_seq, "88050");

      const triggerRow2s = tier2sRows.find((r: { key: string }) => r.key.startsWith("trigger_row:"));
      assert.equal(triggerRow2s.side, "primary");
      assert.equal(triggerRow2s.primary_seq, "88100");
      assert.equal(triggerRow2s.shadow_seq, null);
      assert.equal(triggerRow2s.primary_mention_only, false);
      assert.equal(triggerRow2s.primary_parent, PARENT_UUID);
      assert.equal(triggerRow2s.primary_channel_max_msg_seq, "88123");
      assert.equal(triggerRow2s.shadow_channel_max_msg_seq, "88120");

      assert.equal(settleEvents[0]!.primary_max_read_seq, "88100");
      assert.equal(settleEvents[0]!.shadow_max_read_seq, "50000");
      assert.equal(settleEvents[0]!.primary_max_msg_seq, "88123");
      assert.equal(settleEvents[0]!.shadow_max_msg_seq, "88120");

      // Attempt 2 (10s): trigger_row present on both sides with mentionOnly false vs true!
      const tier10sRows = JSON.parse(settleEvents[1]!.activity_diff_rows!);
      const triggerRow10s = tier10sRows.find((r: { key: string }) => r.key.startsWith("trigger_row:"));
      assert.equal(triggerRow10s.side, "both");
      assert.equal(triggerRow10s.primary_mention_only, false);
      assert.equal(triggerRow10s.shadow_mention_only, true);

      // Attempt 3 (30s): match! Still records both sides' read & trigger_latest message progress.
      assert.equal(settleEvents[2]!.activity_diff_rows, undefined);
      assert.equal(settleEvents[2]!.primary_max_read_seq, "88100");
      assert.equal(settleEvents[2]!.shadow_max_read_seq, "88100");
      assert.equal(settleEvents[2]!.primary_max_msg_seq, "88123");
      assert.equal(settleEvents[2]!.shadow_max_msg_seq, "88123");

      // Also verify default production fallback (no getPrimarySettlePool override) creates a separate bounded pool (max=2) and NEVER calls realUserPrimaryPool.connect!
      let defaultSettleAttempted = false;
      maybeScheduleRisingWaveShadowRead(
        realUserPrimaryPool,
        "SELECT id FROM rw_activity_totals_v7 WHERE receiver_id = $1",
        [RECEIVER_UUID],
        [{ id: "1" }],
        5,
        {
          env: settleEnv,
          random: () => 0.0,
          isFlagEnabled: () => true,
          getPool: () => makeFakePool(async () => ({ rows: [{ id: "2" }] })),
          emitEvent: () => {},
          emitSettleEvent: () => {
            defaultSettleAttempted = true;
          },
          schedule: (fn) => fn(),
          sleep: async () => {},
        },
      );
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(userPrimaryConnectCalls, 0, "default production path must instantiate isolated _primarySettlePool");
      const createdPrimarySettlePool = getPrimarySettlePoolForTests();
      assert.ok(createdPrimarySettlePool);
      assert.notEqual(createdPrimarySettlePool, realUserPrimaryPool);
      assert.equal(createdPrimarySettlePool.options.max, 2);
      assert.equal(isRisingWaveShadowPool(createdPrimarySettlePool), true);
      assert.equal(defaultSettleAttempted, true);
      assert.equal(
        maybeScheduleRisingWaveShadowRead(createdPrimarySettlePool, "SELECT 1 FROM rw_activity_totals_v7", [], [], 1, {
          env: settleEnv,
          random: () => 0,
        }),
        false,
        "queries on _primarySettlePool must never re-enter shadow read scheduling",
      );

      // Missing primary URL (and no getPrimarySettlePool override) MUST skip settle cleanly with reason and NEVER touch primaryPool!
      const missingUrlSettleEvents: ShadowReadSettleEventAttrs[] = [];
      let missingUrlSleepCalls = 0;
      const plainForbiddenPrimaryPool = {
        connect: async () => {
          userPrimaryConnectCalls += 1;
          throw new Error("missing-URL branch must NEVER fall back to primaryPool");
        },
      } as unknown as pg.Pool;
      maybeScheduleRisingWaveShadowRead(
        plainForbiddenPrimaryPool,
        "SELECT id FROM rw_activity_totals_v7 WHERE receiver_id = $1",
        [RECEIVER_UUID],
        [{ id: "1" }],
        5,
        {
          env: {
            RISINGWAVE_SHADOW_DATABASE_URL: "postgresql://u:p@127.0.0.1:1/self_hosted_shadow",
            RISINGWAVE_SHADOW_SAMPLE_RATE: "1.0",
            RISINGWAVE_SHADOW_SETTLE_RECHECK_ENABLED: "true",
          },
          random: () => 0.0,
          isFlagEnabled: () => true,
          getPool: () => makeFakePool(async () => ({ rows: [{ id: "2" }] })),
          emitEvent: () => {},
          emitSettleEvent: (e) => missingUrlSettleEvents.push(e),
          schedule: (fn) => fn(),
          sleep: async () => {
            missingUrlSleepCalls += 1;
          },
        },
      );
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(userPrimaryConnectCalls, 0, "missing primary URL must never fall back to primaryPool");
      assert.equal(missingUrlSleepCalls, 0, "skipped settle must not occupy sleep queue");
      assert.equal(missingUrlSettleEvents.length, 1);
      assert.equal(missingUrlSettleEvents[0]!.settle_outcome, "skipped");
      assert.equal(missingUrlSettleEvents[0]!.settle_skip_reason, "missing_primary_settle_url");
      assert.equal(missingUrlSettleEvents[0]!.settle_attempt, 1);
      assert.equal(missingUrlSettleEvents[0]!.settle_tier_ms, 2_000);
      assert.equal(missingUrlSettleEvents[0]!.settle_final, true);
      assert.equal(getShadowSettleInFlightForTests(), 0);
    } finally {
      await closeRisingWaveShadowPool();
      await realUserPrimaryPool.end().catch(() => {});
    }
    assert.equal(getPrimarySettlePoolForTests(), null);
    assert.equal(buildActivityProgressQuery(undefined, undefined, []), null);
  });
});
