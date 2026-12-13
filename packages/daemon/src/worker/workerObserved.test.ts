// Worker observability §1: what the daemon saw a Worker do (its last output,
// its last steps, its runtime's CPU and memory), with temp git repos, a fake
// clock and fixture /proc text.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "vitest";
import {
  parseProcCpu,
  parseProcRss,
  parsePsCpuRows,
  ProcessSampler,
  programWordsOf,
  ScanGate,
  statusPathsOf,
  stepTargetOf,
  walkFingerprint,
  WORKER_OBSERVED_SCAN_INTERVAL_MAX_MS,
  WORKER_OBSERVED_SCAN_INTERVAL_MS,
  WorkerObservedHub,
  type WorkerObserved,
} from "./workerObserved";
import { runGit, type RunGit } from "./workerWorkState";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "worker-observed-")));
  temps.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });
}

function repo(at: string): string {
  mkdirSync(at, { recursive: true });
  git(at, "init", "-q", "-b", "main");
  writeFileSync(path.join(at, "a.txt"), "one\n");
  git(at, "add", "a.txt");
  git(at, "commit", "-q", "-m", "first");
  return at;
}

/** A hub on a fake clock, no timers (scans are run by hand). */
function setup(options: { runGit?: RunGit; gitDirs?: string[]; cwd?: (workspace: string) => string } = {}) {
  let now = 1_000_000;
  const workspace = tempDir();
  const cwd = options.cwd ? options.cwd(workspace) : path.join(workspace, "workers", "w1");
  mkdirSync(cwd, { recursive: true });
  const hub = new WorkerObservedHub({ now: () => now, ...(options.runGit ? { runGit: options.runGit } : {}), setTimer: () => ({ cancel() {} }), runtimeRootOf: () => null });
  const observed = hub.open("k1", { cwd, workspace, gitDirs: () => options.gitDirs ?? [] });
  return { hub, observed, workspace, cwd, tick: (ms: number) => { now += ms; }, now: () => now };
}

async function turnWithBaseline(observed: WorkerObserved): Promise<void> {
  observed.turnStarted();
  await observed.scanNow();
}

test("a commit in a repo under its working directory is output, dated to the scan that saw it", async () => {
  const { observed, cwd, tick, now } = setup();
  const top = repo(path.join(cwd, "proj"));
  await turnWithBaseline(observed);
  assert.equal(observed.lastOutput as unknown, null, "the first scan of a turn only sets the baseline");
  assert.equal(observed.view(null, { privacy: false, steps: false }).noOutputThisTurn, true);
  writeFileSync(path.join(top, "b.txt"), "two\n");
  git(top, "add", "b.txt");
  git(top, "commit", "-q", "-m", "second");
  tick(120_000);
  await observed.scanNow();
  assert.deepEqual(observed.lastOutput, { at: now(), kind: "commit", where: "proj" });
  assert.equal(observed.view(null, { privacy: false, steps: false }).noOutputThisTurn, undefined);
});

test("an edit in a repo its git calls named is a file change; nothing changed is no output", async () => {
  let gitDirs: string[] = [];
  const { observed, workspace, tick } = setup({ gitDirs: [] });
  const top = repo(path.join(workspace, "repo"));
  gitDirs = [path.join(top, "sub")];
  mkdirSync(gitDirs[0]!);
  const named = observed["dirs"] as { gitDirs: () => readonly string[] };
  named.gitDirs = () => gitDirs;
  await turnWithBaseline(observed);
  tick(120_000);
  await observed.scanNow();
  assert.equal(observed.lastOutput as unknown, null, "unchanged");
  writeFileSync(path.join(top, "a.txt"), "changed\n");
  tick(120_000);
  await observed.scanNow();
  assert.equal(observed.lastOutput?.kind, "files");
  assert.equal(observed.lastOutput?.where, "repo");
});

test("a file its Write tool named outside any repo is output; one outside the parent's workspace is never read", async () => {
  const { observed, workspace, tick } = setup();
  const file = path.join(workspace, "notes", "out.md");
  mkdirSync(path.dirname(file), { recursive: true });
  await turnWithBaseline(observed);
  observed.noteToolCall("Write", JSON.stringify({ file_path: file, content: "x" }));
  writeFileSync(file, "hello\n");
  tick(120_000);
  await observed.scanNow();
  assert.equal(observed.lastOutput?.kind, "files");
  assert.equal(observed.steps.at(-1)?.target, "notes/out.md", "outside its working directory: relative to the parent's workspace");
  const outside = stepTargetOf("Write", JSON.stringify({ file_path: "/etc/hosts" }), { cwd: path.join(workspace, "w"), workspace });
  assert.deepEqual(outside, { target: "hosts" }, "named by its file name only, and not read");
});

