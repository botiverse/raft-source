// Worker v1: the Workers' objects the daemon put in a parent's Focus itself,
// until it has unfocused them (workerFocus.ts), on disk beside the parent's
// other daemon records (`.agent-state/<parent>/worker-focus.json`), so a crash
// does not leave them focused. Owned by WorkerFocus.
//
// Until this store, they were the `focusHeld` of the parent's worker-inbox.json
// (WorkerParentInbox, `v: 1`), rewritten in full with every inbox change.
// `migrateLegacyFocus` moves them out on the first read of a parent, by either
// side: a `v: 1` inbox file's `focusHeld` replaces this store's (written
// first), then the inbox file is rewritten as `v: 2` without it; a crash in
// between migrates again. A rollback to an older daemon reads a `v: 2` file as
// one with no focus held (harmless: see `migrateLegacyFocus`); the `v: 1`
// file it writes back is migrated again, its `focusHeld` the one that counts.

import { rmSync } from "node:fs";
import { agentStateFile, readPlainSmallFile, writeAgentStateText } from "../agentStateFiles";

/** An object the daemon focused for the parent when its Worker started (it unfocuses it when the delegation ends). */
export interface WorkerFocusHeld {
  worker: string;
  /** The object as `raft focus` takes it (`#eng:#7`, `#eng:abcd1234`). */
  target: string;
  /** The parent's own (`manual`) entries this focus pushed out past the limit: focused again when it is let go. */
  restore?: string[];
}

export const WORKER_FOCUS_FILE = "worker-focus.json";
/** One entry per live Worker (a parent has a handful): far below this. */
const MAX_BYTES = 256 * 1024;
/** WorkerParentInbox's record (workerParentInbox.ts `FILE`, `MAX_BYTES`): its `v: 1` carried `focusHeld`. */
const INBOX_FILE = "worker-inbox.json";
const INBOX_MAX_BYTES = 4 * 1024 * 1024;

/** The entries of a `focusHeld` list as the inbox's reader took them (one with a worker and a target). */
function heldEntries(value: unknown): WorkerFocusHeld[] {
  return Array.isArray(value) ? value.filter((each) => each && typeof each.worker === "string" && typeof each.target === "string") : [];
}

/**
 * Moves a parent's Focus claims out of its `v: 1` worker-inbox.json: they
 * replace what this store holds (the `v: 1` file is the newer word: a first
 * read after the upgrade, or after a rollback's older daemon wrote it), then
 * the inbox file is rewritten as `v: 2` without them, everything else as it
 * was. Nothing to do for any other version (`v: 2`, or a later format read
 * after a rollback: an unknown version is not the old one), a missing file or
 * one that does not parse. Both WorkerParentInbox and this store run it before their first read
 * of a parent, so neither reads a record the other has not migrated.
 *
 * A rollback: an older daemon reads a `v: 2` inbox file as one with no focus
 * held, so it does not unfocus (or restore the entries pushed out by) what
 * this daemon focused for Workers that were live then. That is harmless:
 * Focus only changes the parent's list (`raft focus`), never where a message
 * goes; no Worker survives a daemon restart, so only those few entries are
 * affected (at most one per Worker, within the parent's 3); Raft lets a
 * manual entry go once it has been quiet for 2 hours, and the parent can
 * `raft unfocus` it (the line that said what was pushed out printed the
 * `raft focus` that brings it back). Rolled forward again, the `v: 1` file
 * the older daemon wrote wins over this store: a claim that was only here is
 * dropped without being unfocused, so that entry stays in the parent's list
 * until it has been quiet for 2 hours. Same class of loss as the rollback.
 */
export function migrateLegacyFocus(agentsDir: string, parentAgentId: string): void {
  const inboxFile = agentStateFile(agentsDir, parentAgentId, INBOX_FILE);
  const text = readPlainSmallFile(inboxFile, INBOX_MAX_BYTES);
  if (text === null) return;
  let parsed: Record<string, unknown> | null;
  try {
    const value: unknown = JSON.parse(text);
    parsed = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return;
  }
  // Only `v: 1` is the old format: a later one (read here after a rollback) is not ours to rewrite.
  if (!parsed || parsed.v !== 1) return;
  writeHeld(agentsDir, parentAgentId, heldEntries(parsed.focusHeld));
  const { focusHeld: _moved, ...rest } = parsed;
  writeAgentStateText(inboxFile, `${JSON.stringify({ ...rest, v: 2 })}\n`);
}

