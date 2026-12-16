// #40 `raft worker start --cwd <dir>`: whether a Worker may start in a
// directory of its parent's choosing (Tenny's rulings, 789de012), and the
// directory it then starts in (the real path, which is what is used and shown).
//
// Anywhere this Computer's user can read and enter is allowed (a Worker runs
// as that user and could `cd` there anyway), except where it would break
// something, each checked on the real path, in both directions:
// - inside Raft's own state (`<agents>/.agent-state`, or Raft's home outside
//   the agents directory): Codex Auto would make it writable;
// - a Worker's own directory (`<agents>/<parent>/workers/**`, and the kept
//   ones in `workers-ended/**`): it is deleted when that Worker ends;
// - another agent's workspace (`<agents>/<other>/**`): Raft's line between
//   agents, even under one OS user;
// - a directory that contains any of them (the agents directory, the
//   parent's own workspace, the home above them, `/`): its runtime's writable
//   root would hold them anyway.
// #45 (Tenny a24f12f1, from Cato's audit; corrects 789de012): a parent whose
// own writes are limited (Codex Auto or this Computer's Codex config, or a
// runtime not known to run with full access: fail closed) never gives its
// Worker a writable root it does not have. Its `--cwd` must then be inside the
// parent's workspace (on the real path), and so must the repository of a git
// worktree there (its gitdir and common dir, read from `.git` and `commondir`
// on disk, never by running git in it). A parent with full access: unchanged.
// The worktree check is defence, not the fix (Tenny c0739747): today Codex
// keeps a worktree's resolved gitdir read-only whatever the roots (and no
// root is added for a common dir), so a Worker there could not write to the
// outside repository anyway. It refuses that harmless case so the rule still
// holds the day Codex or the roots change; nothing relied on it (#45).
// A runtime that keeps Raft's own files where it starts (Antigravity reads its
// MCP entry, token included, from its cwd) is refused `--cwd`
// (WORKER_CWD_REFUSED_RUNTIMES, from the launch audit in the PR).

import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { workerCwdRefusal, workerOneLine as one, type WorkerCwdRefusalReason } from "@botiverse/raft-shared";
import { AGENT_STATE_DIR_NAME } from "../agentStateFiles";
import { WORKERS_ENDED_DIR_NAME } from "./workerIdentity";

/** Runtimes refused `--cwd`, and why (the launch audit, one row per launch file, is in the PR). */
export const WORKER_CWD_REFUSED_RUNTIMES: Readonly<Record<string, "runtime_keeps_files" | "runtime_trust_prompt">> = {
  // oarAntigravityLaunch.ts: Raft's MCP entry (its token included) is a file agy reads from its cwd (`.agents/mcp_config.json`).
  antigravity: "runtime_keeps_files",
};

export interface WorkerCwdPlaces {
  /** The daemon's agents directory (`WorkerHostDeps.dataDir`). */
  agentsDir: string;
  /** Raft's home on this Computer (`SLOCK_HOME`), when known: its state outside the agents directory. */
  raftHome?: string | null;
  parentAgentId: string;
  /**
   * #45: the parent's workspace when its own writes are limited to it (a Codex access choice, or a runtime not known
   * to run with full access); null or absent: the parent has full access, and `--cwd` is checked as before.
   */
  parentLimitedTo?: string | null;
}

export type WorkerCwdCheck =
  | { ok: true; cwd: string }
  | { ok: false; reason: WorkerCwdRefusalReason; path: string; text: string };

