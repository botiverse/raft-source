import { EventEmitter } from "node:events";
import { strict as assert } from "node:assert";
import { vi } from "vitest";
import type pg from "pg";
import * as shadow from "./risingwaveShadow";
import {
  asRisingWaveOverload,
  asRisingWaveReadError,
  closeRisingWavePool,
  DEFAULT_RISINGWAVE_CONNECTION_TIMEOUT_MS,
  DEFAULT_RISINGWAVE_IDLE_TIMEOUT_MS,
  DEFAULT_RISINGWAVE_POOL_MIN,
  getRisingWaveConnectionTimeoutMillis,
  getRisingWaveInboxRfc056ServingMode,
  getRisingWavePool,
  getRisingWavePoolWithTarget,
  isMissingRelationError,
  queryRisingWave,
  RISINGWAVE_RETIRED_POOL_DRAIN_DELAY_MS,
  withUnreachableProbe,
  RisingWaveNotConfiguredError,
  RisingWaveOverloadedError,
  RisingWaveReadError,
  UNIFIED_CHAIN_VIEWS,
  UnifiedChainViewUnavailableError,
  withUnifiedChainTransition,
  __testRisingWavePool,
  __testUnifiedChainTransition,
} from "./risingwave";
import { refreshRisingWaveReadTarget, __testRisingWaveReadTarget } from "./risingwaveReadTarget";
import { risingWaveInboxFailureAttrs } from "../tracing/risingWaveInboxTrace";
import { dbQueryDuration, dbQueryErrorsTotal } from "../metrics";

test("RisingWave connection timeout defaults to a bounded fail-soft value", () => {
  assert.equal(DEFAULT_RISINGWAVE_CONNECTION_TIMEOUT_MS, 2_500);
  assert.equal(getRisingWaveConnectionTimeoutMillis({}), 2_500);
  assert.equal(getRisingWaveConnectionTimeoutMillis({ RISINGWAVE_CONNECTION_TIMEOUT_MS: "750" }), 750);
  assert.equal(getRisingWaveConnectionTimeoutMillis({ RISINGWAVE_CONNECTION_TIMEOUT_MS: "100" }), 250);
  assert.equal(getRisingWaveConnectionTimeoutMillis({ RISINGWAVE_CONNECTION_TIMEOUT_MS: "60000" }), 10_000);
  assert.equal(getRisingWaveConnectionTimeoutMillis({ RISINGWAVE_CONNECTION_TIMEOUT_MS: "1000.9" }), 1_000);
  assert.equal(getRisingWaveConnectionTimeoutMillis({ RISINGWAVE_CONNECTION_TIMEOUT_MS: "not-a-number" }), 2_500);
});

test("RFC056 serving mode is fail-closed and requires an explicit shadow or on value", () => {
  assert.equal(getRisingWaveInboxRfc056ServingMode({}), "off");
  assert.equal(getRisingWaveInboxRfc056ServingMode({ RISINGWAVE_INBOX_RFC056_SERVING_MODE: "" }), "off");
  assert.equal(getRisingWaveInboxRfc056ServingMode({ RISINGWAVE_INBOX_RFC056_SERVING_MODE: "invalid" }), "off");
  assert.equal(getRisingWaveInboxRfc056ServingMode({ RISINGWAVE_INBOX_RFC056_SERVING_MODE: " OFF " }), "off");
  assert.equal(getRisingWaveInboxRfc056ServingMode({ RISINGWAVE_INBOX_RFC056_SERVING_MODE: " Shadow " }), "shadow");
  assert.equal(getRisingWaveInboxRfc056ServingMode({ RISINGWAVE_INBOX_RFC056_SERVING_MODE: "ON" }), "on");
});

test("a saturated RisingWave pool (acquire timeout) surfaces as RisingWaveOverloadedError, still classified rw_acquire_timeout", async () => {
  const acquireTimeout = new Error("timeout exceeded when trying to connect");
  const pool = { connect: async () => { throw acquireTimeout; } } as unknown as pg.Pool;
  const error = await queryRisingWave(pool, "SELECT 1").then(() => null, (err: unknown) => err);
  assert.ok(error instanceof RisingWaveOverloadedError);
  assert.equal((error as Error).cause, acquireTimeout);
  assert.equal(risingWaveInboxFailureAttrs({ route: "all", error, contractVersion: 2 }).error_kind, "rw_acquire_timeout");

  // Other failures pass through unchanged; an overload is not wrapped twice.
  const queryError = new Error("relation does not exist");
  assert.equal(asRisingWaveOverload(queryError), queryError);
  assert.equal(asRisingWaveOverload(error), error);
});

test("RisingWave shedding a query (too_many_internal_resets) is an overload, traced as rw_internal_resets", async () => {
  // The prod 2026-10-15 04:24Z message, as pg surfaces it.
  const shed = Object.assign(
    new Error("Failed to execute the statement\n\nCaused by these errors (recent errors listed first):\n  1: gRPC request to batch service failed: Resource has been exhausted\n  2: status: ResourceExhausted, message: \"too_many_internal_resets\""),
    { code: "XX000" },
  );
  const released: number[] = [];
  const pool = {
    connect: async () => ({
      query: async () => { throw shed; },
      release: () => { released.push(1); },
    }),
    totalCount: 1, idleCount: 0, waitingCount: 0,
  } as unknown as pg.Pool;
  const error = await queryRisingWave(pool, "SELECT 1").then(() => null, (err: unknown) => err);
  assert.ok(error instanceof RisingWaveOverloadedError);
  assert.equal((error as RisingWaveOverloadedError).reason, "rw_internal_resets");
  assert.equal((error as Error).cause, shed);
  assert.equal(released.length, 1);
  assert.equal(risingWaveInboxFailureAttrs({ route: "all", error, contractVersion: 2 }).error_kind, "rw_internal_resets");
  // An overload, so the typed read-error wrapper leaves it alone (503, not 502).
  assert.equal(asRisingWaveReadError(error), error);

  // Exact phrase only: other "exhausted" failures stay what they were.
  const otherExhausted = Object.assign(new Error("ERROR: memory exhausted while hashing"), { code: "53200" });
  assert.equal(asRisingWaveOverload(otherExhausted), otherExhausted);
  assert.equal(risingWaveInboxFailureAttrs({ route: "all", error: otherExhausted, contractVersion: 2 }).error_kind, "rw_query_error");
  assert.equal(risingWaveInboxFailureAttrs({ route: "all", error, contractVersion: 2 }).overload_reason, "rw_internal_resets");
  assert.equal(risingWaveInboxFailureAttrs({ route: "all", error: otherExhausted, contractVersion: 2 }).overload_reason, undefined, "not an overload");
});

