// Worker observability (design "Worker observability" §1): what the daemon
// saw a live Worker do, beside what it says about itself. Kept in memory per
// Worker (WorkerObserved) and per Computer (WorkerObservedHub):
//
// - Its last output: a commit (a known repo's `logs/HEAD` moved), changed
//   files (a known repo's `git status`, the files its own file tools named, a
//   shallow walk of its working directory outside any repo), a post in a
//   conversation it holds, or a task status change. A progress report is not
//   output: that is the Worker's own word.
// - Its last steps: the last WORKER_OBSERVED_STEPS_MAX tool calls, each with
//   a short target (a path, a program's first words; never arguments).
// - Its runtime's CPU and memory (its ledger root and descendants; Linux
//   `/proc`, macOS one `ps` for all; Windows: not read).
//
// No fs watch (recursive watches run out on big trees and differ per OS):
// a scan runs only while a turn runs, every WORKER_OBSERVED_SCAN_INTERVAL_MS,
// with a WORKER_OBSERVED_SCAN_BUDGET_MS budget, at most
// WORK_STATE_MAX_REPOS repos, never two of one Worker at once and at most
// WORKER_OBSERVED_SCANS_AT_ONCE on the Computer. A slow scan (over half its
// budget) doubles that Worker's interval (to at most
// WORKER_OBSERVED_SCAN_INTERVAL_MAX_MS); a fast one halves it back. The
// first scan of a turn sets the baseline; a change is dated to the scan that
// saw it. A repo whose read timed out is "not read" and never counts as no
// output; one that timed out twice in a row is only stat'ed (`logs/HEAD`
// and its index) for the rest of the turn.

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, type Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveToolSemantic, summarizeToolInput } from "@botiverse/raft-shared";
import { linuxClockTicksPerSecond } from "../drivers/processTree";
import { ambientProcessEnv } from "../processEnvPatch";
import { filterNamesOf, filterOffArgs, realOrNull, runGit as defaultRunGit, scanRepos, shellSegments, WORK_STATE_MAX_REPOS, type RunGit } from "./workerWorkState";

/** How often a running turn is scanned (the shortest interval). */
export const WORKER_OBSERVED_SCAN_INTERVAL_MS = 2 * 60_000;
/** A slow Computer's longest interval. */
export const WORKER_OBSERVED_SCAN_INTERVAL_MAX_MS = 10 * 60_000;
/** One Worker's scan, at most. */
export const WORKER_OBSERVED_SCAN_BUDGET_MS = 2_000;
/** Scans running at once on this Computer, at most (the others wait their turn). */
export const WORKER_OBSERVED_SCANS_AT_ONCE = 2;
/** Tool calls remembered. */
export const WORKER_OBSERVED_STEPS_MAX = 5;
/** Files its file tools named that are stat'ed, at most (the newest). */
export const WORKER_OBSERVED_FILES_MAX = 32;
/** Entries the walk of its working directory looks at, at most. */
export const WORKER_OBSERVED_WALK_MAX = 2_000;
/** A step's target, at most this many characters (the start is cut: `…/src/bench.ts`). */
export const WORKER_OBSERVED_TARGET_MAX_CHARS = 40;
/** How often CPU and memory are sampled while a turn runs. */
export const WORKER_OBSERVED_SAMPLE_INTERVAL_MS = 15_000;
/** Changed paths of one repo whose size and mtime are read, at most. */
const CHANGED_PATHS_STATED_MAX = 500;
const WALK_SKIP = new Set([".git", "node_modules"]);

export type WorkerOutputKind = "commit" | "files" | "message" | "task";

/** One output: when the daemon saw it, what it was, and where (a repo's directory name, a conversation). */
export interface WorkerOutput {
  at: number;
  kind: WorkerOutputKind;
  where?: string;
}

/** One tool call: its name, a short target (absent when none is safe to name), when it started. */
export interface WorkerStep {
  tool: string;
  target?: string;
  at: number;
  /** Its call id, for its input when that comes after the start. */
  callId?: string;
}

/** What `raft worker list` reads of one Worker (ages at `now`). */
export type WorkerObservedView = {
  /** A turn is running. */
  turn: boolean;
  /** Its last output, any turn; absent when none was seen. */
  lastOutputAgeMs?: number;
  outputKind?: WorkerOutputKind;
  /** The running turn has made no output so far. */
  noOutputThisTurn?: true;
  /** Repos the last scan could not read (their directory names). */
  unread?: string[];
  lastActionAgeMs?: number;
  /** The latest tool call's name. */
  tool?: string;
  cpuPct?: number;
  rssBytes?: number;
  /** Newest first; targets left out in privacy mode. */
  steps?: Array<{ tool: string; target?: string; ageMs: number }>;
};

// ── steps ──

/** Programs whose first argument names what they do (`git commit`, `npm test`); any other program is its name alone. */
const SUBCOMMAND_PROGRAMS = new Set(["git", "npm", "pnpm", "yarn", "bun", "npx", "cargo", "go", "docker", "kubectl", "gh", "raft", "make", "uv", "pip", "pip3", "poetry", "dotnet", "mvn", "gradle", "deno", "stamp", "terraform", "helm", "brew", "apt", "systemctl"]);
/** Commands that only set up the shell: the program words come from the next one. */
const SETUP_COMMANDS = new Set(["cd", "pushd", "popd", "export", "set", "source", ".", "true", "unset", "ulimit", "umask"]);
const PLAIN_WORD = /^[a-z][a-z0-9:_.-]{0,30}$/u;

