// Test helper (not exported from the package): drives one Activity row
// contract case (contract-cases/activity-row/) through the shared rule and
// asserts its expectations. Only the keys a case lists are asserted.
import assert from "node:assert/strict";

import {
  activityRowDisplayPosition,
  activityRowLeftOut,
  activityRowFromAnswer,
  applySyncInboxRowChange,
  reduceActivityRow,
  type ActivityRowAnswer,
  type ActivityRowEvent,
  type ActivityRowState,
} from "./activityRowPosition";
import { activityLiveUnread, type ActivityUnreadMessage, type ActivityUnreadScope, type ActivityUnreadViewer } from "./activityUnreadPredicate";
import {
  initialInboxPullState,
  reduceInboxRowsPull,
  type InboxPullEvent,
  type InboxPullNext,
  type InboxPullRow,
  type InboxPullServedRow,
  type InboxPullState,
} from "./inboxRowsPull";
import type { SyncChangesCursor, SyncInboxRowsExcluded, SyncInboxRowsServed, SyncInboxTotals } from "./syncChanges";

type CaseRow = { unreadCount: number; hasMention: boolean; position: string | null; mentionOnly: boolean; readSeq?: string };
type CaseStep =
  | { act: "liveMessage"; seq: string; counts: boolean | null; mentionsViewer: boolean; moves?: boolean }
  | { act: "answer"; row: CaseRow }
  | { act: "read"; seq: string }
  | { act: "markUnread" }
  | { act: "syncDelete"; position: string | null; reason: "done" | "left" | "not_listed" }
  | { act: "readState"; readStateVersion: number; maxReadSeq: string; markedUnread?: true }
  | { act: "readStateGone" }
  | { act: "leftOut"; by: "firstWindow" | "rowRead" }
  | { act: "pull"; cursor: string; inboxRows?: SyncInboxRowsServed; changes: CasePullChange[]; inboxReset?: { reason: string }; retryAfterMs?: number; historyCutoff?: string | null; inboxTotals?: SyncInboxTotals }
  | { act: "snapshot"; syncCursor: string | null; retryAfterMs?: number; rows: CasePullRow[]; totals?: SyncInboxTotals }
  | { act: "snapshotFailed" };
/** sync_inbox_pull: a row as the client holds it or an answer serves it (unread inputs absent: 0 / false). */
type CasePullRow = { id: string; kind?: SyncInboxRowsExcluded; activityAt: string; position: string | null; unreadCount?: number; hasMention?: boolean; mentionOnly?: boolean };
type CasePullChange = ({ op: "upsert" } & CasePullRow) | { op: "delete"; id: string; position: string | null; reason: "done" | "left" | "not_listed" };
/** sync_inbox_pull: the client after a step; only the listed keys are asserted, `rows` as the exact set held. */
type SessionExpectation = { cursor?: string | null; mode?: "sync" | "list"; rows?: { id: string; position?: string | null }[]; excludes?: SyncInboxRowsExcluded[]; next?: InboxPullNext; totals?: SyncInboxTotals | null };
/** `readSeq` / `readSeqCeiling`: the row's, null for none. */
type RowExpectation = Partial<Omit<CaseRow, "readSeq"> & { readSeq: string | null; readSeqCeiling: string | null }>;
/** read_state_fold: what a fold gave the row (README, "The fold rule"). */
export type FoldEvents = ("markUnread" | "read")[] | "forget";
type Verdict = { counts: boolean | null; mention: boolean; moves: boolean };
/** A predicate case's verdict where a read-side flag is on (the README, "Expectations"). */
type FlagOnExpectations = { people_activity_rows_v0?: { verdict: Verdict } };

export type ActivityRowCheckpoint = { afterStep: number; row?: RowExpectation; reread?: boolean; removed?: boolean; events?: FoldEvents; session?: SessionExpectation };
export type ActivityRowExpectation = { row?: RowExpectation; reread?: boolean; removed?: boolean; verdict?: Verdict; flagOn?: FlagOnExpectations; session?: SessionExpectation };

export type ActivityRowCase = {
  formatVersion: number;
  id: string;
  rule: "position" | "predicate" | "sync_inbox_row" | "read_state_fold" | "left_out" | "sync_inbox_pull";
  status: "agreed" | "pending-product-decision";
  given: { row?: CaseRow; viewer?: ActivityUnreadViewer; scope?: ActivityUnreadScope; message?: ActivityUnreadMessage; session?: { cursor: string | null; rows: CasePullRow[]; totals?: SyncInboxTotals } };
  knownGaps?: { client: string; reason: string; followUp?: string }[];
  steps: CaseStep[];
  checkpoints?: ActivityRowCheckpoint[];
  expect?: ActivityRowExpectation;
  decision?: { question: string; owner?: string; candidates: { id: string; currentBehaviourOf: string[]; checkpoints?: ActivityRowCheckpoint[]; expect: ActivityRowExpectation }[] };
};

