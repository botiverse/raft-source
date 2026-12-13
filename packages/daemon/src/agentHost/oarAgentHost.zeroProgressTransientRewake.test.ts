import assert from "node:assert/strict";
import type { FailureClass } from "@botiverse/oar";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import { ProviderLimitLedger, providerLimitCredentialKey } from "../providerLimitLedger";
import { harness, makeConfig, message, request, sleep, until, withFailure, type Harness } from "../testing/oarAgentHostHarness";

const enabledRequest = () => request({ config: makeConfig({ transientFailureAutoRewake: true }) });

async function rewakeHarness(
  failure: FailureClass,
  turn: (scripted: ScriptedTurn, index: number) => void | Promise<void>,
  depsExtra: Partial<NonNullable<Parameters<typeof harness>[0]>["deps"]> = {},
): Promise<Harness> {
  let index = 0;
  return harness({
    turn: async (scripted) => {
      index += 1;
      await turn(scripted, index);
    },
    wrapSession: (session) => withFailure(session, failure),
    deps: {
      providerLimitBackoff: { baseMs: 25, jitterRatio: 0 },
      zeroProgressTransientRewake: { baseMs: 25, jitterRatio: 0 },
      ...depsExtra,
    },
  });
}

test("#triage:#744 OAR re-wakes once after backoff on zero-progress transient failure and stops if the retry also fails", async () => {
  const h = await rewakeHarness("provider", async (turn, index) => {
    if (index === 1) {
      turn.say("ready");
      return;
    }
    throw new Error("503 Service Unavailable");
  });
  try {
    await h.host.start(enabledRequest());
    await until(() => h.inputs.length === 1, "startup turn ran");
    await sleep(30);

    await h.host.deliverMessage("agent-1", message("m-1", { content: "check deploy status" }), {});
    await until(() => h.inputs.length === 2, "delivered message started turn 2");
    await until(() => h.inputs.length === 3, "single automatic re-wake started turn 3 after backoff");
    assert.match(h.inputs[2]!, /\[Raft runtime recovery\]/);
    assert.match(h.inputs[2]!, /check deploy status/);

    // Turn 3 also failed -> must stop with NO 4th turn.
    await sleep(120);
    assert.equal(h.inputs.length, 3, "must not auto-rewake more than once per failed turn");
    assert.equal(h.events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.scheduled").length, 1);
    assert.equal(h.events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.fired" && e.attrs.outcome === "sent").length, 1);
  } finally {
    await h.cleanup();
  }
});

test("#triage:#744 OAR does not auto-rewake when a failed turn already emitted text or tool calls", async () => {
  const h = await rewakeHarness("provider", async (turn, index) => {
    if (index === 1) {
      turn.say("ready");
      return;
    }
    if (index === 2) {
      turn.say("partial reply");
      throw new Error("503 Service Unavailable");
    }
    await turn.tool("shell", "echo hi", () => "hi");
    throw new Error("503 Service Unavailable");
  });
  try {
    await h.host.start(enabledRequest());
    await until(() => h.inputs.length === 1, "startup turn ran");
    await sleep(30);

    await h.host.deliverMessage("agent-1", message("m-text", { content: "emit partial text" }), {});
    await until(() => h.inputs.length === 2, "turn 2 ran");
    await sleep(100);
    assert.equal(h.inputs.length, 2, "no auto-rewake after partial text output");

    await h.host.deliverMessage("agent-1", message("m-tool", { content: "run tool" }), {});
    await until(() => h.inputs.length === 3, "turn 3 ran");
    await sleep(100);
    assert.equal(h.inputs.length, 3, "no auto-rewake after tool call");
  } finally {
    await h.cleanup();
  }
});

test("#triage:#744 OAR does not auto-rewake on auth, quota, billing, model_refused, or plain unknown RuntimeError", async () => {
  for (const [failure, reason] of [
    ["auth", "401 Unauthorized: invalid api key"],
    ["quota", "Usage limit reached"],
    ["billing", "402 Payment Required: insufficient credits"],
    ["model_refused", "I cannot comply with that request"],
    ["unknown", "unexpected internal failure"],
  ] as const) {
    const h = await rewakeHarness(failure, async (turn, index) => {
      if (index === 1) {
        turn.say("ready");
        return;
      }
      throw new Error(reason);
    });
    try {
      await h.host.start(enabledRequest());
      await until(() => h.inputs.length === 1, `${failure}: startup turn ran`);
      await sleep(20);
      await h.host.deliverMessage("agent-1", message(`m-${failure}`, { content: `test ${failure}` }), {});
      await until(() => h.inputs.length === 2, `${failure}: delivered turn ran`);
      await sleep(100);
      assert.equal(h.inputs.length, 2, `${failure}: must not auto-rewake`);
    } finally {
      await h.cleanup();
    }
  }
});

test("#triage:#744 OAR cancels pending auto-rewake if a new message arrives during backoff", async () => {
  let index = 0;
  const h = await harness({
    turn: async (turn) => {
      index += 1;
      if (index === 1) {
        turn.say("ready");
        return;
      }
      if (index === 2) {
        throw new Error("Request timed out");
      }
      turn.say("answered follow-up");
    },
    wrapSession: (session) => withFailure(session, "unknown"),
    deps: {
      zeroProgressTransientRewake: { baseMs: 150, jitterRatio: 0 },
    },
  });
  try {
    await h.host.start(enabledRequest());
    await until(() => h.inputs.length === 1, "startup turn ran");
    await sleep(20);

    await h.host.deliverMessage("agent-1", message("m-first", { content: "first question" }), {});
    await until(
      () => h.events.some((e) => e.name === "daemon.agent.zero_progress_transient_rewake.scheduled"),
      "auto-rewake scheduled after timeout",
    );

    await h.host.deliverMessage("agent-1", message("m-second", { content: "second question" }), {});
    await until(() => h.inputs.length === 3, "new message woke the agent");
    await sleep(220);

    assert.equal(h.inputs.length, 3, "cancelled auto-rewake must not fire a duplicate turn");
    assert.equal(h.inputs.some((text) => text.includes("[Raft runtime recovery]")), false);
    assert.equal(
      h.events.some((e) => e.name === "daemon.agent.zero_progress_transient_rewake.cancelled" && e.attrs.cancel_reason === "incoming_message"),
      true,
    );
  } finally {
    await h.cleanup();
  }
});

test("#triage:#744 OAR interruptTurn cancels pending auto-rewake while idle during backoff", async () => {
  let index = 0;
  const h = await harness({
    turn: async (turn) => {
      index += 1;
      if (index === 1) {
        turn.say("ready");
        return;
      }
      throw new Error("Request timed out");
    },
    wrapSession: (session) => withFailure(session, "unknown"),
    deps: {
      zeroProgressTransientRewake: { baseMs: 150, jitterRatio: 0 },
    },
  });
  try {
    await h.host.start(enabledRequest());
    await until(() => h.inputs.length === 1, "startup turn ran");
    await sleep(20);

    await h.host.deliverMessage("agent-1", message("m-int", { content: "interrupted question" }), {});
    await until(
      () => h.events.some((e) => e.name === "daemon.agent.zero_progress_transient_rewake.scheduled"),
      "auto-rewake scheduled",
    );

    const report = await h.host.interruptTurn("agent-1");
    assert.equal(report.outcome, "not_running");
    await sleep(220);

    assert.equal(h.inputs.length, 2, "interruptTurn during backoff must cancel pending auto-rewake");
    assert.equal(
      h.events.some((e) => e.name === "daemon.agent.zero_progress_transient_rewake.cancelled" && e.attrs.cancel_reason === "interrupted"),
      true,
    );
  } finally {
    await h.cleanup();
  }
});

test("#triage:#744 OAR transient_failure_auto_rewake flag is default off and toggles live via applyServerFeatures without restarting", async () => {
  const h = await rewakeHarness("provider", async (turn, index) => {
    if (index === 1) {
      turn.say("ready");
      return;
    }
    throw new Error("503 Service Unavailable");
  }, { zeroProgressTransientRewake: { baseMs: 120, jitterRatio: 0 } });
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "startup turn ran");
    await sleep(20);

    // Default off -> no auto-rewake scheduled.
    await h.host.deliverMessage("agent-1", message("m-off", { content: "flag off" }), {});
    await until(() => h.inputs.length === 2, "turn 2 ran");
    await sleep(160);
    assert.equal(h.inputs.length, 2, "default off must not auto-rewake");
    assert.equal(h.events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.scheduled").length, 0);

    // Enable live -> no session restart, next failure schedules auto-rewake.
    h.host.applyServerFeatures({ transientFailureAutoRewake: true });
    assert.equal(h.opened.length, 1, "enabling transientFailureAutoRewake must not restart session");

    await h.host.deliverMessage("agent-1", message("m-on", { content: "flag on" }), {});
    await until(
      () => h.events.some((e) => e.name === "daemon.agent.zero_progress_transient_rewake.scheduled"),
      "auto-rewake scheduled once flag turned on",
    );

    // Turn off live during backoff -> cancels pending timer with no restart.
    h.host.applyServerFeatures({});
    assert.equal(h.opened.length, 1, "disabling transientFailureAutoRewake must not restart session");
    await sleep(180);
    assert.equal(h.inputs.length, 3, "cancelled auto-rewake must not fire after flag disabled");
    assert.equal(
      h.events.some((e) => e.name === "daemon.agent.zero_progress_transient_rewake.cancelled" && e.attrs.cancel_reason === "flag_disabled"),
      true,
    );
  } finally {
    await h.cleanup();
  }
});

test("#triage:#744 OAR reschedules auto-rewake once when provider limit extends past scheduled fire time and stops if the retry fails", async () => {
  const providerLimits = new ProviderLimitLedger();
  const h = await rewakeHarness("provider", async (turn, index) => {
    if (index === 1) {
      turn.say("ready");
      return;
    }
    throw new Error("503 Service Unavailable");
  }, {
    providerLimits,
    zeroProgressTransientRewake: { baseMs: 80, jitterRatio: 0 },
  });
  try {
    const startReq = enabledRequest();
    await h.host.start(startReq);
    await until(() => h.inputs.length === 1, "startup turn ran");
    await sleep(20);

    await h.host.deliverMessage("agent-1", message("m-ext", { content: "extended backoff ask" }), {});
    await until(
      () => h.events.some((e) => e.name === "daemon.agent.zero_progress_transient_rewake.scheduled"),
      "initial auto-rewake scheduled",
    );

    // Extend a transient rate limit on the same credential past the scheduled timer (> now + 500ms).
    const now = Date.now();
    providerLimits.record(
      providerLimitCredentialKey("agent-1", startReq.config),
      {
        attempts: 1,
        reason: "rate_limited",
        providerLimitKind: "transient_rate_limit",
        untilMs: now + 700,
        recordedAtMs: now,
      },
      { host: "daemon" },
    );

    await until(
      () => h.events.some((e) => e.name === "daemon.agent.zero_progress_transient_rewake.rescheduled"),
      "auto-rewake rescheduled when provider limit extended",
    );
    assert.equal(h.inputs.length, 2, "must not fire before extended rate limit ends");

    // Once the extended limit expires, the single recovery wake runs.
    await until(() => h.inputs.length === 3, "rescheduled recovery wake fired once");
    assert.match(h.inputs[2]!, /\[Raft runtime recovery\]/);
    assert.match(h.inputs[2]!, /extended backoff ask/);

    // Retried turn also failed -> must stop with no 4th turn.
    await sleep(160);
    assert.equal(h.inputs.length, 3, "must not re-wake a second time after rescheduled retry fails");
    assert.equal(h.events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.scheduled").length, 1);
    assert.equal(h.events.filter((e) => e.name === "daemon.agent.zero_progress_transient_rewake.rescheduled").length, 1);
  } finally {
    await h.cleanup();
  }
});