function writeHeld(agentsDir: string, parentAgentId: string, held: readonly WorkerFocusHeld[]): void {
  writeAgentStateText(agentStateFile(agentsDir, parentAgentId, WORKER_FOCUS_FILE), `${JSON.stringify({ v: 1, held })}\n`);
}

/** An unreadable record reads as none held: the next end, or the parent's next session, has nothing to let go. */
function readHeld(file: string): WorkerFocusHeld[] {
  const text = readPlainSmallFile(file, MAX_BYTES);
  if (text === null) return [];
  try {
    const parsed = JSON.parse(text) as { held?: unknown } | null;
    return parsed && typeof parsed === "object" ? heldEntries(parsed.held) : [];
  } catch {
    return [];
  }
}

export class WorkerFocusStore {
  private readonly records = new Map<string, { focusHeld: WorkerFocusHeld[] }>();

  constructor(private readonly agentsDir: string) {}

  /** The objects the daemon focused for the parent and has not unfocused yet. */
  focusHeldOf(parentAgentId: string): WorkerFocusHeld[] {
    return this.recordOf(parentAgentId).focusHeld.map((each) => ({ ...each, ...(each.restore ? { restore: [...each.restore] } : {}) }));
  }

  /** The daemon focused one of this Worker's conversations for the parent (one claim per Worker and conversation: a second one keeps the first). */
  holdFocus(parentAgentId: string, held: WorkerFocusHeld): void {
    const record = this.recordOf(parentAgentId);
    const same = (each: WorkerFocusHeld) => each.worker === held.worker && each.target.toLowerCase() === held.target.toLowerCase();
    record.focusHeld = [...record.focusHeld.filter((each) => !same(each)), { ...held, ...(held.restore ? { restore: [...held.restore] } : {}) }];
    this.write(parentAgentId);
  }

  /**
   * The parent focused or unfocused these itself: the daemon's claim on such
   * an object goes (its end leaves the parent's choice as it is), and none of
   * them is restored any more.
   */
  forgetFocusTargets(parentAgentId: string, targets: readonly string[]): boolean {
    const keys = new Set(targets.map((target) => target.trim().toLowerCase()));
    const record = this.recordOf(parentAgentId);
    let changed = false;
    const next: WorkerFocusHeld[] = [];
    for (const held of record.focusHeld) {
      if (keys.has(held.target.toLowerCase())) {
        changed = true;
        continue;
      }
      const restore = held.restore?.filter((target) => !keys.has(target.toLowerCase()));
      if (restore && restore.length !== held.restore!.length) changed = true;
      next.push(restore ? { ...held, restore } : held);
    }
    if (!changed) return false;
    record.focusHeld = next;
    this.write(parentAgentId);
    return true;
  }

  /** That conversation is unfocused (or the Server has no such focus): nothing more to let go. Without `target`: every claim of the Worker. */
  releaseFocus(parentAgentId: string, worker: string, target?: string): void {
    const record = this.recordOf(parentAgentId);
    const mine = (each: WorkerFocusHeld) => each.worker === worker && (target === undefined || each.target.toLowerCase() === target.toLowerCase());
    if (!record.focusHeld.some(mine)) return;
    record.focusHeld = record.focusHeld.filter((each) => !mine(each));
    this.write(parentAgentId);
  }

  /** The parent was deleted: what the daemon focused for it goes. */
  forgetParent(parentAgentId: string): void {
    this.records.set(parentAgentId, { focusHeld: [] });
    rmSync(agentStateFile(this.agentsDir, parentAgentId, WORKER_FOCUS_FILE), { force: true });
  }

  private recordOf(parentAgentId: string): { focusHeld: WorkerFocusHeld[] } {
    let record = this.records.get(parentAgentId);
    if (!record) {
      migrateLegacyFocus(this.agentsDir, parentAgentId);
      record = { focusHeld: readHeld(agentStateFile(this.agentsDir, parentAgentId, WORKER_FOCUS_FILE)) };
      this.records.set(parentAgentId, record);
    }
    return record;
  }

  private write(parentAgentId: string): void {
    writeHeld(this.agentsDir, parentAgentId, this.recordOf(parentAgentId).focusHeld);
  }
}
