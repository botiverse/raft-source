// Worker v1: what a Worker left in git when it ended (its end item's
// "It left work in 2 repos" lines, and whether its working directory is kept).
//
// The repos are the ones Raft can know of, inside the parent's workspace only:
// those under the Worker's working directory (two levels down), and the
// directories it ran git in or changed to, as its tool calls said
// (`gitDirsOfInput`, kept on the Worker as it runs). Each is read with git
// itself, read-only and offline: `status --porcelain=v2 --branch`, and the
// commits not on its upstream (or on no remote at all). Nothing fetched, never a
// lock, and nothing any config names runs: no hook, fsmonitor, attributes
// file or signature check, only the repo's own config is read (not the user's
// or the system's), and every filter it (or the user's) names has its clean,
// smudge and process commands set empty on the command line (`filterOffArgs`;
// a changed file may then be one only a filter would have cleaned: `filtered`).
// A partial clone's missing object is not fetched from its promisor remote
// (whose url, `core.sshCommand` or `ext::` would run a command): no lazy fetch
// (`GIT_NO_LAZY_FETCH`, git 2.44+), and no transport allowed at all
// (`GIT_ALLOW_PROTOCOL=none`: an older git's fetch is refused before it
// connects), so what needs that object reads as could not be read.
// Git's own ownership check stands (no
// `safe.directory`): a repo another user owns is not read, it is "could not be
// read". At most WORK_STATE_MAX_REPOS repos, each git call at most
// WORK_STATE_GIT_CALL_MS, all of it at most WORK_STATE_BUDGET_MS: past that the
// state is `incomplete` with what was read.

import { execFile } from "node:child_process";
import { lstatSync, readdirSync, realpathSync, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultProcessTreeOps } from "../drivers/processTree";
import { workerRepoHoldsWork, type WorkerRepoState, type WorkerWorkState } from "@botiverse/raft-shared";

export type { WorkerRepoState, WorkerWorkState };

/** Repos read and reported, at most (the rest are counted). */
export const WORK_STATE_MAX_REPOS = 5;
/** One git call, at most. */
export const WORK_STATE_GIT_CALL_MS = 2_000;
/** All of one Worker's collection, at most. */
export const WORK_STATE_BUDGET_MS = 5_000;
/** Directories remembered from a Worker's tool calls (the newest). */
export const WORK_STATE_GIT_DIRS_MAX = 16;
/** Unpushed commit shas named per repo. */
export const WORK_STATE_SHAS_MAX = 5;
/** Entries looked at under the working directory, at most (a huge tree is not walked). */
const SCAN_ENTRIES_MAX = 2_000;
/** Output of one git call read, at most. */
const GIT_OUTPUT_MAX_BYTES = 1024 * 1024;
const SCAN_SKIP = new Set([".git", "node_modules"]);

/**
 * Runs one git command in `cwd`: its stdout, or null when it failed or timed
 * out (`timedOut`; `exitCode` when it exited non-zero). `userConfig`: the
 * system and global config are read too (only to learn which filters exist;
 * every other call reads the repo's own config alone).
 */
export type RunGit = (args: readonly string[], cwd: string, timeoutMs: number, options?: { userConfig?: boolean }) => Promise<{ stdout: string | null; timedOut: boolean; exitCode?: number }>;

/**
 * Read-only, offline (with `runGit`'s environment: no lazy fetch, no transport), and running nothing any config names: no hook, no
 * fsmonitor, no attributes file, no signature check, no optional lock, no
 * pager, no prompt. Filters are switched off per repo (`filterOffArgs`).
 */
export function safeGitArgs(args: readonly string[]): string[] {
  return [
    "--no-optional-locks",
    "-c", "core.fsmonitor=false",
    "-c", `core.hooksPath=${os.devNull}`,
    "-c", `core.attributesFile=${os.devNull}`,
    "-c", "core.untrackedCache=false",
    "-c", "log.showSignature=false",
    "-c", "color.ui=false",
    ...args,
  ];
}

/** Filters a repo may name, at most: past that it is not read (it could not be switched off on one command line). */
const FILTER_NAMES_MAX = 32;

/**
 * Every filter's commands empty (git runs an empty clean, smudge or process
 * as none) and not required: what `filter.<name>.*` the repo's config (or the
 * user's) names never runs. Null when a name cannot be given on a `-c`
 * (`=`, a line break, NUL) or there are too many: the repo is then not read.
 */
