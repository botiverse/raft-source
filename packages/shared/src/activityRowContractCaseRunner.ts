// Test helper (not exported from the package): drives one Activity row
// contract case (contract-cases/activity-row/) through the shared rule and
// asserts its expectations. Only the keys a case lists are asserted.
import assert from "node:assert/strict";

import {
  activityRowDisplayPosition,
  activityRowLeftOut,
  compareActivityRowSeq,
  activityRowFromAnswer,
  applySyncInboxRowChange,
  reduceActivityRow,
  type ActivityRowAnswer,
  type ActivityRowEvent,
  type ActivityRowState,
} from "./activityRowPosition";
import { placeJointLive, reduceActivityJointRow, type ActivityJointRowState } from "./activityJointRow";
import { activityLiveUnread, type ActivityUnreadMessage, type ActivityUnreadScope, type ActivityUnreadViewer } from "./activityUnreadPredicate";
import {
  inboxPullCaughtUp,
  inboxPullRowShown,
  inboxStreamOnly,
  initialInboxPullState,
  reduceInboxRowsPull,
  type InboxOwnAction,
  type InboxPullEvent,
  type InboxPullTrigger,
  type InboxPullNext,
  type InboxPullRow,
  type InboxPullServedRow,
  type InboxPullState,
} from "./inboxRowsPull";
import type { SyncChangesCursor, SyncInboxRowsExcluded, SyncInboxRowsServed, SyncInboxTotals } from "./syncChanges";

type CaseRow = { unreadCount: number; hasMention: boolean; position: string | null; mentionOnly: boolean; readSeq?: string; messageId?: string; messageAt?: string | null; replyCount?: number };
type CaseStep =
  | { act: "liveMessage"; seq: string; counts: boolean | null; mentionsViewer: boolean; moves?: boolean; messageId?: string; createdAt?: string | null }
  | { act: "answer"; row: CaseRow }
  | { act: "read"; seq: string }
  /** position and joint_live: a read made here, not persisted yet (a client's local read hold). The position rule has no hold: it applies it as a read. joint_live: held by the message id. */
  | { act: "localRead"; seq: string; messageId?: string }
  | { act: "markUnread" }
  | { act: "syncDelete"; position: string | null; reason: "done" | "left" | "not_listed" }
  | { act: "readState"; readStateVersion: number; maxReadSeq: string; markedUnread?: true }
  | { act: "readStateGone" }
  | { act: "leftOut"; by: "firstWindow" | "rowRead" }
  | { act: "pull"; cursor: string; inboxRows?: SyncInboxRowsServed; changes: CasePullChange[]; inboxReset?: { reason: string }; retryAfterMs?: number; historyCutoff?: string | null; inboxTotals?: SyncInboxTotals }
  | { act: "snapshot"; syncCursor: string | null; retryAfterMs?: number; rows: CasePullRow[]; totals?: SyncInboxTotals; hasMore?: boolean }
  | { act: "snapshotFailed" }
  // sync_inbox_stream_only (README, "The stream-only rule").
  | { act: "page"; rows: CasePullRow[]; hasMore?: boolean }
  | { act: "trigger"; trigger: InboxPullTrigger }
  | { act: "wait"; ms: number }
  | { act: "pullFailed" }
  | { act: "liveUnread"; id: string; seq?: string; kind?: SyncInboxRowsExcluded }
  | { act: "ownAction"; action: InboxOwnAction; id?: string }
  | { act: "ownActionFailed"; action: InboxOwnAction; id?: string }
  /** position: a re-count of the loaded messages that would raise the row (README, Acts). `throughSeq`: the newest loaded message, never compared. */
  | { act: "recount"; seq: string; throughSeq: string; unreadCount: number; hasMention: boolean }
  | { act: "filteredList"; ids: string[] }
  | { act: "leaveFilteredView" };
