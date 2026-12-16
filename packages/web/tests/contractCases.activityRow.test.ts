/**
 * Web's loader for the Activity row contract cases the app and the server run
 * too (packages/shared/contract-cases/activity-row/, format in its README).
 *
 * 1. Every case file is validated against the schema, and every agreed case
 *    runs against the shared rule web applies (inbox_row_position_v1, retired:
 *    always on)
 *    (inbox redesign #244, step 2): reduceActivityRow for position cases,
 *    activityLiveUnread for predicate cases; sync_inbox_row cases through the
 *    same reducer (an upsert is an answer) and applySyncInboxRowChange for a
 *    delete (web does not request inbox_row changes yet). A pending case is a
 *    skipped test naming its question.
 * 2. Web, the position path (step 2): each predicate case runs
 *    through web's adapter of the shared predicate (inboxRowPosition.ts
 *    rowPositionVerdict, from the row, the message and what the screen knows)
 *    and must give the case's verdict exactly, `counts: null` included. A web
 *    `knownGaps` entry would mean the flag-on path differs: it is reported as
 *    a failure until the path follows the case. Position cases need no web
 *    adapter: the flag-on path runs reduceActivityRow itself (part 1), and the
 *    store's use of it is pinned by tests/inboxRowPositionFlag.test.ts.
 *    With people_activity_rows_v0 also on for the reader's server (#324),
 *    the adapter must give the case's `expect.flagOn.people_activity_rows_v0`
 *    verdict where it has one, else its `verdict`.
 * 3. Web's legacy live patch (before step 2; still the path for rows the
 *    position rule does not take, e.g. joint ones: liveActivityUnread +
 *    liveUnreadFields, inboxInPlaceUnread.ts), documented: an agreed case must
 *    match, except the cases in LEGACY_PATCH_DIFFERS, which must still differ (the
 *    old patch is kept as it was). Web leaves a message
 *    it cannot judge uncounted for its re-read, which is how it meets
 *    `counts: null`. A case web's live patch cannot be driven for here is
 *    listed in WEB_TODAY_NOT_DRIVEN with the reason.
 * 4. The read-state fold (read_state_fold): each case's read states go
 *    through the real ledger (readStateSync) and web's fold
 *    (inboxRowReadSeq.ts takeLedgerReadEvents), and the events it gives are
 *    applied as inboxRowPosition.ts foldLedgerReadByPosition applies them:
 *    through reduceActivityRow, `forget` dropping the read seq and ceiling. A
 *    case not agreed between web and the app is run against web's candidate
 *    (`currentBehaviourOf: ["web"]`), so the difference stays in view and a
 *    change on web's side fails here.
 * 5. A local read (`localRead`, a read made here and not persisted yet): each
 *    agreed position case with one also runs through web's real store
 *    (inboxStore markRead, whose read-all ack sets activityReadState.ts's read
 *    hold; a live message through the socket binding, which releases the hold
 *    past it: a counted one from someone else, or a quiet line, which neither
 *    counts nor moves the row; an answer as a list read; a persisted `read` as
 *    that read's ack, the read-all held until it, so answers before it are
 *    computed before the read committed), so the case pins web's hold, not only
 *    the shared rule (#raft-architecture:#67 class A). A `recount` there is
 *    web's re-count of its loaded messages (applyReadStateProjection) while
 *    the read-all is still in flight (inboxInFlightReadHold.ts): its counted
 *    messages under the cursor before the read, and a quiet line at
 *    `throughSeq` (#raft-architecture:#67, Tenny 8d7b996f).
 * 6. joint_live (README, "The joint live rule"): each case runs against the
 *    shared reference (reduceActivityJointRow) here, and through web's store
 *    (a joint channel row: message:new, list reads, the open conversation's
 *    read, the clock) in tests/inboxJointLiveKeep.test.ts. No web knownGaps.
 * 7. inplace_check (README, "The in-place check rule"): each case runs through
 *    web's store as part 5 does, except that an `answer` is the answer to the
 *    row re-read a late live message asked for (`?ids=`), so the check is
 *    web's own (inboxInPlaceUnread.ts checkRowAnswerDrift, the mark in
 *    inboxUpToAnswer.ts). Each `activity:inplace_check` web records in a step
 *    is read back as the case's check: `result` from inbox.inplace.result,
 *    `outcome` from the event's outcome,
 *    `answerBehind` / `merged` / `afterUpToAnswer` from the detail's
 *    `answer_behind=1`, `merged=U/P` and `after_up_to_answer=1`, `reported`
 *    from the sample rate (1: always; IN_PLACE_NOOP_SAMPLE: sampled). The
 *    sampling counter starts at zero per case, so a case's one sampled check
 *    is recorded.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { activityLiveUnread, activityRowDisplayPosition, activityRowFromAnswer, activityRowLeftOut, applySyncInboxRowChange, placeJointLive, reduceActivityJointRow, reduceActivityRow } from "@botiverse/raft-shared";
import type { ActivityJointRowState } from "@botiverse/raft-shared";
import type {
  ActivityRowAnswer,
  ActivityRowEvent,
  ActivityRowState,
  ActivityUnreadMessage,
  ActivityUnreadScope,
  ActivityUnreadViewer,
} from "@botiverse/raft-shared";
import type { InboxItem } from "../src/store/inboxStore";
import type { Message } from "../src/store/messageStore";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}
Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: new MemoryStorage(), configurable: true });

const { liveActivityUnread, liveUnreadFields } = await import("../src/store/inboxInPlaceUnread");
const { clearLedgerReadFolds, takeLedgerReadEvents } = await import("../src/store/inboxRowReadSeq");
const { consumeReadStateSnapshot, consumeReadStateUpdate, resetReadStateSyncForTests } = await import("../src/store/readStateSync");
const { rowPositionVerdict } = await import("../src/store/inboxRowPosition");
const { useMessageStore } = await import("../src/store/messageStore");
const { useChannelStore } = await import("../src/store/channelStore");
const { useServerStore } = await import("../src/store/serverStore");
const { PEOPLE_ACTIVITY_ROWS_FEATURE_FLAG_KEY } = await import("@botiverse/raft-shared");
const { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } = await import("../src/store/serverFeatureFlags");
const { useInboxStore, requestInboxBackgroundRefresh, cancelInboxBackgroundRefresh, INBOX_BACKGROUND_REFRESH_INTERVAL_MS } = await import("../src/store/inboxStore");
const { resetInPlaceDriftForTests } = await import("../src/store/inboxInPlaceUnread");
const { ROW_REREAD_DELAY_MS, resetInboxRowPositionForTests } = await import("../src/store/inboxRowPosition");
const { setCurrentPrincipalId } = await import("../src/store/principalRuntime");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { resetInFlightReadHoldsForTests } = await import("../src/store/inboxInFlightReadHold");
const { buildMainLayoutSocketBindings } = await import("../src/store/socketBridge");
const { default: api } = await import("../src/api/client");
const { __setStateTransitionEmitterForTest } = await import("../src/utils/stateTransitionTrace");

const SERVER = "server-contract-cases";

const KNOWN_FORMAT_VERSIONS = new Set([1]);

/** Predicate cases web's legacy live patch is not driven for here, and why. */
const WEB_TODAY_NOT_DRIVEN: Readonly<Record<string, string>> = {
  predicate_read_on_arrival: "read on arrival is the message store's screen state (the open conversation at its bottom, a queued read, a read hold), not an input",
};

