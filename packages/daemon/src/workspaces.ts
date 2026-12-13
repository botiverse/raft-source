import { lstatSync } from "node:fs";
import { access, lstat, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { AGENT_STATE_DIR_NAME, agentStateDir, agentStateFile, readPlainSmallFile, writeAgentStateText } from "./agentStateFiles";
import { RUNTIME_OUTCOME_OUTBOX_DIR_NAME } from "./runtimeOutcomeOutbox";
import path from "node:path";
import { looksLikeUuid, type WorkspaceDirectoryInfo } from "@botiverse/raft-shared";
import { logger } from "./logger";
import { removeTree } from "./removeTree";
import { WORKER_INBOX_FILE } from "./worker/workerParentInbox";

/** The daemon's own directories beside the workspaces: never listed, read or deleted as one. */
const DAEMON_STATE_DIR_NAMES: ReadonlySet<string> = new Set([RUNTIME_OUTCOME_OUTBOX_DIR_NAME, AGENT_STATE_DIR_NAME]);

export interface AgentWorkspaceSeedFile {
  relativePath: string;
  content: string;
}

export async function initializeAgentWorkspace(
  workspacePath: string,
  initialMemoryMd: string,
  seedFiles: AgentWorkspaceSeedFile[],
  envVars?: Record<string, string> | null,
): Promise<void> {
  await mkdir(workspacePath, { recursive: true });
  const memoryMdPath = path.join(workspacePath, "MEMORY.md");
  try {
    await access(memoryMdPath);
  } catch {
    await writeFile(memoryMdPath, initialMemoryMd);
  }

  await mkdir(path.join(workspacePath, "notes"), { recursive: true });
  for (const { relativePath, content } of seedFiles) {
    const fullPath = path.join(workspacePath, relativePath);
    try {
      await access(fullPath);
    } catch {
      await mkdir(path.dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content);
    }
  }
}

// Containment, not a blocklist. The previous guard rejected "/", "\\" and ".." -- every
// traversal string and nothing else -- so it let through "." and "", which path.join
// collapses to `dataDir` itself. A request naming one workspace then deleted the root
// holding every agent workspace on the machine, and reported ordinary success.
//
// A blocklist can only reject the inputs its author anticipated. Resolving the path and
// asserting it is strictly below `dataDir` rejects the whole class instead, including
// the members nobody has thought of yet.
export function resolveWorkspaceDirectoryPath(dataDir: string, directoryName: string): string | null {
  const root = path.resolve(dataDir);
  const target = path.resolve(root, directoryName);
  // Exactly one level below the root. `dirname === root` rejects the root itself
  // ("." and ""), anything above it ("..", "../x"), and any nested path
  // ("nested/agent-1") in a single comparison -- workspace names are agent ids and
  // are always a single segment.
  // Case-insensitive and without trailing dots or spaces: on macOS and Windows those name the same directory.
  const name = path.basename(target).toLowerCase().replace(/[. ]+$/, "");
  if (path.dirname(target) !== root || DAEMON_STATE_DIR_NAMES.has(name)) {
    return null;
  }
  return target;
}

/** `~/…` for a path under the user's home, else the absolute path; trailing separator marks a directory. */
export function workspaceDisplayPath(dirPath: string, homeDir: string = os.homedir()): string {
  const resolved = path.resolve(dirPath);
  const home = path.resolve(homeDir);
  const prefix = `${home}${path.sep}`;
  const shown = resolved.startsWith(prefix) ? `~/${resolved.slice(prefix.length).split(path.sep).join("/")}` : resolved;
  return `${shown}/`;
}

/**
 * Bounds on one workspace scan (#triage:#592). A scan walks every file of
 * every workspace, `.git` and `node_modules` included, and used to stat them
 * all at once with no end: it competed with working agents for the disk and
 * could outlast the server's 15 s wait for the answer.
 */
export interface WorkspaceScanLimits {
  /** File system calls (readdir/stat) in flight at once, over the whole scan. */
  maxConcurrentFsCalls: number;
  /** Files counted per workspace; past it the workspace is reported `partial`. */
  maxFilesPerWorkspace: number;
  /** The whole scan answers by then with what it counted; unfinished workspaces are `partial`. Well under the server's 15 s. */
  budgetMs: number;
}

export const WORKSPACE_SCAN_LIMITS: WorkspaceScanLimits = {
  maxConcurrentFsCalls: 16,
  maxFilesPerWorkspace: 200_000,
  budgetMs: 8_000,
};

export interface WorkspaceScanOptions {
  /**
   * The server asking. A workspace whose owner marker names another server is
   * that server's agent's and is neither walked nor reported. Null or absent:
   * every workspace (the server keeps only its own agents' anyway).
   */
  serverId?: string | null;
  limits?: Partial<WorkspaceScanLimits>;
  /**
   * Only these agents' workspaces (a directory is named by its agent id),
   * walked and reported; absent: every workspace. A migration precheck names
   * the agents it moves, so a Computer with other large workspaces answers
   * within the server's wait (#wg-agent-migration:#41).
   */
  agentIds?: readonly string[];
  /**
   * The file system call limiter to share (WorkspaceScanCache: one per
   * daemon), so calls a timed-out scan left stuck count against the next
   * scan instead of adding to them. Default: one for this scan.
   */
  limiter?: FsCallLimiter;
}

export type FsCallLimiter = <T>(fn: () => Promise<T>) => Promise<T>;

/** At most `max` calls at once; the rest wait their turn in order. */
export function createFsCallLimiter(max: number): FsCallLimiter {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else active += 1;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

interface WorkspaceTally {
  totalSizeBytes: number;
  fileCount: number;
  latestMtime: Date;
  /** Some of it was not counted: the file cap or the time budget. */
  partial: boolean;
  done: boolean;
}

function noteMtime(tally: WorkspaceTally, mtime: Date): void {
  if (mtime > tally.latestMtime) tally.latestMtime = mtime;
}

export async function scanWorkspaceDirectories(dataDir: string, options: WorkspaceScanOptions = {}): Promise<WorkspaceDirectoryInfo[]> {
  const limits = { ...WORKSPACE_SCAN_LIMITS, ...options.limits };
  const serverId = options.serverId ?? null;
  const only = options.agentIds ? new Set(options.agentIds.map((id) => id.toLowerCase())) : null;
  const limit = options.limiter ?? createFsCallLimiter(limits.maxConcurrentFsCalls);
  let timedOut = false;
  // Past the budget or the file cap, queued calls give up without touching the disk.
  const stopped = (tally: WorkspaceTally) => timedOut || tally.partial;

  const walkDirectory = async (dirPath: string, tally: WorkspaceTally): Promise<void> => {
    if (stopped(tally)) return;
    let children;
    try {
      children = await limit(() => readdir(dirPath, { withFileTypes: true }));
    } catch {
      return;
    }
    await Promise.all(children.map(async (child) => {
      const childPath = path.join(dirPath, child.name);
      if (child.isFile() && tally.fileCount >= limits.maxFilesPerWorkspace) {
        tally.partial = true;
      }
      if (stopped(tally)) return;
      let info;
      try {
        info = await limit(() => (stopped(tally) ? Promise.resolve(null) : stat(childPath)));
      } catch {
        return;
      }
      if (!info || stopped(tally)) return;
      noteMtime(tally, info.mtime);
      if (child.isDirectory()) {
        await walkDirectory(childPath, tally);
      } else if (child.isFile()) {
        if (tally.fileCount >= limits.maxFilesPerWorkspace) {
          tally.partial = true;
          return;
        }
        tally.totalSizeBytes += info.size;
        tally.fileCount += 1;
      }
    }));
  };

  // What the parent's Workers left for it (`.agent-state/<agent>/worker-inbox.json`)
  // sits beside the workspace, but a move packs it into the workspace as
  // `.raft/worker-hand-back.json` (worker/workerMovedHandBack.ts), so a move's
  // size check counts the record here (what is packed is a part of it).
  const countWorkerInbox = async (name: string, tally: WorkspaceTally): Promise<void> => {
    if (stopped(tally)) return;
    let file: string;
    try {
      file = path.join(agentStateDir(dataDir, name), WORKER_INBOX_FILE);
    } catch {
      return;
    }
    const info = await limit(() => (timedOut ? Promise.resolve(null) : lstat(file).catch(() => null)));
    if (!info?.isFile()) return;
    tally.totalSizeBytes += info.size;
    tally.fileCount += 1;
  };

  const workspaces: Array<{ name: string; dirPath: string; tally: WorkspaceTally }> = [];
  const listAndWalk = async (): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dataDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (timedOut) return;
      // RFC 071's outbox and the agents' daemon state live beside the workspaces; they are not ones.
      if (!entry.isDirectory() || DAEMON_STATE_DIR_NAMES.has(entry.name)) continue;
      if (only && !only.has(entry.name.toLowerCase())) continue;
      // Another server's agent: not this server's to see, nor worth the disk.
      if (serverId !== null) {
        const owner = readWorkspaceOwnerServerId(dataDir, entry.name);
        if (owner !== null && owner !== serverId) continue;
      }
      workspaces.push({
        name: entry.name,
        dirPath: path.join(dataDir, entry.name),
        tally: { totalSizeBytes: 0, fileCount: 0, latestMtime: new Date(0), partial: false, done: false },
      });
    }

    await Promise.all(workspaces.map(async ({ name, dirPath, tally }) => {
      try {
        const rootInfo = await limit(() => (timedOut ? Promise.resolve(null) : stat(dirPath)));
        if (rootInfo) {
          noteMtime(tally, rootInfo.mtime);
          await walkDirectory(dirPath, tally);
          await countWorkerInbox(name, tally);
        }
      } catch {
        // Gone or unreadable: reported as found so far.
      }
      tally.done = true;
    }));
  };
  // The budget covers the whole scan, the agents dir's own listing too: a
  // stuck mount must not leave a scan (and every request joined to it) hanging.
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<void>((resolve) => {
    budgetTimer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, limits.budgetMs);
    budgetTimer.unref?.();
  });
  try {
    await Promise.race([listAndWalk(), budget]);
  } finally {
    clearTimeout(budgetTimer);
  }

  return workspaces.map(({ name, dirPath, tally }) => ({
    directoryName: name,
    totalSizeBytes: tally.totalSizeBytes,
    lastModified: tally.latestMtime.toISOString(),
    fileCount: tally.fileCount,
    displayPath: workspaceDisplayPath(dirPath),
    ...(tally.partial || !tally.done ? { partial: true } : {}),
  }));
}

