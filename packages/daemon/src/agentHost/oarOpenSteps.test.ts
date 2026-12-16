// #proj-raft-computer:#151: OAR's open steps as bounded trace attributes, and
// the Antigravity list timeout trial's cohort and options (oarOpenSteps.ts).
//
// RED proof: without oarOpenSteps.ts none of this exists (the module and the
// host's use of it were added together; reverting the source fails the import).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { OpenStep } from "@botiverse/oar";
import {
  ANTIGRAVITY_TRIAL_LIST_PAGE_TIMEOUT_MS,
  OPEN_STEPS_MAX_CHARS,
  OPEN_STEPS_MAX_STEPS,
  encodeOpenSteps,
  listTimeoutCohort,
  openSessionOptions,
  openStepAttrs,
  openStepTraceAttrs,
} from "./oarOpenSteps";

const step = (method: OpenStep["method"], outcome: OpenStep["outcome"], durationMs: number, extra: Partial<OpenStep> = {}): OpenStep =>
  ({ seq: 0, method, outcome, durationMs, ...extra });

const resumeSteps: OpenStep[] = [
  step("prepare", "success", 411.6),
  step("initialize", "success", 803),
  step("session/list", "success", 1_200, { page: 1, count: 50, hasNextCursor: true, timeoutMs: 30_000 }),
  step("session/list", "timed_out", 30_001, { page: 2, timeoutMs: 30_000, errorClass: "timeout" }),
];

test("open_steps is method[#page]:outcome:ms in order, durations rounded", () => {
  assert.equal(
    encodeOpenSteps(resumeSteps),
    "prepare:success:412,initialize:success:803,session/list#1:success:1200,session/list#2:timed_out:30001",
  );
});

test(`open_steps keeps at most ${OPEN_STEPS_MAX_STEPS} steps and says how many it cut`, () => {
  // Short tokens (~20 characters), so the step cap binds before the character cap.
  const many = Array.from({ length: 30 }, (_, index) => step("session/list", "success", index));
  const encoded = encodeOpenSteps(many);
  assert.ok(encoded.length < OPEN_STEPS_MAX_CHARS);
  assert.equal(encoded.split(",").length, OPEN_STEPS_MAX_STEPS + 1);
  assert.ok(encoded.endsWith(",session/list:success:23,+6"), encoded);
  assert.ok(encoded.startsWith("session/list:success:0,"));
});

test(`open_steps never exceeds ${OPEN_STEPS_MAX_CHARS} characters, its +N included`, () => {
  // Each token is ~46 characters: 24 of them would be > 1000.
  const long = Array.from({ length: 24 }, (_, index) => step("session/set_config_option", "timed_out", 123_456_789, { page: index }));
  const encoded = encodeOpenSteps(long);
  assert.ok(encoded.length <= OPEN_STEPS_MAX_CHARS, String(encoded.length));
  const match = /,\+(\d+)$/.exec(encoded);
  assert.ok(match, encoded);
  const kept = encoded.split(",").length - 1;
  assert.equal(kept + Number(match[1]), 24, "kept + cut = all");
});

test("per-method sums, list pages, last valid page count, slowest and first failed step", () => {
  const steps: OpenStep[] = [
    ...resumeSteps,
    step("session/list", "success", 500, { page: 3, count: 7, hasNextCursor: false, timeoutMs: 60_000 }),
    step("session/resume", "success", 900),
    step("session/set_config_option", "success", 40, { rpcMs: 30, confirmationMs: 10 }),
    step("session/set_config_option", "success", 60),
  ];
  assert.deepEqual(openStepAttrs(steps), {
    open_steps: encodeOpenSteps(steps),
    open_step_count: 8,
    open_prepare_ms: 412,
    open_initialize_ms: 803,
    open_list_ms: 31_701,
    open_list_pages: 3,
    open_list_count: 7,
    open_list_timeout_ms: 60_000,
    open_resume_ms: 900,
    open_config_ms: 100,
    open_slowest_step: "session/list",
    open_failed_step: "session/list:timed_out",
    open_failed_error_class: "timeout",
  });
});