async function rwStatementCount(statement: string): Promise<number> {
  const json = await dbQueryDuration.get();
  return json.values.find((value) =>
    value.metricName === "slock_db_query_duration_seconds_count"
    && value.labels.pool === "risingwave"
    && value.labels.statement === statement)?.value ?? 0;
}

async function rwErrorCount(sqlstate: string): Promise<number> {
  const json = await dbQueryErrorsTotal.get();
  return json.values.find((value) => value.labels.pool === "risingwave" && value.labels.sqlstate === sqlstate)?.value ?? 0;
}

test("RisingWave reads are timed under pool=risingwave and an acquire timeout counts as acquire_timeout", async () => {
  const selectsBefore = await rwStatementCount("select");
  const timeoutsBefore = await rwErrorCount("acquire_timeout");
  const otherBefore = await rwErrorCount("other");

  let failNext: unknown;
  const client = {
    query: async () => {
      if (failNext) throw failNext;
      return { rows: [] };
    },
    release: () => {},
  };
  const pool = { connect: async () => client, totalCount: 1, idleCount: 0, waitingCount: 0 } as unknown as pg.Pool;
  await queryRisingWave(pool, "SELECT 1");
  failNext = Object.assign(new Error("column does not exist"), { code: "42703" });
  await assert.rejects(() => queryRisingWave(pool, "SELECT missing"));

  const saturated = { connect: async () => { throw new Error("timeout exceeded when trying to connect"); } } as unknown as pg.Pool;
  await assert.rejects(() => queryRisingWave(saturated, "SELECT 1"));

  assert.equal((await rwStatementCount("select")) - selectsBefore, 2);
  assert.equal((await rwErrorCount("other")) - otherBefore, 1);
  assert.equal((await rwErrorCount("acquire_timeout")) - timeoutsBefore, 1);
});


// RisingWave's answer for a relation that does not exist (verified on RW 3.0.3).
function rwNotFound(relation: string) {
  return Object.assign(
    new Error(`Failed to run the query\n\nCaused by these errors (recent errors listed first):\n  1: Catalog error\n  2: table or source not found: ${relation}\n`),
    { code: "42704" },
  );
}

test("unified chain transition: a missing 078 view is read from its 077 counterpart, and remembered for a minute", async () => {
  __testUnifiedChainTransition.reset();
  try {
    let clock = 1_000_000;
    const now = () => clock;
    const built = new Set(["rw_inbox_serving_v8", "rw_activity_totals_v6", "rw_agent_inbox_v6", "rw_conversation_unread_v3"]);
    const ran: string[] = [];
    const run = async (text: string) => {
      ran.push(text);
      const missing = [...text.matchAll(/\b(rw_[a-z0-9_]+)\b/g)].map((m) => m[1]!).find((name) => !built.has(name));
      if (missing) throw rwNotFound(missing);
      return text;
    };
    const fallbacks: string[][] = [];
    const onFallback = (views: string[]) => { fallbacks.push(views); };
    const query = `SELECT 1 FROM ${UNIFIED_CHAIN_VIEWS.serving} i WHERE i.receiver_id = $1`;

    assert.equal(
      await withUnifiedChainTransition(query, run, onFallback, now),
      "SELECT 1 FROM rw_inbox_serving_v8 i WHERE i.receiver_id = $1",
    );
    assert.equal(ran.length, 2, "the 078 view is tried first, then 077");
    assert.deepEqual(fallbacks, [["rw_inbox_serving_v9"]]);

    // Within the minute: straight to 077, no failed round-trip and no new report.
    ran.length = 0;
    await withUnifiedChainTransition(query, run, onFallback, now);
    assert.deepEqual(ran, ["SELECT 1 FROM rw_inbox_serving_v8 i WHERE i.receiver_id = $1"]);
    assert.equal(fallbacks.length, 1, "a remembered fallback is not reported again");

    // After the minute, still unbuilt: one failed round-trip and one report.
    clock += 60_001;
    ran.length = 0;
    await withUnifiedChainTransition(query, run, onFallback, now);
    assert.equal(ran.length, 2);
    assert.equal(fallbacks.length, 2);

    // After the minute, with 078 built: back on 078.
    built.add("rw_inbox_serving_v9");
    clock += 60_001;
    ran.length = 0;
    await withUnifiedChainTransition(query, run, onFallback, now);
    assert.deepEqual(ran, [query]);
    assert.equal(fallbacks.length, 2, "reading the current view is not a fallback");
  } finally {
    __testUnifiedChainTransition.reset();
  }
});

