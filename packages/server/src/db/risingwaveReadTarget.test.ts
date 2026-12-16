import { strict as assert } from "node:assert";
import { afterEach, beforeEach } from "vitest";
import {
  closeRisingWavePool,
  getRisingWavePool,
  getRisingWavePoolWithTarget,
  getRisingWaveReadTarget,
  __testRisingWavePool,
} from "./risingwave";
import {
  currentRisingWaveReadTarget,
  ensureRisingWaveReadTargetRefresh,
  primeRisingWaveReadTarget,
  refreshRisingWaveReadTarget,
  __testRisingWaveReadTarget,
  type RisingWaveReadTarget,
  type RisingWaveReadTargetDeps,
} from "./risingwaveReadTarget";
import { risingWaveReadTarget, risingWaveReadTargetRefreshFailuresTotal } from "../metrics";

function deps(
  read: () => Promise<RisingWaveReadTarget>,
  options: { alternateConfigured?: boolean } = {},
): { deps: RisingWaveReadTargetDeps; logs: Array<[string, Record<string, unknown>]> } {
  const logs: Array<[string, Record<string, unknown>]> = [];
  return {
    logs,
    deps: {
      readWanted: read,
      alternateConfigured: () => options.alternateConfigured ?? true,
      log: (event, fields) => logs.push([event, fields]),
    },
  };
}

async function gauge(target: RisingWaveReadTarget): Promise<number | undefined> {
  const metric = await risingWaveReadTarget.get();
  return metric.values.find((value) => value.labels.target === target)?.value;
}

async function failures(reason: string): Promise<number> {
  const metric = await risingWaveReadTargetRefreshFailuresTotal.get();
  return metric.values.find((value) => value.labels.reason === reason)?.value ?? 0;
}

const savedEnv = { ...process.env };

beforeEach(() => {
  __testRisingWaveReadTarget.reset();
});

afterEach(async () => {
  __testRisingWaveReadTarget.reset();
  await closeRisingWavePool();
  process.env = { ...savedEnv };
});

test("before any successful read, and when the first read fails, the target is env", async () => {
  assert.equal(currentRisingWaveReadTarget(), "env");
  const { deps: d, logs } = deps(async () => {
    throw new Error("primary unavailable");
  });
  const before = await failures("flag_read_failed");
  await refreshRisingWaveReadTarget(d);
  assert.equal(currentRisingWaveReadTarget(), "env");
  assert.equal(await failures("flag_read_failed"), before + 1);
  assert.deepEqual(logs, [[
    "rw_read_target_refresh_failed",
    { reason: "flag_read_failed", kept: "env", ever_read: false, error: "primary unavailable" },
  ]]);
});

test("a successful read adopts the flag's target and logs the first adoption and every change", async () => {
  let wanted: RisingWaveReadTarget = "alternate";
  const { deps: d, logs } = deps(async () => wanted);
  await refreshRisingWaveReadTarget(d);
  assert.equal(currentRisingWaveReadTarget(), "alternate");
  assert.equal(await gauge("alternate"), 1);
  assert.equal(await gauge("env"), 0);
  await refreshRisingWaveReadTarget(d);
  wanted = "env";
  await refreshRisingWaveReadTarget(d);
  assert.equal(currentRisingWaveReadTarget(), "env");
  assert.equal(await gauge("env"), 1);
  assert.equal(await gauge("alternate"), 0);
  assert.deepEqual(logs, [
    ["rw_read_target_adopted", { target: "alternate", initial: true }],
    ["rw_read_target_changed", { from: "alternate", to: "env" }],
  ]);
});

test("last known good: a failed read after a successful one keeps the adopted target, never the default", async () => {
  let fail = false;
  const { deps: d, logs } = deps(async () => {
    if (fail) throw new Error("connect ECONNREFUSED");
    return "alternate";
  });
  await refreshRisingWaveReadTarget(d);
  fail = true;
  await refreshRisingWaveReadTarget(d);
  await refreshRisingWaveReadTarget(d);
  assert.equal(currentRisingWaveReadTarget(), "alternate");
  assert.deepEqual(logs.slice(1).map(([event, fields]) => [event, fields.kept, fields.ever_read]), [
    ["rw_read_target_refresh_failed", "alternate", true],
    ["rw_read_target_refresh_failed", "alternate", true],
  ]);
});

test("asking for an alternate this process has no URL for keeps the current target and reports it", async () => {
  const { deps: d, logs } = deps(async () => "alternate", { alternateConfigured: false });
  const before = await failures("alternate_unconfigured");
  await refreshRisingWaveReadTarget(d);
  assert.equal(currentRisingWaveReadTarget(), "env");
  assert.equal(await failures("alternate_unconfigured"), before + 1);
  assert.equal(logs[0]?.[1].reason, "alternate_unconfigured");
});

test("concurrent refreshes share one flag read", async () => {
  let reads = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { deps: d } = deps(async () => {
    reads += 1;
    await gate;
    return "alternate";
  });
  const first = refreshRisingWaveReadTarget(d);
  const second = refreshRisingWaveReadTarget(d);
  release();
  await Promise.all([first, second]);
  assert.equal(reads, 1);
});