export function filterOffArgs(names: ReadonlySet<string>): string[] | null {
  if (names.size > FILTER_NAMES_MAX) return null;
  const args: string[] = [];
  for (const name of names) {
    if (!name || /[=\n\r\0]/u.test(name)) return null;
    for (const key of ["clean", "smudge", "process"]) args.push("-c", `filter.${name}.${key}=`);
    args.push("-c", `filter.${name}.required=false`);
  }
  return args;
}

/** The filter names in `git config --null --get-regexp '^filter\\.'` output (`filter.<name>.<key>`, the name may hold dots). */
export function filterNamesOf(output: string): Set<string> {
  const names = new Set<string>();
  for (const entry of output.split("\0")) {
    const key = entry.split("\n", 1)[0] ?? "";
    if (!key.toLowerCase().startsWith("filter.")) continue;
    const last = key.lastIndexOf(".");
    if (last > 7) names.add(key.slice(7, last));
  }
  return names;
}

const GIT_ENV_DROPPED = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_ATTR_SOURCE", "GIT_EXTERNAL_DIFF", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_TRACE", "GIT_TRACE2", "GIT_TRACE2_EVENT", "GIT_TRACE2_PERF"];

export const runGit: RunGit = (args, cwd, timeoutMs, options) => new Promise((resolve) => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of GIT_ENV_DROPPED) delete env[name];
  Object.assign(env, { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", PAGER: "cat", LC_ALL: "C" });
  // No fetch of a partial clone's missing objects, and no transport (file, ssh, ext, http) if one is tried anyway.
  Object.assign(env, { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none" });
  // The user's and the system's config hold commands too (an LFS filter, a pager): only the repo's own is read.
  if (!options?.userConfig) Object.assign(env, { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" });
  // POSIX: git leads its own process group, so a timeout ends what it started too (a helper, a filter);
  // Windows: `taskkill /T` walks its tree (killing git.exe alone leaves its children running).
  const posix = process.platform !== "win32";
  let timedOut = false;
  // `detached` is spawn's (execFile passes its options on); its typings leave it out, so it comes in a spread.
  const spawnOnly: object = { detached: posix };
  const child = execFile("git", safeGitArgs(args), { ...spawnOnly, cwd, env, maxBuffer: GIT_OUTPUT_MAX_BYTES, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
    clearTimeout(timer);
    if (!error) return resolve({ stdout, timedOut: false });
    const code = (error as NodeJS.ErrnoException).code;
    resolve({ stdout: null, timedOut, ...(typeof code === "number" && !timedOut ? { exitCode: code } : {}) });
  });
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      if (typeof child.pid === "number") defaultProcessTreeOps.forceKill(child.pid, { descendants: [], rootLeadsGroup: posix });
    } catch {
      // Already gone.
    }
    child.kill("SIGKILL");
  }, Math.max(1, timeoutMs));
  timer.unref?.();
});

/** A directory candidate the Worker named, with where it was (its shell's directory after this input). */
export interface GitDirsOfInput {
  dirs: string[];
  shellDir: string;
}

/**
 * The directories one tool call's input names for git: where it `cd`s (or
 * `pushd`es) to, `git -C <dir>`, `git worktree add <dir>`, the shell's
 * directory when it runs git there, and a `cwd` / `workdir` field of a JSON
 * input (Codex's shell call). Relative paths are resolved against the shell's
 * directory so far (`shellDir`: the Worker's own until it moved), which the
 * result carries on (a runtime's shell keeps its directory between calls).
 * Anything with `$`, a backtick or `~` is left out: it is not resolved here.
 */
export function gitDirsOfInput(input: string, shellDir: string): GitDirsOfInput {
  const dirs: string[] = [];
  let dir = shellDir;
  const commands: string[] = [];
  const trimmed = input.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      for (const key of ["cwd", "workdir", "working_directory", "dir"]) {
        const value = parsed[key];
        if (typeof value === "string" && plainPath(value)) {
          dir = path.resolve(dir, value);
          dirs.push(dir);
        }
      }
      for (const key of ["command", "cmd"]) {
        const value = parsed[key];
        if (typeof value === "string") commands.push(value);
        else if (Array.isArray(value) && value.every((each) => typeof each === "string")) {
          // `["bash", "-lc", "cd x && git status"]`: the script; a plain argv otherwise.
          const shell = value.length >= 3 && /(^|\/)(ba|z|)sh$/u.test(value[0]!) && /^-\w*c$/u.test(value[1]!);
          commands.push(shell ? value[2]! : value.map(quoteWord).join(" "));
        }
      }
    } catch {
      commands.push(trimmed);
    }
  } else {
    commands.push(trimmed);
  }
  for (const command of commands) {
    for (const words of shellSegments(command)) {
      let at = 0;
      while (at < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[at]!)) at += 1;
      const verb = words[at];
      if (verb === "cd" || verb === "pushd") {
        const target = words.slice(at + 1).find((word) => !word.startsWith("-"));
        if (target && plainPath(target)) {
          dir = path.resolve(dir, target);
          dirs.push(dir);
        }
      } else if (verb === "git") {
        let gitDir = dir;
        let i = at + 1;
        for (; i < words.length; i += 1) {
          const word = words[i]!;
          if (word === "-C" && i + 1 < words.length) {
            const target = words[i + 1]!;
            if (!plainPath(target)) break;
            gitDir = path.resolve(gitDir, target);
            i += 1;
          } else if (word === "-c" && i + 1 < words.length) {
            i += 1;
          } else if (!word.startsWith("-")) {
            break;
          }
        }
        dirs.push(gitDir);
        if (words[i] === "worktree" && words[i + 1] === "add") {
          const target = words.slice(i + 2).find((word) => !word.startsWith("-"));
          if (target && plainPath(target)) dirs.push(path.resolve(gitDir, target));
        }
      }
    }
  }
  return { dirs, shellDir: dir };
}

