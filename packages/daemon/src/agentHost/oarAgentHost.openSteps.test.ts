// #proj-raft-computer:#151: the OAR host asks OAR for each open's steps
// (`telemetry.onOpenStep`, OAR 0.154.0) on every runtime and traces them on
// `daemon.agent.oar.started` (the call that opened) and `.fallback` (the first
// failed call, and the later call when one ran, `first_` prefixed). Behind
// `oar_antigravity_list_timeout_trial_v0`, half the Antigravity agents (by
// agent id) resume with a 60 s `session/list` page budget, and every
// Antigravity resume records its `list_timeout_cohort`.
//
// RED proof: with the host's change reverted, no open gets `telemetry` or
// `resumeCwdPageTimeoutMs`, and neither event carries these attributes.

import assert from "node:assert/strict";
import type { OpenStep, SessionOptions } from "@botiverse/oar";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { harness, makeConfig, request } from "../testing/oarAgentHostHarness";
import type { OarAgentHostDeps } from "./oarAgentHost";
import { antigravityOarLaunch } from "./oarAntigravityLaunch";
import { listTimeoutCohort } from "./oarOpenSteps";

const step = (seq: number, method: OpenStep["method"], outcome: OpenStep["outcome"], durationMs: number, extra: Partial<OpenStep> = {}): OpenStep =>
  ({ seq, method, outcome, durationMs, ...extra });

const antigravityPrepare: OarAgentHostDeps["prepareLaunch"] = async (ctx) => antigravityOarLaunch(ctx, { command: "/usr/local/bin/agy", env: {} }, {});
const antigravityConfig = (overrides: Parameters<typeof makeConfig>[0] = {}) => makeConfig({ runtime: "antigravity", ...overrides });

/** OAR's `ResumeCwdError` `not_listed`: the start retries as a fresh session. */
const notListed = () => Object.assign(new Error("cannot confirm the saved directory of session driver-1"), {
  name: "UnsupportedOptionError", option: "cwd", reason: "not_listed", sessionId: "driver-1", requestedCwd: "/work/agent-1",
});

/** Agent ids in each arm of the trial (sha256 parity). */
const TREATMENT = ["agent-1", "agent-2", "agent-3", "agent-4", "agent-5"].find((id) => listTimeoutCohort(id) === "treatment")!;
const CONTROL = ["agent-1", "agent-2", "agent-3", "agent-4", "agent-5"].find((id) => listTimeoutCohort(id) === "control")!;

/** Every open's options as the host passed them; each call reports `steps(n)` and then opens or throws per `outcome(n)`. */
function scriptedOpens(script: {
  steps: (n: number, options: SessionOptions) => OpenStep[];
  outcome?: (n: number, options: SessionOptions) => Error | null;
}) {
  const runtime = scriptedRuntime({ turn: (turn) => { turn.say("ok"); } });
  const options: SessionOptions[] = [];
  const openSession: NonNullable<OarAgentHostDeps["openSession"]> = async (launch) => {
    options.push(launch.options);
    const n = options.length;
    for (const reported of script.steps(n, launch.options)) launch.options.telemetry?.onOpenStep?.(reported);
    const failure = script.outcome?.(n, launch.options) ?? null;
    if (failure) throw failure;
    const { telemetry: _telemetry, resumeCwdPageTimeoutMs: _budget, ...rest } = launch.options;
    return runtime.session({ kind: "available", via: "bundled" }, rest);
  };
  return { options, openSession };
}

test("oar.started carries the steps of the call that opened, with per-method sums (any runtime)", async () => {
  const opens = scriptedOpens({
    steps: () => [
      step(1, "prepare", "success", 412),
      step(2, "initialize", "success", 803),
      step(3, "session/new", "success", 1_500),
      step(4, "session/set_config_option", "success", 70, { rpcMs: 50, confirmationMs: 20 }),
    ],
  });
  const h = await harness({ deps: { openSession: opens.openSession } });
  try {
    assert.deepEqual(await h.host.start(request()), { kind: "started" });
    assert.equal(typeof opens.options[0]?.telemetry?.onOpenStep, "function", "Grok's open asks for its steps");
    assert.equal("resumeCwdPageTimeoutMs" in opens.options[0]!, false, "never for another runtime");
    const event = h.events.find((e) => e.name === "daemon.agent.oar.started");
    assert.ok(event);
    assert.equal(event.attrs.open_steps, "prepare:success:412,initialize:success:803,session/new:success:1500,session/set_config_option:success:70");
    assert.equal(event.attrs.open_step_count, 4);
    assert.equal(event.attrs.open_prepare_ms, 412);
    assert.equal(event.attrs.open_initialize_ms, 803);
    assert.equal(event.attrs.open_new_ms, 1_500);
    assert.equal(event.attrs.open_config_ms, 70);
    assert.equal(event.attrs.open_slowest_step, "session/new");
    assert.equal(event.attrs.open_failed_step, undefined);
    assert.equal(event.attrs.list_timeout_cohort, undefined);
    assert.equal(event.attrs.open_attempts, 1, "#19107's attributes stay");
  } finally {
    await h.cleanup();
  }
});