test("no step reported: no attribute; a fresh open has no list fields", () => {
  assert.deepEqual(openStepAttrs([]), {});
  assert.deepEqual(openStepAttrs(null), {});
  assert.deepEqual(openStepAttrs([step("prepare", "success", 5), step("initialize", "success", 9), step("session/new", "error", 3, { errorClass: "process_exit" })]), {
    open_steps: "prepare:success:5,initialize:success:9,session/new:error:3",
    open_step_count: 3,
    open_prepare_ms: 5,
    open_initialize_ms: 9,
    open_new_ms: 3,
    open_slowest_step: "initialize",
    open_failed_step: "session/new:error",
    open_failed_error_class: "process_exit",
  });
});

test("one call: plain names; a later call: the first failed call under first_ and the latest plain; a carried call alone: first_ only", () => {
  const first = [step("prepare", "success", 1), step("initialize", "timed_out", 2)];
  const later = [step("prepare", "success", 3), step("initialize", "success", 4), step("session/new", "error", 5)];
  assert.deepEqual(openStepTraceAttrs({ first: null, last: null }), {});
  assert.deepEqual(openStepTraceAttrs({ first, last: first }), openStepAttrs(first));
  const both = openStepTraceAttrs({ first, last: later });
  assert.deepEqual(both, { ...openStepAttrs(first, "first_"), ...openStepAttrs(later) });
  assert.equal(both.first_open_steps, "prepare:success:1,initialize:timed_out:2");
  assert.equal(both.first_open_failed_step, "initialize:timed_out");
  assert.equal(both.open_steps, "prepare:success:3,initialize:success:4,session/new:error:5");
  assert.equal(both.open_failed_step, "session/new:error");
  // A start retried as a fresh session that failed before its own open: the carried call never reads as its own.
  assert.deepEqual(openStepTraceAttrs({ first, last: null }), openStepAttrs(first, "first_"));
});

test("the cohort is sha256(agentId)'s first byte parity: stable, and both arms occur", () => {
  const ids = Array.from({ length: 200 }, (_, index) => `agent-${index}`);
  for (const id of ids) {
    const expected = createHash("sha256").update(id).digest()[0]! % 2 === 0 ? "treatment" : "control";
    assert.equal(listTimeoutCohort(id), expected, id);
    assert.equal(listTimeoutCohort(id), listTimeoutCohort(id));
  }
  const treatment = ids.filter((id) => listTimeoutCohort(id) === "treatment").length;
  assert.ok(treatment > 60 && treatment < 140, `roughly half: ${treatment}/200`);
});

test("open options: onOpenStep always; 60 s list pages only on an Antigravity resume in the treatment", () => {
  const onOpenStep = () => {};
  const resume = { cwd: "/w", resume: "s-1" };
  const withBudget = openSessionOptions(resume, { runtimeId: "antigravity", cohort: "treatment", onOpenStep });
  assert.equal(withBudget.resumeCwdPageTimeoutMs, ANTIGRAVITY_TRIAL_LIST_PAGE_TIMEOUT_MS);
  assert.equal(withBudget.resumeCwdPageTimeoutMs, 60_000);
  assert.equal(withBudget.telemetry?.onOpenStep, onOpenStep);
  assert.equal(withBudget.resume, "s-1");
  for (const [runtimeId, cohort, options] of [
    ["antigravity", "control", resume],
    ["antigravity", null, resume],
    // A fresh open (a retry as a fresh session included): stripped even if set.
    ["antigravity", "treatment", { cwd: "/w", resumeCwdPageTimeoutMs: 60_000 }],
    // Another runtime refuses the option: never passed.
    ["codex", "treatment", { ...resume, resumeCwdPageTimeoutMs: 60_000 }],
    ["opencode", "treatment", resume],
  ] as const) {
    const out = openSessionOptions(options, { runtimeId, cohort, onOpenStep });
    assert.equal("resumeCwdPageTimeoutMs" in out, false, `${runtimeId} ${cohort} ${JSON.stringify(options)}`);
    assert.equal(out.telemetry?.onOpenStep, onOpenStep);
  }
});