test("unified chain transition: with neither 078 nor 077 built, serving and totals fall back two generations to 076", async () => {
  __testUnifiedChainTransition.reset();
  try {
    let clock = 2_000_000;
    const now = () => clock;
    const built = new Set(["rw_inbox_serving_v7", "rw_activity_totals_v5"]);
    const ran: string[] = [];
    const run = async (text: string) => {
      ran.push(text);
      const missing = [...text.matchAll(/\b(rw_[a-z0-9_]+)\b/g)].map((m) => m[1]!).find((name) => !built.has(name));
      if (missing) throw rwNotFound(missing);
      return text;
    };
    const reported: Array<[string[], string[]]> = [];
    const onFallback = (missing: string[], read: string[]) => { reported.push([missing, read]); };
    const query = `SELECT 1 FROM ${UNIFIED_CHAIN_VIEWS.serving} i JOIN ${UNIFIED_CHAIN_VIEWS.totals} t ON true`;

    assert.equal(
      await withUnifiedChainTransition(query, run, onFallback, now),
      "SELECT 1 FROM rw_inbox_serving_v7 i JOIN rw_activity_totals_v5 t ON true",
    );
    assert.deepEqual(reported, [[
      ["rw_inbox_serving_v9", "rw_activity_totals_v7"],
      ["rw_inbox_serving_v7", "rw_activity_totals_v5"],
    ]], "one report, for the generation that answered");

    // Within the minute: straight to 076, one round-trip.
    ran.length = 0;
    await withUnifiedChainTransition(query, run, onFallback, now);
    assert.deepEqual(ran, ["SELECT 1 FROM rw_inbox_serving_v7 i JOIN rw_activity_totals_v5 t ON true"]);

    // No generation left: the missing-relation error surfaces instead of looping.
    __testUnifiedChainTransition.reset();
    built.clear();
    clock += 60_001;
    await assert.rejects(withUnifiedChainTransition(query, run, onFallback, now), /not found/);

    // Within the minute every generation is known missing: a named error, no SQL run
    // with a placeholder relation name.
    ran.length = 0;
    await assert.rejects(
      withUnifiedChainTransition(query, run, onFallback, now),
      (error: unknown) => error instanceof UnifiedChainViewUnavailableError
        && error.view === UNIFIED_CHAIN_VIEWS.serving
        && /rw_inbox_serving_v9, rw_inbox_serving_v8, rw_inbox_serving_v7$/.test(error.message),
    );
    assert.deepEqual(ran, [], "no query is sent once every generation is known missing");
  } finally {
    __testUnifiedChainTransition.reset();
  }
});

test("unified chain transition: a query builder reads a current-generation-only column only when the view resolved to it", async () => {
  __testUnifiedChainTransition.reset();
  try {
    let clock = 3_000_000;
    const now = () => clock;
    const built = new Set(["rw_inbox_serving_v8"]);
    const ran: string[] = [];
    const run = async (text: string) => {
      ran.push(text);
      const missing = [...text.matchAll(/\b(rw_[a-z0-9_]+)\b/g)].map((m) => m[1]!).find((name) => !built.has(name));
      if (missing) throw rwNotFound(missing);
      return text;
    };
    const resolvedTo: string[] = [];
    const query = (resolved: (view: string) => string) => {
      const servingView = resolved(UNIFIED_CHAIN_VIEWS.serving);
      resolvedTo.push(servingView);
      const anchor = servingView === UNIFIED_CHAIN_VIEWS.serving ? "i.first_mention_message_id" : "NULL";
      // Named by its current name: rewritten like a plain text.
      return `SELECT ${anchor} AS a FROM ${UNIFIED_CHAIN_VIEWS.serving} i`;
    };

    // 078 unbuilt: the builder is asked again with 077's name and projects NULL.
    assert.equal(await withUnifiedChainTransition(query, run, () => {}, now), "SELECT NULL AS a FROM rw_inbox_serving_v8 i");
    assert.deepEqual(ran, [
      "SELECT i.first_mention_message_id AS a FROM rw_inbox_serving_v9 i",
      "SELECT NULL AS a FROM rw_inbox_serving_v8 i",
    ]);
    assert.equal(resolvedTo.at(-1), "rw_inbox_serving_v8", "the last build is the text that ran");

    // 078 built (after the memo): the column is read from v9.
    built.add("rw_inbox_serving_v9");
    clock += 60_001;
    ran.length = 0;
    assert.equal(
      await withUnifiedChainTransition(query, run, () => {}, now),
      "SELECT i.first_mention_message_id AS a FROM rw_inbox_serving_v9 i",
    );
    assert.equal(ran.length, 1);
    assert.equal(resolvedTo.at(-1), UNIFIED_CHAIN_VIEWS.serving);

    // A builder naming no chain view runs once, with views resolved to themselves.
    assert.equal(
      await withUnifiedChainTransition((resolved) => `SELECT 1 FROM ${resolved("rw_messages")}`, async (text) => text),
      "SELECT 1 FROM rw_messages",
    );
  } finally {
    __testUnifiedChainTransition.reset();
  }
});

test("unified chain transition: other errors and other relations are not swallowed", async () => {
  __testUnifiedChainTransition.reset();
  try {
    const query = `SELECT 1 FROM ${UNIFIED_CHAIN_VIEWS.totals} t JOIN rw_channels c ON true`;
    let calls = 0;
    await assert.rejects(
      withUnifiedChainTransition(query, async () => { calls += 1; throw rwNotFound("rw_channels"); }),
      /rw_channels/,
    );
    await assert.rejects(
      withUnifiedChainTransition(query, async () => { calls += 1; throw new Error("timeout"); }),
      /timeout/,
    );
    assert.equal(calls, 2, "no retry");
    // A text that names no 076 view runs as is.
    assert.equal(await withUnifiedChainTransition("SELECT 1 FROM rw_messages", async (text) => text), "SELECT 1 FROM rw_messages");
  } finally {
    __testUnifiedChainTransition.reset();
  }
});

