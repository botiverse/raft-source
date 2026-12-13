/**
 * #244 step 2: the per-row client state the shared position reducer needs
 * beyond the row the store shows (inboxRowPosition.ts keeps each listed
 * Activity row by it): the position its last answer delivered, the seqs
 * applied above it since, whether a commit-order inversion was seen, the read
 * seq and Mark as Unread ceiling, and a live move outstanding
 * (#raft-architecture:#66: `liveMovedSeq`, when, and its badge baseline).
 * Keyed by the row's conversation (channel, DM, thread or task conversation).
 */
import { activityRowDisplayPosition, currentTimeMs, isCanonicalActivitySeq } from "@botiverse/raft-shared";
import type { ActivityRowState } from "@botiverse/raft-shared";
import { rowReadFields } from "./inboxRowReadSeq";
import type { InboxItem } from "./inboxStore";

type ConversationRow = Exclude<InboxItem, { kind: "mention_action" | "object" }>;

/**
 * `liveMovedAt` / `liveMovedBaseline` go with the shared `liveMovedSeq` (a live
 * message moved the row forward, not yet delivered by an answer): when it last
 * moved (the fallback bound, LIVE_MOVED_KEEP_MS, runs from there), and the
 * unread the server's totals had for the row before it (a kept row adds the
 * difference to the badge).
 */
type RowClientState = Pick<ActivityRowState, "position" | "applied" | "inversionObserved" | "readSeq" | "readSeqCeiling" | "liveMovedSeq"> & {
  liveMovedAt?: number;
  liveMovedBaseline?: number;
};

// Rows with a state; a page whose Activity is never re-read still notes rows, so past this the oldest go.
const ROW_STATE_CAP = 500;
const rowStates = new Map<string, RowClientState>();

export function scopeOf(row: ConversationRow): string {
  return row.kind === "thread" ? row.threadChannelId : row.channelId;
}

export function canonicalOrNull(seq: string | null | undefined): string | null {
  return isCanonicalActivitySeq(seq) ? seq : null;
}

/** The reducer's row: the store's row, with the client state kept for it while the row still shows its position. */
export function rowPositionStateOf(row: ConversationRow): ActivityRowState {
  const kept = rowStates.get(scopeOf(row));
  const shown = row.latestActivitySeq ?? null;
  const valid = kept && activityRowDisplayPosition({ ...kept, unreadCount: 0, hasMention: false, mentionOnly: false }) === shown;
  return {
    unreadCount: row.unreadCount,
    hasMention: row.hasMention,
    mentionOnly: row.unreadCount === 0 && row.hasMention,
    position: valid ? kept.position : canonicalOrNull(shown),
    applied: valid ? kept.applied : [],
    inversionObserved: valid ? kept.inversionObserved : false,
    ...rowReadFields(kept),
    ...(valid && kept.liveMovedSeq !== undefined ? { liveMovedSeq: kept.liveMovedSeq } : {}),
  };
}

/**
 * Keep `row` as the reducer's state for the scope (also a row inserted from a
 * `thread:updated`, inboxThreadInsert.ts); one built afresh (no read seq or
 * ceiling) keeps the scope's. A live move (`row.liveMovedSeq`) is timed from
 * when it last moved; `baseline` starts a move (the unread the server's totals
 * had for the row before it), else the move's baseline is kept.
 */
export function keepRowState(scopeId: string, row: ActivityRowState, baseline?: number): void {
  const prior = rowStates.get(scopeId);
  const read = rowReadFields(row.readSeq === undefined && row.readSeqCeiling === undefined ? prior : row);
  const moved = row.liveMovedSeq === undefined ? {} : {
    liveMovedSeq: row.liveMovedSeq,
    liveMovedAt: prior?.liveMovedSeq === row.liveMovedSeq && prior.liveMovedAt !== undefined ? prior.liveMovedAt : currentTimeMs(),
    liveMovedBaseline: baseline ?? prior?.liveMovedBaseline ?? 0,
  };
  rowStates.delete(scopeId);
  rowStates.set(scopeId, { position: row.position, applied: row.applied, inversionObserved: row.inversionObserved, ...read, ...moved });
  while (rowStates.size > ROW_STATE_CAP) rowStates.delete(rowStates.keys().next().value!);
}

/**
 * The fallback bound on a live move (the stale-list bound, inboxStore
 * INBOX_LOCAL_MUTATION_HOLD_MS; not imported: inboxStore imports this module).
 * The rule keeps a row by position, not time (#raft-architecture:#66, Tenny):
 * this only stops a row whose re-read keeps failing from being kept forever.
 */
export const LIVE_MOVED_KEEP_MS = 90_000;

/** The row's reducer state for an answer that leaves it out: a live move past the fallback bound no longer counts. */
export function leftOutStateOf(row: ConversationRow): ActivityRowState {
  const state = rowPositionStateOf(row);
  const at = rowStates.get(scopeOf(row))?.liveMovedAt;
  if (state.liveMovedSeq === undefined || (at !== undefined && currentTimeMs() - at <= LIVE_MOVED_KEEP_MS)) return state;
  const { liveMovedSeq: _expired, ...rest } = state;
  return rest;
}

/** Whether a first-window answer leaving out this row would keep it (a live move it has not delivered, within the bound). */
export function isLiveMovedRow(row: ConversationRow): boolean {
  return leftOutStateOf(row).liveMovedSeq !== undefined;
}

/** The state kept for the scope, if any (valid or not for the row shown now). */
export function rowStateOf(scopeId: string): Readonly<RowClientState> | undefined {
  return rowStates.get(scopeId);
}

/** The scope's row is gone: its state goes. */
export function forgetRowState(scopeId: string): void {
  rowStates.delete(scopeId);
}

/** The ledger forgot the scope's read state (its cursor row was deleted): the read seq and ceiling go, the rest stays. */
export function forgetRowReadFields(scopeId: string): void {
  const kept = rowStates.get(scopeId);
  if (!kept) return;
  const { readSeq: _readSeq, readSeqCeiling: _ceiling, ...rest } = kept;
  rowStates.set(scopeId, rest);
}

export function clearRowStates(): void {
  rowStates.clear();
}
