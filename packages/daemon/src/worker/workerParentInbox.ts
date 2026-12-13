// Worker v1, phase 2a: what a parent agent gets back from its Workers, kept on
// disk beside its other daemon records (`.agent-state/<parent>/worker-inbox.json`),
// so a daemon restart loses none of it:
//
// - its `worker:<name>` inbox items (a Worker's end; phase 2c adds its
//   reports and the end kinds it writes itself), listed by `raft inbox check`
//   and read by `raft inbox read --target worker:<name>`, both answered by the
//   daemon (agentCredentialProxy.ts). Each also wakes the parent: core.ts
//   `flushWorkerItems` hands it to the running parent as an input and marks
//   it read once taken; one not taken yet waits for its next session;
// - the deliveries its Workers took and did not finish, waiting to be handed
//   to the parent as ordinary deliveries of their object, in their order
//   (workerHandBackRelay.ts `flush`), and the ids already handed back, so a
//   Server re-send of one is not delivered twice;
// - the note a Worker left when it ended waiting on someone, which travels
//   once with the next message of its object that reaches the parent;
// - each live Worker's latest progress line (`report --kind progress`): one
//   per Worker, a new one replaces it, and it is never an unread item (no
//   inbox row, nothing pending): the parent sees it in `raft worker list`,
//   and once with the Worker's items when it reads `worker:<name>`.
//
// The Workers' objects the daemon put in the parent's Focus are not here any
// more: WorkerFocus keeps them in their own store (workerFocusStore.ts,
// `worker-focus.json`). This record is `v: 2`; a `v: 1` one (with
// `focusHeld`) is migrated before its first read (`migrateLegacyFocus`).

import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import {
  applyInboxMessageMutation,
  formatWorkerProgressItem,
  workerNamedHead,
  workerReportSummary,
  type AgentMessage,
  type NormalizedAgentInboxPurgeFilter,
} from "@botiverse/raft-shared";
import { agentStateFile, readPlainSmallFile, writeAgentStateText } from "../agentStateFiles";
import { formatAgentMessageVisibleTarget } from "../agentVisibleDeliveryLedger";
import { requestTargetKey } from "./delegationTable";
import { migrateLegacyFocus } from "./workerFocusStore";

export interface WorkerInboxItem {
  itemId: string;
  /** `worker:<name>`. */
  target: string;
  worker: string;
  object: string;
  createdAt: string;
  /** The ended Worker's launch id, on its end items (none on items of older daemons): what an item is matched by. */
  launchId?: string;
  head: string;
  quote?: string | null;
  tail?: string | null;
  /** How its row ends (`ended`). */
  summary: string;
  read: boolean;
}

export interface WorkerHandBack {
  message: AgentMessage;
  worker: string;
  object: string;
}

export interface WorkerNote {
  worker: string;
  /** The object's conversations (its own target, a task's source thread), as delegation keys. */
  targets: string[];
  endedAt: string;
  text: string;
}

/** A Worker's latest progress line: one per `worker:<name>`, replaced by the next. */
export interface WorkerProgress {
  itemId: string;
  /** `worker:<name>`. */
  target: string;
  worker: string;
  object: string;
  createdAt: string;
  text: string;
  /** Shown in a `worker:<name>` read already (it is not shown there again; `raft worker list` always shows it). */
  seen: boolean;
}

interface ParentRecord {
  items: WorkerInboxItem[];
  progress: WorkerProgress[];
  handBack: WorkerHandBack[];
  /** Message ids handed back already, newest last (a re-send of one is dropped). */
  handedBack: string[];
  notes: WorkerNote[];
}

/** In `.agent-state/<parent>/`. */
export const WORKER_INBOX_FILE = "worker-inbox.json";
const FILE = WORKER_INBOX_FILE;
const MAX_BYTES = 4 * 1024 * 1024;
/** Items kept per parent (read ones go first). */
const MAX_ITEMS = 100;
/** Handed-back ids remembered per parent for dedupe. */
const MAX_HANDED_BACK_IDS = 1_000;

export class WorkerParentInbox {
  private readonly records = new Map<string, ParentRecord>();
  /**
   * Workers whose hand-back waits for their end item (it is written once
   * their repos were read): `parent\u0000worker`. In memory only: a daemon
   * restart holds nothing, so nothing is held for ever.
   */
  private readonly heldHandBack = new Set<string>();

