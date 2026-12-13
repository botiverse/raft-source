// Worker observability §2: the one notice to the parent when a running turn
// makes no output (workerNoOutput.ts), on a fake clock with timers run by
// hand, and the tool call's own CPU it waits on (fixture /proc text).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "vitest";
import { WORKER_NO_OUTPUT_AFTER_DEFAULT_MS } from "@botiverse/raft-shared";
import { ProcessSampler, WorkerObservedHub } from "./workerObserved";
import { WORKER_NO_OUTPUT_RECHECK_MS, WorkerNoOutputWatch, type WorkerNoOutputFire } from "./workerNoOutput";
import { DelegationTable } from "./delegationTable";
import { parseWorkerName } from "./workerIdentity";

const MIN = 60_000;
const AFTER = WORKER_NO_OUTPUT_AFTER_DEFAULT_MS;

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "worker-no-output-")));
  temps.push(dir);
  return dir;
}

const STAT = (pid: number, ppid: number, utime: number, stime: number) => `${pid} (node) S ${ppid} 1 1 0 -1 4194560 100 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 100 1000 100`;
const STATUS = (kb: number) => `Name:\tnode\nVmRSS:\t${kb} kB\n`;

/**
 * A Worker's observer and its watch on a fake clock. Timers are kept and run by `advance` once due. `proc`: the
 * runtime tree's processes as fixture /proc text (root 10), for the tool call's own CPU.
 */
function setup(options: { afterMs?: number; proc?: () => Array<{ pid: number; ppid: number; ticks: number }>; unread?: () => boolean; ending?: () => boolean; watchAt?: number } = {}) {
  let now = 1_000_000;
  const timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
  const workspace = tempDir();
  const cwd = path.join(workspace, "workers", "w1");
  mkdirSync(cwd, { recursive: true });
  const sampler = new ProcessSampler({
    platform: "linux",
    now: () => now,
    clockTicksPerSecond: () => 100,
    procPids: () => (options.proc?.() ?? []).map((row) => row.pid),
    procRead: (pid, file) => {
      const row = (options.proc?.() ?? []).find((each) => each.pid === pid);
      if (!row) return null;
      return file === "status" ? STATUS(1024) : STAT(row.pid, row.ppid, row.ticks, 0);
    },
  });
  const hub = new WorkerObservedHub({
    now: () => now,
    platform: "linux",
    sampler,
    runtimeRootOf: () => (options.proc ? 10 : null),
    setTimer: (fn, ms) => {
      const timer = { at: now + ms, fn, cancelled: false };
      timers.push(timer);
      return { cancel: () => { timer.cancelled = true; } };
    },
  });
  const observed = hub.open("k1", { cwd, workspace, gitDirs: () => [] });
  const fired: WorkerNoOutputFire[] = [];
  const held: string[] = [];
  const makeWatch = () => new WorkerNoOutputWatch(observed, {
    now: () => now,
    timer: (fn, ms) => hub.timer(fn, ms),
    ending: () => options.ending?.() ?? false,
    hasUnreadItem: () => options.unread?.() ?? false,
    fire: (fire) => {
      fired.push(fire);
      return true;
    },
    held: (reason) => held.push(reason),
  }, options.afterMs ?? AFTER);
  let watch = makeWatch();
  observed.onOutput = () => watch.changed();
  /** Moves the clock, running each timer due on the way (and what they schedule), then lets async checks settle. */
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((timer) => !timer.cancelled && timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.cancelled = true;
      now = Math.max(now, due.at);
      due.fn();
      // A check scans (fs reads): it settles before the clock moves on.
      await watch.pending;
      await new Promise((resolve) => setImmediate(resolve));
    }
    now = end;
  };
  return {
    hub,
    observed,
    fired,
    held,
    get watch() {
      return watch;
    },
    /** A daemon restart's watch: a new one, its clock from now. */
    restartWatch: () => {
      watch.stop();
      watch = makeWatch();
      observed.onOutput = () => watch.changed();
      return watch;
    },
    advance,
    now: () => now,
    /** A turn starts (its baseline scan settles). */
    turnStarted: async () => {
      observed.turnStarted();
      watch.changed();
      await advance(0);
    },
  };
}

test("past the threshold of a running turn without output: one notice, never again for that stretch", async () => {
  const t = setup();
  await t.turnStarted();
  const start = t.now();
  await t.advance(AFTER - MIN);
  assert.equal(t.fired.length, 0, "not before 20 min");
  await t.advance(MIN);
  assert.deepEqual(t.fired, [{ since: start, waited: null }]);
  await t.advance(3 * AFTER);
  assert.equal(t.fired.length, 1, "the parent does nothing: no repeat");
  t.observed.stop();
});

