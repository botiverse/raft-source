// The Activity Done contract cases (contract-cases/activity-done/, README
// there): every case file is valid against case.schema.json, its id is its
// file name, its checkpoints point at steps, and the named cases are there.
// The rules are each client's (web's store, the app's), not a shared
// function, so web runs every case
// (packages/web/tests/contractCases.activityDone.test.ts) and the app its
// vendored copy.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

type DoneCase = {
  id: string;
  rule: "done_request" | "remote_done" | "done_frontier_hold";
  status: "agreed" | "pending-product-decision";
  given: Record<string, unknown>;
  steps: { act: string; atMs?: number }[];
  checkpoints?: { afterStep: number; shown?: boolean }[];
  expect?: Record<string, unknown>;
  decision?: { candidates: { currentBehaviourOf: string[]; checkpoints?: { afterStep: number; shown?: boolean }[]; expect: Record<string, unknown> }[] };
};

const dir = fileURLToPath(new URL("../contract-cases/activity-done/", import.meta.url));
const schema: unknown = JSON.parse(readFileSync(join(dir, "case.schema.json"), "utf8"));
const files = readdirSync(join(dir, "cases")).filter((name) => name.endsWith(".json")).sort();
const cases = files.map((name) => ({ name, value: JSON.parse(readFileSync(join(dir, "cases", name), "utf8")) as DoneCase }));

/** One per web/app pair this set was written for (Sync Core 1A). */
const REQUIRED = [
  // slock markDone ↔ mobile#3247
  "done_request_channel_storage_frontier",
  "done_request_thread_storage_frontier",
  "done_request_legacy_row_no_seq",
  "done_request_null_frontier_sends_nothing",
  // slock applyRemoteDone ↔ mobile#4187
  "remote_done_equal_frontier_removes",
  "remote_done_lexicographic_trap_removes",
  "remote_done_newer_activity_keeps",
  "remote_done_cannot_tell_no_rows",
  // slock#17912 ↔ mobile#6351
  "frontier_hold_same_frontier_hidden_then_cap",
  "frontier_hold_lower_seq_shows",
  "frontier_hold_live_releases_quiet_does_not",
  "frontier_hold_older_server_no_hold",
];

test("the case schema compiles in strict mode", () => {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  assert.doesNotThrow(() => ajv.compile(schema as object));
});

test("every case is valid against the schema, its id is its file name, and its steps and checkpoints are in order", () => {
  const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema as object);
  assert.ok(cases.length > 0, `no cases in ${dir}`);
  for (const { name, value } of cases) {
    assert.equal(validate(value), true, `${name}: ${JSON.stringify(validate.errors)}`);
    assert.equal(`${value.id}.json`, name);
    const checkpoints = [...(value.checkpoints ?? []), ...(value.decision?.candidates.flatMap((candidate) => candidate.checkpoints ?? []) ?? [])];
    for (const { afterStep, shown } of checkpoints) {
      assert.ok(afterStep <= value.steps.length, `${name}: checkpoint after step ${afterStep} of ${value.steps.length}`);
      // A press and its write are one store call on web: nothing is observable between them.
      assert.notEqual(value.steps[afterStep - 1]!.act, "markDone", `${name}: a checkpoint between markDone and its write`);
      if (shown !== undefined) assert.equal(value.steps[afterStep - 1]!.act, "answer", `${name}: shown after a step that is not an answer`);
    }
    if (value.rule !== "done_frontier_hold") continue;
    // The clock only runs forward, and a write follows its press.
    value.steps.forEach((step, index) => {
      if (index > 0) assert.ok(step.atMs! >= value.steps[index - 1]!.atMs!, `${name}: step ${index + 1} goes back in time`);
      const write = step.act === "writeCommits" || step.act === "writeFails";
      assert.equal(write, value.steps[index - 1]?.act === "markDone", `${name}: step ${index + 1}: a write right after each markDone, and only there`);
      if (step.act === "markDone") assert.ok(["writeCommits", "writeFails"].includes(value.steps[index + 1]?.act ?? ""), `${name}: step ${index + 1}: markDone without its write`);
    });
    for (const expect of [value.expect, ...(value.decision?.candidates.map((candidate) => candidate.expect) ?? [])]) {
      if (expect?.shown !== undefined) assert.equal(value.steps.at(-1)!.act, "answer", `${name}: expect.shown needs an answer last`);
    }
  }
});

