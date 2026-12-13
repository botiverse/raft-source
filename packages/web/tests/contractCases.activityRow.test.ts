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
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { activityLiveUnread, activityRowDisplayPosition, activityRowFromAnswer, activityRowLeftOut, applySyncInboxRowChange, reduceActivityRow } from "@botiverse/raft-shared";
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
  | { act: "markUnread" }
  | { act: "syncDelete"; position: string | null; reason: "done" | "left" | "not_listed" }
  | { act: "readState"; readStateVersion: number; maxReadSeq: string; markedUnread?: true }
  | { act: "readStateGone" }
  | { act: "leftOut"; by: "firstWindow" | "rowRead" };
type ExpectedRow = Partial<ShownRow & { readSeq: string | null; readSeqCeiling: string | null }>;
type FoldEvents = ("markUnread" | "read")[] | "forget";
type Checkpoint = { afterStep: number; row?: ExpectedRow; reread?: boolean; removed?: boolean; events?: FoldEvents };
type Expectation = { row?: ExpectedRow; reread?: boolean; removed?: boolean; verdict?: Verdict; flagOn?: { people_activity_rows_v0?: { verdict: Verdict } } };
type Verdict = { counts: boolean | null; mention: boolean; moves: boolean };
type ContractCase = {
  formatVersion: number;
  id: string;
  rule: "position" | "predicate" | "sync_inbox_row" | "read_state_fold" | "left_out" | "sync_inbox_pull";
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
    case "read": return { type: "read", seq: step.seq };
    case "markUnread": return { type: "markUnread" };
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

function skipReason(contractCase: ContractCase): string | null {
  if (!KNOWN_FORMAT_VERSIONS.has(contractCase.formatVersion)) return `formatVersion ${contractCase.formatVersion} is not one this loader knows`;
  if (contractCase.status === "pending-product-decision") {
    const web = contractCase.decision?.candidates.find((candidate) => candidate.currentBehaviourOf.includes("web"));
    return `pending product decision: ${contractCase.decision?.question} (web today: ${web?.id ?? "none"})`;
  }
  // inbox_row.v2 (#raft-architecture:#68): web has no v2 consumer yet; the shared check runs these cases
  // through the shared rule. A predicate case's web gap is a failure instead (part 2).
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