/** Remembers `dirs` (newest last, each once, at most WORK_STATE_GIT_DIRS_MAX). True when the list changed. */
export function rememberGitDirs(list: string[], dirs: readonly string[]): boolean {
  let changed = false;
  for (const dir of dirs) {
    const at = list.indexOf(dir);
    if (at === list.length - 1 && at >= 0) continue;
    if (at >= 0) list.splice(at, 1);
    list.push(dir);
    changed = true;
  }
  if (list.length > WORK_STATE_GIT_DIRS_MAX) list.splice(0, list.length - WORK_STATE_GIT_DIRS_MAX);
  return changed;
}

function plainPath(value: string): boolean {
  return value.length > 0 && value.length < 4096 && !/[$`~\0\n]/u.test(value);
}

function quoteWord(word: string): string {
  return /^[\w./=:@%+-]+$/u.test(word) ? word : `'${word.replace(/'/gu, "'\\''")}'`;
}

/** A shell command as its simple commands' words: quotes and backslashes taken, split at `&&`, `||`, `;`, `|`, `&`, parentheses and new lines. */
export function shellSegments(command: string): string[][] {
  const segments: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | "\"" | null = null;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === "\"" && i + 1 < command.length) word += command[++i];
      else word += ch;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      inWord = true;
    } else if (ch === "\\" && i + 1 < command.length) {
      const next = command[++i]!;
      if (next !== "\n") {
        word += next;
        inWord = true;
      }
    } else if (ch === " " || ch === "\t") {
      endWord();
    } else if (ch === ";" || ch === "&" || ch === "|" || ch === "\n" || ch === "(" || ch === ")") {
      endSegment();
    } else {
      word += ch;
      inWord = true;
    }
  }
  endSegment();
  return segments;
}

export interface CollectWorkStateInput {
  /** The Worker's working directory (scanned two levels down). */
  cwd: string;
  /** The parent's workspace: nothing outside it is read, and paths are shown relative to it. */
  parentWorkspace: string;
  /** Directories from its tool calls, newest last. */
  gitDirs: readonly string[];
  runGit?: RunGit;
  now?: () => number;
  budgetMs?: number;
  callTimeoutMs?: number;
}

/** The work state, and what it means for the working directory: `keep` when a repo under it holds work, or could not be read. */
export interface CollectedWorkState {
  state: WorkerWorkState;
  keep: boolean;
}

interface RepoCandidate {
  top: string;
  underCwd: boolean;
}

