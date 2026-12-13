import assert from "node:assert/strict";
import type pg from "pg";
import { DEFAULT_PG_POOL_PREWARM, DEFAULT_PG_POOL_PREWARM_JITTER_MS, prewarmPool, resolvePoolPrewarmCount, resolvePoolPrewarmJitterMs } from "./poolPrewarm";

// A pool double that behaves like pg.Pool for connect/release: a released
// client goes back to the idle list and is handed out again, so holding clients
// is the only way to end up with N distinct connections.
function fakePool(connectImpl?: (attempt: number) => Promise<void> | void) {
  const idle: { id: number }[] = [];
  const opened: number[] = [];
  let attempts = 0;
  let checkedOut = 0;
  let maxCheckedOut = 0;
  const pool = {
    async connect() {
      const attempt = attempts++;
      const reused = idle.pop();
      if (!reused) await connectImpl?.(attempt);
      const conn = reused ?? { id: opened.push(opened.length) - 1 };
      checkedOut += 1;
      maxCheckedOut = Math.max(maxCheckedOut, checkedOut);
      return {
        release() {
          checkedOut -= 1;
          idle.push(conn);
        },
      } as unknown as pg.PoolClient;
    },
  };
  return {
    pool: pool as unknown as pg.Pool,
    stats: () => ({ opened: opened.length, idle: idle.length, checkedOut, maxCheckedOut, attempts }),
  };
}

const quiet = { log: () => {}, sleep: async () => {} };

test("opens `count` distinct connections and returns them all to the pool", async () => {
  const { pool, stats } = fakePool();
  const result = await prewarmPool(pool, { count: 10, ...quiet });
  assert.deepEqual({ opened: result.opened, stoppedBy: result.stoppedBy }, { opened: 10, stoppedBy: "done" });
  assert.deepEqual(stats(), { opened: 10, idle: 10, checkedOut: 0, maxCheckedOut: 10, attempts: 10 });
});