/** sync_inbox_pull: a row as the client holds it or an answer serves it (unread inputs absent: 0 / false). */
type CasePullRow = { id: string; kind?: SyncInboxRowsExcluded; activityAt: string; group?: string; position: string | null; unreadCount?: number; hasMention?: boolean; mentionOnly?: boolean };
type CasePullChange = ({ op: "upsert" } & CasePullRow) | { op: "delete"; id: string; position: string | null; reason: "done" | "left" | "not_listed" };
/** sync_inbox_pull: the client after a step; only the listed keys are asserted, `rows` as the exact set held. */
type SessionExpectation = {
  cursor?: string | null;
  mode?: "sync" | "list";
  rows?: ExpectedPullRow[];
  excludes?: SyncInboxRowsExcluded[];
  /** `afterMs` absent: not asserted (only the request and its `since`). */
  next?: Omit<InboxPullNext, "afterMs"> & { afterMs?: number };
  totals?: SyncInboxTotals | null;
  // sync_inbox_stream_only:
  streamOnly?: boolean;
  caughtUp?: boolean;
  loadedThrough?: string | null;
  filteredView?: { ids?: string[]; rereadAfterMs?: number | null } | null;
};
type ExpectedPullRow = { id: string; position?: string | null; unreadCount?: number; shown?: boolean };
/** `readSeq` / `readSeqCeiling`: the row's, null for none. */
type RowExpectation = Partial<Omit<CaseRow, "readSeq"> & { readSeq: string | null; readSeqCeiling: string | null }>;
/** read_state_fold: what a fold gave the row (README, "The fold rule"). */
export type FoldEvents = ("markUnread" | "read")[] | "forget";
type Verdict = { counts: boolean | null; mention: boolean; moves: boolean };
/** A predicate case's verdict where a read-side flag is on (the README, "Expectations"). */
type FlagOnExpectations = { people_activity_rows_v0?: { verdict: Verdict } };

/** inplace_check: one activity:inplace_check recorded for the row (README, "The in-place check rule"). */
export type InPlaceCheckExpectation = {
  result: string;
  outcome: "noop" | "conflict";
  answerBehind: boolean;
  merged?: { unreadCount: number; position: string | null };
  afterUpToAnswer: boolean;
  reported: "always" | "sampled";
};

export type ActivityRowCheckpoint = { afterStep: number; row?: RowExpectation; reread?: boolean; removed?: boolean; events?: FoldEvents; session?: SessionExpectation; checks?: InPlaceCheckExpectation[] };
export type ActivityRowExpectation = { row?: RowExpectation; reread?: boolean; removed?: boolean; verdict?: Verdict; flagOn?: FlagOnExpectations; session?: SessionExpectation; checks?: InPlaceCheckExpectation[] };

export type ActivityRowCase = {
  formatVersion: number;
  id: string;
  rule: "position" | "predicate" | "sync_inbox_row" | "read_state_fold" | "left_out" | "sync_inbox_pull" | "sync_inbox_stream_only" | "joint_live" | "inplace_check";
  status: "agreed" | "pending-product-decision";
  given: { row?: CaseRow; viewer?: ActivityUnreadViewer; scope?: ActivityUnreadScope; message?: ActivityUnreadMessage; session?: { cursor: string | null; rows: CasePullRow[]; totals?: SyncInboxTotals; streamOnly?: boolean; loadedThrough?: string | null; received?: string[] } };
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

type PullAct = "pull" | "snapshot" | "snapshotFailed" | "page" | "trigger" | "wait" | "pullFailed" | "liveUnread" | "ownAction" | "ownActionFailed" | "filteredList" | "leaveFilteredView";
const PULL_ACTS: ReadonlySet<string> = new Set<PullAct>(["pull", "snapshot", "snapshotFailed", "page", "trigger", "wait", "pullFailed", "liveUnread", "ownAction", "ownActionFailed", "filteredList", "leaveFilteredView"]);
function isPullStep(step: CaseStep): step is Extract<CaseStep, { act: PullAct }> {
  return PULL_ACTS.has(step.act);
}
/** The acts only sync_inbox_stream_only cases have. */
const STREAM_ONLY_ACTS: ReadonlySet<string> = new Set<PullAct>(["page", "trigger", "wait", "pullFailed", "liveUnread", "ownAction", "ownActionFailed", "filteredList", "leaveFilteredView"]);

export function caseStepEvent(step: Exclude<CaseStep, { act: "syncDelete" | "readState" | "readStateGone" | "leftOut" | PullAct }>): ActivityRowEvent {
  switch (step.act) {
    case "liveMessage": return { type: "live", seq: step.seq, counts: step.counts, mentionsViewer: step.mentionsViewer, ...(step.moves === undefined ? {} : { moves: step.moves }) };
    case "answer": return { type: "answer", row: caseRowAnswer(step.row) };
    case "read":
    case "localRead": return { type: "read", seq: step.seq };
    case "recount": return { type: "recount", seq: step.seq, unreadCount: step.unreadCount, hasMention: step.hasMention };
    case "markUnread": return { type: "markUnread" };
  }
}

function shown(row: ActivityRowState): Required<Omit<RowExpectation, "messageId" | "messageAt" | "replyCount">> {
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
  const picked = Object.fromEntries(Object.keys(expected).map((key) => [key, state[key as keyof typeof state]]));
  assert.deepEqual(picked, expected, where);
}

/** The case's cursor labels are opaque strings, as the server's cursors are: the test adapter brands them. */
const cursorOf = (cursor: string) => cursor as SyncChangesCursor;

function servedRow({ id, kind, activityAt, group, position, unreadCount = 0, hasMention = false, mentionOnly = false }: CasePullRow): InboxPullServedRow {
  return { id, ...(kind ? { kind } : {}), activityAt, ...(group === undefined ? {} : { group }), row: { unreadCount, hasMention, position, mentionOnly } };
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
      ...(step.hasMore === undefined ? {} : { hasMore: step.hasMore }),
    };
    case "snapshotFailed": return { type: "snapshotFailed" };
    case "page": return { type: "page", rows: step.rows.map(servedRow), ...(step.hasMore === undefined ? {} : { hasMore: step.hasMore }) };
    case "trigger": return { type: "trigger", trigger: step.trigger };
    case "wait": return { type: "wait", ms: step.ms };
    case "pullFailed": return { type: "pullFailed" };
    case "liveUnread": return { type: "liveUnread", id: step.id, ...(step.seq === undefined ? {} : { seq: step.seq }), ...(step.kind === undefined ? {} : { kind: step.kind }) };
    case "ownAction": return { type: "ownAction", action: step.action, ...(step.id === undefined ? {} : { id: step.id }) };
    case "ownActionFailed": return { type: "ownActionFailed", action: step.action, ...(step.id === undefined ? {} : { id: step.id }) };
    case "filteredList": return { type: "filteredList", ids: step.ids };
    case "leaveFilteredView": return { type: "leaveFilteredView" };
  }
}

