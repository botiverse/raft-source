// The Activity row contract cases (contract-cases/activity-row/, README there):
// every case file is valid against case.schema.json, and every agreed case
// holds for the shared rule (reduceActivityRow, activityLiveUnread,
// applySyncInboxRowChange for sync_inbox_row deletes, reduceInboxRowsPull for
// sync_inbox_pull and sync_inbox_stream_only; a reference judge for
// inplace_check). read_state_fold cases
// are each client's fold (web inboxRowReadSeq.ts, the app's ledger): checked
// here for shape only, run by the web and app loaders. Web runs
// the same cases (packages/web/tests/contractCases.activityRow.test.ts), the
// app its vendored copy, and the server the predicate cases against the
// RisingWave SQL (packages/server/src/services/activityUnreadPredicate.contractCases.test.ts).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

import { runActivityRowCase, type ActivityRowCase } from "./activityRowContractCaseRunner";

const dir = fileURLToPath(new URL("../contract-cases/activity-row/", import.meta.url));
const schema: unknown = JSON.parse(readFileSync(join(dir, "case.schema.json"), "utf8"));
const files = readdirSync(join(dir, "cases")).filter((name) => name.endsWith(".json")).sort();
const cases = files.map((name) => ({ name, value: JSON.parse(readFileSync(join(dir, "cases", name), "utf8")) as ActivityRowCase }));

/** The named cases the redesign's acceptance rests on (design doc, "Fact 1"). */
const REQUIRED = [
  "in_order_live_before_answer",
  "reverse_commit_live_after_answer",
  "reverse_commit_live_before_answer",
  "duplicate_delivery",
  "mention_only_then_message",
  "mention_only_reverse_commit",
  "null_position_rereads",
  "mention_only_counting_mention",
  "seq_above_2_53",
  // The read-state fold (slock#15307 / mobile#4924, Sync Core 1A).
  "fold_rewind_without_flag_is_mark_unread",
  "fold_marked_unread_flag",
  "fold_same_or_older_version_ignored",
  "fold_state_gone_forgets",
  "fold_own_send_then_rewind_below_row_read_seq",
  "fold_read_and_applied_live_seqs",
  // An answer that leaves out a row a live message moved forward (#raft-architecture:#66).
  "left_out_lifted_row_kept_and_reread",
  "left_out_row_read_lists_it_stays",
  "left_out_row_read_omits_it_removed",
  // inbox_row.v2 step 0 (#raft-architecture:#68): every v2 behaviour as a case before a client implements it.
  "sync_delete_not_listed_removed",
  "pull_held_keeps_cursor",
  "pull_rows_unavailable_keeps_rows_and_backs_off",
  "pull_rows_unavailable_waits_retry_after",
  "pull_not_listed_delete_removes_row",
  "pull_history_cutoff_drops_older_rows",
  "pull_excludes_keeps_joint_and_object_rows",
  "snapshot_null_sync_cursor_rereads_first_window",
  "snapshot_cursor_older_than_content_redelivery_harmless",
  "pull_state_off_list_mode",
  "pull_state_ok_after_off_bootstraps",
  "snapshot_since_held_cursor_older_resumes_from_it",
  "snapshot_since_server_position_older_replay_harmless",
  // Stage 3, stream-only (#raft-architecture:#67 §6.4, §6.2c): the list read is a bootstrap only.
  "stream_only_null_cursor_rereads_first_window_with_backoff",
  "stream_only_held_keeps_rows_and_totals_no_list_read",
  "stream_only_reset_bootstraps_with_held_since",
  "stream_only_reconnect_pulls_no_list_read",
  "stream_only_totals_absent_keeps_last",
  "stream_only_live_nudge_overwritten_by_totals",
  "stream_only_off_state_stays_list_mode",
  "stream_only_flag_off_returns_to_list_mode",
  "stream_only_pull_state_off_returns_to_list_mode",
  "stream_only_upsert_beyond_loaded_pages_held_until_paged",
  "stream_only_page_never_overwrites_stream_row",
  "stream_only_page_never_resurrects_deleted_row",
  "stream_only_own_mark_read_adjusts_totals_until_next_totals",
  "stream_only_own_action_failure_rolls_back",
  "stream_only_history_cutoff_totals_wait_for_pull",
  "stream_only_no_answer_past_held_bound_is_rows_unavailable",
  "stream_only_mark_all_read_zeroes_until_next_totals",
  "stream_only_bootstrap_drops_loaded_tail",
  "stream_only_null_cursor_pulls_other_entities_keeps_rereading",
  "stream_only_held_resets_no_answer_watchdog",
  "stream_only_filtered_view_rereads_on_unseen_row_5s",
  // §6.5 (15) (Tenny 9b4a2726, 47362d9e): a pull before the row's change repulls at 1/2/4 s and keeps the nudge.
  "stream_only_pull_before_row_change_repulls_and_keeps_nudge",
  // #raft-architecture:#67 class A (Lagoon): a read, persisted or held locally, never covers a live message above it.
  "read_then_newer_live_answer_at_old_position_keeps_it",
  "local_read_hold_does_not_cover_newer_live",
  "local_read_hold_covers_live_at_or_below_it",
  // #raft-architecture:#67: a joint row (seqs in another space): live messages placed by id, then createdAt (Tenny 9959d843), kept and read-held by id.
  "joint_row_keeps_live_unread_until_answer_carries_message_id",
  "joint_thread_takes_answer_with_more_replies",
  // #raft-architecture:#67 (Tenny 31826b2c point 2, dac8875c): the keep holds the live count only when a live raise counted.
  "joint_row_live_not_counted_keeps_message_takes_served_count",
  // #raft-architecture:#81 (Tenny option A, fd900748, 8e6dea96): a row re-read's answer behind the row judges the merged row, `_up_to_answer`.
  "inplace_check_answer_behind_match_up_to_answer",
  "inplace_check_answer_behind_judges_merged_drift",
];