test("connects one at a time with a stagger between connects", async () => {
  const { pool } = fakePool();
  const sleeps: number[] = [];
  await prewarmPool(pool, { count: 3, staggerMs: 50, log: () => {}, sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual(sleeps, [50, 50]);
});

test("a failed connect is logged and startup continues without throwing", async () => {
  const { pool, stats } = fakePool((attempt) => {
    if (attempt === 3) throw new Error("pooler refused");
  });
  const logs: string[] = [];
  const result = await prewarmPool(pool, { count: 10, log: (m) => logs.push(m), sleep: async () => {} });
  assert.equal(result.opened, 3);
  assert.equal(result.stoppedBy, "error");
  assert.equal(stats().checkedOut, 0);
  assert.ok(logs.some((m) => m.includes("pooler refused")));
});

test("a hung connect times out, stops pre-warm, and the late client is released when it arrives", async () => {
  let finishLate: () => void = () => {};
  const { pool, stats } = fakePool((attempt) => {
    if (attempt === 2) return new Promise<void>((resolve) => { finishLate = resolve; });
  });
  const result = await prewarmPool(pool, { count: 10, connectTimeoutMs: 20, ...quiet });
  assert.equal(result.opened, 2);
  assert.equal(result.stoppedBy, "timeout");
  assert.equal(stats().checkedOut, 0);
  finishLate();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stats().checkedOut, 0, "late client must be released, not leaked");
  assert.equal(stats().idle, 3);
});

test("stops starting new connects once the overall deadline passes", async () => {
  const { pool } = fakePool();
  let clock = 0;
  const result = await prewarmPool(pool, {
    count: 10,
    deadlineMs: 1_000,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    staggerMs: 300,
    log: () => {},
  });
  // Connects at t=0, 300, 600, 900; t=1200 is past the deadline.
  assert.equal(result.opened, 4);
  assert.equal(result.stoppedBy, "deadline");
});

test("PG_POOL_PREWARM defaults to 5, 0 disables, and it never exceeds the pool max", () => {
  // R4 (11-30): small by default so a whole fleet starting at once does not pre-warm hundreds.
  assert.equal(DEFAULT_PG_POOL_PREWARM, 5);
  assert.equal(resolvePoolPrewarmCount({}, 50), DEFAULT_PG_POOL_PREWARM);
  assert.equal(resolvePoolPrewarmCount({ PG_POOL_PREWARM: "" }, 50), DEFAULT_PG_POOL_PREWARM);
  assert.equal(resolvePoolPrewarmCount({ PG_POOL_PREWARM: "0" }, 50), 0);
  assert.equal(resolvePoolPrewarmCount({ PG_POOL_PREWARM: "4" }, 50), 4);
  assert.equal(resolvePoolPrewarmCount({ PG_POOL_PREWARM: "80" }, 50), 50);
  assert.equal(resolvePoolPrewarmCount({ PG_POOL_PREWARM: "nope" }, 50), DEFAULT_PG_POOL_PREWARM);
  assert.equal(resolvePoolPrewarmCount({ PG_POOL_PREWARM: "-1" }, 50), DEFAULT_PG_POOL_PREWARM);
});

test("waits a random start delay before the first connect, outside the deadline", async () => {
  const { pool } = fakePool();
  let clock = 0;
  const sleeps: number[] = [];
  const result = await prewarmPool(pool, {
    count: 3,
    startJitterMs: 2_000,
    random: () => 0.75,
    staggerMs: 50,
    deadlineMs: 1_000,
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    log: () => {},
  });
  // 1500 ms of jitter first, then the usual stagger; the 1000 ms deadline starts after the jitter.
  assert.deepEqual(sleeps, [1_500, 50, 50]);
  assert.deepEqual({ opened: result.opened, jitterMs: result.jitterMs, stoppedBy: result.stoppedBy }, { opened: 3, jitterMs: 1_500, stoppedBy: "done" });
});

test("no start delay unless asked for", async () => {
  const { pool } = fakePool();
  const sleeps: number[] = [];
  const result = await prewarmPool(pool, { count: 2, staggerMs: 0, random: () => 0.99, log: () => {}, sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual(sleeps, []);
  assert.equal(result.jitterMs, 0);
});

test("tasks starting together spread their pre-warm over the jitter window", async () => {
  // 12 tasks with Math.random: their first connects should not all land in the same 100 ms.
  const starts: number[] = [];
  for (let task = 0; task < 12; task += 1) {
    const { pool } = fakePool();
    // Read the delay from the result: a delay of 0 skips the sleep, so counting sleep calls flakes.
    const result = await prewarmPool(pool, { count: 1, startJitterMs: 2_000, log: () => {}, sleep: async () => {} });
    starts.push(result.jitterMs);
  }
  assert.equal(starts.length, 12);
  assert.ok(starts.every((ms) => ms >= 0 && ms < 2_000));
  const buckets = new Set(starts.map((ms) => Math.floor(ms / 100)));
  assert.ok(buckets.size > 1, `expected spread start delays, got ${starts.join(",")}`);
});

test("PG_POOL_PREWARM_JITTER_MS defaults to 2 s, 0 disables, capped at 10 s", () => {
  assert.equal(DEFAULT_PG_POOL_PREWARM_JITTER_MS, 2_000);
  assert.equal(resolvePoolPrewarmJitterMs({}), 2_000);
  assert.equal(resolvePoolPrewarmJitterMs({ PG_POOL_PREWARM_JITTER_MS: "" }), 2_000);
  assert.equal(resolvePoolPrewarmJitterMs({ PG_POOL_PREWARM_JITTER_MS: "0" }), 0);
  assert.equal(resolvePoolPrewarmJitterMs({ PG_POOL_PREWARM_JITTER_MS: "500" }), 500);
  assert.equal(resolvePoolPrewarmJitterMs({ PG_POOL_PREWARM_JITTER_MS: "60000" }), 10_000);
  assert.equal(resolvePoolPrewarmJitterMs({ PG_POOL_PREWARM_JITTER_MS: "nope" }), 2_000);
  assert.equal(resolvePoolPrewarmJitterMs({ PG_POOL_PREWARM_JITTER_MS: "-1" }), 2_000);
});

test("createPool keeps `min` idle clients for the primary pool and none by default", async () => {
  const { createPool } = await import("./index");
  const primary = createPool("postgres://prewarm-test@127.0.0.1:1/none", { min: 10 });
  const search = createPool("postgres://prewarm-test@127.0.0.1:1/none");
  try {
    assert.equal((primary as unknown as { options: { min: number } }).options.min, 10);
    assert.equal((search as unknown as { options: { min: number } }).options.min, 0);
  } finally {
    await Promise.all([primary.end(), search.end()]);
  }
});

test("PG_POOL_IDLE_TIMEOUT_MS defaults to 5 minutes and createPool uses it", async () => {
  const { createPool, DEFAULT_PG_POOL_IDLE_TIMEOUT_MS, resolvePoolIdleTimeoutMs } = await import("./index");
  assert.equal(DEFAULT_PG_POOL_IDLE_TIMEOUT_MS, 300_000);
  assert.equal(resolvePoolIdleTimeoutMs({}), 300_000);
  assert.equal(resolvePoolIdleTimeoutMs({ PG_POOL_IDLE_TIMEOUT_MS: "" }), 300_000);
  assert.equal(resolvePoolIdleTimeoutMs({ PG_POOL_IDLE_TIMEOUT_MS: "60000" }), 60_000);
  assert.equal(resolvePoolIdleTimeoutMs({ PG_POOL_IDLE_TIMEOUT_MS: "0" }), 300_000);
  assert.equal(resolvePoolIdleTimeoutMs({ PG_POOL_IDLE_TIMEOUT_MS: "nope" }), 300_000);

  const pool = createPool("postgres://idle-test@127.0.0.1:1/none");
  try {
    const options = (pool as unknown as { options: { idleTimeoutMillis: number; keepAlive: boolean } }).options;
    assert.equal(options.idleTimeoutMillis, 300_000);
    // Holding idle clients for minutes relies on keepalive probes keeping NAT flows open.
    assert.equal(options.keepAlive, true);
  } finally {
    await pool.end();
  }
});