/** How long a scan's answer is reused. */
export const WORKSPACE_SCAN_CACHE_TTL_MS = 5 * 60_000;

/**
 * The last scan of one agents dir, per asking server, for
 * `WORKSPACE_SCAN_CACHE_TTL_MS`; while a scan runs, every request for it
 * waits on that one instead of starting another. `refresh` (a person pressed
 * Refresh) skips the cached answer, but still joins a scan already running:
 * that one is as fresh.
 */
export class WorkspaceScanCache {
  private readonly entries = new Map<string, { at: number; directories: WorkspaceDirectoryInfo[] }>();
  private readonly inFlight = new Map<string, Promise<WorkspaceDirectoryInfo[]>>();
  private generation = 0;
  private readonly limiter = createFsCallLimiter(WORKSPACE_SCAN_LIMITS.maxConcurrentFsCalls);

  constructor(
    private readonly dataDir: string,
    private readonly scan: typeof scanWorkspaceDirectories = scanWorkspaceDirectories,
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = WORKSPACE_SCAN_CACHE_TTL_MS,
  ) {}

  /**
   * `agentIds`: only those agents' workspaces. Answered from a fresh scan of
   * every workspace when there is one; otherwise its own scan of just those
   * (never joined to a running scan of every workspace, which may outlast the
   * server's wait), shared and cached by the set of agents asked.
   */
  get(serverId: string | null, options: { refresh?: boolean; agentIds?: readonly string[] } = {}): Promise<WorkspaceDirectoryInfo[]> {
    const fullKey = serverId ?? "";
    const agentIds = options.agentIds ? [...new Set(options.agentIds.map((id) => id.toLowerCase()))].sort() : null;
    const key = agentIds ? `${fullKey}|agents:${agentIds.join(",")}` : fullKey;
    const running = this.inFlight.get(key);
    if (running) return running;
    const fresh = (entry: { at: number } | undefined) => !options.refresh && entry !== undefined && this.now() - entry.at < this.ttlMs;
    const cached = this.entries.get(key);
    if (fresh(cached)) return Promise.resolve(cached!.directories);
    if (agentIds) {
      // A full scan that ran out of time (an entry `partial`) does not answer: these agents' own scan may finish.
      const full = this.entries.get(fullKey);
      const wanted = new Set(agentIds);
      const fromFull = fresh(full) ? full!.directories.filter((dir) => wanted.has(dir.directoryName.toLowerCase())) : null;
      if (fromFull && !fromFull.some((dir) => dir.partial)) return Promise.resolve(fromFull);
    }
    const generation = this.generation;
    const scan = this.scan(this.dataDir, { serverId, limiter: this.limiter, ...(agentIds ? { agentIds } : {}) }).then((directories) => {
      // A workspace deleted while this ran must not come back from the cache.
      if (generation === this.generation) {
        // Scoped answers are keyed by their agents: drop expired ones so the map stays small.
        for (const [other, entry] of this.entries) if (other !== key && other !== fullKey && this.now() - entry.at >= this.ttlMs) this.entries.delete(other);
        this.entries.set(key, { at: this.now(), directories });
      }
      return directories;
    }).finally(() => {
      if (this.inFlight.get(key) === scan) this.inFlight.delete(key);
    });
    this.inFlight.set(key, scan);
    return scan;
  }