/** sync_inbox_pull, sync_inbox_stream_only: the case's given session through reduceInboxRowsPull, the expectations after each step. */
function runPullCase(contractCase: ActivityRowCase, expect: ActivityRowExpectation): void {
  const given = contractCase.given.session;
  assert.ok(given, `${contractCase.id}: a ${contractCase.rule} case has given.session`);
  const rows: InboxPullRow[] = given.rows.map((row) => {
    const served = servedRow(row);
    return { ...served, row: activityRowFromAnswer(served.row) };
  });
  let state = initialInboxPullState(given.cursor === null ? null : cursorOf(given.cursor), rows, given.totals ?? null, {
    ...(given.streamOnly === undefined ? {} : { streamOnly: given.streamOnly }),
    ...(given.loadedThrough === undefined ? {} : { loadedThrough: given.loadedThrough }),
    ...(given.received === undefined ? {} : { received: given.received }),
  });
  let next: InboxPullNext = { request: "none", afterMs: 0 };
  contractCase.steps.forEach((step, index) => {
    assert.ok(isPullStep(step), `step ${index + 1}: ${step.act} is not a ${contractCase.rule} act`);
    assert.ok(contractCase.rule === "sync_inbox_stream_only" || !STREAM_ONLY_ACTS.has(step.act), `step ${index + 1}: ${step.act} is a sync_inbox_stream_only act`);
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
  if (expected.next !== undefined) {
    if (expected.next.afterMs === undefined) assert.deepEqual({ request: next.request, since: next.since }, { request: expected.next.request, since: expected.next.since }, `next ${where}`);
    else assert.deepEqual(next, expected.next, `next ${where}`);
  }
  if (expected.totals !== undefined) assert.deepEqual(state.totals, expected.totals, `totals ${where}`);
  if (expected.streamOnly !== undefined) assert.equal(inboxStreamOnly(state), expected.streamOnly, `streamOnly ${where}`);
  if (expected.caughtUp !== undefined) assert.equal(inboxPullCaughtUp(state), expected.caughtUp, `caughtUp ${where}`);
  if (expected.loadedThrough !== undefined) assert.equal(state.loadedThrough, expected.loadedThrough, `loadedThrough ${where}`);
  if (expected.filteredView !== undefined) {
    const view = state.filteredView;
    if (expected.filteredView === null) assert.equal(view, null, `filteredView ${where}`);
    else {
      assert.ok(view, `${where}: a filtered view is open`);
      if (expected.filteredView.ids !== undefined) assert.deepEqual([...view.ids].sort(), [...expected.filteredView.ids].sort(), `filteredView.ids ${where}`);
      if (expected.filteredView.rereadAfterMs !== undefined) {
        assert.equal(view.rereadAtMs === null ? null : Math.max(0, view.rereadAtMs - state.nowMs), expected.filteredView.rereadAfterMs, `filteredView.rereadAfterMs ${where}`);
      }
    }
  }
  if (expected.rows !== undefined) {
    // Each held row with only the keys its expectation lists.
    const picked = Object.values(state.rows).map((row) => {
      const wanted = expected.rows!.find((entry) => entry.id === row.id);
      const shown: Required<ExpectedPullRow> = {
        id: row.id, position: activityRowDisplayPosition(row.row), unreadCount: row.row.unreadCount, shown: inboxPullRowShown(state, row),
      };
      return Object.fromEntries(Object.keys(wanted ?? { id: true }).map((key) => [key, shown[key as keyof ExpectedPullRow]])) as ExpectedPullRow;
    });
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
    assert.deepEqual(picked.sort(byId), [...expected.rows].sort(byId), `rows ${where}`);
  }
}

/**
 * joint_live (README, "The joint live rule"): the case's given row through
 * reduceActivityJointRow, on a clock the `wait` steps move; the row's shown
 * unread, position, message id and time (a thread: reply count) after each
 * step, and whether a live message asked to re-read the row (placeJointLive).
 */
function runJointCase(contractCase: ActivityRowCase, expect: ActivityRowExpectation): void {
  const given = contractCase.given.row;
  assert.ok(given?.messageId, `${contractCase.id}: a joint_live case has given.row.messageId`);
  assert.ok(given.messageAt !== undefined, `${contractCase.id}: a joint_live case has given.row.messageAt (null: unknown)`);
  let row: ActivityJointRowState = {
    unreadCount: given.unreadCount, hasMention: given.hasMention, mentionOnly: given.mentionOnly, position: given.position, messageId: given.messageId, messageAt: given.messageAt,
    ...(given.replyCount === undefined ? {} : { replyCount: given.replyCount }),
  };
  let nowMs = 0;
  let reread = false;
  const assertJoint = (expected: RowExpectation | undefined, where: string) => {
    if (!expected) return;
    const state: Record<string, unknown> = { unreadCount: row.unreadCount, hasMention: row.hasMention, mentionOnly: row.mentionOnly, position: row.position, messageId: row.messageId, messageAt: row.messageAt, replyCount: row.replyCount };
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, state[key]])), expected, where);
  };
  contractCase.steps.forEach((step, index) => {
    if (step.act === "wait") nowMs += step.ms;
    else if (step.act === "liveMessage") {
      assert.ok(step.messageId, `step ${index + 1}: a joint_live liveMessage has messageId`);
      assert.ok(step.createdAt !== undefined, `step ${index + 1}: a joint_live liveMessage has createdAt (null: missing)`);
      if (placeJointLive(row, { id: step.messageId, createdAt: step.createdAt }) === "reread") reread = true;
      row = reduceActivityJointRow(row, { type: "live", seq: step.seq, messageId: step.messageId, createdAt: step.createdAt, counts: step.counts, mentionsViewer: step.mentionsViewer }, nowMs);
    } else if (step.act === "answer") {
      assert.ok(step.row.messageId, `step ${index + 1}: a joint_live answer's row has messageId`);
      assert.ok(step.row.messageAt !== undefined, `step ${index + 1}: a joint_live answer's row has messageAt (null: unknown)`);
      const { unreadCount, hasMention, mentionOnly, position, messageId, messageAt, replyCount } = step.row;
      row = reduceActivityJointRow(row, { type: "answer", row: { unreadCount, hasMention, mentionOnly, position, messageId, messageAt, ...(replyCount === undefined ? {} : { replyCount }) } }, nowMs);
    } else if (step.act === "localRead") {
      assert.ok(step.messageId === undefined || step.messageId === row.messageId, `step ${index + 1}: a joint_live localRead is of the message the row shows`);
      row = reduceActivityJointRow(row, { type: "read" }, nowMs);
    } else assert.fail(`step ${index + 1}: ${step.act} is not a joint_live act`);
    for (const checkpoint of contractCase.checkpoints ?? []) {
      if (checkpoint.afterStep === index + 1) {
        assertJoint(checkpoint.row, `after step ${index + 1}`);
        if (checkpoint.reread !== undefined) assert.equal(reread, checkpoint.reread, `reread after step ${index + 1}`);
      }
    }
  });
  assertJoint(expect.row, "at the end");
  if (expect.reread !== undefined) assert.equal(reread, expect.reread, "reread at the end");
}