test("it re-arms only after new output, and in a new turn", async () => {
  const t = setup();
  await t.turnStarted();
  await t.advance(AFTER);
  assert.equal(t.fired.length, 1);
  // Output: a new stretch starts there.
  t.observed.noteOutput("message", "#eng:#7");
  const outputAt = t.now();
  await t.advance(AFTER - MIN);
  assert.equal(t.fired.length, 1);
  await t.advance(MIN);
  assert.equal(t.fired.length, 2);
  assert.equal(t.fired[1]!.since, outputAt);
  // A new turn after an idle stretch: a new stretch from its start.
  t.observed.turnEnded();
  t.watch.changed();
  await t.advance(2 * AFTER);
  assert.equal(t.fired.length, 2, "none while idle");
  await t.turnStarted();
  await t.advance(AFTER);
  assert.equal(t.fired.length, 3);
  t.observed.stop();
});

test("none while it is ending, none with `off`, and none while that Worker has an unread item (told once it is read)", async () => {
  let ending = false;
  const a = setup({ ending: () => ending });
  await a.turnStarted();
  ending = true;
  await a.advance(2 * AFTER);
  assert.equal(a.fired.length, 0);
  a.observed.stop();

  const off = setup({ afterMs: 0 });
  await off.turnStarted();
  await off.advance(10 * AFTER);
  assert.equal(off.fired.length, 0);
  assert.equal(off.watch.on, false);
  off.observed.stop();

  let unread = true;
  const b = setup({ unread: () => unread });
  await b.turnStarted();
  await b.advance(AFTER + 5 * MIN);
  assert.equal(b.fired.length, 0);
  assert.ok(b.held.includes("unread_item"));
  unread = false;
  await b.advance(WORKER_NO_OUTPUT_RECHECK_MS);
  assert.equal(b.fired.length, 1, "its report was read: the notice comes");
  b.observed.stop();
});

test("a stop of the watch (its end) tells nothing more", async () => {
  const t = setup();
  await t.turnStarted();
  t.watch.stop();
  await t.advance(2 * AFTER);
  assert.equal(t.fired.length, 0);
  t.observed.stop();
});

test("a daemon restart starts the clock from the restart, not the old turn's start", async () => {
  const t = setup();
  await t.turnStarted();
  await t.advance(AFTER - MIN);
  const restartedAt = t.now();
  t.restartWatch().changed();
  await t.advance(MIN);
  assert.equal(t.fired.length, 0, "the old turn's start is not where the clock starts");
  await t.advance(AFTER - 2 * MIN);
  assert.equal(t.fired.length, 0);
  await t.advance(MIN);
  assert.deepEqual(t.fired, [{ since: restartedAt, waited: null }]);
  t.observed.stop();
});

test("inside one tool call whose own processes keep a core busy, the notice waits for its end and says it waited", async () => {
  // The runtime (10) and its tool call's shell (20) with a build under it (21) at 95% of a core from `buildFrom`.
  let clock = () => 0;
  let buildFrom: number | null = null;
  let tree = () => [{ pid: 10, ppid: 1, ticks: 0 }];
  const t = setup({ proc: () => tree() });
  clock = t.now;
  await t.turnStarted();
  await t.hub.sampleNow();
  t.observed.noteToolCall("Bash", { command: "npm run build" }, "c1");
  tree = () => [{ pid: 10, ppid: 1, ticks: 0 }, { pid: 20, ppid: 10, ticks: 0 }, { pid: 21, ppid: 20, ticks: buildFrom === null ? 0 : Math.round((clock() - buildFrom) / 1000 * 95) }];
  await t.advance(AFTER - 2 * MIN);
  buildFrom = t.now();
  await t.hub.sampleNow();
  await t.advance(15_000);
  await t.hub.sampleNow();
  assert.equal(t.observed.openCall()?.toolCpuPct, 95);
  await t.advance(2 * MIN);
  assert.equal(t.fired.length, 0, "a long build: it waits");
  assert.ok(t.held.includes("busy_tool"));
  await t.advance(5 * MIN);
  assert.equal(t.fired.length, 0);
  t.observed.noteToolEnded("c1");
  t.watch.changed();
  await t.advance(0);
  assert.equal(t.fired.length, 1);
  assert.equal(t.fired[0]!.waited?.tool, "Bash");
  assert.equal(t.fired[0]!.waited?.ended, true);
  t.observed.stop();
});

