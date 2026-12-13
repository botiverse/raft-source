// Worker v1, a move to another Computer (docs/contracts/worker-migration.md):
// what the parent's Workers left for it waits in
// `.agent-state/<parent>/worker-inbox.json`, which sits beside the workspace
// and does not move: the deliveries they took and did not finish (the
// hand-back queue), the parent's unread `worker:<name>` items (end items,
// reports) and the `end --waiting-on` notes. So once the move's Workers have
// ended (core.ts `stopMovingAgent`, before the pack), all three are written
// into the workspace as `.raft/worker-hand-back.json` (always moved: an
// ignore line cannot drop it, agentMigrationExport.ts) and leave the record
// here. The next `agent:start` of the agent, on the new Computer (or here
// again, when the move was cancelled), puts them back (one there already is
// skipped: a delivery by message id, an item by its id, a note by its
// conversation) and removes the file; the start's flush then hands the items
// and the deliveries to the agent (workerHandBackRelay.ts).
//
// No contract changes: the bundle is still the workspace, and an older
// daemon on the new Computer leaves the file where it is.

import { lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { readPlainSmallFile, writeAgentStateText } from "../agentStateFiles";
import type { WorkerHandBack, WorkerInboxItem, WorkerNote, WorkerParentInbox } from "./workerParentInbox";

/** Relative to the agent's workspace; in agentMigrationExport.ts's always-moved paths. */
export const WORKER_MOVED_HAND_BACK_FILE = ".raft/worker-hand-back.json";
/** The most adoption reads (and so the most a pack writes): a larger file would never be taken, nor removed. */
export const WORKER_MOVED_HAND_BACK_MAX_BYTES = 4 * 1024 * 1024;
const MAX_BYTES = WORKER_MOVED_HAND_BACK_MAX_BYTES;

interface MovedHandBackFile {
  v: 1;
  agentId: string;
  handBack: WorkerHandBack[];
  items?: WorkerInboxItem[];
  notes?: WorkerNote[];
}

type Inbox = Pick<WorkerParentInbox, "queuedHandBack" | "dropQueuedHandBack" | "addHandBack" | "movableItemsAndNotes" | "dropMovedItemsAndNotes" | "adoptMovedItemsAndNotes">;

/** What a pack or an adoption moved, by kind. */
export interface MovedCounts {
  handBack: number;
  items: number;
  notes: number;
}

/** `<agents dir>/<agent>/.raft`, made when missing; null when it is not a plain directory inside the workspace (a link). */
function raftDirOf(agentsDir: string, agentId: string, create: boolean): string | null {
  const workspace = path.join(agentsDir, agentId);
  const dir = path.join(workspace, ".raft");
  try {
    let stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) {
      if (!create || !lstatSync(workspace, { throwIfNoEntry: false })?.isDirectory()) return null;
      mkdirSync(dir, { mode: 0o700 });
      stat = lstatSync(dir);
    }
    if (!stat.isDirectory()) return null;
    return realpathSync(dir) === path.join(realpathSync(workspace), ".raft") ? dir : null;
  } catch {
    return null;
  }
}

function readMoved(file: string, agentId: string): { handBack: WorkerHandBack[]; items: WorkerInboxItem[]; notes: WorkerNote[] } | null {
  const text = readPlainSmallFile(file, MAX_BYTES);
  if (text === null) return null;
  const empty = { handBack: [], items: [], notes: [] };
  try {
    const parsed = JSON.parse(text) as Partial<MovedHandBackFile> | null;
    if (!parsed || typeof parsed !== "object" || parsed.agentId !== agentId) return empty;
    return {
      handBack: Array.isArray(parsed.handBack) ? parsed.handBack.filter((entry): entry is WorkerHandBack =>
        Boolean(entry && typeof entry === "object" && entry.message && typeof entry.message === "object"
          && typeof entry.worker === "string" && typeof entry.object === "string")) : [],
      items: Array.isArray(parsed.items) ? parsed.items.filter((item): item is WorkerInboxItem =>
        Boolean(item && typeof item === "object" && typeof item.itemId === "string" && typeof item.target === "string"
          && typeof item.head === "string" && typeof item.worker === "string" && typeof item.createdAt === "string")) : [],
      notes: Array.isArray(parsed.notes) ? parsed.notes.filter((note): note is WorkerNote =>
        Boolean(note && typeof note === "object" && Array.isArray(note.targets) && note.targets.every((target) => typeof target === "string")
          && typeof note.text === "string" && typeof note.worker === "string")) : [],
    };
  } catch {
    return empty;
  }
}