/**
 * Runs an agreed position, predicate, sync_inbox_row, left_out, sync_inbox_pull, sync_inbox_stream_only, joint_live or inplace_check case. A read_state_fold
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
  if (contractCase.rule === "sync_inbox_pull" || contractCase.rule === "sync_inbox_stream_only") {
    runPullCase(contractCase, expect);
    return;
  }
  if (contractCase.rule === "joint_live") {
    runJointCase(contractCase, expect);
    return;
  }
  assert.ok(contractCase.given.row);
  // sync_inbox_row: an upsert is an `answer` (the same merge), a delete goes through applySyncInboxRowChange.
  // left_out: an answer that leaves the row out goes through activityRowLeftOut (null: not kept, removed).
  let row: ActivityRowState | null = activityRowFromAnswer(caseRowAnswer(contractCase.given.row));
  let reread = false;
  // inplace_check: the reference judge's mark (README, "The in-place check rule"), and what each step recorded.
  let upToAnswerMark = false;
  let checks: InPlaceCheckExpectation[] = [];
  contractCase.steps.forEach((step, index) => {
    checks = [];
    assert.ok(step.act !== "readState" && step.act !== "readStateGone", `step ${index + 1}: a read_state_fold act`);
    assert.ok(!isPullStep(step), `step ${index + 1}: a sync_inbox_pull act`);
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
      const local = row;
      const result = reduceActivityRow(row, caseStepEvent(step));
      row = result.row;
      reread ||= result.reread;
      if (contractCase.rule === "inplace_check" && step.act === "answer") {
        const check = judgeInPlaceAnswer(local, step.row, row, upToAnswerMark);
        // A partial check sets (or keeps) the mark; a full judgment carries it and clears it.
        upToAnswerMark = check.answerBehind;
        checks = [check];
      }
    }
    for (const checkpoint of contractCase.checkpoints ?? []) {
      if (checkpoint.afterStep !== index + 1) continue;
      assertHeld(row, checkpoint, `after step ${index + 1}`);
      if (checkpoint.reread !== undefined) assert.equal(reread, checkpoint.reread, `reread after step ${index + 1}`);
      if (checkpoint.checks !== undefined) assert.deepEqual(checks, checkpoint.checks, `checks after step ${index + 1}`);
    }
  });
  assertHeld(row, expect, "at the end");
  if (contractCase.rule === "inplace_check") {
    assert.deepEqual(checks, expect.checks, "checks of the last step");
    return;
  }
  assert.equal(reread, expect.reread, "reread at the end");
}

/**
 * inplace_check reference (README, "The in-place check rule"): the check a row re-read's answer
 * gives, judged on the shared rule's rows. [local]: the row shown when the answer came; [served]:
 * the answer; [merged]: the row once it is taken; [marked]: an `_up_to_answer` check on the row
 * has not been followed by a full judgment yet. Only the shapes the cases use (an answer at or behind the row): an answer
 * ahead of the row that differs is a `served_ahead`, which these cases do not cover.
 */