  constructor(private readonly agentsDir: string, private readonly now: () => number = Date.now) {}

  /**
   * #40 `--name`: a Worker's name of its parent's, which an item's head shows after its id (`w3 reviewer (#eng:#7)
   * delivered:`): the WorkerHost's (a live Worker's, else its record's). Never in a Worker's own text.
   */
  labelOf: (parentAgentId: string, worker: string) => string | null = () => null;

  /** `label`: the Worker's name when the caller has it (a leftover's record after a restart); absent: `labelOf`. */
  addItem(parentAgentId: string, item: Omit<WorkerInboxItem, "itemId" | "createdAt" | "read">, label?: string | null): WorkerInboxItem {
    const record = this.recordOf(parentAgentId);
    const head = workerNamedHead(item.head, item.worker, label !== undefined ? label : this.labelOf(parentAgentId, item.worker));
    const full: WorkerInboxItem = { ...item, head, itemId: randomUUID(), createdAt: new Date(this.now()).toISOString(), read: false };
    record.items.push(full);
    while (record.items.length > MAX_ITEMS) {
      const readIndex = record.items.findIndex((each) => each.read);
      record.items.splice(readIndex >= 0 ? readIndex : 0, 1);
    }
    this.write(parentAgentId);
    return full;
  }

  /** One row per `worker:<name>` with unread items: the latest item's object and summary. */
  rows(parentAgentId: string): Array<{ target: string; unread: number; object: string; summary: string }> {
    const byTarget = new Map<string, { target: string; unread: number; object: string; summary: string }>();
    for (const item of this.recordOf(parentAgentId).items) {
      if (item.read) continue;
      const row = byTarget.get(item.target);
      byTarget.set(item.target, { target: item.target, unread: (row?.unread ?? 0) + 1, object: item.object, summary: item.summary });
    }
    return [...byTarget.values()];
  }

  /**
   * The unread items of `target`, oldest first, now read, with its progress
   * line in its place by time when the parent has not seen it yet (now seen);
   * null when the target has no item and no progress line at all.
   */
  read(parentAgentId: string, target: string): { items: WorkerInboxItem[] } | null {
    const record = this.recordOf(parentAgentId);
    const key = target.trim().toLowerCase();
    const ofTarget = record.items.filter((item) => item.target === key);
    const progress = record.progress.find((each) => each.target === key) ?? null;
    if (ofTarget.length === 0 && !progress) return null;
    const unread = ofTarget.filter((item) => !item.read);
    for (const item of unread) item.read = true;
    this.taken(parentAgentId, unread);
    const items = unread.map((item) => ({ ...item, read: false }));
    if (progress && !progress.seen) {
      progress.seen = true;
      const progressItem = formatWorkerProgressItem({ worker: progress.worker, object: progress.object, text: progress.text });
      const asItem: WorkerInboxItem = {
        itemId: progress.itemId,
        target: progress.target,
        worker: progress.worker,
        object: progress.object,
        createdAt: progress.createdAt,
        ...progressItem,
        head: workerNamedHead(progressItem.head, progress.worker, this.labelOf(parentAgentId, progress.worker)),
        summary: workerReportSummary("progress"),
        read: false,
      };
      const at = items.findIndex((item) => item.createdAt > progress.createdAt);
      items.splice(at < 0 ? items.length : at, 0, asItem);
    }
    if (items.length > 0) this.write(parentAgentId);
    return { items };
  }

  /** A Worker launch's items (its end item, and one for a kept directory nothing else named), oldest first. */
  launchItems(parentAgentId: string, launchId: string): WorkerInboxItem[] {
    return this.recordOf(parentAgentId).items.filter((item) => item.launchId === launchId).map((item) => ({ ...item }));
  }

  /**
   * Called once for each end item (an item with a launch id) the parent took:
   * its runtime took it as an input (`delivered`) or it read it (`read`).
   */
  setOnEndItemTaken(listener: ((parentAgentId: string, item: WorkerInboxItem) => void) | null): void {
    this.onEndItemTaken = listener;
  }

  private onEndItemTaken: ((parentAgentId: string, item: WorkerInboxItem) => void) | null = null;