test("the wait is capped at 2x the threshold; a busy runtime with an idle tool call is no reason to wait", async () => {
  let clock = () => 0;
  let tree = () => [{ pid: 10, ppid: 1, ticks: 0 }];
  const t = setup({ proc: () => tree() });
  clock = t.now;
  await t.turnStarted();
  const start = t.now();
  await t.hub.sampleNow();
  t.observed.noteToolCall("Bash", { command: "make" }, "c1");
  // `make` at 100% of a core from the start.
  tree = () => [{ pid: 10, ppid: 1, ticks: 0 }, { pid: 20, ppid: 10, ticks: Math.round((clock() - start) / 10) }];
  await t.hub.sampleNow();
  await t.advance(AFTER + MIN);
  assert.equal(t.fired.length, 0);
  await t.advance(start + 2 * AFTER - t.now());
  assert.equal(t.fired.length, 1);
  assert.equal(t.fired[0]!.waited?.ended, false, "still running when the wait ran out");
  t.observed.stop();

  // The runtime itself busy (pid 10), its tool call's own process idle: told at the threshold.
  let uclock = () => 0;
  let busy = () => [{ pid: 10, ppid: 1, ticks: Math.round(uclock() / 10) }];
  const u = setup({ proc: () => busy() });
  uclock = u.now;
  await u.turnStarted();
  await u.hub.sampleNow();
  u.observed.noteToolCall("Bash", { command: "sleep 3600" }, "c1");
  busy = () => [{ pid: 10, ppid: 1, ticks: Math.round(uclock() / 10) }, { pid: 20, ppid: 10, ticks: 0 }];
  await u.hub.sampleNow();
  await u.advance(AFTER - MIN);
  await u.hub.sampleNow();
  assert.equal(u.observed.openCall()?.toolCpuPct, 0);
  await u.advance(MIN);
  assert.equal(u.fired.length, 1);
  assert.equal(u.fired[0]!.waited, null);
  u.observed.stop();
});

test("the sampler: a tool call's own CPU is its processes that were not in the tree before it (macOS too)", async () => {
  let now = 0;
  let tree = [{ pid: 10, ppid: 1, ticks: 100 }, { pid: 11, ppid: 10, ticks: 0 }];
  const sampler = new ProcessSampler({
    platform: "linux",
    now: () => now,
    clockTicksPerSecond: () => 100,
    procPids: () => tree.map((row) => row.pid),
    procRead: (pid, file) => {
      const row = tree.find((each) => each.pid === pid);
      return row ? (file === "status" ? STATUS(1) : STAT(row.pid, row.ppid, row.ticks, 0)) : null;
    },
  });
  const roots = new Map([["k1", 10]]);
  await sampler.sample(roots);
  const base = sampler.lastPids("k1")!;
  assert.deepEqual([...base].sort(), [10, 11]);
  now = 10_000;
  // The runtime (10) and a server it keeps (11) busy; the call's shell (30) born since, and its child (31).
  tree = [{ pid: 10, ppid: 1, ticks: 1_100 }, { pid: 11, ppid: 10, ticks: 500 }, { pid: 30, ppid: 10, ticks: 50 }, { pid: 31, ppid: 30, ticks: 550 }];
  const usage = (await sampler.sample(roots, new Map([["k1", base]]))).get("k1")!;
  assert.equal(usage.cpuPct, 210);
  assert.equal(usage.toolCpuPct, 60);
  const mac = new ProcessSampler({ platform: "darwin", runPs: async () => "  10 1 80.0 10\n  30 10 55.0 10\n  31 30 10.0 10\n" });
  const macUsage = (await mac.sample(roots, new Map([["k1", new Set([10])]]))).get("k1")!;
  assert.equal(macUsage.toolCpuPct, 65);
});

test("--no-output-after is kept on the Worker's record: a daemon start reads it back with the rest", () => {
  const dataDir = tempDir();
  const table = new DelegationTable(dataDir);
  const w1 = parseWorkerName("w1")!;
  const w2 = parseWorkerName("w2")!;
  table.addWorker("agent-1", { worker: w1, since: new Date(0).toISOString(), noOutputAfterMs: 0 });
  table.addWorker("agent-1", { worker: w2, since: new Date(0).toISOString(), noOutputAfterMs: 45 * MIN });
  assert.equal(table.workerOf("agent-1", w1)?.noOutputAfterMs, 0);
  const again = new DelegationTable(dataDir);
  const leftovers = again.leftovers().find((each) => each.parentAgentId === "agent-1");
  assert.deepEqual(leftovers?.holdingless.map((each) => [each.worker, each.noOutputAfterMs]), [["w1", 0], ["w2", 45 * MIN]]);
});