function judgeInPlaceAnswer(local: ActivityRowState, served: CaseRow, merged: ActivityRowState, marked: boolean): InPlaceCheckExpectation {
  const localPosition = activityRowDisplayPosition(local);
  const order = localPosition !== null && served.position !== null ? compareActivityRowSeq(served.position, localPosition) : 0;
  const behind = order < 0;
  const judged = behind
    ? { unreadCount: merged.unreadCount, hasMention: merged.hasMention, position: activityRowDisplayPosition(merged) }
    : served;
  const drift = [
    ...(judged.unreadCount !== local.unreadCount ? ["unread"] : []),
    ...(judged.hasMention !== local.hasMention ? ["mention"] : []),
    ...(judged.position !== localPosition ? ["position"] : []),
  ];
  assert.ok(!(order > 0 && drift.length > 0), "an answer ahead of the row that differs (served_ahead) is not modelled here");
  return {
    result: `${drift.length === 0 ? "match" : drift.join("+")}${behind ? "_up_to_answer" : ""}`,
    // A check up to the answer is never a conflict, its drift included (Tenny, #raft-architecture:#81 56812907).
    outcome: drift.length === 0 || behind ? "noop" : "conflict",
    answerBehind: behind,
    ...(behind ? { merged: { unreadCount: judged.unreadCount, position: judged.position } } : {}),
    afterUpToAnswer: marked && !behind,
    reported: behind || marked || drift.length > 0 ? "always" : "sampled",
  };
}

function assertHeld(row: ActivityRowState | null, expected: { row?: RowExpectation; removed?: boolean }, where: string): void {
  if (expected.removed !== undefined) assert.equal(row === null, expected.removed, `removed ${where}`);
  if (!expected.row) return;
  assert.ok(row, `${where}: the row is held`);
  assertRow(row, expected.row, where);
}