  private taken(parentAgentId: string, items: readonly WorkerInboxItem[]): void {
    if (!this.onEndItemTaken) return;
    for (const item of items) {
      if (!item.launchId) continue;
      try {
        this.onEndItemTaken(parentAgentId, { ...item });
      } catch {
        // What is told of a taken item never stops its read.
      }
    }
  }

  /** Whether an item of this Worker launch is there (read or not): its end item was written. */
  hasLaunchItem(parentAgentId: string, launchId: string): boolean {
    return this.recordOf(parentAgentId).items.some((item) => item.launchId === launchId);
  }

  /** The unread items to hand to the parent (each wakes it), oldest first; a held one waits (`holdItem`). */
  unreadItems(parentAgentId: string): WorkerInboxItem[] {
    return this.recordOf(parentAgentId).items.filter((item) => !item.read && !this.heldItems.has(item.itemId)).map((item) => ({ ...item }));
  }

  /** Items written and not handed over yet (in memory only: a restart holds nothing), until `releaseItem`. */
  private readonly heldItems = new Set<string>();

  /** The item is not handed to the parent until released (a daemon start's end item, until its repos were read). */
  holdItem(_parentAgentId: string, itemId: string): void {
    this.heldItems.add(itemId);
  }

  releaseItem(_parentAgentId: string, itemId: string): void {
    this.heldItems.delete(itemId);
  }

  /** An item's daemon line under its head, replaced (what a daemon start read after writing it). */
  amendItem(parentAgentId: string, itemId: string, patch: { tail: string | null }): boolean {
    const item = this.recordOf(parentAgentId).items.find((each) => each.itemId === itemId);
    if (!item) return false;
    item.tail = patch.tail;
    this.write(parentAgentId);
    return true;
  }

  /** The parent's runtime took this item as an input: it is read, so no row and no read shows it again. */
  delivered(parentAgentId: string, itemId: string): void {
    const item = this.recordOf(parentAgentId).items.find((each) => each.itemId === itemId);
    if (!item || item.read) return;
    item.read = true;
    this.write(parentAgentId);
    this.taken(parentAgentId, [item]);
  }

  /**
   * `report --kind progress`: the Worker's one progress line, replacing the
   * one before (its unread items stay as they are). `replaced`: it had one.
   */
  setProgress(parentAgentId: string, progress: { target: string; worker: string; object: string; text: string }): { progress: WorkerProgress; replaced: boolean } {
    const record = this.recordOf(parentAgentId);
    const before = record.progress.length;
    record.progress = record.progress.filter((each) => each.target !== progress.target);
    const full: WorkerProgress = { ...progress, itemId: randomUUID(), createdAt: new Date(this.now()).toISOString(), seen: false };
    record.progress.push(full);
    this.write(parentAgentId);
    return { progress: { ...full }, replaced: record.progress.length === before };
  }

  /** The Worker's latest progress line, if any (`raft worker list`). */
  progressOf(parentAgentId: string, target: string): WorkerProgress | null {
    const found = this.recordOf(parentAgentId).progress.find((each) => each.target === target);
    return found ? { ...found } : null;
  }

  /** The Worker ended: its progress line goes (its end item says where it got to). */
  clearProgress(parentAgentId: string, target: string): void {
    const record = this.recordOf(parentAgentId);
    if (!record.progress.some((each) => each.target === target)) return;
    record.progress = record.progress.filter((each) => each.target !== target);
    this.write(parentAgentId);
  }

  /** Whether an item for `target` (`worker:<name>`) waits unread, held or not (the no-output notice waits behind it). */
  hasUnread(parentAgentId: string, target: string): boolean {
    const key = target.trim().toLowerCase();
    return this.recordOf(parentAgentId).items.some((item) => !item.read && item.target === key);
  }

  /** Whether one of its items for `target` ends its row with `summary` (read or not). */
  hasItem(parentAgentId: string, target: string, summary: string): boolean {
    return this.recordOf(parentAgentId).items.some((item) => item.target === target && item.summary === summary);
  }

