// Worker v1: who a Worker is on this daemon, where its files live, and the
// per-parent name counter. A Worker is a long-running runtime process the
// daemon starts for a parent agent on the same Computer. Towards the Server it
// IS the parent (the parent's agent id and runner credential); on this daemon
// it has its own key, so nothing keyed by agent id (the OAR host's process
// table, the credential proxy's registrations, the CLI transport and ledger)
// ever mixes the two.

import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, utimesSync, type Stats } from "node:fs";
import path from "node:path";
import { AGENT_STATE_DIR_NAME, agentStateDir, agentStateFile, readPlainSmallFile, writeAgentStateText } from "../agentStateFiles";

/** `w1`, `w2`, ... per parent, never reused (`WorkerNameCounter`). */
export type WorkerName = string & { readonly __brand: "WorkerName" };

/** The daemon-local key of one Worker: `<parent agent id>#worker:<name>`. Never sent to the Server. */
export type WorkerKey = string & { readonly __brand: "WorkerKey" };

const WORKER_NAME_RE = /^w[1-9][0-9]*$/;

export function parseWorkerName(value: string): WorkerName | null {
  return WORKER_NAME_RE.test(value) ? (value as WorkerName) : null;
}

export function workerKey(parentAgentId: string, name: WorkerName): WorkerKey {
  return `${parentAgentId}#worker:${name}` as WorkerKey;
}

/** The parent and name of a Worker's key; null for an agent's own id. */
export function parseWorkerKey(owner: string): { parentAgentId: string; name: WorkerName } | null {
  const at = owner.lastIndexOf("#worker:");
  if (at <= 0) return null;
  const name = parseWorkerName(owner.slice(at + "#worker:".length));
  return name ? { parentAgentId: owner.slice(0, at), name } : null;
}

/**
 * What a launch of a Worker carries in its `SpawnContext` (drivers/types.ts):
 * the key its transport dir, stable entry and proxy registration are under,
 * and the CLI ledger directory (`SLOCK_CLI_STATE_DIR`), so its `cont` and
 * draft state is its own, never the parent's `agent-state/<id>`.
 */
export interface WorkerLaunchIdentity {
  key: WorkerKey;
  cliStateDir: string;
  /**
   * The conversation it holds, as its own `raft` targets name it (`#ch:#7`,
   * `#ch:abcd1234`, `dm:@peer:abcd1234`): its runtime's `RAFT_CONVERSATION`,
   * which Stamp's `stamp pr create` stores on the PR it opens so the PR's
   * notices come back to this Worker (`object.conversation`,
   * `third_party_event.related_target`). Absent: none an app can name.
   * Fixed for the session (the runtime's environment): `conversationFile` is
   * the one that follows what it holds.
   */
  conversation?: string;
  /**
   * #22 part 6b: its runtime's `RAFT_CONVERSATION_FILE`, set for every Worker
   * (`workerConversationFile`). The daemon rewrites the file whenever what it
   * holds changes: its only full holding, or empty. Stamp reads it at
   * `stamp pr create`, and once the variable is set the file alone decides.
   */
  conversationFile?: string;
}

/**
 * #22 part 6b: the Worker's conversation file, in its private state dir
 * beside its `cli-state` (never its working directory), removed with that dir.
 */
export function workerConversationFile(agentsDir: string, parentAgentId: string, name: WorkerName): string {
  return path.join(workerStateDir(agentsDir, parentAgentId, name), "conversation");
}

/** At most this many bytes in it (Stamp's limit). */
export const WORKER_CONVERSATION_FILE_MAX_BYTES = 1024;

/**
 * What the file holds: the address of the Worker's only full holding as Raft
 * writes it (`#ch:#7`, `#ch:3f4b1fd4`, `dm:@peer:3f4b1fd4`) and a newline; empty
 * when it holds none or several, or one an app can't name (as `conversation`).
 */