test("a shallow walk of a working directory outside any repo sees a new file; ignored and linked trees do not count", async () => {
  const { observed, cwd, tick } = setup();
  writeFileSync(path.join(cwd, "draft.md"), "a\n");
  const elsewhere = tempDir();
  symlinkSync(elsewhere, path.join(cwd, "link"));
  mkdirSync(path.join(cwd, "node_modules"));
  await turnWithBaseline(observed);
  writeFileSync(path.join(elsewhere, "x"), "through the link\n");
  writeFileSync(path.join(cwd, "node_modules", "y"), "skipped\n");
  tick(120_000);
  await observed.scanNow();
  assert.equal(observed.lastOutput as unknown, null);
  writeFileSync(path.join(cwd, "result.md"), "b\n");
  tick(120_000);
  await observed.scanNow();
  assert.equal(observed.lastOutput?.kind, "files");
});

test("inside a repo, what it ignores (dist/) is no output: git's status covers the working directory, no walk", async () => {
  const { observed, cwd, tick } = setup({ cwd: (workspace) => path.join(workspace, "repo") });
  repo(cwd);
  writeFileSync(path.join(cwd, ".gitignore"), "dist/\n");
  git(cwd, "add", ".gitignore");
  git(cwd, "commit", "-q", "-m", "ignore");
  mkdirSync(path.join(cwd, "dist"));
  await turnWithBaseline(observed);
  writeFileSync(path.join(cwd, "dist", "bundle.js"), "x\n");
  tick(120_000);
  await observed.scanNow();
  assert.equal(observed.lastOutput as unknown, null);
});

test("a post and a task status change are output; a progress report never reaches it", async () => {
  const { observed, tick, now } = setup();
  await turnWithBaseline(observed);
  tick(5_000);
  observed.noteOutput("task", "#eng:#7");
  assert.deepEqual(observed.lastOutput, { at: now(), kind: "task", where: "#eng:#7" });
  tick(5_000);
  observed.noteOutput("message", "#eng:#7");
  assert.equal(observed.lastOutput?.kind, "message");
});

test("a repo read that timed out is not read, never no output; twice in a row: its stat only, for the rest of the turn", async () => {
  let slow = false;
  let calls = 0;
  const fake: RunGit = async (args, cwd, timeoutMs, options) => {
    calls += 1;
    if (slow && args.includes("status")) return { stdout: null, timedOut: true };
    return runGit(args, cwd, timeoutMs, options);
  };
  const { observed, cwd, tick } = setup({ runGit: fake });
  const top = repo(path.join(cwd, "proj"));
  await turnWithBaseline(observed);
  slow = true;
  writeFileSync(path.join(top, "a.txt"), "changed\n");
  tick(120_000);
  await observed.scanNow();
  assert.equal(observed.lastOutput as unknown, null, "a timed-out read says nothing either way");
  assert.deepEqual(observed.view(null, { privacy: false, steps: false }).unread, ["proj"]);
  tick(120_000);
  await observed.scanNow();
  const before = calls;
  // Stat'ed only now: `git add` moves its index, which counts as a file change.
  git(top, "add", "a.txt");
  tick(120_000);
  await observed.scanNow();
  assert.equal(calls - before, 0, "no git call for a stat-only repo");
  assert.equal(observed.lastOutput?.kind, "files");
  assert.deepEqual(observed.view(null, { privacy: false, steps: false }).unread, ["proj"], "its files still count as not read");
  // A commit is still seen by its log's stat.
  git(top, "commit", "-q", "-m", "second");
  tick(120_000);
  await observed.scanNow();
  assert.equal(observed.lastOutput?.kind, "commit");
});

test("a slow scan doubles the interval (capped), a fast one halves it back", async () => {
  let clock: () => void = () => {};
  const fake: RunGit = async (args, cwd, timeoutMs, options) => {
    clock();
    return runGit(args, cwd, timeoutMs, options);
  };
  const { observed, cwd, tick } = setup({ runGit: fake });
  repo(path.join(cwd, "proj"));
  clock = () => tick(600);
  await turnWithBaseline(observed);
  assert.equal(observed.intervalMs, 2 * WORKER_OBSERVED_SCAN_INTERVAL_MS);
  for (let i = 0; i < 5; i += 1) await observed.scanNow();
  assert.equal(observed.intervalMs, WORKER_OBSERVED_SCAN_INTERVAL_MAX_MS);
  clock = () => {};
  await observed.scanNow();
  assert.equal(observed.intervalMs, WORKER_OBSERVED_SCAN_INTERVAL_MAX_MS / 2);
  await observed.scanNow();
  await observed.scanNow();
  await observed.scanNow();
  assert.equal(observed.intervalMs, WORKER_OBSERVED_SCAN_INTERVAL_MS);
});