  /** A workspace was deleted or reset: the next request scans again. */
  invalidate(): void {
    this.generation += 1;
    this.entries.clear();
    this.inFlight.clear();
  }
}

/**
 * Which server's daemon last started an agent in its workspace:
 * `<agents dir>/.agent-state/<agentId>/workspace-owner.json`, `{"v":1,"serverId":"..."}`.
 *
 * The agents dir is shared by every server's daemon on a Computer, and a
 * `machine:workspace:delete` names a directory only. The marker lets a daemon
 * refuse to delete a workspace another server's agent uses. It lives in the
 * daemon's per-agent state, beside the workspaces and inside none of them
 * (agentStateFiles.ts: a file the daemon writes inside a workspace can be
 * redirected by a link the agent plants), so it is never in the agent's git
 * or file tree either.
 */
export const WORKSPACE_OWNER_MARKER_FILE = "workspace-owner.json";
const WORKSPACE_OWNER_MARKER_MAX_BYTES = 4 * 1024;

/** The server named by an agent's workspace owner marker; null when there is none, or it cannot be read or parsed. */
export function readWorkspaceOwnerServerId(agentsDir: string, agentId: string): string | null {
  const text = readPlainSmallFile(path.join(agentStateDir(agentsDir, agentId), WORKSPACE_OWNER_MARKER_FILE), WORKSPACE_OWNER_MARKER_MAX_BYTES);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as { serverId?: unknown } | null;
    return parsed && typeof parsed === "object" && typeof parsed.serverId === "string" && parsed.serverId.length > 0
      ? parsed.serverId
      : null;
  } catch {
    return null;
  }
}

