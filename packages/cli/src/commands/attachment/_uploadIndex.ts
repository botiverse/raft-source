// The local upload index (shared/src/agentUploadIndex.ts; design: agent
// migration part 2, §B2): after `raft attachment upload` succeeds for a file
// inside the agent workspace, one entry (path, size, mtime, sha256, attachment
// id, time) is written to `<workspace>/.raft/attachments-sent.jsonl`.
//
// It is a hint for a later migration step, never a source of truth, so every
// step here is best-effort: any failure (no workspace, a file outside it, a
// held lock, a full disk) leaves the index as it was and the upload succeeds
// exactly as before. Nothing is printed.
//
// - The workspace is the daemon's `<raft home>/agents/<agentId>`, the
//   directory the migration export walks (not the launch cwd: a worker runs in
//   a subdirectory of it). A file counts only when its real path is inside the
//   workspace's real path, so a symlink pointing out of it is not recorded; the
//   entry names the real path, the one the export finds.
// - Writes are read-modify-rename under a lock file, so concurrent `raft`
//   calls never lose or interleave entries. One entry per path (the newest
//   upload of it); past AGENT_UPLOAD_INDEX_MAX_ENTRIES the oldest are dropped.
// - A line that does not parse is dropped, and a file too large to read is
//   replaced: the next write rewrites the index from what is valid.

import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import {
  AGENT_UPLOAD_INDEX_FILE,
  AGENT_UPLOAD_INDEX_MAX_BYTES,
  AGENT_UPLOAD_INDEX_MAX_ENTRIES,
  AGENT_UPLOAD_INDEX_VERSION,
  parseAgentUploadIndexEntry,
  setClockTimeout,
  type AgentUploadIndexEntry,
} from "@botiverse/raft-shared/src/agentCliSurface";

import { resolveRaftHome } from "../../state/raftHome";

const LOCK_SUFFIX = ".lock";
/** A lock older than this is from a `raft` call that died holding it. */
const LOCK_STALE_MS = 30_000;
/** How long one call waits for another's lock before it gives up on its entry. */
const LOCK_WAIT_MS = 2_000;
const LOCK_POLL_MS = 25;

/** What the upload knew about the file: its stat before reading it, and the sha256 of the bytes sent. */
export interface UploadedFileFacts {
  filePath: string;
  size: number;
  mtimeNs: bigint;
  sha256: string;
  attachmentId: string;
}

export interface UploadIndexOptions {
  env: NodeJS.ProcessEnv;
  agentId: string;
  now?: () => Date;
  maxEntries?: number;
}

/** The agent workspace's real path, or null when there is none on this machine. */
export function agentWorkspaceRealPath(env: NodeJS.ProcessEnv, agentId: string): string | null {
  // The id becomes a path segment: it must never name another directory.
  if (!/^[A-Za-z0-9_-]+$/.test(agentId)) return null;
  try {
    const real = realpathSync(join(resolveRaftHome(env), "agents", agentId));
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/** The file's workspace-relative `/` path when its real path is inside the workspace, else null. */
export function workspaceRelativePath(workspaceReal: string, filePath: string): string | null {
  let real: string;
  try {
    real = realpathSync(filePath);
  } catch {
    return null;
  }
  const rel = relative(workspaceReal, real);
  if (rel === "" || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return null;
  const posix = rel.split(sep).join("/");
  // The index itself (and its lock or temp files) is never an entry.
  if (posix === AGENT_UPLOAD_INDEX_FILE || posix.startsWith(`${AGENT_UPLOAD_INDEX_FILE}.`)) return null;
  return posix;
}

/** The index's valid entries, oldest first; anything unreadable reads as none. */
export function readUploadIndex(indexPath: string): AgentUploadIndexEntry[] {
  let text: string;
  try {
    const stat = lstatSync(indexPath);
    if (!stat.isFile() || stat.size > AGENT_UPLOAD_INDEX_MAX_BYTES) return [];
    text = readFileSync(indexPath, "utf8");
  } catch {
    return [];
  }
  const entries: AgentUploadIndexEntry[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const entry = parseAgentUploadIndexEntry(parsed);
    if (entry) entries.push(entry);
  }
  return entries;
}

/** `entries` plus `next`: one entry per path (the newest), at most `maxEntries`, oldest dropped first. */
export function mergeUploadIndex(entries: readonly AgentUploadIndexEntry[], next: AgentUploadIndexEntry, maxEntries: number): AgentUploadIndexEntry[] {
  const kept = entries.filter((entry) => entry.path !== next.path);
  kept.push(next);
  return kept.length > maxEntries ? kept.slice(kept.length - maxEntries) : kept;
}

/**
 * Record one upload in the agent's index. Returns whether an entry was
 * written; never throws.
 */
export async function recordUploadInIndex(facts: UploadedFileFacts, options: UploadIndexOptions): Promise<boolean> {
  try {
    const workspace = agentWorkspaceRealPath(options.env, options.agentId);
    if (!workspace) return false;
    const relPath = workspaceRelativePath(workspace, facts.filePath);
    if (!relPath) return false;
    // Changed since it was read for the upload: the hash may not be this file's bytes.
    const after = statSync(facts.filePath, { bigint: true });
    if (!after.isFile() || after.size !== BigInt(facts.size) || after.mtimeNs !== facts.mtimeNs) return false;
    const entry = parseAgentUploadIndexEntry({
      v: AGENT_UPLOAD_INDEX_VERSION,
      path: relPath,
      size: facts.size,
      mtimeNs: facts.mtimeNs.toString(),
      sha256: facts.sha256,
      attachmentId: facts.attachmentId,
      uploadedAt: (options.now ?? (() => new Date()))().toISOString(),
    });
    if (!entry) return false;

    const indexPath = join(workspace, AGENT_UPLOAD_INDEX_FILE);
    const indexDir = dirname(indexPath);
    mkdirSync(indexDir, { recursive: true });
    // `.raft` must be a real directory in the workspace, not a link out of it.
    if (realpathSync(indexDir) !== join(workspace, dirname(AGENT_UPLOAD_INDEX_FILE))) return false;

    const release = await acquireLock(`${indexPath}${LOCK_SUFFIX}`);
    if (!release) return false;
    try {
      const merged = mergeUploadIndex(readUploadIndex(indexPath), entry, options.maxEntries ?? AGENT_UPLOAD_INDEX_MAX_ENTRIES);
      const temporary = `${indexPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        writeFileSync(temporary, merged.map((line) => JSON.stringify(line)).join("\n") + "\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
        renameSync(temporary, indexPath);
      } catch (err) {
        rmSync(temporary, { force: true });
        throw err;
      }
    } finally {
      release();
    }
    return true;
  } catch {
    return false;
  }
}

/** Take the lock file, waiting a little for another call's; a lock left by a dead call is broken. */
async function acquireLock(lockPath: string): Promise<(() => void) | null> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      } finally {
        closeSync(fd);
      }
      return () => rmSync(lockPath, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return null;
    }
    try {
      if (Date.now() - lstatSync(lockPath).mtimeMs > LOCK_STALE_MS) {
        rmSync(lockPath, { force: true });
        continue;
      }
    } catch {
      continue; // released meanwhile
    }
    if (Date.now() >= deadline) return null;
    await new Promise<void>((resolve) => setClockTimeout(resolve, LOCK_POLL_MS));
  }
}