test("scans never overlap for one Worker, and at most two run at once on the Computer", async () => {
  const gate = new ScanGate(2);
  let running = 0;
  let most = 0;
  const releases: Array<() => void> = [];
  const work = () => gate.run(async () => {
    running += 1;
    most = Math.max(most, running);
    await new Promise<void>((resolve) => releases.push(resolve));
    running -= 1;
  });
  const all = [work(), work(), work(), work()];
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(running, 2);
  while (releases.length > 0 || running > 0) {
    releases.shift()?.();
    await new Promise((resolve) => setImmediate(resolve));
  }
  await Promise.all(all);
  assert.equal(most, 2);

  const { observed } = setup();
  observed.turnStarted();
  const first = observed.scanNow();
  assert.equal(observed.scanNow(), first, "a second scan of a Worker while its first runs is that one");
  await first;
});

test("steps: the last five, newest first; a file tool's path relative to its working directory, a shell call's program words; privacy: tool names only", () => {
  const { observed, cwd } = setup();
  observed.noteToolCall("Read", JSON.stringify({ file_path: path.join(cwd, "src", "bench.ts") }));
  observed.noteToolCall("Bash", JSON.stringify({ command: "cd proj && FOO=1 npm test -- --watch=false" }));
  observed.noteToolCall("Bash", "git -C ../x commit -m 'secret message'");
  observed.noteToolCall("Grep", JSON.stringify({ pattern: "password" }));
  observed.noteToolCall("Edit", JSON.stringify({ file_path: path.join(cwd, "src", "bench.ts") }));
  observed.noteToolCall("Bash", JSON.stringify({ command: "pnpm run build --filter x" }));
  const view = observed.view(null, { privacy: false, steps: true });
  assert.deepEqual(view.steps?.map((step) => [step.tool, step.target]), [
    ["Bash", "pnpm run build"],
    ["Edit", "src/bench.ts"],
    ["Grep", undefined],
    ["Bash", "git commit"],
    ["Bash", "npm test"],
  ]);
  assert.equal(view.tool, "Bash");
  assert.deepEqual(observed.view(null, { privacy: true, steps: true }).steps?.map((step) => step.target), [undefined, undefined, undefined, undefined, undefined]);
  assert.equal(observed.view(null, { privacy: false, steps: false }).steps, undefined, "steps only when asked (a list filtered to one Worker)");
});

test("program words: no arguments, setup commands skipped", () => {
  assert.equal(programWordsOf("npm test"), "npm test");
  assert.equal(programWordsOf("cat secret.txt"), "cat");
  assert.equal(programWordsOf("/usr/bin/python3 -m pytest"), "python3");
  assert.equal(programWordsOf("cd a; export X=1; cargo build --release"), "cargo build");
  assert.equal(programWordsOf("git --no-pager log"), "git log");
  assert.equal(programWordsOf("cd only"), null);
});

test("git status -z paths: changed, renamed (its new name), unmerged, untracked", () => {
  const out = [
    "1 .M N... 100644 100644 100644 abc abc src/a b.ts",
    "2 R. N... 100644 100644 100644 abc abc R100 new.ts",
    "old.ts",
    "u UU N... 100644 100644 100644 100644 a b c conflict.ts",
    "? notes.md",
    "",
  ].join("\0");
  assert.deepEqual(statusPathsOf(out), ["src/a b.ts", "new.ts", "conflict.ts", "notes.md"]);
});

test("the walk looks at no more than its cap, and not past the scan deadline", async () => {
  const dir = tempDir();
  for (let i = 0; i < 5; i += 1) writeFileSync(path.join(dir, `f${i}`), "x");
  const capped = await walkFingerprint(dir, new Set(), 3);
  writeFileSync(path.join(dir, "f4"), "changed past the cap");
  assert.equal(await walkFingerprint(dir, new Set(), 3), capped);
  assert.notEqual(await walkFingerprint(dir, new Set(), 10), capped);
  // Past the scan's deadline the walk is not read: null, never a fingerprint.
  assert.equal(await walkFingerprint(dir, new Set(), 10, 0, () => 1), null);
});

// ── CPU and memory ──

const STAT = (pid: number, ppid: number, utime: number, stime: number) => `${pid} (node (worker) x) S ${ppid} ${pid} ${pid} 0 -1 4194560 100 0 0 0 ${utime} ${stime} 0 0 20 0 11 0 5000 1000000 2000 18446744073709551615`;
const STATUS = (kb: number) => `Name:\tnode\nState:\tS (sleeping)\nVmRSS:\t   ${kb} kB\nThreads:\t11\n`;