test("isMissingRelationError requires SQLSTATE 42P01 or 42704 and rejects SQLSTATE-less or recovery errors mentioning 'not found'", async () => {
  const rel = "rw_activity_thread_parents_v1";
  assert.equal(
    isMissingRelationError(Object.assign(new Error(`Catalog error: table or source not found: ${rel}`), { code: "42704" }), rel),
    true,
  );
  assert.equal(
    isMissingRelationError(Object.assign(new Error(`relation "${rel}" does not exist`), { code: "42P01" }), rel),
    true,
  );
  assert.equal(
    isMissingRelationError(Object.assign(new Error("table or source not found: rw_other_view"), { code: "42704" }), rel),
    false,
  );

  // Recovery / internal / driver errors mentioning the relation name + "not found" or "does not exist"
  // without code in {"42P01", "42704"} must NEVER classify as a missing relation.
  for (const nonMissing of [
    new Error(`table or source not found: ${rel}`),
    new Error(`relation "${rel}" does not exist`),
    Object.assign(new Error(`recovery actor not found while scanning ${rel}`), { code: "XX000" }),
    Object.assign(new Error(`table or source not found: ${rel}`), { code: "57014" }),
  ]) {
    assert.equal(isMissingRelationError(nonMissing, rel), false, nonMissing.message);
  }

  __testUnifiedChainTransition.reset();
  try {
    const query = `SELECT 1 FROM ${UNIFIED_CHAIN_VIEWS.serving} i`;
    for (const err of [
      new Error(`table or source not found: ${UNIFIED_CHAIN_VIEWS.serving}`),
      Object.assign(new Error(`actor not found for ${UNIFIED_CHAIN_VIEWS.serving}`), { code: "XX000" }),
    ]) {
      let attempts = 0;
      await assert.rejects(
        withUnifiedChainTransition(query, async () => {
          attempts += 1;
          throw err;
        }),
        (thrown: unknown) => thrown === err,
      );
      assert.equal(attempts, 1, "must not fall back or retry without SQLSTATE 42P01/42704");
    }
  } finally {
    __testUnifiedChainTransition.reset();
  }
});

test("asRisingWaveReadError wraps only untyped RisingWave read failures", () => {
  const driverError = new Error("connect ECONNREFUSED 10.0.0.1:4566");
  const wrapped = asRisingWaveReadError(driverError);
  assert.ok(wrapped instanceof RisingWaveReadError);
  assert.equal((wrapped as RisingWaveReadError).cause, driverError);
  assert.equal(asRisingWaveReadError(wrapped), wrapped, "not wrapped twice");

  const notConfigured = new RisingWaveNotConfiguredError("sidebar unread");
  assert.equal(asRisingWaveReadError(notConfigured), notConfigured);
  const overloaded = new RisingWaveOverloadedError(new Error("timeout exceeded when trying to connect"));
  assert.equal(asRisingWaveReadError(overloaded), overloaded);
  const causedByOverload = new Error("retry failed", { cause: overloaded });
  assert.equal(asRisingWaveReadError(causedByOverload), causedByOverload, "an overload in the cause chain stays an overload");
});

test("RisingWave briefly unreachable (restart) is an overload, so a recent stale body can serve; query errors are not", async () => {
  // Prod 2026-10-17 19:00:21-19:01:36Z: the node restarted. New connections got
  // the proxy's E_UPSTREAM_UNREACHABLE, in-flight ones were cut off.
  const unreachable = Object.assign(new Error("could not reach instance [E_UPSTREAM_UNREACHABLE]. request id: ca42c269-a5c5-456"), { code: "XX000" });
  const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:4566"), { code: "ECONNREFUSED" });
  const cutOff = new Error("Connection terminated unexpectedly");
  for (const [label, failure, where] of [
    ["proxy unreachable on connect", unreachable, "connect"],
    ["connection refused on connect", refused, "connect"],
    ["in-flight query cut off", cutOff, "query"],
  ] as const) {
    const pool = (where === "connect"
      ? { connect: async () => { throw failure; } }
      : {
        connect: async () => ({ query: async () => { throw failure; }, release: () => {} }),
        totalCount: 1, idleCount: 0, waitingCount: 0,
      }) as unknown as pg.Pool;
    const error = await queryRisingWave(pool, "SELECT 1").then(() => null, (err: unknown) => err);
    assert.ok(error instanceof RisingWaveOverloadedError, label);
    assert.equal((error as RisingWaveOverloadedError).reason, "rw_unreachable", label);
    assert.equal((error as Error).cause, failure, label);
    assert.equal(asRisingWaveReadError(error), error, `${label}: 503 + stale, not 502`);
    // The trace keeps saying what it was.
    assert.equal(risingWaveInboxFailureAttrs({ route: "all", error, contractVersion: 2 }).error_kind, "rw_connect_error", label);
    assert.equal(risingWaveInboxFailureAttrs({ route: "all", error, contractVersion: 2 }).overload_reason, "rw_unreachable", label);
  }

  // Exact signals only: a query error mentioning connections stays a query error.
  for (const notUnreachable of [
    Object.assign(new Error("relation \"rw_conversation_unread_v9\" does not exist"), { code: "42P01" }),
    Object.assign(new Error("Connection terminated due to connection timeout"), {}),
    Object.assign(new Error("permission denied for connection to instance"), { code: "42501" }),
  ]) {
    assert.equal(asRisingWaveOverload(notUnreachable), notUnreachable, notUnreachable.message);
  }
});