test("the background refresh is off under NODE_ENV=test unless forced, and reads at once when started", async () => {
  ensureRisingWaveReadTargetRefresh();
  assert.equal(__testRisingWaveReadTarget.isRefreshRunning(), false);
  let reads = 0;
  const { deps: d } = deps(async () => {
    reads += 1;
    return "env";
  });
  ensureRisingWaveReadTargetRefresh({ force: true, deps: d });
  assert.equal(__testRisingWaveReadTarget.isRefreshRunning(), true);
  await refreshRisingWaveReadTarget(d);
  assert.equal(reads, 1, "the start-up read and the awaited one are the same in-flight read");
  assert.equal(currentRisingWaveReadTarget(), "env");
});

test("getRisingWavePool serves the env pool by default and the alternate pool only while selected and configured", async () => {
  process.env.RISINGWAVE_DATABASE_URL = "postgres://env-host:4566/dev";
  delete process.env.RISINGWAVE_ALTERNATE_DATABASE_URL;
  const envPool = getRisingWavePool();
  assert.ok(envPool);
  assert.equal(envPool.options.min, 2);
  assert.equal(getRisingWaveReadTarget(), "env");

  // Selected but no alternate URL in this process: still the env pool, atomic target stays "env", and envPool is NOT closed.
  __testRisingWaveReadTarget.set("alternate");
  assert.equal(getRisingWavePool(), envPool);
  assert.deepEqual(getRisingWavePoolWithTarget(), { pool: envPool, target: "env" });
  assert.equal((envPool as { ending?: boolean }).ending, false);
  assert.equal(getRisingWaveReadTarget(), "env");

  process.env.RISINGWAVE_ALTERNATE_DATABASE_URL = "postgres://alternate-host:4566/dev";
  const alternateSelection = getRisingWavePoolWithTarget();
  const alternatePool = alternateSelection.pool;
  assert.ok(alternatePool);
  assert.equal(alternateSelection.target, "alternate");
  assert.equal(getRisingWavePool(), alternatePool);
  assert.notEqual(alternatePool, envPool);
  assert.equal(getRisingWaveReadTarget(), "alternate");
  assert.equal(alternatePool.options.min, 2, "the active target pool keeps min=2 warm connections");
  assert.equal(__testRisingWavePool.isRetiredPendingDrain(envPool), true, "the retired env pool is removed from selection and scheduled for 30s drain");
  assert.equal((envPool as { ending?: boolean }).ending, false, "pool.end() waits for the 30s drain grace window");

  // Switching back removes alternatePool into the 30s drain queue and creates a fresh env pool with min=2.
  __testRisingWaveReadTarget.set("env");
  const backToEnv = getRisingWavePoolWithTarget();
  assert.equal(backToEnv.target, "env");
  assert.ok(backToEnv.pool);
  assert.notEqual(backToEnv.pool, envPool);
  assert.notEqual(backToEnv.pool, alternatePool);
  assert.equal(__testRisingWavePool.isRetiredPendingDrain(backToEnv.pool), false);
  assert.equal((backToEnv.pool as { ending?: boolean }).ending, false);
  assert.equal(backToEnv.pool.options.min, 2);
  assert.equal(__testRisingWavePool.isRetiredPendingDrain(alternatePool), true);
  assert.equal(getRisingWavePool(), backToEnv.pool);
  assert.equal(getRisingWaveReadTarget(), "env");
});

test("with RisingWave unconfigured there is no pool whatever the target", () => {
  delete process.env.RISINGWAVE_DATABASE_URL;
  process.env.RISINGWAVE_ALTERNATE_DATABASE_URL = "postgres://alternate-host:4566/dev";
  __testRisingWaveReadTarget.set("alternate");
  assert.equal(getRisingWavePool(), null);
  assert.deepEqual(getRisingWavePoolWithTarget(), { pool: null, target: "env" });
});

test("boot: the first flag read lands before serving, so a new task starts on the flag's target", async () => {
  const { deps: d, logs } = deps(async () => "alternate");
  const outcome = await primeRisingWaveReadTarget({ force: true, deps: d, timeoutMs: 2_000 });
  assert.equal(outcome, "read");
  assert.equal(currentRisingWaveReadTarget(), "alternate");
  assert.equal(__testRisingWaveReadTarget.isRefreshRunning(), true);
  assert.deepEqual(logs, [["rw_read_target_adopted", { target: "alternate", initial: true }]]);
});

test("boot: a flag read slower than the bound starts on env, logs it, and is adopted when it lands", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { deps: d, logs } = deps(async () => {
    await gate;
    return "alternate";
  });
  const outcome = await primeRisingWaveReadTarget({ force: true, deps: d, timeoutMs: 20 });
  assert.equal(outcome, "timed_out");
  assert.equal(currentRisingWaveReadTarget(), "env");
  assert.deepEqual(logs, [["rw_read_target_boot_read_timed_out", { timeout_ms: 20, target: "env" }]]);
  release();
  await refreshRisingWaveReadTarget(d);
  assert.equal(currentRisingWaveReadTarget(), "alternate");
});

test("boot: a failed first read starts on env without throwing", async () => {
  const { deps: d, logs } = deps(async () => {
    throw new Error("primary unavailable");
  });
  assert.equal(await primeRisingWaveReadTarget({ force: true, deps: d, timeoutMs: 2_000 }), "read");
  assert.equal(currentRisingWaveReadTarget(), "env");
  assert.equal(logs[0]?.[0], "rw_read_target_refresh_failed");
});