/**
 * A shell command's first program words, no arguments: `git commit`, `npm
 * test`, `npm run build`, `pytest`. Setup commands (`cd x &&`) and
 * variable assignments are skipped. Null when nothing reads as a program.
 */
export function programWordsOf(command: string): string | null {
  for (const words of shellSegments(command)) {
    let at = 0;
    while (at < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[at]!)) at += 1;
    const verb = words[at];
    if (!verb || SETUP_COMMANDS.has(verb)) continue;
    const program = verb.split(/[\\/]/u).pop()!;
    if (!PLAIN_WORD.test(program) && !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,30}$/u.test(program)) return null;
    const out = [program];
    if (SUBCOMMAND_PROGRAMS.has(program)) {
      // `git -C dir status`: its options are skipped (with `-C`'s and `-c`'s values).
      let i = at + 1;
      while (i < words.length && words[i]!.startsWith("-")) i += words[i] === "-C" || words[i] === "-c" ? 2 : 1;
      const sub = words[i];
      if (sub && PLAIN_WORD.test(sub)) {
        out.push(sub);
        const next = words[i + 1];
        if ((sub === "run" || sub === "exec" || sub === "x") && next && PLAIN_WORD.test(next)) out.push(next);
      }
    }
    return out.join(" ");
  }
  return null;
}

function cutStart(text: string, max = WORKER_OBSERVED_TARGET_MAX_CHARS): string {
  return text.length <= max ? text : `…${text.slice(text.length - max + 1)}`;
}

/** The parsed input of a tool call (a JSON object, else the text as given). */
function parsedInput(input: unknown): unknown {
  if (typeof input !== "string") return input;
  const trimmed = input.trim();
  if (!trimmed.startsWith("{")) return trimmed;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return trimmed;
  }
}

/**
 * A tool call's short target: a file tool's path (relative to `cwd` when it
 * is under it, else to `workspace`, else its file name), a shell call's
 * program words; nothing for any other tool (a search pattern, a URL).
 * `file`: the absolute path a file tool writes, for the output scan.
 */
export function stepTargetOf(tool: string, input: unknown, dirs: { cwd: string; workspace: string }): { target?: string; file?: string } {
  const semantic = resolveToolSemantic(tool);
  const value = parsedInput(input);
  if (semantic === "bash") {
    const command = typeof value === "string" ? value : value && typeof value === "object" ? (value as { command?: unknown; cmd?: unknown }).command ?? (value as { cmd?: unknown }).cmd : null;
    const text = typeof command === "string" ? command : Array.isArray(command) && command.every((each) => typeof each === "string") ? (command.length >= 3 && /^-\w*c$/u.test(command[1]!) ? command[2]! : command.join(" ")) : null;
    const words = text ? programWordsOf(text) : null;
    return words ? { target: cutStart(words) } : {};
  }
  if (semantic === "write_file" || semantic === "edit_file" || semantic === "read_file") {
    const named = value && typeof value === "object" ? summarizeToolInput(tool, value) : "";
    if (typeof named !== "string" || !named || /[\0\n\r]/u.test(named)) return {};
    const abs = path.resolve(dirs.cwd, named);
    const under = (root: string) => abs === root || abs.startsWith(`${root}${path.sep}`);
    const shown = under(dirs.cwd) ? path.relative(dirs.cwd, abs) : under(dirs.workspace) ? path.relative(dirs.workspace, abs) : path.basename(abs);
    const target = cutStart(shown.split(path.sep).join("/") || ".");
    // Only a file it writes, inside the parent's workspace, is read for output.
    return { target, ...(semantic !== "read_file" && under(dirs.workspace) ? { file: abs } : {}) };
  }
  return {};
}

// ── the scan's facts ──

function statOrNull(file: string): Stats | null {
  try {
    return lstatSync(file);
  } catch {
    return null;
  }
}

/** A file's size and mtime, or `absent`: what changes when it is written. */
export function statKey(file: string): string {
  const stats = statOrNull(file);
  return stats ? `${stats.size}:${stats.mtimeMs}` : "absent";
}

/** A repo's git directory: `.git`, or where a worktree's `.git` file points. */
export function gitDirOf(top: string): string | null {
  const dotGit = path.join(top, ".git");
  const stats = statOrNull(dotGit);
  if (!stats) return null;
  if (stats.isDirectory()) return dotGit;
  try {
    const match = /^gitdir:\s*(.+)$/mu.exec(readFileSync(dotGit, "utf8"));
    return match ? path.resolve(top, match[1]!.trim()) : null;
  } catch {
    return null;
  }
}

/** The paths of `git status --porcelain=v2 -z` output (a rename's new path; its old one is the entry after). */
export function statusPathsOf(output: string): string[] {
  const paths: string[] = [];
  const entries = output.split("\0");
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (entry.startsWith("1 ")) paths.push(entry.split(" ").slice(8).join(" "));
    else if (entry.startsWith("2 ")) {
      paths.push(entry.split(" ").slice(9).join(" "));
      i += 1;
    } else if (entry.startsWith("u ")) paths.push(entry.split(" ").slice(10).join(" "));
    else if (entry.startsWith("? ")) paths.push(entry.slice(2));
  }
  return paths;
}

/**
 * A fingerprint of `root`'s tree: each entry's path, size and mtime, at most
 * `max` entries, breadth first in name order. Never through a link (a link
 * itself is not looked at), never into `.git`, `node_modules` or `skip`
 * (repos, which git reads).
 */