/**
 * Agreed predicate cases web's legacy live patch still differs from (it
 * stays as it was; the position path follows them, part 2). Each must still differ: one that stops differing is removed.
 */
const LEGACY_PATCH_DIFFERS: Readonly<Record<string, string>> = {
  predicate_channel_own_caused_system: "the legacy patch applies the system rule on thread rows only",
  predicate_dm_own_caused_system: "the legacy patch applies the system rule on thread rows only",
  predicate_channel_uncounted_subtype: "the legacy patch applies the noise subtypes on thread rows only",
  predicate_channel_self_unfollow_subtype: "the legacy patch applies the noise subtypes on thread rows only",
  predicate_muted_channel_message: "the legacy patch has no mute input",
  predicate_muted_channel_mention: "the legacy patch has no mute input",
  predicate_channel_agent_only_line: "the legacy patch applies the agents-only subtypes on thread rows only",
};

type CaseRow = { unreadCount: number; hasMention: boolean; position: string | null; mentionOnly: boolean; readSeq?: string };
type ShownRow = Omit<CaseRow, "readSeq">;
type CaseStep =
  | { act: "liveMessage"; seq: string; counts: boolean | null; mentionsViewer: boolean; moves?: boolean }
  | { act: "answer"; row: CaseRow }
  | { act: "read"; seq: string }
  | { act: "localRead"; seq: string }
  | { act: "markUnread" }
  | { act: "recount"; seq: string; throughSeq: string; unreadCount: number; hasMention: boolean }
  | { act: "syncDelete"; position: string | null; reason: "done" | "left" | "not_listed" }
  | { act: "readState"; readStateVersion: number; maxReadSeq: string; markedUnread?: true }
  | { act: "readStateGone" }
  | { act: "leftOut"; by: "firstWindow" | "rowRead" };
type ExpectedRow = Partial<ShownRow & { readSeq: string | null; readSeqCeiling: string | null }>;
type FoldEvents = ("markUnread" | "read")[] | "forget";
type InPlaceCheck = { result: string; outcome: "noop" | "conflict"; answerBehind: boolean; merged?: { unreadCount: number; position: string | null }; afterUpToAnswer: boolean; reported: "always" | "sampled" };
type Checkpoint = { afterStep: number; row?: ExpectedRow; reread?: boolean; removed?: boolean; events?: FoldEvents; checks?: InPlaceCheck[] };
type Expectation = { row?: ExpectedRow; reread?: boolean; removed?: boolean; verdict?: Verdict; flagOn?: { people_activity_rows_v0?: { verdict: Verdict } }; checks?: InPlaceCheck[] };
type Verdict = { counts: boolean | null; mention: boolean; moves: boolean };
type ContractCase = {
  formatVersion: number;
  id: string;
  rule: "position" | "predicate" | "sync_inbox_row" | "read_state_fold" | "left_out" | "sync_inbox_pull" | "sync_inbox_stream_only" | "joint_live" | "inplace_check";
  status: "agreed" | "pending-product-decision";
  knownGaps?: { client: string; reason: string; followUp?: string }[];
  given: { row?: CaseRow; viewer?: ActivityUnreadViewer; scope?: ActivityUnreadScope; message?: ActivityUnreadMessage };
  steps: CaseStep[];
  checkpoints?: Checkpoint[];
  expect?: Expectation;
  decision?: { question: string; candidates: { id: string; currentBehaviourOf: string[]; checkpoints?: Checkpoint[]; expect: Expectation }[] };
};

const sharedRoot = dirname(createRequire(import.meta.url).resolve("@botiverse/raft-shared/package.json"));
const casesDir = join(sharedRoot, "contract-cases", "activity-row");
const schema = JSON.parse(readFileSync(join(casesDir, "case.schema.json"), "utf8")) as object;
const cases = readdirSync(join(casesDir, "cases"))
  .filter((name) => name.endsWith(".json"))
  .sort()
  .map((name) => ({ name, value: JSON.parse(readFileSync(join(casesDir, "cases", name), "utf8")) as ContractCase }));

