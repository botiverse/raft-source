import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type pg from "pg";
import {
  __setRisingWaveShadowReadEnabledForTests,
  compareShadowRows,
  extractInboxFilterFromParams,
  extractReceiverIdFromParams,
  getRisingWaveShadowConfig,
  getShadowInFlightForTests,
  getShadowSettleInFlightForTests,
  hasTopLevelOrderBy,
  inferShadowQueryName,
  maybeScheduleRisingWaveShadowRead,
  runWithShadowQueryName,
  type ShadowReadEventAttrs,
  type ShadowReadSettleEventAttrs,
} from "./risingwaveShadow";
import { buildRisingWaveInboxItemsServingQuery } from "../services/channelService";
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

  it("clamps sample rate (<=50%), poolMax (<=2), maxInFlight (<=8), and timeoutMs (<=2000)", () => {
    const cfg = getRisingWaveShadowConfig({
      RISINGWAVE_DATABASE_URL: "postgresql://u:p@old:4566/dev",
      RISINGWAVE_SHADOW_DATABASE_URL: "postgresql://u:p@new:4566/dev",
      RISINGWAVE_SHADOW_SAMPLE_RATE: "0.95",
      RISINGWAVE_SHADOW_POOL_MAX: "20",
      RISINGWAVE_SHADOW_MAX_IN_FLIGHT: "100",
      RISINGWAVE_SHADOW_TIMEOUT_MS: "30000",
    });
    assert.deepEqual(cfg, {
      databaseUrl: "postgresql://u:p@new:4566/dev",
      sampleRate: 0.5,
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

  it("snapshots primary row hashes synchronously so caller in-place mutations after scheduling still match", async () => {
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
    maybeScheduleRisingWaveShadowRead(
      makeFakePool(async () => {
        lagPrimaryCalls += 1;
        return { rows: settledRows };
      }),
      "SELECT id, unreadCount, latestActivitySeq FROM rw_inbox_serving_v9 WHERE receiver_id = $1 ORDER BY id ASC",
      [RECEIVER_UUID],
      settledRows,
      10,
      {
        env: settleEnv,
        random: () => 0.01,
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

    // 3. Persistent diff: stays digest_mismatch after settle AND logs settle diff_columns + seq_delta (no row values).
    const persistEvents: ShadowReadEventAttrs[] = [];
    const persistSettleEvents: ShadowReadSettleEventAttrs[] = [];
    maybeScheduleRisingWaveShadowRead(
      makeFakePool(async () => ({ rows: [{ id: "c1", unreadCount: 3, preview: "SECRET_SETTLE_A", readSeq: "900" }] })),
      "SELECT id, unreadCount, preview, readSeq FROM rw_activity_totals_v7 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [{ id: "c1", unreadCount: 3, preview: "SECRET_SETTLE_A", readSeq: "900" }],
      9,
      {
        env: settleEnv,
        random: () => 0.01,
        getPool: () =>
          makeFakePool(async () => ({ rows: [{ id: "c1", unreadCount: 1, preview: "SECRET_SETTLE_A", readSeq: "900" }] })),
        emitEvent: (e) => persistEvents.push(e),
        emitSettleEvent: (e) => persistSettleEvents.push(e),
        schedule: (fn) => fn(),
        sleep: async () => {},
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(persistEvents.length, 1);
    assert.equal(persistSettleEvents.length, 1);
    assert.equal(persistEvents[0]!.outcome, "digest_mismatch");
    assert.equal(persistSettleEvents[0]!.initial_outcome, "digest_mismatch");
    assert.equal(persistSettleEvents[0]!.settle_outcome, "digest_mismatch");
    assert.deepEqual(persistSettleEvents[0]!.diff_columns, ["unreadCount"]);
    assert.equal(persistSettleEvents[0]!.seq_delta, 0);
    assert.equal(JSON.stringify(persistSettleEvents[0]).includes("SECRET_SETTLE_A"), false);
    assert.equal(getShadowSettleInFlightForTests(), 0);
  });

  it("enforces hard settle in-flight cap of 2 with drop-on-full (never queues)", async () => {
    const settleEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      RISINGWAVE_SHADOW_MAX_IN_FLIGHT: "8",
      RISINGWAVE_SHADOW_SETTLE_RECHECK_ENABLED: "1",
    };
    const releaseSleepers: Array<() => void> = [];
    const events: ShadowReadEventAttrs[] = [];
    const settleEvents: ShadowReadSettleEventAttrs[] = [];
    let primarySettleCalls = 0;

    const triggerMismatch = () =>
      maybeScheduleRisingWaveShadowRead(
        makeFakePool(async () => {
          primarySettleCalls += 1;
          return { rows: [{ id: "1", unreadCount: 5 }] };
        }),
        "SELECT id, unreadCount FROM rw_activity_totals_v7 WHERE receiver_id = $1",
        [RECEIVER_UUID],
        [{ id: "1", unreadCount: 5 }],
        10,
        {
          env: settleEnv,
          random: () => 0.01,
          getPool: () => makeFakePool(async () => ({ rows: [{ id: "1", unreadCount: 4 }] })),
          emitEvent: (e) => events.push(e),
          emitSettleEvent: (e) => settleEvents.push(e),
          schedule: (fn) => fn(),
          sleep: () =>
            new Promise<void>((resolve) => {
              releaseSleepers.push(resolve);
            }),
        },
      );

    triggerMismatch();
    triggerMismatch();
    // Wait for both initial shadow reads to finish and enter the settle wait (2 slots occupied).
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(getShadowInFlightForTests(), 0);
    assert.equal(getShadowSettleInFlightForTests(), 2);
    assert.equal(releaseSleepers.length, 2);
    assert.equal(events.length, 2);
    assert.equal(settleEvents.length, 0);

    // 3rd mismatch MUST emit initial event and drop settle immediately without sleeping or querying primary.
    triggerMismatch();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(getShadowSettleInFlightForTests(), 2);
    assert.equal(releaseSleepers.length, 2);
    assert.equal(events.length, 3);
    assert.equal(settleEvents.length, 1);
    assert.equal(settleEvents[0]!.initial_outcome, "digest_mismatch");
    assert.equal(settleEvents[0]!.settle_outcome, "dropped_in_flight");
    assert.equal(settleEvents[0]!.settle_delay_ms, undefined);
    assert.equal(primarySettleCalls, 0);

    // Release the 2 in-flight settles; both finish cleanly and counter returns to 0.
    for (const release of releaseSleepers) release();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(primarySettleCalls, 2);
    assert.equal(events.length, 3);
    assert.equal(settleEvents.length, 3);
    assert.equal(settleEvents[1]!.settle_outcome, "digest_mismatch");
    assert.equal(settleEvents[2]!.settle_outcome, "digest_mismatch");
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
      hangingQueryPrimaryPool,
      "SELECT id, unreadCount FROM rw_activity_totals_v7 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [{ id: "1", unreadCount: 5 }],
      10,
      {
        env: settleEnv,
        random: () => 0.01,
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
      slowConnectPrimaryPool,
      "SELECT id, unreadCount FROM rw_activity_totals_v7 WHERE receiver_id = $1",
      [RECEIVER_UUID],
      [{ id: "1", unreadCount: 5 }],
      10,
      {
        env: settleEnv,
        random: () => 0.01,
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
});