test("oar.fallback of a single failed call: its steps under the plain names", async () => {
  const opens = scriptedOpens({
    steps: () => [step(1, "prepare", "success", 100), step(2, "initialize", "timed_out", 60_000, { timeoutMs: 60_000, errorClass: "timeout" })],
    outcome: () => Object.assign(new Error("initialize timed out"), { name: "TimeoutError" }),
  });
  const h = await harness({ deps: { openSession: opens.openSession } });
  try {
    const outcome = await h.host.start(request());
    assert.equal(outcome.kind, "fallback");
    const event = h.events.find((e) => e.name === "daemon.agent.oar.fallback");
    assert.ok(event);
    assert.equal(event.attrs.open_steps, "prepare:success:100,initialize:timed_out:60000");
    assert.equal(event.attrs.open_failed_step, "initialize:timed_out");
    assert.equal(event.attrs.open_failed_error_class, "timeout");
    assert.equal(event.attrs.open_slowest_step, "initialize");
    assert.equal(Object.keys(event.attrs).some((key) => key.startsWith("first_")), false, "no later call: no first_ names");
  } finally {
    await h.cleanup();
  }
});

test("a refused Antigravity resume retried as a fresh session that also fails: the fallback keeps the first failed call (first_) and the retry's", async () => {
  const opens = scriptedOpens({
    steps: (n) => n === 1
      ? [
        step(1, "prepare", "success", 400),
        step(2, "initialize", "success", 800),
        step(3, "session/list", "success", 1_000, { page: 1, count: 50, hasNextCursor: true, timeoutMs: 60_000 }),
        step(4, "session/list", "success", 900, { page: 2, count: 12, hasNextCursor: false, timeoutMs: 60_000 }),
      ]
      : [step(1, "prepare", "success", 300), step(2, "initialize", "error", 50, { errorClass: "process_exit" })],
    outcome: (n) => (n === 1 ? notListed() : Object.assign(new Error("agy exited"), { name: "RuntimeExitedError" })),
  });
  const h = await harness({ deps: { prepareLaunch: antigravityPrepare, openSession: opens.openSession } });
  try {
    const outcome = await h.host.start(request({
      agentId: TREATMENT,
      config: antigravityConfig({ sessionId: "driver-1", oarAntigravityListTimeoutTrial: true }),
    }));
    assert.equal(outcome.kind, "fallback");
    assert.equal(opens.options.length, 2);
    assert.equal(opens.options[0]?.resume, "driver-1");
    assert.equal(opens.options[0]?.resumeCwdPageTimeoutMs, 60_000, "the treatment's resume gets 60 s pages");
    assert.equal(opens.options[1]?.resume, undefined);
    assert.equal("resumeCwdPageTimeoutMs" in opens.options[1]!, false, "the retry as a fresh session never gets it");
    const event = h.events.find((e) => e.name === "daemon.agent.oar.fallback");
    assert.ok(event);
    assert.equal(event.attrs.first_open_steps, "prepare:success:400,initialize:success:800,session/list#1:success:1000,session/list#2:success:900");
    assert.equal(event.attrs.first_open_list_ms, 1_900);
    assert.equal(event.attrs.first_open_list_pages, 2);
    assert.equal(event.attrs.first_open_list_count, 12);
    assert.equal(event.attrs.first_open_list_timeout_ms, 60_000);
    assert.equal(event.attrs.first_open_failed_step, undefined, "every step was ok; the open was still refused (not_listed)");
    assert.equal(event.attrs.open_steps, "prepare:success:300,initialize:error:50");
    assert.equal(event.attrs.open_failed_step, "initialize:error");
    assert.equal(event.attrs.open_failed_error_class, "process_exit");
    assert.equal(event.attrs.open_list_ms, undefined);
    assert.equal(event.attrs.list_timeout_cohort, "treatment", "the start began as an eligible resume");
  } finally {
    await h.cleanup();
  }
});