  /** Queues deliveries to hand to the parent, after whatever already waits, skipping any already queued or handed back. */
  addHandBack(parentAgentId: string, entries: readonly WorkerHandBack[]): void {
    if (entries.length === 0) return;
    const record = this.recordOf(parentAgentId);
    const known = new Set([...record.handBack.map((entry) => entry.message.message_id), ...record.handedBack]);
    for (const entry of entries) {
      const id = entry.message.message_id;
      if (id && known.has(id)) continue;
      if (id) known.add(id);
      record.handBack.push(entry);
    }
    this.write(parentAgentId);
  }

  /** Every delivery still queued to be handed back, held ones too, in order (a move packs them: workerMovedHandBack.ts). */
  queuedHandBack(parentAgentId: string): WorkerHandBack[] {
    return this.recordOf(parentAgentId).handBack.map((entry) => ({ ...entry }));
  }

  /**
   * The first `count` queued deliveries left with a move (they are in its
   * workspace now): they leave the queue and are NOT remembered as handed
   * back, so a cancelled move's restart here takes them back from the
   * workspace. Called right after `queuedHandBack`, with nothing in between.
   */
  dropQueuedHandBack(parentAgentId: string, count: number): void {
    if (count <= 0) return;
    this.recordOf(parentAgentId).handBack.splice(0, count);
    this.write(parentAgentId);
  }

  /**
   * What else of this record a move packs (workerMovedHandBack.ts): the
   * unread `worker:<name>` items (end items, reports, a kept directory's
   * item) and the `end --waiting-on` notes, oldest first.
   */
  movableItemsAndNotes(parentAgentId: string): { items: WorkerInboxItem[]; notes: WorkerNote[] } {
    const record = this.recordOf(parentAgentId);
    return { items: record.items.filter((item) => !item.read).map((item) => ({ ...item })), notes: record.notes.map((note) => ({ ...note, targets: [...note.targets] })) };
  }

  /** These items and every note left with a move (they are in its workspace now). Called right after `movableItemsAndNotes`. */
  dropMovedItemsAndNotes(parentAgentId: string, itemIds: ReadonlySet<string>, notes: boolean): void {
    const record = this.recordOf(parentAgentId);
    const before = record.items.length + record.notes.length;
    record.items = record.items.filter((item) => !itemIds.has(item.itemId));
    if (notes) record.notes = [];
    if (record.items.length + record.notes.length !== before) this.write(parentAgentId);
  }

  /**
   * A move's packed items and notes, back in this record: an item whose id is
   * here already is skipped; a note is skipped when one for its conversation
   * is here already. The start adopts them before the server's end reports
   * (core.ts), so an end report of a launch whose item came in the pack is
   * skipped there (`hasLaunchItem`). How many of each were added.
   */
  adoptMovedItemsAndNotes(parentAgentId: string, items: readonly WorkerInboxItem[], notes: readonly WorkerNote[]): { items: number; notes: number } {
    const record = this.recordOf(parentAgentId);
    const ids = new Set(record.items.map((item) => item.itemId));
    let addedItems = 0;
    for (const item of items) {
      if (ids.has(item.itemId)) continue;
      ids.add(item.itemId);
      record.items.push({ ...item, read: false });
      addedItems += 1;
    }
    record.items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    while (record.items.length > MAX_ITEMS) {
      const readIndex = record.items.findIndex((each) => each.read);
      record.items.splice(readIndex >= 0 ? readIndex : 0, 1);
    }
    let addedNotes = 0;
    for (const note of notes) {
      if (record.notes.some((each) => each.targets.some((target) => note.targets.includes(target)))) continue;
      record.notes.push({ ...note, targets: [...note.targets] });
      addedNotes += 1;
    }
    if (addedItems + addedNotes > 0) this.write(parentAgentId);
    return { items: addedItems, notes: addedNotes };
  }

  /**
   * What may be handed to the parent now, in order. A held Worker's entries
   * wait (`holdHandBack`), and so does whatever of the same object comes
   * after them; they still count for `pendingFor`, so nothing newer of the
   * object overtakes them.
   */
  pendingHandBack(parentAgentId: string): WorkerHandBack[] {
    const waiting = new Set<string>();
    const ready: WorkerHandBack[] = [];
    for (const entry of this.recordOf(parentAgentId).handBack) {
      if (waiting.has(entry.object) || this.heldHandBack.has(`${parentAgentId}\u0000${entry.worker}`)) {
        waiting.add(entry.object);
        continue;
      }
      ready.push(entry);
    }
    return ready;
  }