/** Cases not agreed between the clients, kept visible until settled (README, "Not agreed yet"). None today. */
const PENDING: string[] = [];

test("the case schema compiles in strict mode", () => {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  assert.doesNotThrow(() => ajv.compile(schema as object));
});

test("every case is valid against the schema, its id is its file name, and checkpoints point at steps", () => {
  const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema as object);
  for (const { name, value } of cases) {
    assert.equal(validate(value), true, `${name}: ${JSON.stringify(validate.errors)}`);
    assert.equal(`${value.id}.json`, name);
    const checkpoints = [...(value.checkpoints ?? []), ...(value.decision?.candidates.flatMap((candidate) => candidate.checkpoints ?? []) ?? [])];
    for (const { afterStep, events } of checkpoints) {
      assert.ok(afterStep <= value.steps.length, `${name}: checkpoint after step ${afterStep} of ${value.steps.length}`);
      const act = value.steps[afterStep - 1]?.act;
      if (events !== undefined) assert.ok(act === "readState" || act === "readStateGone", `${name}: events after step ${afterStep}, a ${act}, not a fold`);
    }
  }
});

test("the named cases are there and agreed", () => {
  for (const id of REQUIRED) {
    assert.equal(cases.find(({ value }) => value.id === id)?.value.status, "agreed", id);
  }
});

test("each case not agreed yet names web's and the app's current behaviour", () => {
  for (const id of PENDING) {
    const value = cases.find((entry) => entry.value.id === id)?.value;
    assert.equal(value?.status, "pending-product-decision", id);
    const sides = value.decision!.candidates.flatMap((candidate) => candidate.currentBehaviourOf);
    assert.ok(sides.includes("web") && sides.includes("app"), `${id}: both sides' behaviour today`);
  }
});