export async function walkFingerprint(
  root: string,
  skip: ReadonlySet<string>,
  max = WORKER_OBSERVED_WALK_MAX,
  deadline = Number.POSITIVE_INFINITY,
  now: () => number = Date.now,
): Promise<string | null> {
  const hash = createHash("sha1");
  let looked = 0;
  const queue = [root];
  while (queue.length > 0 && looked < max) {
    // Bound by the scan's budget: a walk cut short is not read (null), never "no output".
    // Async fs and one directory per step keep the daemon's loop free on a slow disk (Windows with Defender).
    if (now() >= deadline) return null;
    const dir = queue.shift()!;
    let names: string[];
    try {
      names = (await readdir(dir)).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      if (++looked > max) break;
      if (WALK_SKIP.has(name)) continue;
      const child = path.join(dir, name);
      if (skip.has(child)) continue;
      let stats: Stats;
      try {
        stats = await lstat(child);
      } catch {
        continue;
      }
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) queue.push(child);
      else hash.update(`${path.relative(root, child)}\0${stats.size}\0${stats.mtimeMs}\n`);
    }
  }
  return hash.digest("hex");
}

/** One repo as a scan read it: its commit log's stat, and its files' fingerprint (null: not read). */
interface RepoRead {
  head: string;
  files: string | null;
  timedOut: boolean;
}

async function readRepoFacts(top: string, run: RunGit, deadline: number, now: () => number, statOnly: boolean): Promise<RepoRead> {
  const gitDir = gitDirOf(top);
  const head = gitDir ? statKey(path.join(gitDir, "logs", "HEAD")) : "absent";
  // Twice timed out this turn: its index's stat only (it moves on `git add`, a commit, a checkout), never a file read.
  if (statOnly) return { head, files: null, timedOut: false };
  let timedOut = false;
  const call = async (args: readonly string[], options?: { userConfig?: boolean }) => {
    const left = deadline - now();
    if (left <= 0) {
      timedOut = true;
      return { stdout: null as string | null, exitCode: undefined as number | undefined };
    }
    const result = await run(args, top, left, options);
    if (result.timedOut) timedOut = true;
    return result;
  };
  const found = await call(["config", "--null", "--get-regexp", "^filter\\."], { userConfig: true });
  if (found.stdout === null && found.exitCode !== 1) return { head, files: null, timedOut };
  const off = filterOffArgs(filterNamesOf(found.stdout ?? ""));
  if (!off) return { head, files: null, timedOut };
  const status = await call([...off, "status", "--porcelain=v2", "-z", "--untracked-files=normal", "--ignore-submodules=all"]);
  if (status.stdout === null) return { head, files: null, timedOut };
  const hash = createHash("sha1").update(status.stdout);
  for (const changed of statusPathsOf(status.stdout).slice(0, CHANGED_PATHS_STATED_MAX)) hash.update(`\0${statKey(path.join(top, changed))}`);
  return { head, files: hash.digest("hex"), timedOut };
}

// ── CPU and memory ──

/** `/proc/<pid>/stat`: its parent and its CPU time (utime + stime, in clock ticks). */
export function parseProcCpu(text: string): { ppid: number; ticks: number } | null {
  const close = text.lastIndexOf(")");
  if (close < 0) return null;
  const fields = text.slice(close + 2).trim().split(/\s+/u);
  const ppid = Number(fields[1]);
  const ticks = Number(fields[11]) + Number(fields[12]);
  return Number.isFinite(ppid) && Number.isFinite(ticks) ? { ppid, ticks } : null;
}

/** `/proc/<pid>/status`: its resident memory (`VmRSS`, in bytes); null when it has none (a zombie). */
export function parseProcRss(text: string): number | null {
  const match = /^VmRSS:\s*(\d+)\s*kB/mu.exec(text);
  return match ? Number(match[1]) * 1024 : null;
}

/** `ps -A -o pid=,ppid=,%cpu=,rss=` (macOS): each process's parent, CPU % and resident memory (bytes). */
export function parsePsCpuRows(stdout: string): Array<{ pid: number; ppid: number; cpuPct: number; rssBytes: number }> {
  const rows: Array<{ pid: number; ppid: number; cpuPct: number; rssBytes: number }> = [];
  for (const line of stdout.split("\n")) {
    const [pid, ppid, cpu, rss] = line.trim().split(/\s+/u).map(Number);
    if ([pid, ppid, cpu, rss].every((each) => Number.isFinite(each))) rows.push({ pid: pid!, ppid: ppid!, cpuPct: cpu!, rssBytes: rss! * 1024 });
  }
  return rows;
}

function treeOf<T extends { pid: number; ppid: number }>(rows: readonly T[], root: number): T[] {
  const children = new Map<number, T[]>();
  for (const row of rows) {
    const list = children.get(row.ppid);
    if (list) list.push(row);
    else children.set(row.ppid, [row]);
  }
  const top = rows.find((row) => row.pid === root);
  if (!top) return [];
  const out: T[] = [];
  const queue = [top];
  const seen = new Set<number>();
  while (queue.length > 0) {
    const row = queue.shift()!;
    if (seen.has(row.pid)) continue;
    seen.add(row.pid);
    out.push(row);
    queue.push(...(children.get(row.pid) ?? []));
  }
  return out;
}