  /** The Worker's hand-back waits until `releaseHandBack` (its end item is being written). */
  holdHandBack(parentAgentId: string, worker: string): void {
    this.heldHandBack.add(`${parentAgentId}\u0000${worker}`);
  }

  /** Its end item is written (or the wait ran out): its hand-back may go. True when it was held. */
  releaseHandBack(parentAgentId: string, worker: string): boolean {
    return this.heldHandBack.delete(`${parentAgentId}\u0000${worker}`);
  }

  /** The parent's host took it: it leaves the queue and is remembered as handed back. */
  handedBack(parentAgentId: string, messageId: string | undefined): void {
    const record = this.recordOf(parentAgentId);
    const index = record.handBack.findIndex((entry) => entry.message.message_id === messageId);
    if (index < 0) return;
    record.handBack.splice(index, 1);
    if (messageId) {
      record.handedBack.push(messageId);
      if (record.handedBack.length > MAX_HANDED_BACK_IDS) record.handedBack.splice(0, record.handedBack.length - MAX_HANDED_BACK_IDS);
    }
    this.write(parentAgentId);
  }

  /**
   * Whether this message still waits to be handed back to the parent (by
   * message id), held or not. One handed back already does not count: its
   * host took it, which does not mean the model was shown it.
   */
  handBackWaits(parentAgentId: string, messageId: string | undefined): boolean {
    if (!messageId) return false;
    return this.recordOf(parentAgentId).handBack.some((entry) => entry.message.message_id === messageId);
  }

  /**
   * A Server delivery of this message reached the parent: `drop` when it was
   * handed back already (a re-send), `deliver` otherwise. One still waiting to
   * be handed back leaves the queue: the Server's delivery stands in for it.
   */
  serverDelivery(parentAgentId: string, messageId: string | undefined): "drop" | "deliver" {
    if (!messageId) return "deliver";
    const record = this.recordOf(parentAgentId);
    if (record.handedBack.includes(messageId)) return "drop";
    const index = record.handBack.findIndex((entry) => entry.message.message_id === messageId);
    if (index >= 0) {
      record.handBack.splice(index, 1);
      record.handedBack.push(messageId);
      this.write(parentAgentId);
    }
    return "deliver";
  }

  /**
   * Drop or update messages waiting in the Worker hand-back queue before they
   * are handed back to the parent host (e.g. message deleted/edited or channel
   * access removed).
   */
  mutateHandBack(
    parentAgentId: string,
    filter: NormalizedAgentInboxPurgeFilter,
  ): { removedCount: number; updatedCount: number } {
    if (filter.isEmpty) return { removedCount: 0, updatedCount: 0 };
    const record = this.recordOf(parentAgentId);
    if (record.handBack.length === 0) return { removedCount: 0, updatedCount: 0 };
    let removedCount = 0;
    let updatedCount = 0;
    const retained: WorkerHandBack[] = [];
    for (const entry of record.handBack) {
      const outcome = applyInboxMessageMutation(entry.message, filter);
      if (outcome.kind === "drop") {
        removedCount += 1;
        continue;
      }
      if (outcome.kind === "update") {
        retained.push({ ...entry, message: outcome.message });
        updatedCount += 1;
        continue;
      }
      retained.push(entry);
    }
    if (removedCount > 0 || updatedCount > 0) {
      record.handBack = retained;
      this.write(parentAgentId);
    }
    return { removedCount, updatedCount };
  }

  listHandBackMessages(parentAgentId: string): AgentMessage[] {
    const record = this.recordOf(parentAgentId);
    if (record.handBack.length === 0) return [];
    return record.handBack.map((entry) => entry.message);
  }

  parentIdsWithHandBack(): string[] {
    const ids: string[] = [];
    for (const [parentAgentId, record] of this.records) {
      if (record.handBack.length > 0) ids.push(parentAgentId);
    }
    return ids;
  }

  /** Phase 2c's `end --waiting-on`: the note waits for the next message of the object (one per object; a newer note replaces it). */
  leaveNote(parentAgentId: string, note: WorkerNote): void {
    const record = this.recordOf(parentAgentId);
    record.notes = record.notes.filter((each) => !each.targets.some((target) => note.targets.includes(target)));
    record.notes.push(note);
    this.write(parentAgentId);
  }