test("only endpoint refusal during acquisition opens the per-pool recovery circuit", async () => {
  const refused = Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" });
  let connectError: Error | undefined = refused;
  let queryError: Error | undefined;
  let attempts = 0;
  let unblock: (() => void) | undefined;
  let waitForProbe = false;
  const pool = {
    connect: async () => {
      attempts++;
      if (connectError) throw connectError;
      if (waitForProbe) await new Promise<void>(resolve => { unblock = resolve; });
      return {
        query: async () => {
          if (queryError) throw queryError;
          return { rows: [] };
        },
        release() {},
      };
    },
  } as unknown as pg.Pool;
  const read = () => withUnreachableProbe(() => queryRisingWave(pool, "SELECT 1"));
  const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
  try {
    await assert.rejects(read, RisingWaveOverloadedError);
    connectError = undefined;
    now.mockReturnValue(11_999);
    await assert.rejects(read, RisingWaveOverloadedError);
    assert.equal(attempts, 1);
    await queryRisingWave(pool, "SELECT 1");
    assert.equal(attempts, 2, "outside stale context still reaches RW");

    now.mockReturnValue(12_000);
    waitForProbe = true;
    const probe = read();
    await assert.rejects(read, RisingWaveOverloadedError);
    assert.equal(attempts, 3, "only one concurrent probe");
    waitForProbe = false;
    unblock!();
    await probe;
    await read();
    assert.equal(attempts, 4);

    connectError = new Error("could not reach instance [E_UPSTREAM_UNREACHABLE]");
    await assert.rejects(read, RisingWaveOverloadedError);
    now.mockReturnValue(14_000);
    connectError = new Error("unrelated connection failure");
    await assert.rejects(read, /unrelated connection failure/);
    connectError = undefined;
    await read();

    queryError = new Error("Connection terminated unexpectedly");
    await assert.rejects(read, RisingWaveOverloadedError);
    queryError = undefined;
    await read();
  } finally {
    now.mockRestore();
  }
});

class FakePgClient extends EventEmitter {
  static instances: FakePgClient[] = [];
  static connectHook?: (client: FakePgClient, finish: () => void) => void;
  readonly connectionString: string | undefined;
  _queryable = false;
  _ending = false;
  _connected = false;
  ended = false;
  endCalls = 0;
  release?: (err?: Error | boolean) => void;

  constructor(config?: string | pg.ClientConfig) {
    super();
    this.connectionString = typeof config === "string" ? config : config?.connectionString;
    FakePgClient.instances.push(this);
  }

  isConnected(): boolean {
    return this._connected;
  }

  connect(cb?: (err?: Error) => void): Promise<void> | void {
    const complete = () => {
      this._connected = true;
      this._queryable = true;
      this._ending = false;
      if (cb) cb();
    };
    if (FakePgClient.connectHook) {
      if (cb) {
        FakePgClient.connectHook(this, complete);
        return;
      }
      return new Promise<void>((resolve) => {
        FakePgClient.connectHook!(this, () => {
          complete();
          resolve();
        });
      });
    }
    if (cb) {
      complete();
      return;
    }
    complete();
    return Promise.resolve();
  }

  query(
    text: string,
    values?: unknown[] | ((err?: Error, res?: { rows: Array<{ ok: number }> }) => void),
    cb?: (err?: Error, res?: { rows: Array<{ ok: number }> }) => void,
  ): Promise<{ rows: Array<{ ok: number }> }> | void {
    const callback = typeof values === "function" ? values : cb;
    if (!this._connected || this.ended) {
      const err = new Error(`Query on closed client: ${text}`);
      if (callback) {
        callback(err);
        return;
      }
      return Promise.reject(err);
    }
    const result = { rows: [{ ok: 1 }] };
    if (callback) {
      callback(undefined, result);
      return;
    }
    return Promise.resolve(result);
  }

  end(cb?: (err?: Error) => void): Promise<void> {
    this.endCalls += 1;
    this._ending = true;
    this._queryable = false;
    this._connected = false;
    this.ended = true;
    this.emit("end");
    if (cb) cb();
    return Promise.resolve();
  }

  ref(): void {}
  unref(): void {}
}

test("primary client is idle before shadow work, even when scheduling fails", async () => {
  __testRisingWaveReadTarget.reset();
  __testRisingWavePool.setClientConstructor(FakePgClient as unknown as new (config?: string | pg.ClientConfig) => pg.ClientBase);
  vi.stubEnv("RISINGWAVE_DATABASE_URL", "postgres://env-host:4566/dev");
  vi.stubEnv("RISINGWAVE_ALTERNATE_DATABASE_URL", undefined);
  const idleCounts: number[] = [];
  const schedule = vi.spyOn(shadow, "maybeScheduleRisingWaveShadowRead").mockImplementation((pool) => {
    idleCounts.push(pool.idleCount);
    throw new Error("shadow scheduling failed");
  });
  try {
    const pool = getRisingWavePool();
    assert.ok(pool);
    const read = await queryRisingWave(pool, "SELECT 1");
    assert.deepEqual(read.result.rows, [{ ok: 1 }]);
    assert.deepEqual(idleCounts, [1]);
  } finally {
    schedule.mockRestore();
    __testRisingWavePool.setClientConstructor(undefined);
    __testRisingWaveReadTarget.reset();
    await closeRisingWavePool();
    vi.unstubAllEnvs();
  }
});