/** Seqs stay decimal strings end to end: never through Number (64-bit seqs lose precision past 2^53). */
const answerOf = (row: CaseRow): ActivityRowAnswer => ({ ...row });

function eventOf(step: Exclude<CaseStep, { act: "syncDelete" | "readState" | "readStateGone" | "leftOut" }>): ActivityRowEvent {
  switch (step.act) {
    case "liveMessage": return { type: "live", seq: step.seq, counts: step.counts, mentionsViewer: step.mentionsViewer, ...(step.moves === undefined ? {} : { moves: step.moves }) };
    case "answer": return { type: "answer", row: answerOf(step.row) };
    // The shared rule has no local read hold: it applies one as a read (README, Acts). Web's own hold runs below (part 5).
    case "read":
    case "localRead": return { type: "read", seq: step.seq };
    case "markUnread": return { type: "markUnread" };
    // Web's own re-count (a read-state projection) runs below (part 5); `throughSeq` is never compared.
    case "recount": return { type: "recount", seq: step.seq, unreadCount: step.unreadCount, hasMention: step.hasMention };
  }
}

function assertShown(row: ActivityRowState | null, expected: { row?: ExpectedRow; removed?: boolean }, where: string): void {
  if (expected.removed !== undefined) assert.equal(row === null, expected.removed, `removed ${where}`);
  if (!expected.row) return;
  assert.ok(row, `${where}: the row is held`);
  assertRowShown(row, expected.row, where);
}

function assertRowShown(row: ActivityRowState, expected: ExpectedRow, where: string): void {
  const shown: Required<ExpectedRow> = {
    unreadCount: row.unreadCount, hasMention: row.hasMention, position: activityRowDisplayPosition(row), mentionOnly: row.mentionOnly,
    readSeq: row.readSeq ?? null, readSeqCeiling: row.readSeqCeiling ?? null,
  };
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, shown[key as keyof ExpectedRow]])), expected, where);
}

const FOLD_SCOPE = "conversation-1";

/**
 * read_state_fold, as web does it: a read state offered to the ledger
 * (consumeReadStateUpdate; a stale version is not accepted), or the ledger's
 * state gone (a served row's readState absent), then web's fold of what the
 * ledger accepted against the row's read seq, applied as
 * foldLedgerReadByPosition does. The ledger keeps maxReadSeq as a Number: the
 * cases' read seqs stay far below 2^53.
 */
function runFold(contractCase: ContractCase, checkpoints: readonly Checkpoint[], expect: Expectation): void {
  resetReadStateSyncForTests();
  clearLedgerReadFolds();
  let row: ActivityRowState = activityRowFromAnswer(answerOf(contractCase.given.row!));
  contractCase.steps.forEach((step, index) => {
    let events: FoldEvents | undefined;
    if (step.act === "readState" || step.act === "readStateGone") {
      if (step.act === "readState") {
        assert.ok(Number.isSafeInteger(Number(step.maxReadSeq)), `${step.maxReadSeq}: web's read-state ledger keeps maxReadSeq as a Number`);
        consumeReadStateUpdate({
          serverId: SERVER, scopeId: FOLD_SCOPE, maxReadSeq: Number(step.maxReadSeq), readStateVersion: step.readStateVersion,
          ...(step.markedUnread ? { markedUnread: true as const } : {}),
        });
      } else {
        consumeReadStateSnapshot(SERVER, FOLD_SCOPE, { kind: "absent" });
      }
      const taken = takeLedgerReadEvents(SERVER, FOLD_SCOPE, row.readSeq);
      if (taken === "forget") {
        const { readSeq: _readSeq, readSeqCeiling: _ceiling, ...rest } = row;
        row = rest;
        events = "forget";
      } else {
        for (const event of taken) row = reduceActivityRow(row, event).row;
        events = taken.map((event) => event.type);
      }
    } else {
      assert.ok(step.act !== "syncDelete" && step.act !== "leftOut", `${step.act} is not a fold act`);
      if (step.act !== "syncDelete" && step.act !== "leftOut") row = reduceActivityRow(row, eventOf(step)).row;
    }
    for (const checkpoint of checkpoints) {
      if (checkpoint.afterStep !== index + 1) continue;
      if (checkpoint.events !== undefined) assert.deepEqual(events, checkpoint.events, `fold events after step ${index + 1}`);
      if (checkpoint.row) assertRowShown(row, checkpoint.row, `after step ${index + 1}`);
    }
  });
  if (expect.row) assertRowShown(row, expect.row, "at the end");
}