export interface ProcessSamplerDeps {
  platform?: NodeJS.Platform;
  now?: () => number;
  /** Linux: the pids under `/proc`, and one file of one (null when it is gone). */
  procPids?: () => number[];
  procRead?: (pid: number, file: "stat" | "status") => string | null;
  clockTicksPerSecond?: () => number;
  /** macOS: `ps -A -o pid=,ppid=,%cpu=,rss=`'s output (null when it failed). */
  runPs?: () => Promise<string | null>;
}

/** CPU (% of one core, as `top` shows it) and resident memory of a process tree. */
export interface ProcessUsage {
  cpuPct?: number;
  rssBytes?: number;
  /**
   * The CPU of the tree's processes that were not in it before its open tool call started (`toolBases`): that call's own
   * shell and what it started, not the runtime or the servers it keeps. Absent without a base or a sample to compare with.
   */
  toolCpuPct?: number;
}

/**
 * Samples runtime trees: Linux reads `/proc` (CPU as the change in CPU time
 * since the last sample of that tree), macOS runs one `ps` for every tree,
 * Windows reads nothing (no fields).
 */
export class ProcessSampler {
  private readonly last = new Map<string, { root: number; ticks: number; at: number; /** Each process's CPU time then. */ pids: Map<number, number> }>();
  constructor(private readonly deps: ProcessSamplerDeps = {}) {}

  /** The processes of a tree at its last sample (null: none yet): an open tool call's base (`toolBases`). */
  lastPids(key: string): Set<number> | null {
    const last = this.last.get(key);
    return last ? new Set(last.pids.keys()) : null;
  }

  /**
   * `toolBases`: per tree with one open tool call, the processes it had before that call started; the rest of the tree
   * is that call's own (its shell and what it started), whose CPU is `toolCpuPct`.
   */
  async sample(roots: ReadonlyMap<string, number>, toolBases: ReadonlyMap<string, ReadonlySet<number>> = new Map()): Promise<Map<string, ProcessUsage>> {
    const platform = this.deps.platform ?? process.platform;
    const out = new Map<string, ProcessUsage>();
    for (const key of [...this.last.keys()]) if (!roots.has(key)) this.last.delete(key);
    if (roots.size === 0 || (platform !== "linux" && platform !== "darwin")) return out;
    if (platform === "darwin") {
      const stdout = await (this.deps.runPs ?? runPs)();
      if (stdout === null) return out;
      const rows = parsePsCpuRows(stdout);
      const now = (this.deps.now ?? Date.now)();
      for (const [key, root] of roots) {
        const tree = treeOf(rows, root);
        if (tree.length === 0) {
          this.last.delete(key);
          continue;
        }
        this.last.set(key, { root, ticks: 0, at: now, pids: new Map(tree.map((row) => [row.pid, 0])) });
        const base = toolBases.get(key);
        const tool = base ? tree.filter((row) => !base.has(row.pid)) : null;
        out.set(key, {
          cpuPct: Math.round(tree.reduce((sum, row) => sum + row.cpuPct, 0)),
          rssBytes: tree.reduce((sum, row) => sum + row.rssBytes, 0),
          ...(tool ? { toolCpuPct: Math.round(tool.reduce((sum, row) => sum + row.cpuPct, 0)) } : {}),
        });
      }
      return out;
    }
    const read = this.deps.procRead ?? procRead;
    const rows: Array<{ pid: number; ppid: number; ticks: number }> = [];
    for (const pid of (this.deps.procPids ?? procPids)()) {
      const parsed = parseProcCpu(read(pid, "stat") ?? "");
      if (parsed) rows.push({ pid, ...parsed });
    }
    const now = (this.deps.now ?? Date.now)();
    const hz = (this.deps.clockTicksPerSecond ?? linuxClockTicksPerSecond)();
    for (const [key, root] of roots) {
      const tree = treeOf(rows, root);
      if (tree.length === 0) {
        this.last.delete(key);
        continue;
      }
      const ticks = tree.reduce((sum, row) => sum + row.ticks, 0);
      let rssBytes = 0;
      for (const row of tree) rssBytes += parseProcRss(read(row.pid, "status") ?? "") ?? 0;
      const before = this.last.get(key);
      this.last.set(key, { root, ticks, at: now, pids: new Map(tree.map((row) => [row.pid, row.ticks])) });
      const usage: ProcessUsage = { rssBytes };
      // A first sample (or a new root) has nothing to compare with: memory only. A child that exited takes its time with it: never below 0.
      if (before && before.root === root && now > before.at) {
        const pct = (delta: number) => Math.max(0, Math.round((delta / hz) / ((now - before.at) / 1000) * 100));
        usage.cpuPct = pct(ticks - before.ticks);
        const base = toolBases.get(key);
        // Its open tool call's own processes: each one's CPU time since the last sample (all of it for one born since).
        if (base) usage.toolCpuPct = pct(tree.filter((row) => !base.has(row.pid)).reduce((sum, row) => sum + Math.max(0, row.ticks - (before.pids.get(row.pid) ?? 0)), 0));
      }
      out.set(key, usage);
    }
    return out;
  }
}

function procPids(): number[] {
  try {
    return readdirSync("/proc").filter((name) => /^\d+$/u.test(name)).map(Number);
  } catch {
    return [];
  }
}

function procRead(pid: number, file: "stat" | "status"): string | null {
  try {
    return readFileSync(`/proc/${pid}/${file}`, "utf8");
  } catch {
    return null;
  }
}