function within(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function realOrResolved(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function refused(reason: WorkerCwdRefusalReason, shown: string, more: { runtime?: string; workspace?: string; commonDir?: string } = {}): WorkerCwdCheck {
  return {
    ok: false,
    reason,
    path: shown,
    text: workerCwdRefusal(reason, {
      path: one(shown),
      ...(more.runtime !== undefined ? { runtime: one(more.runtime) } : {}),
      ...(more.workspace !== undefined ? { workspace: one(more.workspace) } : {}),
      ...(more.commonDir !== undefined ? { commonDir: one(more.commonDir) } : {}),
    }),
  };
}

/**
 * #45: the repository a git command in `real` would write to, found as git finds it (the nearest `.git` from `real`
 * up), but only up to `stopAt`: the real paths of its gitdir and common dir (a worktree's `commondir`, else the gitdir
 * itself). Null: no `.git` there. Read from disk, never by running git in a directory the agent chose.
 */
export function gitRepositoryDirs(real: string, stopAt: string): { gitDir: string; commonDir: string } | null {
  for (let dir = real; within(dir, stopAt); dir = path.dirname(dir)) {
    const dotGit = path.join(dir, ".git");
    let gitDir: string | null = null;
    try {
      const stat = lstatSync(dotGit);
      if (stat.isFile()) {
        // A worktree (or a submodule): `gitdir: <path>`, relative to the directory that holds the file.
        const match = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"));
        if (match) gitDir = realOrResolved(path.resolve(dir, match[1]!.trim()));
      } else {
        // A directory, or a link to one (its real path shows where it points).
        gitDir = realOrResolved(dotGit);
      }
    } catch {
      gitDir = null;
    }
    if (gitDir) {
      let commonDir = gitDir;
      try {
        const common = readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
        if (common) commonDir = realOrResolved(path.resolve(gitDir, common));
      } catch {
        // No `commondir`: the gitdir is the repository.
      }
      return { gitDir, commonDir };
    }
    if (dir === stopAt || path.dirname(dir) === dir) break;
  }
  return null;
}

/**
 * #45: where a real path stands against a limited parent's workspace: null when its Worker may start there. The
 * directory itself must be inside the workspace, and so must the repository a git command there writes to.
 */
export function workerCwdParentLimitRefusal(real: string, parentWorkspace: string): { reason: WorkerCwdRefusalReason; commonDir?: string } | null {
  const workspace = realOrResolved(parentWorkspace);
  if (!within(real, workspace)) return { reason: "outside_parent_writable" };
  const repository = gitRepositoryDirs(real, workspace);
  if (!repository) return null;
  if (!within(repository.commonDir, workspace)) return { reason: "worktree_repository_outside", commonDir: repository.commonDir };
  if (!within(repository.gitDir, workspace)) return { reason: "worktree_repository_outside", commonDir: repository.gitDir };
  return null;
}

/**
 * Where a real path stands against Raft's places: null when a Worker may start there.
 * Exported for the Codex git common directory, which takes the same refusals.
 */
export function workerCwdPlaceRefusal(real: string, places: WorkerCwdPlaces): WorkerCwdRefusalReason | null {
  const agentsDir = realOrResolved(places.agentsDir);
  const stateDir = path.join(agentsDir, AGENT_STATE_DIR_NAME);
  const raftHome = places.raftHome ? realOrResolved(places.raftHome) : null;
  if (within(real, stateDir)) return "raft_state";
  if (within(real, agentsDir)) {
    const [first, second] = path.relative(agentsDir, real).split(path.sep).filter(Boolean);
    // The agents directory itself holds every agent's workspace and Raft's state.
    if (first === undefined) return "contains_raft_state";
    if (first !== places.parentAgentId) return "other_agent_workspace";
    // The parent's own workspace holds its Workers' directories.
    if (second === undefined) return "contains_raft_state";
    if (second === "workers" || second === WORKERS_ENDED_DIR_NAME) return "worker_directory";
    return null;
  }
  // Above the agents directory (Raft's home itself, the home directory, `/`): it holds every agent's workspace.
  if (within(agentsDir, real) || within(stateDir, real)) return "contains_raft_state";
  if (raftHome && within(real, raftHome)) return real === raftHome ? "contains_raft_state" : "raft_state";
  if (raftHome && within(raftHome, real)) return "contains_raft_state";
  return null;
}

/**
 * The daemon's check of a `--cwd` (the CLI resolved a relative one against
 * its own cwd): absolute, there, a directory, readable and enterable by this
 * Computer's user, then Raft's places on its real path, then (#45) a limited
 * parent's workspace, then the runtime.
 */
export function checkWorkerCwd(given: string, places: WorkerCwdPlaces & { runtimeId: string }): WorkerCwdCheck {
  // The CLI sends an absolute path; a relative one would resolve against the daemon's own cwd, never the caller's.
  if (!path.isAbsolute(given)) return refused("missing", given);
  const resolved = path.resolve(given);
  let isDirectory: boolean;
  try {
    isDirectory = statSync(resolved).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return refused(code === "EACCES" || code === "EPERM" ? "cannot_enter" : "missing", resolved);
  }
  if (!isDirectory) return refused("not_directory", resolved);
  try {
    accessSync(resolved, constants.R_OK | constants.X_OK);
  } catch {
    return refused("cannot_enter", resolved);
  }
  const real = realOrResolved(resolved);
  const place = workerCwdPlaceRefusal(real, places);
  if (place) return refused(place, real);
  if (places.parentLimitedTo) {
    const limit = workerCwdParentLimitRefusal(real, places.parentLimitedTo);
    if (limit) return refused(limit.reason, real, { workspace: realOrResolved(places.parentLimitedTo), ...(limit.commonDir ? { commonDir: limit.commonDir } : {}) });
  }
  const runtimeRefusal = WORKER_CWD_REFUSED_RUNTIMES[places.runtimeId];
  if (runtimeRefusal) return refused(runtimeRefusal, real, { runtime: places.runtimeId });
  return { ok: true, cwd: real };
}

/**
 * #45 (Tenny ecf3fa74): the start's check, again where the path is used: before its launch opens the session, and
 * before each new turn. The start checked `stored` once, and a limited parent can write its workspace, so it could
 * replace that directory with a link to anywhere afterwards. `gone`: nothing is there (`cwd_gone`, #40). `moved`: its
 * real path is no longer the stored one, or (a limited parent) it no longer passes the workspace rule (`cwd_moved`):
 * `now` is where it leads (for the rule, the repository it now writes to, else its real path).
 */
export function workerCwdStill(stored: string, parentLimitedTo: string | null): { kind: "ok" } | { kind: "gone" } | { kind: "moved"; now: string } {
  let real: string;
  try {
    real = realpathSync(stored);
    if (!statSync(real).isDirectory()) return { kind: "moved", now: real };
  } catch {
    return { kind: "gone" };
  }
  if (real !== stored) return { kind: "moved", now: real };
  if (parentLimitedTo) {
    const limit = workerCwdParentLimitRefusal(real, parentLimitedTo);
    if (limit) return { kind: "moved", now: limit.commonDir ?? real };
  }
  return { kind: "ok" };
}