function runShared(contractCase: ContractCase): void {
  const expect = contractCase.expect!;
  if (contractCase.rule === "predicate") {
    const { viewer, scope, message } = contractCase.given;
    assert.deepEqual(activityLiveUnread(message!, viewer!, scope!), expect.verdict);
    // people_activity_rows_v0 (#proj-raft-ui:#321): the shared rule with the
    // flag's answer passed in. Web's flag-on adapter reads it for the reader's
    // server (part 2, #324); part 3's patch has no `moves`.
    assert.deepEqual(
      activityLiveUnread(message!, viewer!, scope!, { peopleActivityRows: true }),
      expect.flagOn?.people_activity_rows_v0?.verdict ?? expect.verdict,
      "people_activity_rows_v0 on",
    );
    return;
  }
  // sync_inbox_row: an upsert is an `answer` (the same merge), a delete the shared applySyncInboxRowChange.
  // left_out: an answer that leaves the row out, the shared activityRowLeftOut (web's store applies it in
  // inboxRowPosition.ts mergeAnswerByPosition / applyRowAnswer; pinned through the store by tests/inboxThreadRowInsert.test.ts, "a listed row a live message lifted").
  let row: ActivityRowState | null = activityRowFromAnswer(answerOf(contractCase.given.row!));
  let reread = false;
  contractCase.steps.forEach((step, index) => {
    if (step.act === "syncDelete") {
      row = applySyncInboxRowChange(row, { op: "delete", position: step.position }).row;
    } else if (step.act === "leftOut") {
      assert.ok(row, `step ${index + 1}: the row was removed by an earlier step`);
      const result = activityRowLeftOut(row, step.by === "firstWindow" ? "first_window" : "row_read");
      row = result.row;
      reread ||= result.reread;
    } else {
      assert.ok(row, `step ${index + 1}: the row was removed by an earlier step`);
      const result = reduceActivityRow(row, eventOf(step));
      row = result.row;
      reread ||= result.reread;
    }
    for (const checkpoint of contractCase.checkpoints ?? []) {
      if (checkpoint.afterStep !== index + 1) continue;
      assertShown(row, checkpoint, `after step ${index + 1}`);
      if (checkpoint.reread !== undefined) assert.equal(reread, checkpoint.reread, `reread after step ${index + 1}`);
    }
  });
  assertShown(row, expect, "at the end");
  assert.equal(reread, expect.reread, "reread at the end");
}

type ConversationRow = Exclude<InboxItem, { kind: "mention_action" | "object" }>;

function webRow(scope: ActivityUnreadScope): ConversationRow {
  if (scope.rowKind === "channel" || scope.rowKind === "dm") {
    return {
      kind: scope.rowKind, channelId: "conversation-1", channelName: "c", channelType: scope.rowKind === "dm" ? "dm" : "channel",
      lastMessageId: "message-0", latestActivitySeq: "100", firstUnreadMessageId: null, firstMentionMessageId: null,
      lastMessageAt: "2026-11-14T10:00:00.000Z", lastMessagePreview: "", lastMessageSenderType: "user", lastMessageSenderId: "user-2",
      lastMessageSenderName: null, unreadCount: 0, hasMention: false,
    };
  }
  return {
    kind: "thread", threadChannelId: "conversation-1", parentMessageId: "parent-1", parentChannelId: "channel-1", parentChannelName: "c",
    parentChannelType: "channel", parentMessagePreview: "", parentMessageSenderType: "user", parentMessageSenderId: "user-2",
    latestActivityPreview: "", latestActivitySenderType: "user", latestActivitySenderId: "user-2", latestActivitySenderName: null,
    latestActivityMessageId: "message-0", latestActivitySeq: "100", firstUnreadMessageId: null, firstMentionMessageId: null,
    replyCount: 1, lastActivityAt: "2026-11-14T10:00:00.000Z", lastReplyAt: null, unreadCount: 0, hasMention: false,
    taskNumber: null, taskStatus: null, taskClaimedByName: null, isFollowing: scope.threadFollowed !== false,
    ...(scope.rowKind === "task" ? { conversationKind: "task" as const } : {}),
  } as ConversationRow;
}

/** What web's live patch does with the case's message today, as a verdict (`moves` is not the legacy patch's input). */
function webToday(contractCase: ContractCase): Omit<Verdict, "moves"> {
  const { viewer, scope, message } = contractCase.given;
  assert.equal(viewer!.type, "user", "web's viewer is a person");
  useMessageStore.setState({ currentUserId: viewer!.id, currentChannelId: null });
  const msg = { id: "message-1", channelId: "conversation-1", seq: 101, content: "", createdAt: "2026-11-14T10:00:05.000Z", ...message } as unknown as Message;
  const row = webRow(scope!);
  const fields = liveUnreadFields(row, msg, liveActivityUnread(msg, row.kind === "thread" ? "thread_reply" : "message_new"));
  return { counts: fields.unreadCount !== undefined, mention: fields.hasMention === true };
}

/**
 * Web's flag-on verdict: the row and message as the store has them, the
 * conversation muted in the channel store when the case says so, and the
 * screen's read-on-arrival as the live verdict's `counts` (liveActivityUnread
 * says false for a message read as it arrives).
 */
function webFlagOn(contractCase: ContractCase, peopleActivityRows = false): Verdict {
  const { viewer, scope, message } = contractCase.given;
  assert.equal(viewer!.type, "user", "web's viewer is a person");
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, slug: "s" } as never });
  setServerFeatureFlagForTests(SERVER, PEOPLE_ACTIVITY_ROWS_FEATURE_FLAG_KEY, peopleActivityRows);
  useMessageStore.setState({ currentUserId: viewer!.id, currentChannelId: null });
  const muted = { id: "conversation-1", activityMuted: scope!.activityMuted === true, muteFromSeq: null };
  useChannelStore.setState({
    channels: scope!.rowKind === "channel" ? [muted] : [],
    dmChannels: scope!.rowKind === "dm" ? [muted] : [],
  } as never);
  const msg = { id: "message-1", channelId: "conversation-1", seq: 101, content: "", createdAt: "2026-11-14T10:00:05.000Z", ...message } as unknown as Message;
  return rowPositionVerdict(webRow(scope!), msg, { counts: scope!.readOnArrival !== true, loaded: false });
}

/** null ("cannot be judged") is met by leaving the message uncounted for the re-read. */
function assertWebToday(contractCase: ContractCase, expected: Verdict): void {
  const actual = webToday(contractCase);
  assert.deepEqual(actual, { counts: expected.counts ?? false, mention: expected.mention });
}