function runPs(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("ps", ["-A", "-o", "pid=,ppid=,%cpu=,rss="], { env: ambientProcessEnv(), windowsHide: true, timeout: 2_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (error, stdout) => resolve(error ? null : stdout));
  });
}

// ── the Computer ──

/** Scans waiting for a free slot run in order; at most `limit` at once. */
export class ScanGate {
  private running = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly limit = WORKER_OBSERVED_SCANS_AT_ONCE) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.running >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.running += 1;
    try {
      return await work();
    } finally {
      this.running -= 1;
      this.waiting.shift()?.();
    }
  }
}

export interface WorkerObservedHubDeps {
  now?: () => number;
  runGit?: RunGit;
  platform?: NodeJS.Platform;
  sampler?: ProcessSampler;
  /** A live Worker's runtime root pid, when it is its own (null: unknown, or a host shared with other sessions). */
  runtimeRootOf?: (key: string) => number | null;
  /** The Computer's 1-minute load and cores (tests). */
  loadavg?: () => number;
  cores?: () => number;
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}

/** What the list says of the Computer: its cores, its 1-minute load (not on Windows), its live Workers. */
export type WorkerObservedComputer = {
  cores: number;
  load1?: number;
  workers: number;
};

function defaultTimer(fn: () => void, ms: number): { cancel(): void } {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return { cancel: () => clearTimeout(timer) };
}

/**
 * The Computer's side: the scan gate, the CPU sampler (one sample of every
 * Worker with a running turn each WORKER_OBSERVED_SAMPLE_INTERVAL_MS), and
 * the Computer's load.
 */
export class WorkerObservedHub {
  readonly gate = new ScanGate();
  private readonly workers = new Map<string, WorkerObserved>();
  private sampleTimer: { cancel(): void } | null = null;
  private sampling = false;
  readonly sampler: ProcessSampler;

  constructor(readonly deps: WorkerObservedHubDeps = {}) {
    this.sampler = deps.sampler ?? new ProcessSampler({ ...(deps.platform ? { platform: deps.platform } : {}), ...(deps.now ? { now: deps.now } : {}) });
  }

  now(): number {
    return (this.deps.now ?? Date.now)();
  }

  timer(fn: () => void, ms: number): { cancel(): void } {
    return (this.deps.setTimer ?? defaultTimer)(fn, ms);
  }

  /** A new Worker's observer (forgotten at its `stop`). */
  open(key: string, dirs: { cwd: string; workspace: string; gitDirs: () => readonly string[] }): WorkerObserved {
    const observed = new WorkerObserved(this, key, dirs);
    this.workers.set(key, observed);
    return observed;
  }

  forget(key: string): void {
    this.workers.delete(key);
    if (![...this.workers.values()].some((each) => each.turnRunning)) this.stopSampling();
  }

  computer(): WorkerObservedComputer {
    const platform = this.deps.platform ?? process.platform;
    const cores = (this.deps.cores ?? (() => os.availableParallelism?.() ?? os.cpus().length))();
    // Windows has no load average (os.loadavg() reads 0 there).
    const load1 = platform === "win32" ? null : (this.deps.loadavg ?? (() => os.loadavg()[0] ?? 0))();
    return { cores, ...(load1 !== null ? { load1: Math.round(load1 * 10) / 10 } : {}), workers: this.workers.size };
  }

  /** A turn started somewhere: sampling runs while any turn does. */
  turnsChanged(): void {
    if ([...this.workers.values()].some((each) => each.turnRunning)) this.startSampling();
    else this.stopSampling();
  }

  /** One sample of every Worker with a running turn (tests call it directly). */
  async sampleNow(): Promise<void> {
    if (this.sampling) return;
    this.sampling = true;
    try {
      const roots = new Map<string, number>();
      // A Worker inside one tool call: the processes its tree had before that call (the rest are the call's own).
      const bases = new Map<string, ReadonlySet<number>>();
      const calls = new Map<string, string>();
      for (const [key, observed] of this.workers) {
        const root = observed.turnRunning ? this.deps.runtimeRootOf?.(key) ?? null : null;
        if (root !== null) roots.set(key, root);
        else observed.usage = null;
        const call = root !== null ? observed.openCall() : null;
        if (call?.base) {
          bases.set(key, call.base);
          calls.set(key, call.callId);
        }
      }
      const usage = await this.sampler.sample(roots, bases);
      for (const [key, observed] of this.workers) {
        if (!roots.has(key)) continue;
        const read = usage.get(key) ?? null;
        observed.usage = read;
        const callId = calls.get(key);
        if (callId !== undefined && typeof read?.toolCpuPct === "number") observed.noteToolCpu(callId, read.toolCpuPct);
      }
    } catch {
      // A sample that failed leaves the last one.
    } finally {
      this.sampling = false;
    }
  }

  /** The processes a Worker's runtime tree had at its last sample (else its root alone; null: no root of its own). */
  toolBaseOf(key: string): Set<number> | null {
    const root = this.deps.runtimeRootOf?.(key) ?? null;
    if (root === null) return null;
    return this.sampler.lastPids(key) ?? new Set([root]);
  }

  private startSampling(): void {
    if (this.sampleTimer) return;
    const tick = () => {
      this.sampleTimer = this.timer(tick, WORKER_OBSERVED_SAMPLE_INTERVAL_MS);
      void this.sampleNow();
    };
    tick();
  }

  private stopSampling(): void {
    this.sampleTimer?.cancel();
    this.sampleTimer = null;
  }
}

// ── one Worker ──