/** Everything a pack or an adoption moved. */
export const movedTotal = (counts: MovedCounts): number => counts.handBack + counts.items + counts.notes;
const NONE: MovedCounts = { handBack: 0, items: 0, notes: 0 };

/**
 * The move's source, its Workers ended: the parent's hand-back queue, unread
 * Worker items and notes go into its workspace and leave its record here.
 * How many of each were packed (none when nothing waited, when the file
 * could not be written, when it would pass the size adoption reads, or when
 * one already there cannot be read: they then stay here, as before, and the
 * file is left as it was).
 */
export function packHandBackForMove(agentsDir: string, agentId: string, inbox: Inbox): MovedCounts {
  const queued = inbox.queuedHandBack(agentId);
  const { items, notes } = inbox.movableItemsAndNotes(agentId);
  if (queued.length + items.length + notes.length === 0) return NONE;
  const dir = raftDirOf(agentsDir, agentId, true);
  if (!dir) return NONE;
  const file = path.join(dir, path.basename(WORKER_MOVED_HAND_BACK_FILE));
  // One left by a cancelled move that no start took yet: kept, before these (a newer one of the same id wins).
  const earlier = lstatSync(file, { throwIfNoEntry: false }) ? readMoved(file, agentId) : { handBack: [], items: [], notes: [] };
  // One there that adoption could not read either (too large, not a plain file): not overwritten as if it were empty.
  if (earlier === null) return NONE;
  const messageIds = new Set(queued.map((entry) => entry.message.message_id).filter(Boolean));
  const itemIds = new Set(items.map((item) => item.itemId));
  const body: MovedHandBackFile = {
    v: 1,
    agentId,
    handBack: [...earlier.handBack.filter((entry) => !entry.message.message_id || !messageIds.has(entry.message.message_id)), ...queued],
    items: [...earlier.items.filter((item) => !itemIds.has(item.itemId)), ...items],
    notes: [...earlier.notes.filter((note) => !notes.some((each) => each.targets.some((target) => note.targets.includes(target)))), ...notes],
  };
  const text = `${JSON.stringify(body)}\n`;
  // Past the cap adoption would never take it: refused, as a failed write is.
  if (Buffer.byteLength(text, "utf8") > MAX_BYTES) return NONE;
  try {
    writeAgentStateText(file, text);
  } catch {
    return NONE;
  }
  inbox.dropQueuedHandBack(agentId, queued.length);
  inbox.dropMovedItemsAndNotes(agentId, itemIds, notes.length > 0);
  return { handBack: queued.length, items: items.length, notes: notes.length };
}

/**
 * An `agent:start`: what a move packed in the workspace goes back into the
 * parent's record (before the server's end reports and the start's flush)
 * and the file goes. How many of each were added (one there already is not).
 */
export function adoptMovedHandBack(agentsDir: string, agentId: string, inbox: Inbox): MovedCounts {
  const dir = raftDirOf(agentsDir, agentId, false);
  if (!dir) return NONE;
  const file = path.join(dir, path.basename(WORKER_MOVED_HAND_BACK_FILE));
  const moved = readMoved(file, agentId);
  if (moved === null) return NONE;
  // Added before it is removed: a failure here leaves the file for the next start.
  const before = inbox.queuedHandBack(agentId).length;
  inbox.addHandBack(agentId, moved.handBack);
  const handBack = inbox.queuedHandBack(agentId).length - before;
  const adopted = inbox.adoptMovedItemsAndNotes(agentId, moved.items, moved.notes);
  rmSync(file, { force: true });
  return { handBack, ...adopted };
}