type JointRow = CaseRow & { messageId: string; messageAt: string | null; replyCount?: number };
type JointStep = { act: string; seq?: string; messageId?: string; createdAt?: string | null; counts?: boolean | null; mentionsViewer?: boolean; row?: JointRow; ms?: number };

/** joint_live against the shared reference: a clock the `wait` steps move, the shown row after each step, and the re-reads placeJointLive asks for (part 6). */
function runJoint(contractCase: ContractCase): void {
  const given = contractCase.given.row as JointRow;
  const replyCountOf = (caseRow: JointRow) => (caseRow.replyCount === undefined ? {} : { replyCount: caseRow.replyCount });
  let row: ActivityJointRowState = { unreadCount: given.unreadCount, hasMention: given.hasMention, mentionOnly: given.mentionOnly, position: given.position, messageId: given.messageId, messageAt: given.messageAt, ...replyCountOf(given) };
  let nowMs = 0;
  let reread = false;
  const assertJoint = (expected: object | undefined, where: string) => {
    if (!expected) return;
    const shown: Record<string, unknown> = { unreadCount: row.unreadCount, hasMention: row.hasMention, mentionOnly: row.mentionOnly, position: row.position, messageId: row.messageId, messageAt: row.messageAt, replyCount: row.replyCount };
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, shown[key]])), expected, where);
  };
  (contractCase.steps as unknown as JointStep[]).forEach((step, index) => {
    if (step.act === "wait") nowMs += step.ms!;
    else if (step.act === "liveMessage") {
      const message = { id: step.messageId!, createdAt: step.createdAt ?? null };
      if (placeJointLive(row, message) === "reread") reread = true;
      row = reduceActivityJointRow(row, { type: "live", seq: step.seq!, messageId: message.id, createdAt: message.createdAt, counts: step.counts!, mentionsViewer: step.mentionsViewer! }, nowMs);
    } else if (step.act === "answer") {
      const { unreadCount, hasMention, mentionOnly, position, messageId, messageAt } = step.row!;
      row = reduceActivityJointRow(row, { type: "answer", row: { unreadCount, hasMention, mentionOnly, position, messageId, messageAt, ...replyCountOf(step.row!) } }, nowMs);
    } else if (step.act === "localRead") row = reduceActivityJointRow(row, { type: "read" }, nowMs);
    else assert.fail(`step ${index + 1}: ${step.act} is not a joint_live act`);
    for (const checkpoint of contractCase.checkpoints ?? []) {
      if (checkpoint.afterStep !== index + 1) continue;
      assertJoint(checkpoint.row, `after step ${index + 1}`);
      if (checkpoint.reread !== undefined) assert.equal(reread, checkpoint.reread, `reread after step ${index + 1}`);
    }
  });
  assertJoint(contractCase.expect?.row, "at the end");
  if (contractCase.expect?.reread !== undefined) assert.equal(reread, contractCase.expect.reread, "reread at the end");
}

function skipReason(contractCase: ContractCase): string | null {
  if (!KNOWN_FORMAT_VERSIONS.has(contractCase.formatVersion)) return `formatVersion ${contractCase.formatVersion} is not one this loader knows`;
  if (contractCase.status === "pending-product-decision") {
    const web = contractCase.decision?.candidates.find((candidate) => candidate.currentBehaviourOf.includes("web"));
    return `pending product decision: ${contractCase.decision?.question} (web today: ${web?.id ?? "none"})`;
  }
  // inbox_row.v2 (#raft-architecture:#68) and its stream-only rule (#67 §6, sync_inbox_stream_only): web has
  // no v2 consumer yet; the shared check runs these cases through the shared rule (reduceInboxRowsPull), and web
  // turns them on in its consumer PR. A predicate case's web gap is a failure instead (part 2).
  const gap = contractCase.rule === "predicate" ? undefined : webGap(contractCase);
  if (gap) return `web knownGaps: ${gap.reason}${gap.followUp ? ` (${gap.followUp})` : ""}`;
  return null;
}

const webGap = (contractCase: ContractCase) => contractCase.knownGaps?.find((entry) => entry.client === "web");

describe("activity row contract cases", () => {
  const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema);

  it("finds the case files", () => {
    assert.ok(cases.length > 0, `no cases in ${casesDir}`);
  });

  for (const { name, value } of cases) {
    it(`${name} is valid against case.schema.json`, () => {
      assert.equal(validate(value), true, JSON.stringify(validate.errors));
      assert.equal(`${value.id}.json`, name);
    });
  }

  for (const { value } of cases) {
    const skip = skipReason(value);
    if (skip) it.skip(`${value.id} (skipped: ${skip})`, () => {});
    else if (value.rule === "read_state_fold") it(`${value.id} (web's fold)`, () => runFold(value, value.checkpoints ?? [], value.expect!));
    else if (value.rule === "joint_live") it(`${value.id} (shared reference; web's store: inboxJointLiveKeep.test.ts)`, () => runJoint(value));
    else if (value.rule === "inplace_check") it(`${value.id} (web's check, through its store)`, () => runThroughStore(value));
    else it(`${value.id}`, () => runShared(value));
  }
});

describe("activity row cases not agreed yet: web is still its candidate", () => {
  const pendingFolds = cases.filter(({ value }) => value.status === "pending-product-decision" && value.rule === "read_state_fold");
  // None today (README, "Not agreed yet"): a suite needs a test.
  if (pendingFolds.length === 0) it("none today", () => {});
  for (const { value } of pendingFolds) {
    const candidate = value.decision?.candidates.find((entry) => entry.currentBehaviourOf.includes("web"));
    const others = value.decision?.candidates.filter((entry) => entry !== candidate).map((entry) => `${entry.id} (${entry.currentBehaviourOf.join(", ") || "nobody"})`).join("; ");
    it(`${value.id}: web is "${candidate?.id}", not ${others}`, () => {
      assert.ok(candidate, "a case not agreed yet names web's current behaviour");
      runFold(value, candidate.checkpoints ?? [], candidate.expect);
    });
  }
});

