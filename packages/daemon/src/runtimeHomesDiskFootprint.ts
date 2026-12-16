import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { type CredentialEnv, runtimeAccountFolder } from "./credentialSource";
import {
  RAFT_DISK_WALK_DEADLINE_MS,
  type RaftDiskMeasureOutcome,
  type RaftDiskWalkBudget,
  createRaftDiskWalkBudget,
  measureDirectoryBytes,
} from "./raftDiskJanitor";

/**
 * #proj-raft-computer:#213 (observe-only): how much session data the runtime
 * CLIs keep in the homes of the daemon's OS user. Raft Computer never manages
 * these folders; this only measures them, once per daily disk janitor pass
 * (never in the hourly cached `measureRaftDiskFootprint`), so a decision on
 * any cleanup can rest on fleet data.
 *
 * - Codex home (CODEX_HOME, else `~/.codex`): `sessions/` + `archived_sessions/`
 *   (rollout JSONL), and its SQLite files: top-level `*.sqlite`,
 *   `*.sqlite-wal`, `*.sqlite-shm` (lstat only, no walk).
 * - Claude home (CLAUDE_CONFIG_DIR, else `~/.claude`): `projects/`.
 *
 * Homes resolve from the daemon's own env, the same way as its credential
 * (`runtimeAccountFolder`). An agent's own CODEX_HOME / CLAUDE_CONFIG_DIR
 * override is out of scope: those homes are not measured here.
 *
 * A missing folder counts 0. Symlinks are never followed below the home:
 * a symlinked `sessions/`, `archived_sessions/`, `projects/` or SQLite file
 * counts 0, as does one inside them (lstat throughout). The home itself is
 * taken as resolved (a CODEX_HOME or `~/.codex` that is a symlink is still
 * where the runtime writes).
 * One bounded walk budget covers every folder; a bounded result says so in
 * `runtime_homes_measure_outcome` (`truncated` / `timeout`; `failed` when the
 * measurement itself threw, with no byte counts). The folders are walked in
 * order (Codex SQLite, Codex sessions, Claude projects), so a bounded result
 * can read 0 for a later counter: read every counter of a bounded result as a
 * lower bound. Byte counts only: never a path, session id or file name.
 */

export type RuntimeHomesDiskFootprint = {
  runtime_codex_sessions_bytes: number;
  runtime_codex_sqlite_bytes: number;
  runtime_claude_projects_bytes: number;
  runtime_homes_measure_outcome: RaftDiskMeasureOutcome;
};

const CODEX_SQLITE_FILE = /\.sqlite(?:-wal|-shm)?$/u;

export interface RuntimeHomesContext {
  env: CredentialEnv;
  homeDir: string;
  platform: NodeJS.Platform;
  cwd: string;
}

/** Apparent bytes of the Codex home's top-level SQLite files (and their WAL / shared-memory files). */
async function measureCodexSqliteBytes(codexHome: string, budget: RaftDiskWalkBudget): Promise<number> {
  let names: string[];
  try {
    names = await readdir(codexHome);
  } catch {
    return 0;
  }
  const matches = names.filter((name) => CODEX_SQLITE_FILE.test(name));
  budget.entriesLeft -= matches.length;
  const infos = await Promise.all(matches.map((name) => lstat(path.join(codexHome, name)).catch(() => null)));
  return infos.reduce((bytes, info) => bytes + (info?.isFile() ? info.size : 0), 0);
}

/** `measureDirectoryBytes` of `dir` only when `dir` itself is a real directory (it follows a symlinked root). */
async function measureOwnDirectoryBytes(dir: string, budget: RaftDiskWalkBudget): Promise<number> {
  const info = await lstat(dir).catch(() => null);
  return info?.isDirectory() ? measureDirectoryBytes(dir, budget) : 0;
}

export async function measureRuntimeHomesDiskFootprint(
  ctx: RuntimeHomesContext,
  budget: RaftDiskWalkBudget = createRaftDiskWalkBudget(),
): Promise<RuntimeHomesDiskFootprint> {
  const codexHome = runtimeAccountFolder("codex", ctx);
  const claudeHome = runtimeAccountFolder("claude", ctx);
  const sqlite = await measureCodexSqliteBytes(codexHome, budget);
  const sessions = await measureOwnDirectoryBytes(path.join(codexHome, "sessions"), budget)
    + await measureOwnDirectoryBytes(path.join(codexHome, "archived_sessions"), budget);
  const projects = await measureOwnDirectoryBytes(path.join(claudeHome, "projects"), budget);
  return {
    runtime_codex_sessions_bytes: sessions,
    runtime_codex_sqlite_bytes: sqlite,
    runtime_claude_projects_bytes: projects,
    runtime_homes_measure_outcome: budget.outcome,
  };
}

/** Past the walk's own deadline: only a filesystem call that never returns (a hung network home) reaches it. */
export const RUNTIME_HOMES_MEASURE_HARD_TIMEOUT_MS = 2 * RAFT_DISK_WALK_DEADLINE_MS;

export type RuntimeHomesJanitorAttrs =
  | RuntimeHomesDiskFootprint
  | { runtime_homes_measure_outcome: "failed" | "timeout" };

/**
 * The janitor pass's form: a failure here (even resolving the homes) never
 * fails the pass or changes its other attributes; it reports the outcome only.
 * The walk budget's deadline is checked between filesystem calls, so a call
 * that hangs is cut off by a hard timeout (outcome `timeout`, no byte counts)
 * and the pass still reports and reschedules.
 */
export async function measureRuntimeHomesDiskFootprintForJanitor(
  context: () => RuntimeHomesContext,
  opts: {
    budget?: RaftDiskWalkBudget;
    hardTimeoutMs?: number;
    measure?: typeof measureRuntimeHomesDiskFootprint;
  } = {},
): Promise<RuntimeHomesJanitorAttrs> {
  const measure = opts.measure ?? measureRuntimeHomesDiskFootprint;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hardTimeout = new Promise<RuntimeHomesJanitorAttrs>((resolve) => {
    timer = setTimeout(() => resolve({ runtime_homes_measure_outcome: "timeout" }), opts.hardTimeoutMs ?? RUNTIME_HOMES_MEASURE_HARD_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([measure(context(), opts.budget), hardTimeout]);
  } catch {
    return { runtime_homes_measure_outcome: "failed" };
  } finally {
    clearTimeout(timer);
  }
}