test("active RisingWave pool configures 2,500ms connect timeout, 5-minute idle timeout, and keeps min=2 warm connections", async () => {
  const savedEnv = { ...process.env };
  FakePgClient.instances = [];
  vi.useFakeTimers();
  __testRisingWaveReadTarget.reset();
  __testRisingWavePool.setClientConstructor(FakePgClient as unknown as new (config?: string | pg.ClientConfig) => pg.ClientBase);
  try {
    process.env.RISINGWAVE_DATABASE_URL = "postgres://env-host:4566/dev";
    delete process.env.RISINGWAVE_ALTERNATE_DATABASE_URL;

    const { pool, target } = getRisingWavePoolWithTarget();
    assert.ok(pool);
    assert.equal(target, "env");
    assert.equal(pool.options.connectionTimeoutMillis, 2_500);
    assert.equal(pool.options.idleTimeoutMillis, DEFAULT_RISINGWAVE_IDLE_TIMEOUT_MS);
    assert.equal(pool.options.idleTimeoutMillis, 300_000);
    assert.equal(pool.options.min, DEFAULT_RISINGWAVE_POOL_MIN);
    assert.equal(pool.options.min, 2);

    // Acquire 3 clients concurrently, then return all 3 to idle.
    const [c1, c2, c3] = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
    assert.equal(pool.totalCount, 3);
    assert.equal(pool.idleCount, 0);
    c3.release();
    c2.release();
    c1.release();
    assert.equal(pool.totalCount, 3);
    assert.equal(pool.idleCount, 3);

    // At 60s (the previous idle timeout), all 3 connections remain open.
    await vi.advanceTimersByTimeAsync(60_000);
    assert.equal(pool.totalCount, 3);
    assert.equal(pool.idleCount, 3);

    // Past 5 minutes (300,000ms), only the 3rd connection above min=2 is evicted.
    await vi.advanceTimersByTimeAsync(240_001);
    assert.equal(pool.totalCount, 2);
    assert.equal(pool.idleCount, 2);

    // Even after 10 more quiet minutes, min=2 warm connections stay alive.
    await vi.advanceTimersByTimeAsync(600_000);
    assert.equal(pool.totalCount, 2);
    assert.equal(pool.idleCount, 2);
  } finally {
    __testRisingWavePool.setClientConstructor(undefined);
    __testRisingWaveReadTarget.reset();
    await closeRisingWavePool();
    vi.useRealTimers();
    process.env = { ...savedEnv };
  }
});

test("target switch removes the old pool at once and ends it after 30s so two already-idle min=2 connections drain to totalCount=0 while the new target pool has min=2", async () => {
  const savedEnv = { ...process.env };
  FakePgClient.instances = [];
  FakePgClient.connectHook = undefined;
  vi.useFakeTimers();
  __testRisingWaveReadTarget.reset();
  __testRisingWavePool.setClientConstructor(FakePgClient as unknown as new (config?: string | pg.ClientConfig) => pg.ClientBase);
  try {
    process.env.RISINGWAVE_DATABASE_URL = "postgres://env-host:4566/dev";
    process.env.RISINGWAVE_ALTERNATE_DATABASE_URL = "postgres://alternate-host:4566/dev";

    const { pool: envPool, target: initialTarget } = getRisingWavePoolWithTarget();
    assert.ok(envPool);
    assert.equal(initialTarget, "env");
    assert.equal(envPool.options.min, 2);

    // Check out 2 clients on envPool and return BOTH to idle BEFORE switching target.
    // Because totalCount (2) <= min (2), pg-pool 3.13.0 sets NO idle timer on either client.
    const [envC1, envC2] = await Promise.all([envPool.connect(), envPool.connect()]);
    envC1.release();
    envC2.release();
    assert.equal(envPool.totalCount, 2);
    assert.equal(envPool.idleCount, 2);

    // Switch target to "alternate" without ever borrowing from envPool again.
    await refreshRisingWaveReadTarget({
      readWanted: async () => "alternate",
      alternateConfigured: () => true,
      log: () => {},
    });

    // New target's pool has min=2 and never returns the retired envPool.
    const { pool: alternatePool, target: altTarget } = getRisingWavePoolWithTarget();
    assert.ok(alternatePool);
    assert.equal(altTarget, "alternate");
    assert.notEqual(alternatePool, envPool);
    assert.equal(getRisingWavePool(), alternatePool);
    assert.equal(alternatePool.options.min, 2);
    assert.equal(alternatePool.options.connectionTimeoutMillis, 2_500);
    assert.equal(alternatePool.options.idleTimeoutMillis, 300_000);

    // During the 30s grace window, envPool is detached from selection but has not called end() yet.
    assert.equal(RISINGWAVE_RETIRED_POOL_DRAIN_DELAY_MS, 30_000);
    assert.equal(__testRisingWavePool.isRetiredPendingDrain(envPool), true);
    await vi.advanceTimersByTimeAsync(29_999);
    assert.equal((envPool as pg.Pool & { ending?: boolean }).ending, false);

    // At 30s, pool.end() runs on the retired envPool and closes both idle min=2 clients immediately.
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(__testRisingWavePool.isRetiredPendingDrain(envPool), false);
    assert.equal((envPool as pg.Pool & { ending?: boolean }).ending, true);
    assert.equal((envPool as pg.Pool & { ended?: boolean }).ended, true);
    assert.equal(envPool.idleCount, 0);
    assert.equal(envPool.totalCount, 0);

    // Advance 5 minutes and re-verify old pool stays at totalCount=0 with both sockets closed once.
    await vi.advanceTimersByTimeAsync(300_001);
    assert.equal(envPool.totalCount, 0);
    assert.equal(envPool.idleCount, 0);
    const initialEnvClients = FakePgClient.instances.filter((c) => c.connectionString?.includes("env-host"));
    assert.equal(initialEnvClients.length, 2);
    assert.ok(initialEnvClients.every((c) => c.ended && c.endCalls === 1), "both pre-switch idle clients on envPool closed cleanly");
  } finally {
    FakePgClient.connectHook = undefined;
    __testRisingWavePool.setClientConstructor(undefined);
    __testRisingWaveReadTarget.reset();
    await closeRisingWavePool();
    vi.useRealTimers();
    process.env = { ...savedEnv };
  }
});