test("the schema rejects what it should", () => {
  const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema as object);
  const position = cases.find(({ value }) => value.rule === "position")!.value;
  const predicate = cases.find(({ value }) => value.rule === "predicate" && value.status === "agreed")!.value;
  assert.equal(validate({ ...position, formatVersion: 2 }), false, "an unknown formatVersion");
  assert.equal(validate({ ...position, steps: [{ act: "teleport" }] }), false, "an unknown act");
  assert.equal(validate({ ...position, steps: [{ act: "read", seq: 101 }] }), false, "a seq as a JSON number");
  assert.equal(validate({ ...position, steps: [{ act: "read", seq: "0101" }] }), false, "a non-canonical seq");
  assert.equal(validate({ ...position, expect: { row: { unreadCount: 1 } } }), false, "a position case without reread");
  assert.equal(validate({ ...position, expect: { reread: false, verdict: { counts: true, mention: false } } }), false, "a verdict on a position case");
  assert.equal(validate({ ...position, steps: [{ act: "syncDelete", position: null, reason: "left" }] }), false, "a syncDelete on a position case");
  assert.equal(validate({ ...position, steps: [{ act: "localRead", seq: "1" }], checkpoints: [] }), true, "control: a localRead on a position case");
  assert.equal(validate({ ...position, rule: "sync_inbox_row", steps: [{ act: "localRead", seq: "1" }], checkpoints: [] }), false, "a localRead on a sync_inbox_row case");
  assert.equal(validate({ ...position, rule: "left_out", steps: [{ act: "localRead", seq: "1" }], checkpoints: [] }), false, "a localRead on a left_out case");
  const joint = cases.find(({ value }) => value.rule === "joint_live")!.value;
  const jointRow = { unreadCount: 0, hasMention: false, position: "1", mentionOnly: false, messageId: "m-1", messageAt: "2026-12-10T08:00:00.000Z" };
  assert.equal(validate({ ...joint, steps: [{ act: "wait", ms: 1 }, { act: "localRead", seq: "1", messageId: "m-1" }, { act: "answer", row: jointRow }], checkpoints: [] }), true, "control: joint_live wait, localRead, answer");
  assert.equal(validate({ ...position, steps: [{ act: "localRead", seq: "1", messageId: "m-1" }], checkpoints: [] }), false, "a messageId on a position case's localRead (joint_live only)");
  assert.equal(validate({ ...position, given: { row: jointRow } }), false, "a messageId on a position case's row (joint_live only)");
  assert.equal(validate({ ...position, steps: [{ act: "answer", row: jointRow }], checkpoints: [] }), false, "a messageId on a position case's answer (joint_live only)");
  assert.equal(validate({ ...position, expect: { row: { messageId: "m-1" }, reread: false } }), false, "a messageId in a position case's expectation (joint_live only)");
  assert.equal(validate({ ...joint, given: { row: position.given.row } }), false, "a joint_live row without its message id");
  assert.equal(validate({ ...joint, steps: [{ act: "liveMessage", seq: "2", counts: true, mentionsViewer: false }], checkpoints: [] }), false, "a joint_live live message without its id");
  assert.equal(validate({ ...joint, steps: [{ act: "answer", row: position.given.row }], checkpoints: [] }), false, "a joint_live answer without its message id");
  assert.equal(validate({ ...joint, steps: [{ act: "read", seq: "1" }], checkpoints: [] }), false, "a persisted read on a joint_live case");
  assert.equal(validate({ ...joint, expect: { row: { unreadCount: 1 }, reread: true } }), true, "control: reread on a joint_live case (a live message placed for a re-read)");
  assert.equal(validate({ ...joint, steps: [{ act: "liveMessage", seq: "2", messageId: "m-2", counts: true, mentionsViewer: false }], checkpoints: [] }), false, "a joint_live live message without its createdAt");
  assert.equal(validate({ ...joint, steps: [{ act: "liveMessage", seq: "2", messageId: "m-2", createdAt: null, counts: true, mentionsViewer: false }], checkpoints: [] }), true, "control: a joint_live live message with no time (null)");
  assert.equal(validate({ ...joint, steps: [{ act: "answer", row: { ...jointRow, messageAt: undefined } }], checkpoints: [] }), false, "a joint_live answer without its messageAt");
  assert.equal(validate({ ...position, given: { row: { ...position.given.row, messageAt: "2026-12-10T08:00:00.000Z" } } }), false, "a messageAt on a position case's row (joint_live only)");
  assert.equal(validate({ ...position, expect: { removed: true, reread: false } }), false, "removed on a position case");
  assert.equal(validate({ ...position, rule: "sync_inbox_row", steps: [{ act: "syncDelete", position: "1", reason: "gone" }] }), false, "an unknown delete reason");
  assert.equal(validate({ ...position, rule: "sync_inbox_row", steps: [{ act: "syncDelete", position: null, reason: "left" }], expect: { removed: true, reread: false } }), true, "control: a sync_inbox_row delete case");
  assert.equal(validate({ ...position, steps: [{ act: "leftOut", by: "firstWindow" }] }), false, "a leftOut on a position case");
  assert.equal(validate({ ...position, rule: "left_out", steps: [{ act: "leftOut", by: "page" }] }), false, "an unknown leftOut answer");
  assert.equal(validate({ ...position, rule: "left_out", steps: [{ act: "leftOut", by: "rowRead" }], expect: { removed: true, reread: false } }), true, "control: a left_out case");
  assert.equal(validate({ ...predicate, steps: [{ act: "read", seq: 1 }] }), false, "steps on a predicate case");
  assert.equal(validate({ ...predicate, expect: { reread: true } }), false, "a predicate case without a verdict");
  assert.equal(validate({ ...predicate, status: "pending-product-decision" }), false, "pending without a decision (and with expect)");
  const verdict = { counts: false, mention: false, moves: false };
  assert.equal(validate({ ...predicate, expect: { ...predicate.expect, flagOn: { people_activity_rows_v0: { verdict } } } }), true, "control: a flag-on verdict");
  assert.equal(validate({ ...predicate, expect: { ...predicate.expect, flagOn: { some_other_flag_v0: { verdict } } } }), false, "a flag-on verdict for a flag loaders do not drive");
  assert.equal(validate({ ...predicate, expect: { ...predicate.expect, flagOn: {} } }), false, "an empty flagOn");
  assert.equal(validate({ ...position, expect: { reread: false, flagOn: { people_activity_rows_v0: { verdict } } } }), false, "a flag-on verdict on a position case");
  const fold = cases.find(({ value }) => value.rule === "read_state_fold" && value.status === "agreed")!.value;
  assert.equal(validate({ ...position, steps: [{ act: "readState", readStateVersion: 1, maxReadSeq: "1" }] }), false, "a readState on a position case");
  assert.equal(validate({ ...position, checkpoints: [{ afterStep: 1, events: ["read"] }] }), false, "fold events on a position case");
  assert.equal(validate({ ...fold, steps: [{ act: "readState", readStateVersion: 1, maxReadSeq: 1 }] }), false, "a read state seq as a JSON number");
  assert.equal(validate({ ...fold, steps: [{ act: "readState", readStateVersion: 1, maxReadSeq: "1", markedUnread: false }] }), false, "markedUnread: false (absent means not marked)");
  assert.equal(validate({ ...fold, checkpoints: [{ afterStep: 1, events: ["forget"] }] }), false, "forget inside an event list");
  assert.equal(validate({ ...fold, expect: { reread: false } }), false, "reread on a fold case");
  assert.equal(validate({ ...fold, checkpoints: [{ afterStep: 1, events: "forget", row: { readSeq: null } }] }), true, "control: forget, read seq cleared");
  const pull = cases.find(({ value }) => value.rule === "sync_inbox_pull")!.value;
  const session = { cursor: "c1", rows: [] };
  assert.equal(validate({ ...pull, given: { session }, steps: [], checkpoints: [], expect: { session: { cursor: "c1" } } }), true, "control: a sync_inbox_pull case");
  assert.equal(validate({ ...pull, expect: { reread: false } }), false, "a sync_inbox_pull case without a session expectation");
  assert.equal(validate({ ...pull, given: { row: position.given.row } }), false, "a sync_inbox_pull case without given.session");
  assert.equal(validate({ ...pull, steps: [{ act: "read", seq: "1" }], checkpoints: [] }), false, "a row act on a sync_inbox_pull case");
  assert.equal(validate({ ...position, steps: [{ act: "snapshotFailed" }] }), false, "a sync_inbox_pull act on a position case");
  assert.equal(validate({ ...position, expect: { reread: false, session: { cursor: "c1" } } }), false, "a session expectation on a position case");
  assert.equal(validate({ ...pull, steps: [{ act: "pull", cursor: "c2", changes: [], inboxRows: { version: 1, state: "ok" } }], checkpoints: [] }), false, "inboxRows version 1");
  assert.equal(validate({ ...pull, steps: [{ act: "pull", cursor: "c2", changes: [], historyCutoff: "yesterday" }], checkpoints: [] }), false, "a historyCutoff that is not an ISO time");
  assert.equal(validate({ ...pull, steps: [{ act: "pull", cursor: "c2", changes: [{ op: "delete", id: "a", position: null, reason: "gone" }] }], checkpoints: [] }), false, "an unknown pull delete reason");
  const streamOnly = cases.find(({ value }) => value.rule === "sync_inbox_stream_only")!.value;
  assert.equal(validate({ ...streamOnly, given: { session }, steps: [{ act: "wait", ms: 1000 }], checkpoints: [], expect: { session: { caughtUp: true } } }), true, "control: a sync_inbox_stream_only case");
  assert.equal(validate({ ...pull, steps: [{ act: "wait", ms: 1000 }], checkpoints: [] }), false, "a stream-only act on a sync_inbox_pull case");
  assert.equal(validate({ ...position, steps: [{ act: "pullFailed" }] }), false, "a stream-only act on a position case");
  assert.equal(validate({ ...streamOnly, steps: [{ act: "ownAction", action: "markRead" }], checkpoints: [] }), false, "an own action on one row without its id");
  assert.equal(validate({ ...streamOnly, steps: [{ act: "ownAction", action: "markAllRead", id: "a" }], checkpoints: [] }), false, "markAllRead with an id");
  assert.equal(validate({ ...streamOnly, steps: [{ act: "trigger", trigger: "timer" }], checkpoints: [] }), false, "an unknown trigger");
  assert.equal(validate({ ...streamOnly, steps: [{ act: "pull", cursor: "c2", changes: [], inboxRows: { version: 2, state: "ok", streamOnly: "yes" } }], checkpoints: [] }), false, "a streamOnly that is not a boolean");
  assert.equal(validate({ ...streamOnly, steps: [], checkpoints: [], expect: { session: { filteredView: {} } } }), false, "an empty filteredView expectation");
  const inPlace = cases.find(({ value }) => value.rule === "inplace_check")!.value;
  const behindCheck = { result: "match_up_to_answer", outcome: "noop", answerBehind: true, merged: { unreadCount: 1, position: "101" }, afterUpToAnswer: false, reported: "always" };
  assert.equal(validate({ ...inPlace, checkpoints: [], expect: { checks: [behindCheck] } }), true, "control: an inplace_check case");
  assert.equal(validate({ ...inPlace, checkpoints: [], expect: { row: { unreadCount: 1 } } }), false, "an inplace_check case without checks");
  assert.equal(validate({ ...inPlace, checkpoints: [], expect: { checks: [], reread: true } }), false, "reread on an inplace_check case");
  assert.equal(validate({ ...inPlace, checkpoints: [], expect: { checks: [{ ...behindCheck, merged: undefined }] } }), false, "answerBehind without the merged row");
  assert.equal(validate({ ...inPlace, checkpoints: [], expect: { checks: [{ ...behindCheck, answerBehind: false }] } }), false, "a merged row without answerBehind");
  assert.equal(validate({ ...inPlace, checkpoints: [], expect: { checks: [{ ...behindCheck, result: "order_up_to_answer" }] } }), false, "an order drift on a row re-read's check");
  assert.equal(validate({ ...inPlace, checkpoints: [], expect: { checks: [{ ...behindCheck, reported: "never" }] } }), false, "an unknown reported");
  assert.equal(validate({ ...inPlace, checkpoints: [], expect: { checks: [{ ...behindCheck, outcome: undefined }] } }), false, "a check without its outcome");
  assert.equal(validate({ ...inPlace, steps: [{ act: "syncDelete", position: null, reason: "left" }], checkpoints: [], expect: { checks: [] } }), false, "a syncDelete on an inplace_check case");
  assert.equal(validate({ ...position, expect: { reread: false, checks: [] } }), false, "checks on a position case");
  assert.equal(validate({ ...position, checkpoints: [{ afterStep: 1, checks: [] }] }), false, "checks in a position case's checkpoint");
});

for (const { value } of cases) {
  if (value.status !== "agreed") {
    test.skip(`${value.id} (skipped: not agreed yet: ${value.decision?.question})`, () => {});
    continue;
  }
  if (value.rule === "read_state_fold") {
    test.skip(`${value.id} (skipped: the fold is each client's; web and app loaders run it)`, () => {});
    continue;
  }
  test(`${value.id} holds for the shared rule`, () => runActivityRowCase(value));
}
