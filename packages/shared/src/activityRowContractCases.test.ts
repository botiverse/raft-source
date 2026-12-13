// The Activity row contract cases (contract-cases/activity-row/, README there):
// every case file is valid against case.schema.json, and every agreed case
// holds for the shared rule (reduceActivityRow, activityLiveUnread,
// applySyncInboxRowChange for sync_inbox_row deletes, reduceInboxRowsPull for
// sync_inbox_pull). read_state_fold cases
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