/** What one source read: a fingerprint, or null when it could not be read (never "no change"). */
type Facts = Map<string, { value: string | null; kind: "commit" | "files"; where?: string }>;

/** What a scan saw (for its trace). */
export interface WorkerScanResult {
  durationMs: number;
  repos: number;
  unread: number;
  output: WorkerOutputKind | null;
  intervalMs: number;
}

export class WorkerObserved {
  /** Newest last, at most WORKER_OBSERVED_STEPS_MAX. */
  readonly steps: WorkerStep[] = [];
  lastOutput: WorkerOutput | null = null;
  /** The running turn's start, null between turns. */
  turnStartedAt: number | null = null;
  /** Output came in this turn (or the last one, once it ended). */
  turnOutput = false;
  /** Repos the last scan could not read (their directory names). */
  unread: string[] = [];
  usage: ProcessUsage | null = null;
  intervalMs = WORKER_OBSERVED_SCAN_INTERVAL_MS;
  /** Called after each scan (its trace). */
  onScanned: ((result: WorkerScanResult) => void) | null = null;
  /** Called on each output (the no-output watch re-arms on it). */
  onOutput: (() => void) | null = null;
  /** The repos the last scan looked at (their tops): where the no-output notice reads the last commit. */
  repos: string[] = [];
  /**
   * Its tool calls not ended yet, by call id (a call without an id is never "the one open call"). `base`: the processes
   * its runtime tree had before the call (null: CPU is not read for it); `toolCpuPct`: the call's own CPU at the last sample.
   */
  private readonly openCalls = new Map<string, { tool: string; at: number; base: Set<number> | null; toolCpuPct?: number }>();
  private baseline: Map<string, string> | null = null;
  /** Files its file tools named (absolute, newest last). */
  private readonly files: string[] = [];
  /** A directory its git calls named → that repo's top (resolved once). */
  private readonly tops = new Map<string, string | null>();
  /** Per repo: its reads that timed out in a row this turn. */
  private readonly timeouts = new Map<string, number>();
  private scanning: Promise<void> | null = null;
  private timer: { cancel(): void } | null = null;
  private stopped = false;

  constructor(private readonly hub: WorkerObservedHub, readonly key: string, private readonly dirs: { cwd: string; workspace: string; gitDirs: () => readonly string[] }) {}

  get turnRunning(): boolean {
    return this.turnStartedAt !== null;
  }

  /** A tool call started: one step, and a file it writes is read for output from now on. */
  noteToolCall(tool: string, input: unknown, callId?: string): void {
    if (this.stopped || !tool) return;
    const { target, file } = stepTargetOf(tool, input, this.dirs);
    this.steps.push({ tool, ...(target ? { target } : {}), at: this.hub.now(), ...(callId ? { callId } : {}) });
    if (this.steps.length > WORKER_OBSERVED_STEPS_MAX) this.steps.splice(0, this.steps.length - WORKER_OBSERVED_STEPS_MAX);
    if (file) this.noteFile(file);
    if (callId) this.openCalls.set(callId, { tool, at: this.hub.now(), base: this.hub.toolBaseOf(this.key) });
  }

  /** A tool call ended. */
  noteToolEnded(callId: string): void {
    this.openCalls.delete(callId);
  }

  /** The one tool call open now (null: none, or several at once), with its own CPU at the last sample. */
  openCall(): { callId: string; tool: string; at: number; base: Set<number> | null; toolCpuPct?: number } | null {
    if (this.openCalls.size !== 1) return null;
    const [callId, call] = [...this.openCalls][0]!;
    return { callId, ...call };
  }

  /** Whether this call is still open. */
  callOpen(callId: string): boolean {
    return this.openCalls.has(callId);
  }

  /** A sample's CPU of the one open call's own processes. */
  noteToolCpu(callId: string, pct: number): void {
    const call = this.openCalls.get(callId);
    if (call && this.openCalls.size === 1) call.toolCpuPct = pct;
  }

  /** A call's whole input, after its start: its step's target, and the file it writes. */
  noteToolInput(callId: string, input: unknown): void {
    const step = this.steps.find((each) => each.callId === callId);
    if (this.stopped || !step) return;
    const { target, file } = stepTargetOf(step.tool, input, this.dirs);
    if (target) step.target = target;
    if (file) this.noteFile(file);
  }

  private noteFile(file: string): void {
    const at = this.files.indexOf(file);
    if (at >= 0) this.files.splice(at, 1);
    this.files.push(file);
    if (this.files.length > WORKER_OBSERVED_FILES_MAX) this.files.splice(0, this.files.length - WORKER_OBSERVED_FILES_MAX);
    // Its state before the call writes it is the baseline (a new file: `absent`), so the scan after sees the write.
    if (this.baseline && !this.baseline.has(`file:${file}`)) this.baseline.set(`file:${file}`, statKey(file));
  }

  /** A post landed in a conversation it holds, or it changed a task's status: output now. */
  noteOutput(kind: "message" | "task", where?: string): void {
    if (this.stopped) return;
    this.output({ at: this.hub.now(), kind, ...(where ? { where } : {}) });
  }

  turnStarted(): void {
    if (this.stopped) return;
    this.turnStartedAt = this.hub.now();
    this.turnOutput = false;
    this.openCalls.clear();
    this.baseline = null;
    this.timeouts.clear();
    this.unread = [];
    this.intervalMs = WORKER_OBSERVED_SCAN_INTERVAL_MS;
    this.hub.turnsChanged();
    // The baseline at once (the first scan of a turn sets it), then every interval.
    this.schedule(0);
  }