/** Record that `serverId`'s daemon runs the agent in its workspace. Rewritten only when it names another server. */
export function writeWorkspaceOwnerMarker(agentsDir: string, agentId: string, serverId: string): void {
  if (readWorkspaceOwnerServerId(agentsDir, agentId) === serverId) return;
  writeAgentStateText(
    agentStateFile(agentsDir, agentId, WORKSPACE_OWNER_MARKER_FILE),
    `${JSON.stringify({ v: 1, serverId })}\n`,
  );
}

function workspaceOwnerMarkerExists(agentsDir: string, agentId: string): boolean {
  try {
    lstatSync(path.join(agentStateDir(agentsDir, agentId), WORKSPACE_OWNER_MARKER_FILE));
    return true;
  } catch {
    return false;
  }
}

/** What a workspace delete must know about this daemon. */
export interface WorkspaceDeleteGuard {
  /** The server this daemon serves; null when not known (then a workspace with an owner marker is kept). */
  serverId: string | null;
  /** The agent runs (or is starting) in this daemon right now. */
  isAgentRunning: (agentId: string) => boolean;
}

export type WorkspaceDeleteRefusal =
  | "not_agent_id"
  | "outside_data_dir"
  | "agent_running"
  | "owner_server_unknown"
  | "owner_server_mismatch";