/** Seqs stay decimal strings end to end: never through Number (64-bit seqs lose precision past 2^53). */
export function caseRowAnswer(row: CaseRow): ActivityRowAnswer {
  return { ...row };
}

type PullAct = "pull" | "snapshot" | "snapshotFailed";

export function caseStepEvent(step: Exclude<CaseStep, { act: "syncDelete" | "readState" | "readStateGone" | "leftOut" | PullAct }>): ActivityRowEvent {
  switch (step.act) {
    case "liveMessage": return { type: "live", seq: step.seq, counts: step.counts, mentionsViewer: step.mentionsViewer, ...(step.moves === undefined ? {} : { moves: step.moves }) };
    case "answer": return { type: "answer", row: caseRowAnswer(step.row) };
    case "read": return { type: "read", seq: step.seq };
    case "markUnread": return { type: "markUnread" };
  }
}

function shown(row: ActivityRowState): Required<RowExpectation> {
  return {
    unreadCount: row.unreadCount,
    hasMention: row.hasMention,
    position: activityRowDisplayPosition(row),
    mentionOnly: row.mentionOnly,
    readSeq: row.readSeq ?? null,
    readSeqCeiling: row.readSeqCeiling ?? null,
  };
}

function assertRow(actual: ActivityRowState, expected: RowExpectation | undefined, where: string): void {
  if (!expected) return;
  const state = shown(actual);
  const picked = Object.fromEntries(Object.keys(expected).map((key) => [key, state[key as keyof RowExpectation]]));
  assert.deepEqual(picked, expected, where);
}

/** The case's cursor labels are opaque strings, as the server's cursors are: the test adapter brands them. */
const cursorOf = (cursor: string) => cursor as SyncChangesCursor;

function servedRow({ id, kind, activityAt, position, unreadCount = 0, hasMention = false, mentionOnly = false }: CasePullRow): InboxPullServedRow {
  return { id, ...(kind ? { kind } : {}), activityAt, row: { unreadCount, hasMention, position, mentionOnly } };
}

export function casePullEvent(step: Extract<CaseStep, { act: PullAct }>): InboxPullEvent {
  switch (step.act) {
    case "pull": return {
      type: "pull",
      answer: {
        cursor: cursorOf(step.cursor),
        ...(step.inboxRows ? { inboxRows: step.inboxRows } : {}),
        changes: step.changes.map((change) => (change.op === "upsert" ? { ...servedRow(change), op: "upsert" as const } : change)),
        ...(step.inboxReset ? { inboxReset: step.inboxReset } : {}),
        ...(step.retryAfterMs === undefined ? {} : { retryAfterMs: step.retryAfterMs }),
        ...(step.historyCutoff === undefined ? {} : { historyCutoff: step.historyCutoff }),
        ...(step.inboxTotals ? { inboxTotals: step.inboxTotals } : {}),
      },
    };
    case "snapshot": return {
      type: "snapshot",
      syncCursor: step.syncCursor === null ? null : cursorOf(step.syncCursor),
      ...(step.retryAfterMs === undefined ? {} : { retryAfterMs: step.retryAfterMs }),
      rows: step.rows.map(servedRow),
      ...(step.totals ? { totals: step.totals } : {}),
    };
    case "snapshotFailed": return { type: "snapshotFailed" };
  }
}

/** sync_inbox_pull: the case's given session through reduceInboxRowsPull, the expectations after each step. */
function runPullCase(contractCase: ActivityRowCase, expect: ActivityRowExpectation): void {
  const given = contractCase.given.session;
  assert.ok(given, `${contractCase.id}: a sync_inbox_pull case has given.session`);
  const rows: InboxPullRow[] = given.rows.map((row) => {
    const served = servedRow(row);
    return { ...served, row: activityRowFromAnswer(served.row) };
  });
  let state = initialInboxPullState(given.cursor === null ? null : cursorOf(given.cursor), rows, given.totals ?? null);
  let next: InboxPullNext = { request: "none", afterMs: 0 };
  contractCase.steps.forEach((step, index) => {
    assert.ok(step.act === "pull" || step.act === "snapshot" || step.act === "snapshotFailed", `step ${index + 1}: ${step.act} is not a sync_inbox_pull act`);
    ({ state, next } = reduceInboxRowsPull(state, casePullEvent(step)));
    for (const checkpoint of contractCase.checkpoints ?? []) {
      if (checkpoint.afterStep === index + 1) assertSession(state, next, checkpoint.session, `after step ${index + 1}`);
    }
  });
  assertSession(state, next, expect.session, "at the end");
}