/**
 * Reads the Worker's repos. Never throws: a git that is missing or refuses
 * reads as a repo that could not be read (`error`), a budget that ran out as
 * `incomplete: "timeout"` with what was read before.
 */
export async function collectWorkState(input: CollectWorkStateInput): Promise<CollectedWorkState> {
  const run = input.runGit ?? runGit;
  const now = input.now ?? Date.now;
  const deadline = now() + (input.budgetMs ?? WORK_STATE_BUDGET_MS);
  const callMs = input.callTimeoutMs ?? WORK_STATE_GIT_CALL_MS;
  let timedOut = false;
  const call = async (args: readonly string[], cwd: string, options?: { userConfig?: boolean }): Promise<{ stdout: string | null; exitCode?: number }> => {
    const left = Math.min(callMs, deadline - now());
    if (left <= 0) {
      timedOut = true;
      return { stdout: null };
    }
    const result = await run(args, cwd, left, options);
    if (result.timedOut) timedOut = true;
    return result;
  };
  const git: RepoGit = async (args, cwd, options) => (await call(args, cwd, options)).stdout;
  git.call = call;
  const workspace = realOrNull(input.parentWorkspace);
  const cwd = realOrNull(input.cwd);
  if (!workspace) return { state: { repos: [], more: 0, lastGitDir: null }, keep: false };
  const inside = (dir: string) => dir === workspace || dir.startsWith(`${workspace}${path.sep}`);
  const underCwd = (dir: string) => cwd !== null && (dir === cwd || dir.startsWith(`${cwd}${path.sep}`));
  const shown = (dir: string) => {
    return path.relative(workspace, dir).split(path.sep).join("/") || ".";
  };

  const candidates: RepoCandidate[] = [];
  const seen = new Set<string>();
  const add = (top: string) => {
    if (seen.has(top) || !inside(top)) return;
    seen.add(top);
    candidates.push({ top, underCwd: underCwd(top) });
  };
  if (cwd && inside(cwd)) for (const top of scanRepos(cwd)) add(top);
  // The newest first; each resolved to its repo's top level (a subdirectory names its repo).
  const named = [...input.gitDirs].reverse()
    .map((dir) => realOrNull(dir))
    .filter((dir): dir is string => dir !== null && inside(dir) && isDirectory(dir));
  const lastNamed = named[0] ?? null;
  const tops = await Promise.all([...new Set(named)].map(async (dir) => {
    const out = await git(["rev-parse", "--show-toplevel"], dir);
    const top = out?.trim();
    return top ? realOrNull(top) : null;
  }));
  for (const top of tops) if (top) add(top);

  const read = candidates.slice(0, WORK_STATE_MAX_REPOS);
  const states = await Promise.all(read.map((candidate) => readRepo(candidate.top, shown(candidate.top), git)));
  const repos: WorkerRepoState[] = states;
  const unreadUnderCwd = candidates.slice(WORK_STATE_MAX_REPOS).some((candidate) => candidate.underCwd);
  const keep = unreadUnderCwd || read.some((candidate, index) => candidate.underCwd && workerRepoHoldsWork(states[index]!));
  const lastGitDir = lastNamed ? shown(lastNamed) : read[0] ? shown(read[0].top) : null;
  const state: WorkerWorkState = {
    repos,
    more: Math.max(0, candidates.length - read.length),
    lastGitDir,
    ...(timedOut ? { incomplete: "timeout" as const, budgetMs: input.budgetMs ?? WORK_STATE_BUDGET_MS } : {}),
  };
  return { state, keep };
}

/** Any repo with commits it did not push. */
export function workStateHasUnpushed(state: WorkerWorkState): boolean {
  return state.repos.some((repo) => (repo.unpushed?.count ?? 0) > 0);
}

type RepoGit = ((args: readonly string[], cwd: string, options?: { userConfig?: boolean }) => Promise<string | null>) & {
  call?: (args: readonly string[], cwd: string, options?: { userConfig?: boolean }) => Promise<{ stdout: string | null; exitCode?: number }>;
};