/**
 * Why `directoryName` must not be deleted, or null when it may be. The agents
 * dir is shared by every server's daemon on the Computer, so this daemon is
 * the last check against a wrong or older server: the name must be an agent
 * id (a UUID), the agent must not run here, and when the workspace has an
 * owner marker it must name this daemon's server. A workspace without a
 * readable marker (made before markers existed) is judged on the first two.
 */
export function workspaceDeleteRefusal(
  dataDir: string,
  directoryName: string,
  guard: WorkspaceDeleteGuard,
): WorkspaceDeleteRefusal | null {
  if (!looksLikeUuid(directoryName)) return "not_agent_id";
  if (!resolveWorkspaceDirectoryPath(dataDir, directoryName)) return "outside_data_dir";
  const ids = new Set([directoryName, directoryName.toLowerCase()]);
  if ([...ids].some((id) => guard.isAgentRunning(id))) return "agent_running";
  return workspaceOwnerRefusal(dataDir, directoryName, guard.serverId);
}

export type WorkspaceResetRefusal = Exclude<WorkspaceDeleteRefusal, "agent_running">;

/**
 * Why an agent's workspace must not be reset (`agent:reset-workspace`), or
 * null when it may be: the same guards as a delete but the running one (the
 * Server sends the reset right after the agent's stop, without waiting for
 * its exit, and another daemon's running agent is invisible here anyway; the
 * owner marker is what keeps another server's agent safe).
 */
export function workspaceResetRefusal(dataDir: string, agentId: string, serverId: string | null): WorkspaceResetRefusal | null {
  if (!looksLikeUuid(agentId)) return "not_agent_id";
  if (!resolveWorkspaceDirectoryPath(dataDir, agentId)) return "outside_data_dir";
  return workspaceOwnerRefusal(dataDir, agentId, serverId);
}

function workspaceOwnerRefusal(dataDir: string, directoryName: string, serverId: string | null): "owner_server_unknown" | "owner_server_mismatch" | null {
  const owner = readWorkspaceOwnerServerId(dataDir, directoryName);
  if (owner !== null) {
    if (serverId === null) return "owner_server_unknown";
    if (owner !== serverId) return "owner_server_mismatch";
  } else if (workspaceOwnerMarkerExists(dataDir, directoryName)) {
    logger.warn(`[Workspace] Owner marker of ${JSON.stringify(directoryName)} is unreadable; deciding the delete without it`);
  }
  return null;
}

export async function deleteWorkspaceDirectory(
  dataDir: string,
  directoryName: string,
  guard: WorkspaceDeleteGuard,
): Promise<boolean> {
  const refusal = workspaceDeleteRefusal(dataDir, directoryName, guard);
  if (refusal) {
    logger.warn(`[Workspace] Refused to delete workspace directory ${JSON.stringify(directoryName.slice(0, 80))}: ${refusal}`);
    return false;
  }
  const targetDir = resolveWorkspaceDirectoryPath(dataDir, directoryName);
  if (!targetDir) {
    return false;
  }
  try {
    // Read-only directories (a Go module cache) would otherwise fail with EACCES.
    await removeTree(targetDir);
    logger.info(`[Workspace] Deleted directory: ${targetDir}`);
    return true;
  } catch (err) {
    logger.error(`[Workspace] Failed to delete directory ${targetDir}`, err);
    return false;
  }
}