function assertSession(state: InboxPullState, next: InboxPullNext, expected: SessionExpectation | undefined, where: string): void {
  if (!expected) return;
  if (expected.cursor !== undefined) assert.equal(state.cursor, expected.cursor, `cursor ${where}`);
  if (expected.mode !== undefined) assert.equal(state.mode, expected.mode, `mode ${where}`);
  if (expected.excludes !== undefined) assert.deepEqual([...state.excludes].sort(), [...expected.excludes].sort(), `excludes ${where}`);
  if (expected.next !== undefined) assert.deepEqual(next, expected.next, `next ${where}`);
  if (expected.totals !== undefined) assert.deepEqual(state.totals, expected.totals, `totals ${where}`);
  if (expected.rows !== undefined) {
    const held = Object.values(state.rows).map((row) => ({ id: row.id, position: activityRowDisplayPosition(row.row) }));
    const picked = held.map((row) => {
      const wanted = expected.rows!.find((entry) => entry.id === row.id);
      return wanted && "position" in wanted ? row : { id: row.id };
    });
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
    assert.deepEqual(picked.sort(byId), [...expected.rows].sort(byId), `rows ${where}`);
  }
}

/**
 * Runs an agreed position, predicate, sync_inbox_row, left_out or sync_inbox_pull case. A read_state_fold
 * case is not the shared rule's: the fold is each client's (web
 * inboxRowReadSeq.ts, the app's ledger), so their loaders run it.
 */
export function runActivityRowCase(contractCase: ActivityRowCase): void {
  assert.notEqual(contractCase.rule, "read_state_fold", `${contractCase.id}: the fold is run by the client loaders`);
  const expect = contractCase.expect;
  assert.ok(expect, `${contractCase.id}: an agreed case has expect`);
  if (contractCase.rule === "predicate") {
    const { viewer, scope, message } = contractCase.given;
    assert.ok(viewer && scope && message);
    // `verdict` is the flag-off rule; `flagOn` the verdict with that flag on.
    assert.deepEqual(activityLiveUnread(message, viewer, scope), expect.verdict);
    assert.deepEqual(
      activityLiveUnread(message, viewer, scope, { peopleActivityRows: true }),
      expect.flagOn?.people_activity_rows_v0?.verdict ?? expect.verdict,
      "people_activity_rows_v0 on",
    );
    return;
  }
  if (contractCase.rule === "sync_inbox_pull") {
    runPullCase(contractCase, expect);
    return;
  }
  assert.ok(contractCase.given.row);
  // sync_inbox_row: an upsert is an `answer` (the same merge), a delete goes through applySyncInboxRowChange.
  // left_out: an answer that leaves the row out goes through activityRowLeftOut (null: not kept, removed).
  let row: ActivityRowState | null = activityRowFromAnswer(caseRowAnswer(contractCase.given.row));
  let reread = false;
  contractCase.steps.forEach((step, index) => {
    assert.ok(step.act !== "readState" && step.act !== "readStateGone", `step ${index + 1}: a read_state_fold act`);
    assert.ok(step.act !== "pull" && step.act !== "snapshot" && step.act !== "snapshotFailed", `step ${index + 1}: a sync_inbox_pull act`);
    if (step.act === "syncDelete") {
      assert.equal(contractCase.rule, "sync_inbox_row", "syncDelete is a sync_inbox_row act");
      row = applySyncInboxRowChange(row, { op: "delete", position: step.position }).row;
    } else if (step.act === "leftOut") {
      assert.equal(contractCase.rule, "left_out", "leftOut is a left_out act");
      assert.ok(row, `step ${index + 1}: the row was removed by an earlier step`);
      const result = activityRowLeftOut(row, step.by === "firstWindow" ? "first_window" : "row_read");
      row = result.row;
      reread ||= result.reread;
    } else {
      assert.ok(row, `step ${index + 1}: the row was removed by an earlier step`);
      const result = reduceActivityRow(row, caseStepEvent(step));
      row = result.row;
      reread ||= result.reread;
    }
    for (const checkpoint of contractCase.checkpoints ?? []) {
      if (checkpoint.afterStep !== index + 1) continue;
      assertHeld(row, checkpoint, `after step ${index + 1}`);
      if (checkpoint.reread !== undefined) assert.equal(reread, checkpoint.reread, `reread after step ${index + 1}`);
    }
  });
  assertHeld(row, expect, "at the end");
  assert.equal(reread, expect.reread, "reread at the end");
}

function assertHeld(row: ActivityRowState | null, expected: { row?: RowExpectation; removed?: boolean }, where: string): void {
  if (expected.removed !== undefined) assert.equal(row === null, expected.removed, `removed ${where}`);
  if (!expected.row) return;
  assert.ok(row, `${where}: the row is held`);
  assertRow(row, expected.row, where);
}