test("the named cases are there and agreed", () => {
  for (const id of REQUIRED) {
    assert.equal(cases.find(({ value }) => value.id === id)?.value.status, "agreed", id);
  }
});

test("the schema rejects what it should", () => {
  const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema as object);
  const pick = (id: string) => cases.find(({ value }) => value.id === id)!.value;
  const request = pick("done_request_channel_storage_frontier");
  const remote = pick("remote_done_equal_frontier_removes");
  const hold = pick("frontier_hold_same_frontier_hidden_then_cap");
  assert.equal(validate({ ...request, formatVersion: 2 }), false, "an unknown formatVersion");
  assert.equal(validate({ ...request, given: { row: { kind: "channel", id: "c", doneFrontierSeq: 120 } } }), false, "a seq as a JSON number");
  assert.equal(validate({ ...request, given: { row: { kind: "task", id: "c" } } }), false, "an unknown row kind");
  assert.equal(validate({ ...request, expect: { request: { method: "POST", path: "/api/channels/inbox/done", body: { channelId: "c", throughActivitySeq: "1", frontierSpace: "display" } } } }), false, "a frontier space other than storage");
  assert.equal(validate({ ...request, steps: [{ act: "markDone", atMs: 0 }] }), false, "steps on a done_request case");
  assert.equal(validate({ ...request, expect: { request: { method: "POST", path: "/api/channels/threads/done", body: { channelId: "c" } } } }), false, "a thread endpoint with a channelId");
  assert.equal(validate({ ...request, expect: { request: { method: "POST", path: "/api/channels/inbox/done", body: {} } } }), false, "a Done write without its conversation");
  assert.equal(validate({ ...request, expect: { request: { method: "POST", path: "/api/channels/inbox/done", body: { channelId: "c", throughActivitySeq: "1" } } } }), false, "a seq without its frontier space");
  const decision = (expect: unknown) => ({ question: "q", owner: "o", candidates: [{ id: "a", summary: "a", currentBehaviourOf: ["web"], expect }, { id: "b", summary: "b", currentBehaviourOf: ["app"], expect }] });
  const { expect: _expect, ...pending } = { ...remote, status: "pending-product-decision" };
  assert.equal(validate({ ...pending, decision: decision({ outcome: "removed" }) }), true, "control: a remote_done case not agreed yet");
  assert.equal(validate({ ...pending, decision: decision({ shown: true }) }), false, "a hold expectation on a remote_done candidate");
  assert.equal(validate({ ...remote, expect: { outcome: "gone" } }), false, "an unknown remote outcome");
  assert.equal(validate({ ...remote, steps: [{ act: "syncConversation" }] }), false, "a sync change with nothing in it");
  assert.equal(validate({ ...remote, steps: [...remote.steps, ...remote.steps] }), false, "two sync changes");
  assert.equal(validate({ ...hold, steps: [{ act: "markDone" }] }), false, "a hold step without atMs");
  assert.equal(validate({ ...hold, steps: [{ act: "teleport", atMs: 0 }] }), false, "an unknown act");
  assert.equal(validate({ ...hold, expect: { hold: "sometimes" } }), false, "an unknown hold");
  assert.equal(validate({ ...hold, expect: {} }), false, "an empty expectation");
  assert.equal(validate({ ...hold, checkpoints: [{ afterStep: 1 }] }), false, "a checkpoint that asserts nothing");
  assert.equal(validate({ ...hold, expect: { outcome: "removed" } }), false, "a remote outcome on a hold case");
});