  /** Its turn ended: one last scan dates what the turn left since the last one; none until the next turn. */
  turnEnded(): void {
    if (this.stopped || this.turnStartedAt === null) return;
    this.timer?.cancel();
    this.timer = null;
    this.turnStartedAt = null;
    this.openCalls.clear();
    // Between turns: no scan, and sampling stops once no turn runs.
    this.hub.turnsChanged();
    if (this.baseline) void this.scanNow();
  }

  stop(): void {
    this.stopped = true;
    this.timer?.cancel();
    this.timer = null;
    this.turnStartedAt = null;
    this.hub.forget(this.key);
  }

  /** One scan now, unless one of this Worker is still running (then that one is awaited). */
  scanNow(): Promise<void> {
    if (this.scanning) return this.scanning;
    this.scanning = this.hub.gate.run(() => this.scan()).catch(() => {}).finally(() => {
      this.scanning = null;
    });
    return this.scanning;
  }

  private schedule(ms: number): void {
    this.timer?.cancel();
    this.timer = this.hub.timer(() => {
      this.timer = null;
      if (this.stopped || this.turnStartedAt === null) return;
      void this.scanNow().finally(() => {
        if (!this.stopped && this.turnStartedAt !== null && !this.timer) this.schedule(this.intervalMs);
      });
    }, ms);
  }

  private output(output: WorkerOutput): void {
    this.lastOutput = output;
    this.turnOutput = true;
    this.onOutput?.();
  }

  /**
   * The newest commit of the repos the last scan looked at (its short sha, its committer time, its repo), read with the
   * scan's safe offline git within one scan budget; `unread`: the repos whose read failed or timed out. Null commit: none read.
   */
  async lastCommit(): Promise<{ commit: { sha: string; at: number; repo: string } | null; unread: string[]; repos: number }> {
    // Through the Computer's scan gate (at most 2 at once), and never into a repo already down to its stat check.
    return this.hub.gate.run(() => this.readLastCommit());
  }

  private async readLastCommit(): Promise<{ commit: { sha: string; at: number; repo: string } | null; unread: string[]; repos: number }> {
    const run = this.hub.deps.runGit ?? defaultRunGit;
    const deadline = this.hub.now() + WORKER_OBSERVED_SCAN_BUDGET_MS;
    const repos = [...this.repos];
    const reads = await Promise.all(repos.map(async (top) => {
      // Two timeouts in a row: stat-only for the rest of the turn, so not read here either.
      if ((this.timeouts.get(top) ?? 0) >= 2) return { top, sha: null, at: null, failed: true };
      const left = deadline - this.hub.now();
      if (left <= 0) return { top, sha: null, at: null, failed: true };
      const result = await run(["log", "-1", "--format=%H %ct"], top, left);
      const match = result.stdout ? /^([0-9a-f]{7,64}) (\d+)\s*$/u.exec(result.stdout) : null;
      // A repo without a commit yet says so (exit 128, no output): not a failed read.
      if (!match) return { top, sha: null, at: null, failed: result.timedOut || result.stdout === null && result.exitCode !== 128 };
      return { top, sha: match[1]!, at: Number(match[2]) * 1000, failed: false };
    }));
    let commit: { sha: string; at: number; repo: string } | null = null;
    for (const read of reads) {
      if (read.sha && read.at !== null && (!commit || read.at > commit.at)) commit = { sha: read.sha, at: read.at, repo: path.basename(read.top) };
    }
    return { commit, unread: reads.filter((read) => read.failed).map((read) => path.basename(read.top)), repos: repos.length };
  }