test("a refused Antigravity resume retried as a fresh session that opens: oar.started carries the fresh call, the refused resume's list under first_, and the cohort", async () => {
  const opens = scriptedOpens({
    steps: (n) => n === 1
      ? [step(1, "prepare", "success", 400), step(2, "initialize", "success", 800), step(3, "session/list", "success", 45_000, { page: 1, count: 3, hasNextCursor: false, timeoutMs: 60_000 })]
      : [step(1, "prepare", "success", 300), step(2, "initialize", "success", 700), step(3, "session/new", "success", 200)],
    outcome: (n) => (n === 1 ? notListed() : null),
  });
  const h = await harness({ deps: { prepareLaunch: antigravityPrepare, openSession: opens.openSession } });
  try {
    const outcome = await h.host.start(request({ agentId: TREATMENT, config: antigravityConfig({ sessionId: "driver-1", oarAntigravityListTimeoutTrial: true }) }));
    assert.deepEqual(outcome, { kind: "started" });
    assert.equal(opens.options[0]?.resumeCwdPageTimeoutMs, 60_000);
    assert.equal("resumeCwdPageTimeoutMs" in opens.options[1]!, false);
    const event = h.events.find((e) => e.name === "daemon.agent.oar.started");
    assert.ok(event);
    assert.equal(event.attrs.resumed, false);
    assert.equal(event.attrs.open_steps, "prepare:success:300,initialize:success:700,session/new:success:200");
    assert.equal(event.attrs.first_open_list_ms, 45_000, "the refused resume's list time is not lost");
    assert.equal(event.attrs.first_open_list_timeout_ms, 60_000);
    assert.equal(event.attrs.list_timeout_cohort, "treatment");
    await h.host.stopAgent(TREATMENT, { wait: true });
  } finally {
    await h.cleanup();
  }
});

test("a retry as a fresh session that fails before its own open: the carried resume stays under first_ only", async () => {
  const opens = scriptedOpens({
    steps: () => [step(1, "prepare", "success", 400), step(2, "session/list", "success", 900, { page: 1, count: 3, timeoutMs: 30_000 })],
    outcome: () => notListed(),
  });
  let prepares = 0;
  const h = await harness({
    deps: {
      openSession: opens.openSession,
      prepareLaunch: async (ctx) => {
        prepares += 1;
        if (prepares > 1) throw new Error("agy --version failed");
        return antigravityPrepare(ctx);
      },
    },
  });
  try {
    const outcome = await h.host.start(request({ agentId: CONTROL, config: antigravityConfig({ sessionId: "driver-1", oarAntigravityListTimeoutTrial: true }) }));
    assert.equal(outcome.kind, "fallback");
    assert.equal(opens.options.length, 1, "the fresh start never opened");
    const event = h.events.find((e) => e.name === "daemon.agent.oar.fallback");
    assert.ok(event);
    assert.equal(event.attrs.first_open_steps, "prepare:success:400,session/list#1:success:900");
    assert.equal(event.attrs.open_steps, undefined, "no open of its own");
    assert.equal(event.attrs.open_list_ms, undefined);
    assert.equal(event.attrs.list_timeout_cohort, "control");
  } finally {
    await h.cleanup();
  }
});

