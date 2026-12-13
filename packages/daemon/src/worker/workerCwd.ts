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
// A runtime that keeps Raft's own files where it starts (Antigravity reads its
// MCP entry, token included, from its cwd) is refused `--cwd`
// (WORKER_CWD_REFUSED_RUNTIMES, from the launch audit in the PR).

import { accessSync, constants, realpathSync, statSync } from "node:fs";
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

function refused(reason: WorkerCwdRefusalReason, shown: string, runtime?: string): WorkerCwdCheck {
  return { ok: false, reason, path: shown, text: workerCwdRefusal(reason, { path: one(shown), ...(runtime ? { runtime: one(runtime) } : {}) }) };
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
 * Computer's user, then Raft's places on its real path, then the runtime.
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
  const runtimeRefusal = WORKER_CWD_REFUSED_RUNTIMES[places.runtimeId];
  if (runtimeRefusal) return refused(runtimeRefusal, real, places.runtimeId);
  return { ok: true, cwd: real };
}