  private async scan(): Promise<void> {
    if (this.stopped) return;
    const startedAt = this.hub.now();
    const deadline = startedAt + WORKER_OBSERVED_SCAN_BUDGET_MS;
    const run = this.hub.deps.runGit ?? defaultRunGit;
    const workspace = realOrNull(this.dirs.workspace);
    const cwd = realOrNull(this.dirs.cwd);
    const facts: Facts = new Map();
    const unread: string[] = [];
    let repos: string[] = [];
    if (workspace) {
      const inside = (dir: string) => dir === workspace || dir.startsWith(`${workspace}${path.sep}`);
      // The repos the end reads too: under its working directory, then those its git calls named (newest first).
      const candidates: string[] = [];
      const add = (top: string | null) => {
        if (top && inside(top) && !candidates.includes(top)) candidates.push(top);
      };
      if (cwd && inside(cwd)) for (const top of scanRepos(cwd)) add(top);
      for (const dir of [...this.dirs.gitDirs()].reverse()) {
        if (candidates.length >= WORK_STATE_MAX_REPOS) break;
        const real = realOrNull(dir);
        if (!real || !inside(real)) continue;
        if (!this.tops.has(real)) {
          const left = deadline - this.hub.now();
          if (left <= 0) break;
          const result = await run(["rev-parse", "--show-toplevel"], real, left);
          // A timed-out lookup is tried again at the next scan.
          if (!result.timedOut) this.tops.set(real, result.stdout?.trim() ? realOrNull(result.stdout.trim()) : null);
        }
        add(this.tops.get(real) ?? null);
      }
      repos = candidates.slice(0, WORK_STATE_MAX_REPOS);
      const reads = await Promise.all(repos.map((top) => readRepoFacts(top, run, deadline, () => this.hub.now(), (this.timeouts.get(top) ?? 0) >= 2)));
      repos.forEach((top, index) => {
        const read = reads[index]!;
        const where = path.basename(top);
        // Two timeouts in a row: stat'ed only for the rest of the turn; a read that worked starts the count again.
        const before = this.timeouts.get(top) ?? 0;
        const statOnly = before >= 2 || (read.timedOut && before + 1 >= 2);
        this.timeouts.set(top, before >= 2 ? before : read.timedOut ? before + 1 : 0);
        facts.set(`head:${top}`, { value: read.head, kind: "commit", where });
        if (statOnly) {
          // Only stat'ed now: its index moves on `git add`, a commit, a checkout; its files count as not read.
          const gitDir = gitDirOf(top);
          facts.set(`index:${top}`, { value: gitDir ? statKey(path.join(gitDir, "index")) : null, kind: "files", where });
        }
        facts.set(`files:${top}`, { value: read.files, kind: "files", where });
        if (read.files === null) unread.push(where);
      });
      for (const file of this.files) facts.set(`file:${file}`, { value: statKey(file), kind: "files" });
      // Its working directory outside any repo: a shallow walk (inside a repo, git's status covers it, and what it ignores, dist/ or tmp/, is no output).
      const inRepo = cwd !== null && insideRepo(cwd, workspace);
      if (cwd && inside(cwd) && !inRepo) {
        // null (cut short by the budget): not read, so it keeps the last baseline and never counts as no output.
        facts.set("walk", { value: await walkFingerprint(cwd, new Set(scanRepos(cwd)), WORKER_OBSERVED_WALK_MAX, deadline, () => this.hub.now()), kind: "files" });
      }
    }
    if (this.stopped) return;
    const at = this.hub.now();
    let seen: WorkerOutput | null = null;
    if (!this.baseline) {
      this.baseline = new Map();
    } else {
      for (const [key, fact] of facts) {
        if (fact.value === null || !this.baseline.has(key)) continue;
        if (this.baseline.get(key) === fact.value) continue;
        // A commit names its repo over a file change.
        if (!seen || (fact.kind === "commit" && seen.kind !== "commit")) seen = { at, kind: fact.kind, ...(fact.where ? { where: fact.where } : {}) };
      }
    }
    // What was read is the new baseline; what was not keeps the last one read.
    for (const [key, fact] of facts) if (fact.value !== null) this.baseline.set(key, fact.value);
    this.repos = repos;
    if (seen) this.output(seen);
    this.unread = unread;
    const durationMs = Math.max(0, at - startedAt);
    // A slow Computer is scanned less often; a fast scan brings the interval back down.
    this.intervalMs = durationMs > WORKER_OBSERVED_SCAN_BUDGET_MS / 2
      ? Math.min(WORKER_OBSERVED_SCAN_INTERVAL_MAX_MS, this.intervalMs * 2)
      : Math.max(WORKER_OBSERVED_SCAN_INTERVAL_MS, this.intervalMs / 2);
    this.onScanned?.({ durationMs, repos: repos.length, unread: unread.length, output: seen?.kind ?? null, intervalMs: this.intervalMs });
  }

  /** What `raft worker list` shows (`privacy`: tool names only). `lastActionAt`: its quiet watch's last runtime event. */
  view(lastActionAt: number | null, options: { privacy: boolean; steps: boolean }): WorkerObservedView {
    const now = this.hub.now();
    const age = (at: number) => Math.max(0, Math.round(now - at));
    const latest = this.steps[this.steps.length - 1];
    return {
      turn: this.turnRunning,
      ...(this.lastOutput ? { lastOutputAgeMs: age(this.lastOutput.at), outputKind: this.lastOutput.kind } : {}),
      ...(this.turnRunning && !this.turnOutput ? { noOutputThisTurn: true as const } : {}),
      ...(this.unread.length > 0 ? { unread: [...this.unread] } : {}),
      ...(lastActionAt !== null ? { lastActionAgeMs: age(lastActionAt) } : {}),
      ...(latest ? { tool: latest.tool } : {}),
      ...(this.usage?.cpuPct !== undefined ? { cpuPct: this.usage.cpuPct } : {}),
      ...(this.usage?.rssBytes !== undefined ? { rssBytes: this.usage.rssBytes } : {}),
      ...(options.steps && this.steps.length > 0
        ? { steps: [...this.steps].reverse().map((step) => ({ tool: step.tool, ...(step.target && !options.privacy ? { target: step.target } : {}), ageMs: age(step.at) })) }
        : {}),
    };
  }

  /** Its end report's facts: its last output (its age at the end) and whether its last turn made any. */
  endFacts(): { lastOutput: { ageMs: number; kind: WorkerOutputKind; where?: string } | null; lastTurnOutput: boolean } {
    const now = this.hub.now();
    return {
      lastOutput: this.lastOutput ? { ageMs: Math.max(0, now - this.lastOutput.at), kind: this.lastOutput.kind, ...(this.lastOutput.where ? { where: this.lastOutput.where } : {}) } : null,
      lastTurnOutput: this.turnOutput,
    };
  }
}

/** Whether `dir` is a repo or inside one (up to the parent's workspace): its walk would count what that repo ignores. */
function insideRepo(dir: string, workspace: string): boolean {
  let at = dir;
  while (at === workspace || at.startsWith(`${workspace}${path.sep}`)) {
    if (statOrNull(path.join(at, ".git"))) return true;
    const up = path.dirname(at);
    if (up === at) break;
    at = up;
  }
  return false;
}