test("30s drain grace window lets callers holding an old pool ref, queued max=1 waiters, in-flight connects, and checked-out queries succeed across a target switch", async () => {
  const savedEnv = { ...process.env };
  FakePgClient.instances = [];
  FakePgClient.connectHook = undefined;
  vi.useFakeTimers();
  __testRisingWaveReadTarget.reset();
  __testRisingWavePool.setClientConstructor(FakePgClient as unknown as new (config?: string | pg.ClientConfig) => pg.ClientBase);
  try {
    process.env.RISINGWAVE_DATABASE_URL = "postgres://env-host:4566/dev";
    process.env.RISINGWAVE_ALTERNATE_DATABASE_URL = "postgres://alternate-host:4566/dev";
    process.env.RISINGWAVE_POOL_MAX = "1";

    const { pool: envPool } = getRisingWavePoolWithTarget();
    assert.ok(envPool);
    assert.equal(envPool.options.max, 1);
    assert.equal(envPool.options.min, 1);

    // 1) Borrow the single slot, queue a second waiter BEFORE target switch, and hold a stale reference
    // simulating a request that called getRisingWavePoolWithTarget() right before the flip and connects right after.
    const checkedOut = await envPool.connect();
    const queuedBeforeSwitch = envPool.connect();
    assert.equal(envPool.waitingCount, 1);
    const callerHoldingOldPoolRef = envPool;

    // Flip target "env" -> "alternate" while checkedOut is busy and queuedBeforeSwitch is waiting.
    __testRisingWaveReadTarget.set("alternate");
    const { pool: alternatePool, target: altTarget } = getRisingWavePoolWithTarget();
    assert.ok(alternatePool);
    assert.equal(altTarget, "alternate");
    assert.notEqual(alternatePool, envPool);

    // Checked-out query finishes and releases -> queued waiter immediately acquires the slot instead of timing out at 2.5s!
    const checkedOutRes = await checkedOut.query("SELECT 1");
    assert.deepEqual(checkedOutRes.rows, [{ ok: 1 }]);
    checkedOut.release();

    const queuedClient = await queuedBeforeSwitch;
    assert.equal(envPool.waitingCount, 0);
    const queuedRes = await queuedClient.query("SELECT 1");
    assert.deepEqual(queuedRes.rows, [{ ok: 1 }]);
    queuedClient.release();

    // Caller that already held callerHoldingOldPoolRef and calls connect() right after the switch ALSO succeeds.
    const lateRefClient = await callerHoldingOldPoolRef.connect();
    const lateRefRes = await lateRefClient.query("SELECT 1");
    assert.deepEqual(lateRefRes.rows, [{ ok: 1 }]);
    lateRefClient.release();

    // 2) Also verify an async client.connect() handshake still in flight on alternatePool when switching back to "env".
    let finishHandshake: (() => void) | undefined;
    FakePgClient.connectHook = (_client, finish) => {
      finishHandshake = finish;
    };
    const connectingDuringSwitch = alternatePool.connect();
    assert.ok(finishHandshake, "new client handshake is in flight");
    FakePgClient.connectHook = undefined;

    __testRisingWaveReadTarget.set("env");
    const { pool: envPool2 } = getRisingWavePoolWithTarget();
    assert.ok(envPool2);
    assert.notEqual(envPool2, envPool);

    // Complete the handshake after the switch; query and release both succeed.
    finishHandshake!();
    const handshakenClient = await connectingDuringSwitch;
    assert.deepEqual((await handshakenClient.query("SELECT 1")).rows, [{ ok: 1 }]);
    handshakenClient.release();

    // Advance 30s: both retired pools drain completely to totalCount=0.
    await vi.advanceTimersByTimeAsync(30_000);
    assert.equal((envPool as pg.Pool & { ended?: boolean }).ended, true);
    assert.equal(envPool.totalCount, 0);
    assert.equal((alternatePool as pg.Pool & { ended?: boolean }).ended, true);
    assert.equal(alternatePool.totalCount, 0);
  } finally {
    FakePgClient.connectHook = undefined;
    __testRisingWavePool.setClientConstructor(undefined);
    __testRisingWaveReadTarget.reset();
    await closeRisingWavePool();
    vi.useRealTimers();
    process.env = { ...savedEnv };
  }
});