describe("activity row predicate cases: web's position path", () => {
  for (const { value } of cases) {
    if (value.rule !== "predicate" || value.status !== "agreed") continue;
    const gap = webGap(value);
    it(`${value.id}: web's flag-on verdict is the case's`, () => {
      assert.equal(gap, undefined, `a web knownGaps entry, but the flag-on path is meant to follow every agreed case: ${gap?.reason}`);
      assert.deepEqual(webFlagOn(value), value.expect!.verdict);
    });
    it(`${value.id}: with people_activity_rows_v0 on, web's verdict is the case's flag-on one`, () => {
      assert.deepEqual(webFlagOn(value, true), value.expect!.flagOn?.people_activity_rows_v0?.verdict ?? value.expect!.verdict);
    });
  }
});

describe("activity row predicate cases: web's legacy live patch (as before step 2)", () => {
  it("lists only existing predicate cases as not driven or differing", () => {
    for (const id of [...Object.keys(WEB_TODAY_NOT_DRIVEN), ...Object.keys(LEGACY_PATCH_DIFFERS)]) {
      assert.equal(cases.find(({ value }) => value.id === id)?.value.rule, "predicate", id);
    }
  });

  for (const { value } of cases) {
    if (value.rule !== "predicate") continue;
    const notDriven = WEB_TODAY_NOT_DRIVEN[value.id];
    if (notDriven) {
      it.skip(`${value.id} (skipped: ${notDriven})`, () => {});
      continue;
    }
    const differs = LEGACY_PATCH_DIFFERS[value.id];
    if (value.status === "agreed" && differs) {
      it(`${value.id}: the legacy patch differs (${differs})`, () => {
        const expected = value.expect!.verdict!;
        assert.notDeepEqual(webToday(value), { counts: expected.counts ?? false, mention: expected.mention }, "the legacy patch follows the case now: remove it from LEGACY_PATCH_DIFFERS");
      });
      continue;
    }
    if (value.status === "agreed") {
      it(`${value.id}: the legacy patch agrees`, () => assertWebToday(value, value.expect!.verdict!));
      continue;
    }
    const candidate = value.decision?.candidates.find((entry) => entry.currentBehaviourOf.includes("web"));
    it(`${value.id}: the legacy patch is the "${candidate?.id}" candidate`, () => {
      assert.ok(candidate?.expect.verdict, "a pending predicate case names web's current behaviour");
      assertWebToday(value, candidate.expect.verdict);
    });
  }
});

// ---- 5. A local read through web's store and its read hold ------------------------

const VIEWER = "user-me";
const STORE_SCOPE = "channel-a";
type StoreChannelRow = Extract<InboxItem, { kind: "channel" }>;

/** The case's row as web's list answer serves it: one channel row, its read-state marker at its position. */
function storeRow(row: CaseRow): StoreChannelRow {
  const seq = row.position ?? "0";
  return {
    kind: "channel", channelId: STORE_SCOPE, channelName: "general", channelType: "channel",
    lastMessageId: `message-${seq}`, latestActivitySeq: row.position, readStateLatestActivitySeq: row.position, doneFrontierSeq: row.position,
    firstUnreadMessageId: row.unreadCount > 0 ? `message-${seq}` : null, firstMentionMessageId: row.hasMention ? `message-${seq}` : null,
    lastMessageAt: "2026-11-14T10:00:00.000Z", lastMessagePreview: `m${seq}`, lastMessageSenderType: "user", lastMessageSenderId: "user-2",
    lastMessageSenderName: "alice", senderAvatarUrl: null, unreadCount: row.unreadCount, hasMention: row.hasMention,
  } as unknown as StoreChannelRow;
}

/**
 * Drives one position case through web's store: `localRead` is the person's
 * read here (markRead; its read-all ack answers through the step's seq and
 * sets the read hold; a case with a `read` holds the read-all until that step,
 * its ack), `liveMessage` a counted `message:new` from someone else or a quiet
 * line (`counts: false`, `moves: false`: quiet for people, it moves no person's
 * row), `answer` a list read serving the case's row, `recount` web's re-count
 * of the messages it loaded (applyReadStateProjection): the read before the
 * counted ones, the counted ones, and a quiet line at `throughSeq` past them.
 * A case with a `recount` keeps its read-all in flight to the end (the ledger
 * holds the cursor from before the read, so only the in-flight read hold keeps
 * the row read); its ledger starts at the read below the counted messages.
 * Served rows carry the
 * read state the server holds by then (the last read's ack, else version 1,
 * nothing read), as the canonical read state runs ahead of a lagging count.
 * Re-read: a row read (`?ids=`) was asked.
 * inplace_check (part 7): an `answer` is instead the answer to the row
 * re-read pending since a late live message (none is asked for here
 * otherwise), and each step's checks are what web recorded in it.
 */