export function workerConversationFileText(fullTargets: readonly string[]): string {
  const only = fullTargets.length === 1 ? fullTargets[0]! : null;
  if (!only || !/^(#|dm:@)/u.test(only) || /\s/u.test(only)) return "";
  const text = `${only}\n`;
  return Buffer.byteLength(text) <= WORKER_CONVERSATION_FILE_MAX_BYTES ? text : "";
}

/** `<agents dir>/<parent>/workers/<name>`. */
export function workerWorkingDirectory(agentsDir: string, parentAgentId: string, name: WorkerName): string {
  return path.join(agentsDir, parentAgentId, "workers", name);
}

/**
 * The Worker's working directory, created new. It is inside the parent's
 * workspace, so a `workers` that is not a plain directory there (a link the
 * parent put in its place) is refused before anything is created through it,
 * and a `<name>` that already exists is the parent's own (names are never
 * reused), never taken: the Worker's end removes it.
 */
export function ensureWorkerWorkingDirectory(agentsDir: string, parentAgentId: string, name: WorkerName): string {
  const parentWorkspace = path.join(agentsDir, parentAgentId);
  const dir = workerWorkingDirectory(agentsDir, parentAgentId, name);
  const workersDir = path.dirname(dir);
  const workers = lstatOrNull(workersDir);
  if (workers && !workers.isDirectory()) throw new Error(`worker directory refused: ${workersDir} is not a directory (a link is never followed)`);
  if (!workers) mkdirSync(workersDir);
  mkdirSync(dir);
  const real = realpathSync(dir);
  const parentReal = realpathSync(parentWorkspace);
  if (real !== path.join(parentReal, "workers", name)) throw new Error(`worker directory leaves the parent's workspace: ${dir}`);
  return dir;
}

/**
 * The Worker's daemon-owned state, outside every workspace:
 * `<agents dir>/.agent-state/<parent>/workers/<name>`. Made before its
 * working directory, so it is also the record that the working directory of
 * that name is a Worker's (`removeWorkerDirectories`, `listLeftoverWorkers`).
 */
export function workerStateDir(agentsDir: string, parentAgentId: string, name: WorkerName): string {
  return path.join(agentStateDir(agentsDir, parentAgentId), "workers", name);
}

/**
 * A Worker's working and state directories go with it. The working directory
 * is removed only while its `workers` is still inside the parent's workspace
 * (the parent may have replaced it with a link since): never through a link.
 */
export function removeWorkerDirectories(agentsDir: string, parentAgentId: string, name: WorkerName): void {
  const dir = workerWorkingDirectory(agentsDir, parentAgentId, name);
  if (insideParentWorkspace(agentsDir, parentAgentId, path.dirname(dir))) rmSync(dir, { recursive: true, force: true });
  rmSync(workerStateDir(agentsDir, parentAgentId, name), { recursive: true, force: true });
}

/** `<agents dir>/<parent>/workers-ended`: Worker working directories that held work when their Worker ended. */
export const WORKERS_ENDED_DIR_NAME = "workers-ended";
/** A kept working directory goes this long after it was kept (its mtime, set when kept). */
export const WORKERS_ENDED_KEEP_MS = 7 * 24 * 60 * 60_000;

/**
 * The Worker's working directory held work (a repo with commits not pushed,
 * changes, or one that could not be read): it moves to
 * `<parent>/workers-ended/<name>` instead of being removed, inside the
 * parent's workspace (so a move to another Computer takes it along), with its
 * mtime set to now for the sweep. Its state directory goes as usual. Returns
 * where it is, relative to the parent's workspace (`workers-ended/w1`), or
 * null when it could not be kept (no working directory, a link where
 * `workers` or `workers-ended` should be): then it is removed as before.
 */
export function keepWorkerWorkingDirectory(agentsDir: string, parentAgentId: string, name: WorkerName, now: number = Date.now()): string | null {
  const dir = workerWorkingDirectory(agentsDir, parentAgentId, name);
  const parentWorkspace = path.join(agentsDir, parentAgentId);
  if (!insideParentWorkspace(agentsDir, parentAgentId, path.dirname(dir)) || !lstatOrNull(dir)?.isDirectory()) return null;
  const endedDir = path.join(parentWorkspace, WORKERS_ENDED_DIR_NAME);
  try {
    const ended = lstatOrNull(endedDir);
    if (ended && !ended.isDirectory()) return null;
    if (!ended) mkdirSync(endedDir);
    if (realpathSync(endedDir) !== path.join(realpathSync(parentWorkspace), WORKERS_ENDED_DIR_NAME)) return null;
    // Names are never reused; one there already (the parent's own) is never replaced.
    let target = path.join(endedDir, name);
    for (let n = 2; lstatOrNull(target); n += 1) target = path.join(endedDir, `${name}-${n}`);
    renameSync(dir, target);
    const at = new Date(now);
    utimesSync(target, at, at);
    rmSync(workerStateDir(agentsDir, parentAgentId, name), { recursive: true, force: true });
    return `${WORKERS_ENDED_DIR_NAME}/${path.basename(target)}`;
  } catch {
    return null;
  }
}

/**
 * Kept working directories older than WORKERS_ENDED_KEEP_MS go: every
 * parent's under `agentsDir` (a daemon start), or one parent's. Only plain
 * directories named as a Worker's (`w3`, `w3-2`) inside a `workers-ended`
 * that is itself a plain directory of the workspace; never through a link.
 * Returns how many went.
 */
export function sweepEndedWorkerDirectories(agentsDir: string, now: number = Date.now(), parentAgentId?: string, owns: (agentId: string) => boolean = () => true): number {
  let parents: string[];
  if (parentAgentId) parents = [parentAgentId];
  else {
    try {
      // #200: the agents dir is shared by every server's runner: another server's agents are its own runner's to sweep.
      parents = readdirSync(agentsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && owns(entry.name)).map((entry) => entry.name);
    } catch {
      return 0;
    }
  }
  let removed = 0;
  for (const parent of parents) {
    const endedDir = path.join(agentsDir, parent, WORKERS_ENDED_DIR_NAME);
    if (!lstatOrNull(endedDir)?.isDirectory()) continue;
    let entries: string[];
    try {
      entries = readdirSync(endedDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!/^w[1-9][0-9]*(-[0-9]+)?$/u.test(entry)) continue;
      const dir = path.join(endedDir, entry);
      const stat = lstatOrNull(dir);
      if (!stat?.isDirectory() || now - stat.mtimeMs < WORKERS_ENDED_KEEP_MS) continue;
      rmSync(dir, { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}

function lstatOrNull(file: string): Stats | null {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function insideParentWorkspace(agentsDir: string, parentAgentId: string, workersDir: string): boolean {
  try {
    return realpathSync(workersDir) === path.join(realpathSync(path.join(agentsDir, parentAgentId)), "workers");
  } catch {
    // Gone already: nothing of it to remove.
    return false;
  }
}

/**
 * At a daemon start no Worker runs: every Worker a crashed daemon left on
 * disk, found by its state directory (a parent's own `workers/<name>` with
 * no such record is not one), for the start to remove (`WorkerHost`).
 */
export function listLeftoverWorkers(agentsDir: string): Array<{ parentAgentId: string; name: WorkerName }> {
  const stateRoot = path.join(agentsDir, AGENT_STATE_DIR_NAME);
  if (!existsSync(stateRoot)) return [];
  const removed: Array<{ parentAgentId: string; name: WorkerName }> = [];
  for (const parent of readdirSync(stateRoot, { withFileTypes: true })) {
    if (!parent.isDirectory()) continue;
    const parentAgentId = decodeURIComponent(parent.name);
    const workersDir = path.join(stateRoot, parent.name, "workers");
    if (!existsSync(workersDir)) continue;
    for (const entry of readdirSync(workersDir, { withFileTypes: true })) {
      const name = parseWorkerName(entry.name);
      if (!name || !entry.isDirectory()) continue;
      removed.push({ parentAgentId, name });
    }
  }
  return removed;
}

const COUNTER_FILE = "worker-names.json";
const COUNTER_MAX_BYTES = 1024;

/**
 * The next Worker name of each parent, on disk beside the parent's other
 * daemon records (`.agent-state/<parent>/worker-names.json`), so a name is
 * never given twice, across daemon restarts too. Taken before the Worker
 * starts: a start that then fails spends its name.
 */
export class WorkerNameCounter {
  constructor(private readonly agentsDir: string) {}

  take(parentAgentId: string): WorkerName {
    const file = agentStateFile(this.agentsDir, parentAgentId, COUNTER_FILE);
    const next = this.read(file);
    writeAgentStateText(file, `${JSON.stringify({ v: 1, next: next + 1 })}\n`);
    return `w${next}` as WorkerName;
  }

  /**
   * Absent: 1. Unreadable or malformed: throws, and no Worker starts, since
   * guessing could give a used name again.
   */
  private read(file: string): number {
    if (!existsSync(file)) return 1;
    const text = readPlainSmallFile(file, COUNTER_MAX_BYTES);
    const parsed: unknown = text === null ? null : JSON.parse(text);
    const next = parsed && typeof parsed === "object" && "next" in parsed ? parsed.next : null;
    if (typeof next !== "number" || !Number.isSafeInteger(next) || next < 1) throw new Error(`worker name counter unreadable: ${file}`);
    return next;
  }
}