test("/proc fixtures: CPU time from stat (a name with spaces and parens), memory from status", () => {
  assert.deepEqual(parseProcCpu(STAT(42, 1, 700, 300)), { ppid: 1, ticks: 1000 });
  assert.equal(parseProcRss(STATUS(2048)), 2048 * 1024);
  assert.equal(parseProcRss("Name:\tzombie\n"), null);
});

test("Linux: CPU as % of one core over the time between samples, the runtime and its descendants summed", async () => {
  let now = 0;
  let ticks = { root: 100, child: 50 };
  const sampler = new ProcessSampler({
    platform: "linux",
    now: () => now,
    clockTicksPerSecond: () => 100,
    procPids: () => [10, 11, 12, 99],
    procRead: (pid, file) => {
      if (file === "status") return pid === 99 ? STATUS(1) : STATUS(1024);
      if (pid === 10) return STAT(10, 1, ticks.root, 0);
      if (pid === 11) return STAT(11, 10, ticks.child, 0);
      if (pid === 12) return STAT(12, 11, 0, 0);
      return STAT(99, 1, 99_999, 0);
    },
  });
  const roots = new Map([["k1", 10]]);
  const first = await sampler.sample(roots);
  assert.deepEqual(first.get("k1"), { rssBytes: 3 * 1024 * 1024 }, "a first sample: memory only");
  now = 15_000;
  ticks = { root: 100 + 1_200, child: 50 + 225 };
  const second = await sampler.sample(roots);
  assert.equal(second.get("k1")?.cpuPct, Math.round((1_425 / 100) / 15 * 100));
  assert.equal(second.get("k1")?.rssBytes, 3 * 1024 * 1024);
});

test("macOS: one ps for every tree; Windows: nothing read (no fields)", async () => {
  let runs = 0;
  const mac = new ProcessSampler({
    platform: "darwin",
    runPs: async () => {
      runs += 1;
      return "  10     1  80.5  2048\n  11    10  15.0  1024\n  20     1   5.0   512\n";
    },
  });
  const usage = await mac.sample(new Map([["k1", 10], ["k2", 20]]));
  assert.equal(runs, 1);
  assert.deepEqual(usage.get("k1"), { cpuPct: 96, rssBytes: 3072 * 1024 });
  assert.deepEqual(usage.get("k2"), { cpuPct: 5, rssBytes: 512 * 1024 });
  assert.deepEqual(parsePsCpuRows("garbage\n"), []);
  const win = new ProcessSampler({ platform: "win32", runPs: async () => { throw new Error("never"); } });
  assert.equal((await win.sample(new Map([["k1", 10]]))).size, 0);
});

test("the hub: no CPU for a Worker whose runtime root is not its own (a shared host); the Computer's load, none on Windows", async () => {
  const hub = new WorkerObservedHub({
    platform: "linux",
    setTimer: () => ({ cancel() {} }),
    runtimeRootOf: (key) => (key === "own" ? 10 : null),
    sampler: new ProcessSampler({ platform: "linux", procPids: () => [10], procRead: (_pid, file) => (file === "status" ? STATUS(10) : STAT(10, 1, 1, 1)), clockTicksPerSecond: () => 100 }),
    loadavg: () => 7.84,
    cores: () => 4,
  });
  const dirs = { cwd: os.tmpdir(), workspace: os.tmpdir(), gitDirs: () => [] };
  const own = hub.open("own", dirs);
  const shared = hub.open("shared", dirs);
  own.turnStarted();
  shared.turnStarted();
  await hub.sampleNow();
  assert.equal(own.view(null, { privacy: false, steps: false }).rssBytes, 10 * 1024);
  assert.equal(shared.view(null, { privacy: false, steps: false }).rssBytes, undefined);
  assert.equal(shared.view(null, { privacy: false, steps: false }).cpuPct, undefined);
  assert.deepEqual(hub.computer(), { cores: 4, load1: 7.8, workers: 2 });
  own.stop();
  shared.stop();
  const windows = new WorkerObservedHub({ platform: "win32", cores: () => 8, loadavg: () => 0 });
  assert.deepEqual(windows.computer(), { cores: 8, workers: 0 });
});

test("its end's facts: its last output's age, and whether its last turn made any", async () => {
  const { observed, tick } = setup();
  observed.turnStarted();
  observed.noteOutput("message", "#eng:#7");
  observed.turnEnded();
  tick(30 * 60_000);
  observed.turnStarted();
  tick(34 * 60_000);
  assert.deepEqual(observed.endFacts(), { lastOutput: { ageMs: 64 * 60_000, kind: "message", where: "#eng:#7" }, lastTurnOutput: false });
});