async function runThroughStore(contractCase: ContractCase): Promise<void> {
  const originalGet = api.get.bind(api);
  const originalPost = api.post.bind(api);
  const inPlace = contractCase.rule === "inplace_check";
  let checks: InPlaceCheck[] = [];
  let served: StoreChannelRow[] = [];
  let rowReads = 0;
  let readStateVersion = 1;
  cancelInboxBackgroundRefresh();
  triggerServerReset();
  resetInPlaceDriftForTests();
  resetInboxRowPositionForTests();
  resetInFlightReadHoldsForTests();
  resetServerFeatureFlagsForTests();
  useServerStore.setState({ current: { id: SERVER, slug: "s" } as never, serverEpoch: 1 } as never);
  useMessageStore.setState({ currentUserId: VIEWER, currentChannelId: "channel-open", unreadCounts: {} });
  setCurrentPrincipalId(VIEWER);
  const given = storeRow(contractCase.given.row!);
  useInboxStore.setState({
    items: [given], groups: [], filter: "all", channelFilterId: null, scope: null, sortDirection: "desc", searchQuery: "",
    loading: false, loadingMore: false, hasMore: false, loaded: true, totalCount: 1,
    totalUnreadCount: given.unreadCount, activeUnreadCount: given.unreadCount, hasAcceptedWindow: true, savedWindow: false,
  });
  let ackSeq = 0;
  let committedReadSeq = 0;
  const firstRecount = contractCase.steps.find((step) => step.act === "recount");
  // A persisted `read` is the local read's ack: the read-all is held until it.
  const ackStep = contractCase.steps.find((step) => step.act === "read");
  const writes: Promise<unknown>[] = [];
  const heldWrites: (() => void)[] = [];
  if (firstRecount) consumeReadStateUpdate({ serverId: SERVER, scopeId: STORE_SCOPE, maxReadSeq: Number(firstRecount.seq) - firstRecount.unreadCount, readStateVersion });
  api.post = (async (url: string) => {
    assert.equal(url, `/channels/${STORE_SCOPE}/read-all`, `an unexpected write: ${url}`);
    if (firstRecount || ackStep) await new Promise<void>((resolve) => heldWrites.push(resolve));
    readStateVersion += 1;
    committedReadSeq = ackSeq;
    return { data: { maxReadSeq: ackSeq, readStateVersion }, headers: {} };
  }) as typeof api.post;
  api.get = (async (url: string, config?: { params?: { ids?: string } }) => {
    if (url !== "/channels/inbox") return { data: {}, headers: {} };
    if (config?.params?.ids) rowReads += 1;
    const items = served.map((row) => ({
      ...row,
      readState: { kind: "present", readStateVersion, maxReadSeq: String(committedReadSeq), latestActivity: { messageId: row.lastMessageId, seq: row.readStateLatestActivitySeq } },
    }));
    const unread = served.reduce((sum, row) => sum + row.unreadCount, 0);
    return { headers: { "x-raft-inbox-backend": "risingwave" }, data: { items, totalCount: items.length, totalUnreadCount: unread, activeUnreadCount: unread, hasMore: false } };
  }) as typeof api.get;
  const bindings = buildMainLayoutSocketBindings(
    { connected: true, emit() {}, on() {}, off() {}, onAny() {}, offAny() {}, disconnect() {}, connect() {} } as never,
    requestInboxBackgroundRefresh, async () => {}, () => {}, () => {},
  );
  const messageNew = bindings.find((binding) => binding.event === "message:new")!.handler as (payload: unknown) => void;
  const shownRow = () => useInboxStore.getState().items.find((item) => (item as StoreChannelRow).channelId === STORE_SCOPE) as StoreChannelRow | undefined;
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(Math.max(INBOX_BACKGROUND_REFRESH_INTERVAL_MS, ROW_REREAD_DELAY_MS) * 2);
  };
  const assertStoreRow = (expected: { row?: ExpectedRow }, where: string) => {
    if (!expected.row) return;
    const row = shownRow();
    assert.ok(row, `${where}: the row is listed`);
    const shown: Partial<Record<keyof ExpectedRow, unknown>> = {
      unreadCount: row.unreadCount, hasMention: row.hasMention, position: row.latestActivitySeq, mentionOnly: row.unreadCount === 0 && row.hasMention,
    };
    for (const key of Object.keys(expected.row)) assert.ok(key in shown, `${where}: web's store does not show ${key}`);
    assert.deepEqual(Object.fromEntries(Object.keys(expected.row).map((key) => [key, shown[key as keyof ExpectedRow]])), expected.row, where);
  };
  vi.useFakeTimers();
  try {
    // inplace_check: a row re-read's check (scope row) is the only one these steps can record.
    __setStateTransitionEmitterForTest((name, attrs) => {
      const a = attrs as { key: { event: string; outcome: string }; meta: { outcomeDetail: string } } & Record<string, unknown>;
      if (name !== "slock.state.transition" || a.key.event !== "activity:inplace_check") return;
      checks.push({ ...inPlaceCheckOf(a.key.outcome, a["inbox.inplace.result"], a["inbox.inplace.sample_rate"], a.meta.outcomeDetail), ...(a["inbox.inplace.scope"] === "row" ? {} : { scope: a["inbox.inplace.scope"] }) } as InPlaceCheck);
    });
    for (const [index, step] of contractCase.steps.entries()) {
      if (step.act === "localRead") {
        ackSeq = Number(step.seq);
        assert.ok(Number.isSafeInteger(ackSeq), `${step.seq}: web's read ack carries a Number`);
        const row = shownRow();
        assert.ok(row, `step ${index + 1}: the row is listed to be read`);
        const write = useInboxStore.getState().markRead(row);
        if (firstRecount || ackStep) writes.push(write);
        else await write;
      } else if (step.act === "read") {
        assert.ok(heldWrites.length === 1 && Number(step.seq) === ackSeq, `step ${index + 1}: this driver applies a persisted read only as the ack of the local read before it`);
        heldWrites.shift()!();
        await writes.shift();
      } else if (step.act === "recount") {
        const [counted, through] = [Number(step.seq), Number(step.throughSeq)];
        assert.ok(Number.isSafeInteger(counted) && Number.isSafeInteger(through) && through >= counted && !step.hasMention, `step ${index + 1}: this driver re-counts only messages from someone else that do not mention the viewer`);
        const loaded = (seq: number, quiet = false) => ({
          id: `${quiet ? "quiet" : "message"}-${seq}`, channelId: STORE_SCOPE, seq, content: `m${seq}`,
          senderType: quiet ? "system" : "user", senderId: quiet ? null : "user-3", senderName: "bob", messageType: quiet ? "system" : "text",
          createdAt: `2026-11-14T10:01:${String(seq % 60).padStart(2, "0")}.000Z`, ...(quiet ? { quietForPeople: true } : {}),
        });
        const messages = [loaded(counted - step.unreadCount)];
        for (let seq = counted - step.unreadCount + 1; seq <= counted; seq += 1) messages.push(loaded(seq));
        if (through > counted) messages.push(loaded(through, true));
        useMessageStore.setState({ channelMessages: { ...useMessageStore.getState().channelMessages, [STORE_SCOPE]: messages } as never });
        const projection = useMessageStore.getState().applyReadStateProjection(STORE_SCOPE);
        assert.deepEqual({ unreadCount: projection.unreadCount, throughSeq: projection.throughSeq }, { unreadCount: step.unreadCount, throughSeq: through }, `step ${index + 1}: web's re-count`);
      } else if (step.act === "liveMessage") {
        const quiet = step.counts === false && step.moves === false;
        assert.ok(!step.mentionsViewer && (quiet || (step.counts === true && step.moves === undefined)), `step ${index + 1}: this driver sends only a counted message from someone else, or a quiet line`);
        const createdAt = `2026-11-14T10:01:${String(Number(step.seq) % 60).padStart(2, "0")}.000Z`;
        messageNew(quiet
          ? { id: `quiet-${step.seq}`, channelId: STORE_SCOPE, seq: Number(step.seq), content: `m${step.seq}`, senderType: "user", senderId: "system", senderName: "system",
              messageType: "system", systemSubtype: "task.lifecycle_thread", countsUnread: true, quietForPeople: true, mentions: [], createdAt } as unknown as Message
          : { id: `message-${step.seq}`, channelId: STORE_SCOPE, seq: Number(step.seq), content: `m${step.seq}`, senderType: "user",
              senderId: "user-3", senderName: "bob", createdAt } as Message);
      } else if (step.act === "answer") {
        assert.equal(step.row.readSeq, undefined, `step ${index + 1}: this driver serves no read seq`);
        served = [storeRow(step.row)];
        if (!inPlace) requestInboxBackgroundRefresh("resume_gap");
      } else {
        assert.fail(`step ${index + 1}: ${step.act} is not driven through web's store here`);
      }
      if (inPlace) {
        // Only an answer lets the row re-read's delay pass, so the read is answered with the step's row.
        const reads = rowReads;
        await vi.advanceTimersByTimeAsync(step.act === "answer" ? ROW_REREAD_DELAY_MS * 2 : 0);
        if (step.act === "answer") assert.equal(rowReads, reads + 1, `step ${index + 1}: the answer is the row re-read's`);
      } else {
        await settle();
      }
      for (const checkpoint of contractCase.checkpoints ?? []) {
        if (checkpoint.afterStep !== index + 1) continue;
        assertStoreRow(checkpoint, `after step ${index + 1}`);
        if (checkpoint.reread !== undefined) assert.equal(rowReads > 0, checkpoint.reread, `reread after step ${index + 1}`);
        if (checkpoint.checks !== undefined) assert.deepEqual(checks, checkpoint.checks, `checks after step ${index + 1}`);
      }
      if (index < contractCase.steps.length - 1) checks = [];
    }
    assertStoreRow(contractCase.expect!, "at the end");
    if (inPlace) assert.deepEqual(checks, contractCase.expect!.checks, "checks of the last step");
    else assert.equal(rowReads > 0, contractCase.expect!.reread, "reread at the end");
  } finally {
    __setStateTransitionEmitterForTest(null);
    for (const release of heldWrites) release();
    await Promise.allSettled(writes);
    await vi.advanceTimersByTimeAsync(0);
    api.get = originalGet;
    api.post = originalPost;
    vi.useRealTimers();
    cancelInboxBackgroundRefresh();
    resetInboxRowPositionForTests();
    setCurrentPrincipalId(null);
  }
}

/** One `activity:inplace_check` web recorded, read back as an inplace_check case's check (part 7). */
function inPlaceCheckOf(outcome: string, result: unknown, sampleRate: unknown, detail: string): InPlaceCheck {
  const merged = /;merged=(\d+)\/([^;]+)/.exec(detail);
  return {
    result: String(result),
    outcome: outcome as InPlaceCheck["outcome"],
    answerBehind: detail.includes(";answer_behind=1"),
    ...(merged ? { merged: { unreadCount: Number(merged[1]), position: merged[2] === "-" ? null : merged[2] } } : {}),
    afterUpToAnswer: detail.includes(";after_up_to_answer=1"),
    reported: sampleRate === "1" ? "always" : "sampled",
  };
}

describe("activity row position cases with a local read: web's store and its read hold", () => {
  const held = cases.filter(({ value }) => value.rule === "position" && value.steps.some((step) => step.act === "localRead"));
  it("there are local read cases", () => assert.ok(held.length > 0));
  for (const { value } of held) {
    const skip = skipReason(value);
    if (skip) it.skip(`${value.id} (skipped: ${skip})`, () => {});
    else it(`${value.id} (web's read hold)`, () => runThroughStore(value));
  }
});