test("a Codex resume retried in place (in_use backoff) then opened: oar.started carries the call that opened, and the failed first call under first_", async () => {
  const opens = scriptedOpens({
    steps: (n) => (n === 1 ? [step(1, "prepare", "success", 10)] : [step(1, "prepare", "success", 20), step(2, "session/resume", "success", 30)]),
    outcome: (n) => (n === 1 ? Object.assign(new Error("thread busy"), { name: "SessionUnavailableError", reason: "in_use" }) : null),
  });
  const h = await harness({
    deps: {
      openSession: opens.openSession,
      codexResumeInUseBackoffMs: [1],
      prepareLaunch: async (ctx) => ({
        runtimeId: "codex",
        installation: { kind: "available", via: "bundled" },
        options: { cwd: ctx.workingDirectory, ...(ctx.config.sessionId ? { resume: ctx.config.sessionId } : {}) },
        busyDelivery: "now",
      }),
    },
  });
  try {
    const outcome = await h.host.start(request({
      agentId: TREATMENT,
      launchId: "launch-codex",
      config: makeConfig({ runtime: "codex", model: "gpt-5.4", sessionId: "thr_1", oarAntigravityListTimeoutTrial: true }),
    }));
    assert.deepEqual(outcome, { kind: "started" });
    assert.equal(opens.options.length, 2);
    assert.ok(opens.options.every((options) => !("resumeCwdPageTimeoutMs" in options)), "never for Codex");
    const event = h.events.find((e) => e.name === "daemon.agent.oar.started");
    assert.ok(event);
    assert.equal(event.attrs.open_steps, "prepare:success:20,session/resume:success:30");
    assert.equal(event.attrs.open_resume_ms, 30);
    assert.equal(event.attrs.first_open_steps, "prepare:success:10");
    assert.equal(event.attrs.first_open_prepare_ms, 10);
    assert.equal(event.attrs.list_timeout_cohort, undefined, "the trial is Antigravity's only");
    await h.host.stopAgent(TREATMENT, { wait: true });
  } finally {
    await h.cleanup();
  }
});

for (const arm of ["treatment", "control"] as const) test(`flag on, ${arm}: an Antigravity resume ${arm === "treatment" ? "passes 60 000 ms" : "passes nothing"} and records its cohort`, async () => {
  const agentId = arm === "treatment" ? TREATMENT : CONTROL;
  const opens = scriptedOpens({ steps: () => [step(1, "session/list", "success", 5, { page: 1, count: 1, timeoutMs: arm === "treatment" ? 60_000 : 30_000 })] });
  const h = await harness({ deps: { prepareLaunch: antigravityPrepare, openSession: opens.openSession } });
  try {
    const outcome = await h.host.start(request({ agentId, config: antigravityConfig({ sessionId: "agy-1", oarAntigravityListTimeoutTrial: true }) }));
    assert.deepEqual(outcome, { kind: "started" });
    assert.equal(opens.options[0]?.resume, "agy-1");
    if (arm === "treatment") assert.equal(opens.options[0]?.resumeCwdPageTimeoutMs, 60_000);
    else assert.equal("resumeCwdPageTimeoutMs" in opens.options[0]!, false);
    const event = h.events.find((e) => e.name === "daemon.agent.oar.started");
    assert.equal(event?.attrs.list_timeout_cohort, arm);
    assert.equal(event?.attrs.resumed, true);
    assert.equal(event?.attrs.open_list_timeout_ms, arm === "treatment" ? 60_000 : 30_000);
    await h.host.stopAgent(agentId, { wait: true });
  } finally {
    await h.cleanup();
  }
});

test("flag off: no Antigravity resume gets the budget, and no cohort is recorded", async () => {
  const opens = scriptedOpens({ steps: () => [] });
  const h = await harness({ deps: { prepareLaunch: antigravityPrepare, openSession: opens.openSession } });
  try {
    assert.deepEqual(await h.host.start(request({ agentId: TREATMENT, config: antigravityConfig({ sessionId: "agy-1" }) })), { kind: "started" });
    assert.equal("resumeCwdPageTimeoutMs" in opens.options[0]!, false);
    const event = h.events.find((e) => e.name === "daemon.agent.oar.started");
    assert.ok(event);
    assert.equal("list_timeout_cohort" in event.attrs, false);
    assert.equal("open_steps" in event.attrs, false, "no step reported: no step attributes");
    await h.host.stopAgent(TREATMENT, { wait: true });
  } finally {
    await h.cleanup();
  }
});

test("flag on: a fresh Antigravity open (no session to resume) gets no budget and no cohort", async () => {
  const opens = scriptedOpens({ steps: () => [step(1, "session/new", "success", 5)] });
  const h = await harness({ deps: { prepareLaunch: antigravityPrepare, openSession: opens.openSession } });
  try {
    assert.deepEqual(await h.host.start(request({ agentId: TREATMENT, config: antigravityConfig({ oarAntigravityListTimeoutTrial: true }) })), { kind: "started" });
    assert.equal("resumeCwdPageTimeoutMs" in opens.options[0]!, false);
    const event = h.events.find((e) => e.name === "daemon.agent.oar.started");
    assert.equal(event?.attrs.list_timeout_cohort, undefined);
    assert.equal(event?.attrs.open_steps, "session/new:success:5");
    await h.host.stopAgent(TREATMENT, { wait: true });
  } finally {
    await h.cleanup();
  }
});