test("rapid env -> alternate -> env round-trip within 30s closes only the captured old pool instance, and closeRisingWavePool clears pending timers without double end()", async () => {
  const savedEnv = { ...process.env };
  FakePgClient.instances = [];
  FakePgClient.connectHook = undefined;
  vi.useFakeTimers();
  __testRisingWaveReadTarget.reset();
  __testRisingWavePool.setClientConstructor(FakePgClient as unknown as new (config?: string | pg.ClientConfig) => pg.ClientBase);
  try {
    process.env.RISINGWAVE_DATABASE_URL = "postgres://env-host:4566/dev";
    process.env.RISINGWAVE_ALTERNATE_DATABASE_URL = "postgres://alternate-host:4566/dev";

    // t = 0s: warm 2 connections on envPool1.
    const { pool: envPool1 } = getRisingWavePoolWithTarget();
    assert.ok(envPool1);
    const [e1a, e1b] = await Promise.all([envPool1.connect(), envPool1.connect()]);
    e1a.release();
    e1b.release();
    assert.equal(envPool1.totalCount, 2);

    // t = 0s: switch env -> alternate (retires envPool1 with timer at t = 30s) and warm 2 connections on alternatePool1.
    __testRisingWaveReadTarget.set("alternate");
    const { pool: alternatePool1 } = getRisingWavePoolWithTarget();
    assert.ok(alternatePool1);
    const [a1a, a1b] = await Promise.all([alternatePool1.connect(), alternatePool1.connect()]);
    a1a.release();
    a1b.release();
    assert.equal(alternatePool1.totalCount, 2);

    // t = 10s: switch back alternate -> env BEFORE envPool1's 30s timer fires!
    // Retires alternatePool1 (timer at t = 40s) and creates a fresh envPool2.
    await vi.advanceTimersByTimeAsync(10_000);
    __testRisingWaveReadTarget.set("env");
    const { pool: envPool2 } = getRisingWavePoolWithTarget();
    assert.ok(envPool2);
    assert.notEqual(envPool2, envPool1);
    const [e2a, e2b] = await Promise.all([envPool2.connect(), envPool2.connect()]);
    e2a.release();
    e2b.release();
    assert.equal(envPool2.totalCount, 2);

    // t = 30s (+20s): envPool1's timer fires and closes ONLY envPool1; envPool2 stays active and untouched!
    await vi.advanceTimersByTimeAsync(20_000);
    assert.equal((envPool1 as pg.Pool & { ended?: boolean }).ended, true);
    assert.equal(envPool1.totalCount, 0);
    assert.equal((envPool2 as pg.Pool & { ending?: boolean }).ending, false);
    assert.equal(envPool2.totalCount, 2);
    assert.equal(envPool2.idleCount, 2);
    assert.equal(getRisingWavePool(), envPool2);
    // alternatePool1 still has 10s left on its grace timer.
    assert.equal(__testRisingWavePool.isRetiredPendingDrain(alternatePool1), true);
    assert.equal((alternatePool1 as pg.Pool & { ending?: boolean }).ending, false);

    // t = 35s (+5s): process shutdown calls closeRisingWavePool() while alternatePool1's timer is still pending.
    await vi.advanceTimersByTimeAsync(5_000);
    await closeRisingWavePool();
    assert.equal(__testRisingWavePool.isRetiredPendingDrain(alternatePool1), false);
    assert.equal((alternatePool1 as pg.Pool & { ended?: boolean }).ended, true);
    assert.equal(alternatePool1.totalCount, 0);
    assert.equal((envPool2 as pg.Pool & { ended?: boolean }).ended, true);
    assert.equal(envPool2.totalCount, 0);

    // Advancing well past t = 40s triggers no second end() call on any pool or client.
    await vi.advanceTimersByTimeAsync(30_000);
    assert.ok(FakePgClient.instances.every((c) => c.ended && c.endCalls === 1));
  } finally {
    FakePgClient.connectHook = undefined;
    __testRisingWavePool.setClientConstructor(undefined);
    __testRisingWaveReadTarget.reset();
    await closeRisingWavePool();
    vi.useRealTimers();
    process.env = { ...savedEnv };
  }
});

test("closeRisingWavePool awaits a retired pool whose 30s end() timer already fired while a client is still checked out", async () => {
  const savedEnv = { ...process.env };
  FakePgClient.instances = [];
  FakePgClient.connectHook = undefined;
  vi.useFakeTimers();
  __testRisingWaveReadTarget.reset();
  __testRisingWavePool.setClientConstructor(FakePgClient as unknown as new (config?: string | pg.ClientConfig) => pg.ClientBase);
  try {
    process.env.RISINGWAVE_DATABASE_URL = "postgres://env-host:4566/dev";
    process.env.RISINGWAVE_ALTERNATE_DATABASE_URL = "postgres://alternate-host:4566/dev";

    const { pool: envPool } = getRisingWavePoolWithTarget();
    assert.ok(envPool);
    const longRunningClient = await envPool.connect();

    // Switch target to "alternate" while longRunningClient stays checked out past the 30s grace timer.
    __testRisingWaveReadTarget.set("alternate");
    const { pool: alternatePool } = getRisingWavePoolWithTarget();
    assert.ok(alternatePool);

    await vi.advanceTimersByTimeAsync(30_000);
    assert.equal(__testRisingWavePool.isRetiredPendingDrain(envPool), false);
    assert.equal((envPool as pg.Pool & { ending?: boolean }).ending, true);
    assert.equal((envPool as pg.Pool & { ended?: boolean }).ended, false, "end() started at 30s but is waiting on checked-out client");
    assert.equal(envPool.totalCount, 1);

    // Shutdown starts while longRunningClient is still checked out: closeRisingWavePool() must wait.
    let closeResolved = false;
    const closing = closeRisingWavePool().then(() => {
      closeResolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(closeResolved, false, "closeRisingWavePool does not resolve while retired pool still has a checked-out client");

    // Once the in-flight query finishes and releases, envPool.end() finishes and closeRisingWavePool() resolves.
    assert.deepEqual((await longRunningClient.query("SELECT 1")).rows, [{ ok: 1 }]);
    longRunningClient.release();
    await closing;
    assert.equal(closeResolved, true);
    assert.equal((envPool as pg.Pool & { ended?: boolean }).ended, true);
    assert.equal(envPool.totalCount, 0);
    assert.equal((alternatePool as pg.Pool & { ended?: boolean }).ended, true);
    assert.ok(FakePgClient.instances.every((c) => c.ended && c.endCalls === 1));
  } finally {
    FakePgClient.connectHook = undefined;
    __testRisingWavePool.setClientConstructor(undefined);
    __testRisingWaveReadTarget.reset();
    await closeRisingWavePool();
    vi.useRealTimers();
    process.env = { ...savedEnv };
  }
});