  /**
   * The message with the note of its object, which stays until the parent
   * sees a whole message of the object (`noteSeen`): a delivery may only be
   * previewed in a notice. The message as it was when there is none.
   */
  withNote(parentAgentId: string, message: AgentMessage): AgentMessage {
    const note = this.noteFor(parentAgentId, formatAgentMessageVisibleTarget(message));
    return note ? { ...message, worker_note: { worker: note.worker, endedAt: note.endedAt, text: note.text } } : message;
  }

  /** The note waiting for this conversation, if any (it stays). */
  noteFor(parentAgentId: string, target: string): WorkerNote | null {
    const record = this.recordOf(parentAgentId);
    if (record.notes.length === 0) return null;
    const key = requestTargetKey(target);
    return record.notes.find((note) => note.targets.includes(key)) ?? null;
  }

  /** The parent saw a whole message of this conversation (with its note): the note is gone. True when there was one. */
  noteSeen(parentAgentId: string, target: string): boolean {
    const record = this.recordOf(parentAgentId);
    const key = requestTargetKey(target);
    const index = record.notes.findIndex((note) => note.targets.includes(key));
    if (index < 0) return false;
    record.notes.splice(index, 1);
    this.write(parentAgentId);
    return true;
  }

  /** The parent was deleted: its queue, items and notes go. */
  forgetParent(parentAgentId: string): void {
    this.records.set(parentAgentId, { items: [], progress: [], handBack: [], handedBack: [], notes: [] });
    rmSync(agentStateFile(this.agentsDir, parentAgentId, FILE), { force: true });
  }

  /** Whether a delivery of this conversation still waits to be handed back (not yet issued: `issued` ids are on their way). */
  pendingFor(parentAgentId: string, target: string, issued: ReadonlySet<string>): boolean {
    const key = requestTargetKey(target);
    return this.recordOf(parentAgentId).handBack.some((entry) =>
      !issued.has(entry.message.message_id ?? "") && requestTargetKey(formatAgentMessageVisibleTarget(entry.message)) === key);
  }

  private recordOf(parentAgentId: string): ParentRecord {
    let record = this.records.get(parentAgentId);
    if (!record) {
      // A `v: 1` record's Focus claims move to WorkerFocus's own store first (workerFocusStore.ts).
      migrateLegacyFocus(this.agentsDir, parentAgentId);
      record = readRecord(agentStateFile(this.agentsDir, parentAgentId, FILE));
      this.records.set(parentAgentId, record);
    }
    return record;
  }

  private write(parentAgentId: string): void {
    const record = this.recordOf(parentAgentId);
    writeAgentStateText(agentStateFile(this.agentsDir, parentAgentId, FILE), `${JSON.stringify({ v: 2, ...record })}\n`);
  }
}

/** An unreadable record reads as empty: it holds nothing a later read could not do without. */
function readRecord(file: string): ParentRecord {
  const empty = (): ParentRecord => ({ items: [], progress: [], handBack: [], handedBack: [], notes: [] });
  const text = readPlainSmallFile(file, MAX_BYTES);
  if (text === null) return empty();
  try {
    const parsed = JSON.parse(text) as Partial<ParentRecord> | null;
    if (!parsed || typeof parsed !== "object") return empty();
    return {
      items: Array.isArray(parsed.items) ? parsed.items.filter((item) => item && typeof item.target === "string" && typeof item.head === "string") : [],
      progress: Array.isArray(parsed.progress) ? parsed.progress.filter((each) => each && typeof each.target === "string" && typeof each.text === "string") : [],
      handBack: Array.isArray(parsed.handBack) ? parsed.handBack.filter((entry) => entry && entry.message && typeof entry.message === "object") : [],
      handedBack: Array.isArray(parsed.handedBack) ? parsed.handedBack.filter((id): id is string => typeof id === "string") : [],
      notes: Array.isArray(parsed.notes) ? parsed.notes.filter((note) => note && Array.isArray(note.targets) && typeof note.text === "string") : [],
    };
  } catch {
    return empty();
  }
}