async function readRepo(top: string, shownPath: string, git: RepoGit): Promise<WorkerRepoState> {
  const unread: WorkerRepoState = { path: shownPath, branch: null, upstream: null, unpushed: null, changed: 0, untracked: 0, error: true };
  // Which filters any config names (the user's too: an LFS filter), each switched off on every call below.
  // `git config` only reads; it exits 1 when nothing matches.
  const found = await git.call!(["config", "--null", "--get-regexp", "^filter\\."], top, { userConfig: true });
  if (found.stdout === null && found.exitCode !== 1) return unread;
  const names = filterNamesOf(found.stdout ?? "");
  const off = filterOffArgs(names);
  if (!off) return unread;
  const status = await git([...off, "status", "--porcelain=v2", "--branch", "--untracked-files=normal", "--ignore-submodules=all"], top);
  if (status === null) return unread;
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead: number | null = null;
  let unborn = false;
  let head: string | undefined;
  let changed = 0;
  let untracked = 0;
  for (const line of status.split("\n")) {
    if (line.startsWith("# branch.oid ")) {
      const oid = line.slice(13).trim();
      unborn = oid === "(initial)";
      // HEAD's commit, cut as `%h` would at its default (7): what a CI run of a push names.
      if (/^[0-9a-f]{40,64}$/u.test(oid)) head = oid.slice(0, 7);
    }
    else if (line.startsWith("# branch.head ")) {
      const head = line.slice(14).trim();
      branch = head === "(detached)" ? null : head;
    } else if (line.startsWith("# branch.upstream ")) upstream = line.slice(18).trim() || null;
    else if (line.startsWith("# branch.ab ")) {
      const match = /^\+(\d+) -\d+$/u.exec(line.slice(12).trim());
      if (match) ahead = Number(match[1]);
    } else if (line.startsWith("1 ") || line.startsWith("2 ") || line.startsWith("u ")) changed += 1;
    else if (line.startsWith("? ")) untracked += 1;
  }
  let unpushed: WorkerRepoState["unpushed"] = { count: 0, shas: [] };
  if (!unborn) {
    // With an upstream: what it is ahead of it (`branch.ab`; a gone upstream has none, so it counts as on no remote).
    const range = upstream && ahead !== null ? ["@{upstream}..HEAD"] : ["HEAD", "--not", "--remotes"];
    const count = upstream && ahead !== null ? ahead : Number((await git([...off, "rev-list", "--count", ...range], top))?.trim() ?? Number.NaN);
    if (!Number.isFinite(count)) unpushed = null;
    else if (count > 0) {
      const log = await git([...off, "log", "--no-show-signature", "--format=%h", `-n${WORK_STATE_SHAS_MAX}`, ...range], top);
      unpushed = { count, shas: (log ?? "").split("\n").map((each) => each.trim()).filter(Boolean).slice(0, WORK_STATE_SHAS_MAX) };
    }
    if (upstream && ahead === null) upstream = null;
  }
  // A filter that did not run may leave a file looking changed that its filter would have cleaned to the same content.
  return { path: shownPath, branch, upstream, ...(head ? { head } : {}), unpushed, changed, untracked, ...(names.size > 0 && changed > 0 ? { filtered: true as const } : {}) };
}

/** Whether a repo is under the Worker's working directory (two levels down): only then can its end keep the directory. */
export function hasRepoUnder(root: string): boolean {
  return scanRepos(root).length > 0;
}

/** The repos under `root`, itself and two levels down: a `.git` directory or file (a worktree), never through a link, never into a repo. */
export function scanRepos(root: string): string[] {
  const found: string[] = [];
  let looked = 0;
  const walk = (dir: string, depth: number) => {
    if (looked >= SCAN_ENTRIES_MAX) return;
    if (lstatOrNull(path.join(dir, ".git"))) {
      found.push(dir);
      return;
    }
    if (depth >= 2) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (++looked > SCAN_ENTRIES_MAX) return;
      if (SCAN_SKIP.has(name)) continue;
      const child = path.join(dir, name);
      if (lstatOrNull(child)?.isDirectory()) walk(child, depth + 1);
    }
  };
  walk(root, 0);
  return found;
}

function lstatOrNull(file: string): Stats | null {
  try {
    return lstatSync(file);
  } catch {
    return null;
  }
}

function isDirectory(dir: string): boolean {
  return lstatOrNull(dir)?.isDirectory() === true;
}

export function realOrNull(dir: string): string | null {
  try {
    return realpathSync(dir);
  } catch {
    return null;
  }
}
