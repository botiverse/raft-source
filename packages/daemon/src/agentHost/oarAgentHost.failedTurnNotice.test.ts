import assert from "node:assert/strict";
import type { FailureClass } from "@botiverse/oar";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import type { AgentRetryTurnStartedFrame, AgentTurnFailedFrame } from "@botiverse/raft-shared";
import { ProviderLimitLedger } from "../providerLimitLedger";
import type { OarAgentHostDeps } from "./oarAgentHost";
import { harness, makeConfig, message, request, sleep, until, withFailure, type Harness } from "../testing/oarAgentHostHarness";

const STEERING_LAUNCH: OarAgentHostDeps["prepareLaunch"] = async (ctx) => ({
  runtimeId: "grok",
  installation: { kind: "available", via: "bundled" },
  options: { cwd: ctx.workingDirectory, systemPrompt: ctx.standingPrompt },
  busyDelivery: "now",
});

const CH1 = "22222222-2222-4222-8222-222222222222";
const CH2 = "33333333-3333-4333-8333-333333333333";
const M1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const M2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TURN_RETRY = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TURN_RETRY_2 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

function turnFailedFrames(h: Harness): AgentTurnFailedFrame[] {
  return h.framesOf("agent:turn_failed");
}

function retryStartedFrames(h: Harness): AgentRetryTurnStartedFrame[] {
  return h.framesOf("agent:retry_turn_started");
}

async function ftnHarness(
  failure: FailureClass,
  turn: (scripted: ScriptedTurn, index: number) => void | Promise<void>,
  extraDeps: Record<string, unknown> = {},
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
      ...extraDeps,
    },
  });
}

test("#proj-runtime:#139 OAR host emits agent:turn_failed after auto-rewake fails, respects flag gate, and skips aborted turns", async () => {
  const h = await ftnHarness("provider", async (turn, index) => {
    if (index === 1) {
      turn.say("ready");
      return;
    }
    throw new Error("503 Service Unavailable");
  });
  try {
    await h.host.start(request({
      config: makeConfig({ failedTurnNotice: true, transientFailureAutoRewake: true }),
    }));
    await until(() => h.inputs.length === 1, "startup turn ran");
    await sleep(30);

    await h.host.deliverMessage("agent-1", message("m-1", {
      channel_id: CH1,
      message_id: M1,
      content: "check deploy status",
    }), {});
    await until(() => h.inputs.length === 2, "turn 2 started");
    // Auto-rewake runs as turn 3 and also fails -> emits exactly 1 agent:turn_failed with original target.
    await until(() => h.inputs.length === 3, "auto-rewake turn 3 started");
    await until(() => turnFailedFrames(h).length === 1, "agent:turn_failed emitted after auto-rewake failed");

    const emitted = turnFailedFrames(h)[0]!;
    assert.equal(emitted.failureClass, "ProviderServerError");
    assert.equal(emitted.partialOutput, false);
    assert.deepEqual(emitted.targets, [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }]);
    assert.equal(JSON.stringify(emitted).includes("check deploy status"), false);

    // Disable flag live without restarting: subsequent failures emit no notice.
    h.host.applyServerFeatures({ failedTurnNotice: false, transientFailureAutoRewake: false });
    await h.host.deliverMessage("agent-1", message("m-2", {
      channel_id: CH1,
      message_id: M2,
      content: "flag off turn",
    }), {});
    await until(() => h.inputs.length === 4, "turn 4 ran");
    await sleep(60);
    assert.equal(turnFailedFrames(h).length, 1);
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#139 OAR host retryFailedTurn steers while busy, carries targets if that turn fails, and withholds ack when steer is unsupported", async () => {
  const releaseRef: { fn: (() => void) | null } = { fn: null };
  const steered: string[] = [];
  const h = await ftnHarness("provider", async (turn, index) => {
    if (index === 1) {
      turn.say("ready");
      return;
    }
    if (index === 2) {
      turn.say("partial output");
      throw new Error("503 Service Unavailable");
    }
    // Turn 3 (manual Retry on CH1): stay busy until released, then fail so we verify merged targets.
    await new Promise<void>((resolve) => { releaseRef.fn = resolve; });
    steered.push(...turn.steered);
    throw new Error("503 Service Unavailable");
  }, { prepareLaunch: STEERING_LAUNCH });
  try {
    await h.host.start(request({
      config: makeConfig({ failedTurnNotice: true, transientFailureAutoRewake: false }),
    }));
    await until(() => h.inputs.length === 1, "startup turn ran");
    await sleep(30);

    await h.host.deliverMessage("agent-1", message("m-partial", {
      channel_id: CH1,
      message_id: M1,
      content: "please analyze",
    }), {});
    await until(() => turnFailedFrames(h).length === 1, "partial-output failure emitted notice");
    assert.equal(turnFailedFrames(h)[0]!.partialOutput, true);

    const outcome1 = await h.host.retryFailedTurn("agent-1", {
      type: "agent:retry_turn",
      agentId: "agent-1",
      turnId: TURN_RETRY,
      targets: [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }],
      targetRefs: ["#general"],
      partialOutput: true,
    });
    assert.equal(outcome1, "started");
    await until(() => h.inputs.length === 3, "manual retry turn started");
    assert.match(h.inputs[2]!, /target: #general/);
    assert.match(h.inputs[2]!, /partial output/);
    assert.equal(retryStartedFrames(h).length, 1);
    assert.equal(retryStartedFrames(h)[0]!.turnId, TURN_RETRY);

    // While turn 3 is actively running on CH1, a busy retry targeting CH2 must steer + ack + merge CH2 into active targets.
    const outcome2 = await h.host.retryFailedTurn("agent-1", {
      type: "agent:retry_turn",
      agentId: "agent-1",
      turnId: TURN_RETRY_2,
      targets: [{ channelId: CH2, parentMessageId: null, triggerMessageIds: [M2] }],
      targetRefs: ["#random"],
      partialOutput: false,
    });
    assert.equal(outcome2, "steered");
    assert.equal(retryStartedFrames(h).length, 2);
    assert.equal(retryStartedFrames(h)[1]!.turnId, TURN_RETRY_2);

    // Now let turn 3 fail: verify the steer reached the running turn and agent:turn_failed includes BOTH CH1 and steered CH2.
    releaseRef.fn?.();
    await until(() => turnFailedFrames(h).length === 2, "failed busy turn emitted merged targets");
    assert.equal(steered.length, 1, "busy retry must steer into the running OAR turn");
    assert.match(steered[0]!, /target: #random/);
    assert.deepEqual(turnFailedFrames(h)[1]!.targets, [
      { channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] },
      { channelId: CH2, parentMessageId: null, triggerMessageIds: [M2] },
    ]);
  } finally {
    releaseRef.fn?.();
    await h.cleanup();
  }

  // When the runtime does NOT support steering, busy retry must return unsupported and emit NO ack.
  const releaseNoSteer: { fn: (() => void) | null } = { fn: null };
  const hNoSteer = await ftnHarness("provider", async (turn, index) => {
    if (index === 1) {
      turn.say("ready");
      return;
    }
    await new Promise<void>((resolve) => { releaseNoSteer.fn = resolve; });
    turn.say("done");
  });
  try {
    await hNoSteer.host.start(request({
      config: makeConfig({ failedTurnNotice: true, transientFailureAutoRewake: false }),
    }));
    await until(() => hNoSteer.inputs.length === 1, "startup turn ran");
    await sleep(30);
    await hNoSteer.host.deliverMessage("agent-1", message("m-busy", { channel_id: CH2, message_id: M2, content: "busy" }), {});
    await until(() => hNoSteer.inputs.length === 2, "turn 2 started");

    const outcome = await hNoSteer.host.retryFailedTurn("agent-1", {
      type: "agent:retry_turn",
      agentId: "agent-1",
      turnId: TURN_RETRY,
      targets: [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }],
      partialOutput: false,
    });
    assert.equal(outcome, "unsupported");
    assert.equal(retryStartedFrames(hNoSteer).length, 0, "must NOT ack when steer is unsupported");
  } finally {
    releaseNoSteer.fn?.();
    await hNoSteer.cleanup();
  }
});

test("#proj-runtime:#139 OAR host releases held failed-turn notice on shared_quota_exhausted", async () => {
  const ledger = new ProviderLimitLedger();
  const h = await ftnHarness("provider", async (turn, index) => {
    if (index === 1) {
      turn.say("ready");
      return;
    }
    throw new Error("503 Service Unavailable");
  }, {
    providerLimits: ledger,
    zeroProgressTransientRewake: { baseMs: 5_000, jitterRatio: 0 },
  });
  try {
    await h.host.start(request({
      config: makeConfig({ failedTurnNotice: true, transientFailureAutoRewake: true }),
    }));
    await until(() => h.inputs.length === 1, "startup turn ran");
    await sleep(30);

    await h.host.deliverMessage("agent-1", message("m-q", {
      channel_id: CH1,
      message_id: M1,
      content: "check quota",
    }), {});
    await until(() => h.inputs.length === 2, "turn 2 ran and armed auto-rewake");
    await sleep(40);
    assert.equal(turnFailedFrames(h).length, 0, "notice held while auto-rewake pending");

    // Another agent on the same shared credential records quota_exhausted -> cancels auto-rewake with shared_quota_exhausted and releases held notice.
    const now = Date.now();
    ledger.record(
      "shared:grok",
      { attempts: 1, reason: "rate_limited", untilMs: now + 30 * 60_000, providerLimitKind: "quota_exhausted", recordedAtMs: now },
      { host: "legacy", agentId: "other-agent" },
    );
    await until(() => turnFailedFrames(h).length === 1, "held notice released on shared_quota_exhausted");
    assert.deepEqual(turnFailedFrames(h)[0]!.targets, [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }]);
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#139 OAR host carries original targets when pending auto-rewake is superseded by another conversation", async () => {
  const h = await ftnHarness("provider", async (turn, index) => {
    if (index === 1) {
      turn.say("ready");
      return;
    }
    if (index === 2) {
      throw new Error("503 Service Unavailable");
    }
    // Superseding turn on CH2 produces partial output then fails -> must report BOTH CH1 and CH2.
    turn.say("partial");
    throw new Error("503 Service Unavailable");
  }, {
    zeroProgressTransientRewake: { baseMs: 5_000, jitterRatio: 0 },
  });
  try {
    await h.host.start(request({
      config: makeConfig({ failedTurnNotice: true, transientFailureAutoRewake: true }),
    }));
    await until(() => h.inputs.length === 1, "startup turn ran");
    await sleep(30);

    await h.host.deliverMessage("agent-1", message("m-first", {
      channel_id: CH1,
      message_id: M1,
      content: "first ask",
    }), {});
    await until(() => h.inputs.length === 2, "turn 2 ran and armed auto-rewake");
    await sleep(40);
    assert.equal(turnFailedFrames(h).length, 0, "notice held while auto-rewake pending");

    // Before the 5s auto-rewake fires, a message arrives from CH2 -> supersedes auto-rewake.
    await h.host.deliverMessage("agent-1", message("m-second", {
      channel_id: CH2,
      message_id: M2,
      content: "second ask",
    }), {});
    await until(() => h.inputs.length === 3, "superseding turn 3 ran");
    await until(() => turnFailedFrames(h).length === 1, "superseding failure emitted merged targets");
    assert.deepEqual(turnFailedFrames(h)[0]!.targets, [
      { channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] },
      { channelId: CH2, parentMessageId: null, triggerMessageIds: [M2] },
    ]);
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#139 OAR host STILL emits agent:turn_failed when a manual-retry turn exits mid-turn before turn_ended (even when auto-restarting)", async () => {
  let crashRetry!: () => void;
  let retryRunning!: () => void;
  const retryRunningPromise = new Promise<void>((resolve) => { retryRunning = resolve; });
  const crashRetryPromise = new Promise<void>((resolve) => { crashRetry = resolve; });
  const h = await ftnHarness("provider", async (turn, index) => {
    if (index === 1) {
      turn.say("ready");
      return;
    }
    if (index === 2) {
      retryRunning();
      await crashRetryPromise;
      turn.exit(1);
      return;
    }
    turn.say("restarted");
  });
  try {
    await h.host.start(request({
      config: makeConfig({ failedTurnNotice: true, transientFailureAutoRewake: false }),
    }));
    await until(() => h.inputs.length === 1, "startup turn ran");
    await sleep(30);

    const outcome = await h.host.retryFailedTurn("agent-1", {
      type: "agent:retry_turn",
      agentId: "agent-1",
      turnId: TURN_RETRY,
      targets: [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }],
      partialOutput: false,
    });
    assert.equal(outcome, "started");
    assert.equal(retryStartedFrames(h).length, 1);

    await retryRunningPromise;
    // Hold another message in pending so planExit plans an automatic restart after exit.
    await h.host.deliverMessage("agent-1", message("m-queued", {
      channel_id: CH2,
      message_id: M2,
      content: "queued behind retry",
    }), {});
    crashRetry();

    await until(() => turnFailedFrames(h).length === 1, "manual-retry crash emitted agent:turn_failed");
    assert.deepEqual(turnFailedFrames(h)[0]!.targets, [
      { channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] },
    ]);
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#139 round-2 QA (OAR host): immediate AuthError notice on credential_invalid hold, custom API key change restarts session instead of flushing to stale session, and temporary error keeps online status", async () => {
  let call = 0;
  let sessionStarts = 0;
  const sessionIndexByInput: Array<{ session: number; input: string }> = [];
  const h = await harness({
    turn: async (turn) => {
      call += 1;
      sessionIndexByInput.push({ session: sessionStarts, input: turn.input });
      if (call === 1) {
        turn.say("ready");
        return;
      }
      if (call === 2) {
        throw Object.assign(new Error("API Error: 500 Internal Server Error"), { failure: "provider" });
      }
      if (call === 3) {
        throw Object.assign(new Error("HTTP 401 invalid api key"), { failure: "auth" });
      }
      // If held delivery were mistakenly flushed into session 1 (old key), it would fail 401 again!
      if (sessionStarts === 1) {
        throw Object.assign(new Error("HTTP 401 invalid api key (stale session)"), { failure: "auth" });
      }
      turn.say("recovered");
    },
    wrapSession: (session) => {
      sessionStarts += 1;
      return session;
    },
  });
  const customConfig = (apiKey: string) => makeConfig({
    failedTurnNotice: true,
    transientFailureAutoRewake: false,
    envVars: { XAI_API_KEY: apiKey },
  });
  try {
    await h.host.start(request({ config: customConfig("sk-bad-1") }));
    await until(() => h.inputs.length === 1, "startup turn ran");
    await sleep(20);

    // 1. Temporary error with failedTurnNotice=true keeps status dot "online" (not "error").
    const beforeTempIdx = h.framesOf("agent:activity").length;
    await h.host.deliverMessage("agent-1", message("m-temp", { channel_id: CH1, message_id: M1, content: "temp err" }), {});
    await until(() => turnFailedFrames(h).length === 1, "temp error notice emitted");
    assert.equal(turnFailedFrames(h)[0]!.failureClass, "ProviderServerError");
    const tempActivities = h.framesOf("agent:activity").slice(beforeTempIdx);
    assert.equal(tempActivities.some((f) => f.activity === "error"), false, "temporary error on OAR must not turn status dot orange");
    assert.equal(
      tempActivities.some((f) => f.detailKind === "runtime_error" || f.runtimeError !== undefined),
      false,
      "temporary error on OAR must not emit detailKind=runtime_error or runtimeError diagnostic",
    );
    assert.equal(
      tempActivities.some((f) => f.entries?.some((e) => e.kind === "text" && e.text.includes("500 Internal Server Error"))),
      true,
      "temporary error on OAR must still log error detail to Activity Log",
    );

    // 2. AuthError records agent:<id> credential_invalid hold -> next message emits AuthError immediately while held.
    await h.host.deliverMessage("agent-1", message("m-auth-1", { channel_id: CH1, message_id: M2, content: "auth fail" }), {});
    await until(() => turnFailedFrames(h).length === 2, "initial AuthError emitted");
    assert.equal(turnFailedFrames(h)[1]!.failureClass, "AuthError");

    const M3 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    await h.host.deliverMessage("agent-1", message("m-held", { channel_id: CH2, message_id: M3, content: "held message" }), {});
    await until(() => turnFailedFrames(h).length === 3, "held delivery emits AuthError immediately");
    assert.equal(turnFailedFrames(h)[2]!.failureClass, "AuthError");
    assert.deepEqual(turnFailedFrames(h)[2]!.targets, [{ channelId: CH2, parentMessageId: null, triggerMessageIds: [M3] }]);

    // 3. Updating custom API key via applyConfig lifts agent:<id> hold AND restarts into session 2 rather than flushing into session 1.
    h.host.applyConfig("agent-1", customConfig("sk-fixed-2"), 2);
    await until(() => h.framesOf("agent:credential:restored").length === 1, "custom API key change released agent:<id> invalid hold");
    await until(() => sessionStarts === 2 && sessionIndexByInput.some((e) => e.session === 2), "restarted session 2 ran the held delivery");
    assert.equal(
      sessionIndexByInput.filter((e) => e.session === 1 && e.input.includes("held message")).length,
      0,
      "held message must NOT be flushed into stale session 1",
    );
    assert.equal(turnFailedFrames(h).length, 3, "restarted session 2 must succeed without re-locking on AuthError");
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#139 (OAR host): sticky model_unsupported emits exactly one ModelConfigError notice", async () => {
  let call = 0;
  const h = await harness({
    turn: async (turn) => {
      call += 1;
      if (call === 1) {
        turn.say("ready");
        return;
      }
      throw Object.assign(
        new Error("There's an issue with the selected model (nonexistent-model-xyz). It may not exist or you may not have access to it."),
        { failure: "provider" },
      );
    },
  });
  try {
    await h.host.start(request({ config: makeConfig({ failedTurnNotice: true, transientFailureAutoRewake: false }) }));
    await until(() => h.inputs.length === 1, "startup turn ran");
    await sleep(20);

    await h.host.deliverMessage("agent-1", message("m-bad-model", { channel_id: CH1, message_id: M1, content: "bad model" }), {});
    await until(() => turnFailedFrames(h).length === 1, "sticky model_unsupported emitted");
    await sleep(40);
    assert.equal(turnFailedFrames(h).length, 1, "sticky model_unsupported must emit ONCE (no double emit from handStickyFailureToServer)");
    assert.equal(turnFailedFrames(h)[0]!.failureClass, "ModelConfigError");
    assert.deepEqual(turnFailedFrames(h)[0]!.targets, [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }]);
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#139 (OAR host): switching a live held agent from custom API key to default shared login restarts session without poisoning shared key", async () => {
  const ledger = new ProviderLimitLedger();
  let call = 0;
  let sessionStarts = 0;
  const sessionIndexByInput: Array<{ session: number; input: string }> = [];
  const h = await harness({
    deps: { providerLimits: ledger },
    turn: async (turn) => {
      call += 1;
      sessionIndexByInput.push({ session: sessionStarts, input: turn.input });
      if (call === 1) {
        turn.say("ready");
        return;
      }
      if (call === 2) {
        throw Object.assign(new Error("HTTP 401 invalid api key"), { failure: "auth" });
      }
      if (sessionStarts === 1) {
        throw Object.assign(new Error("HTTP 401 invalid api key (stale custom session)"), { failure: "auth" });
      }
      turn.say("shared login ok");
    },
    wrapSession: (session) => {
      sessionStarts += 1;
      return session;
    },
  });
  const customConfig = makeConfig({
    runtime: "claude",
    model: "sonnet",
    failedTurnNotice: true,
    transientFailureAutoRewake: false,
    runtimeConfig: {
      version: 1,
      runtime: "claude",
      provider: { kind: "custom", apiUrl: "http://127.0.0.1:9999", apiKey: "sk-bad-1" },
    } as never,
  });
  const sharedConfig = makeConfig({
    runtime: "claude",
    model: "sonnet",
    failedTurnNotice: true,
    transientFailureAutoRewake: false,
    runtimeConfig: {
      version: 1,
      runtime: "claude",
      provider: { kind: "default" },
    } as never,
  });
  try {
    await h.host.start(request({ config: customConfig }));
    await until(() => h.inputs.length === 1, "startup turn ran");
    await sleep(20);

    await h.host.deliverMessage("agent-1", message("m-auth", { channel_id: CH1, message_id: M1, content: "trigger 401" }), {});
    await until(() => turnFailedFrames(h).length === 1, "initial AuthError emitted");

    await h.host.deliverMessage("agent-1", message("m-held", { channel_id: CH2, message_id: M2, content: "held before switch" }), {});
    await until(() => turnFailedFrames(h).length === 2, "held delivery emitted AuthError");

    // Switch live agent from custom provider to default shared login (same runtime & model).
    h.host.applyConfig("agent-1", sharedConfig, 2);
    await until(() => sessionStarts === 2 && sessionIndexByInput.some((e) => e.session === 2), "restarted session 2 ran held delivery");
    assert.equal(
      sessionIndexByInput.filter((e) => e.session === 1 && e.input.includes("held before switch")).length,
      0,
      "held delivery must NOT be flushed into stale custom-key session 1",
    );
    assert.equal(ledger.hasInvalid("shared:claude"), false, "shared:claude must NOT be poisoned by stale session 1");
    assert.equal(turnFailedFrames(h).length, 2, "restarted session 2 must succeed without additional AuthError");
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#139 round-2 QA (OAR host): credential_account restart with custody hold releases custody on session end instead of keeping stale hold across inPlaceRestarts", async () => {
  let call = 0;
  let sessionStarts = 0;
  const sessionIndexByInput: Array<{ session: number; input: string }> = [];
  const h = await harness({
    turn: async (turn) => {
      call += 1;
      sessionIndexByInput.push({ session: sessionStarts, input: turn.input });
      if (call === 1) {
        turn.say("ready");
        return;
      }
      if (call === 2) {
        throw Object.assign(new Error("HTTP 401 invalid api key"), { failure: "auth" });
      }
      if (sessionStarts === 1) {
        throw Object.assign(new Error("HTTP 401 invalid api key (stale session)"), { failure: "auth" });
      }
      turn.say("recovered after custody release");
    },
    wrapSession: (session) => {
      sessionStarts += 1;
      return session;
    },
  });
  const customConfig = (apiKey: string) => makeConfig({
    failedTurnNotice: true,
    transientFailureAutoRewake: false,
    envVars: { XAI_API_KEY: apiKey },
  });
  try {
    h.host.setServerDeliveryHoldCapable(true);
    await h.host.start(request({ config: customConfig("sk-bad-1") }));
    await until(() => h.inputs.length === 1, "startup turn ran");
    await sleep(20);

    // Trigger 401 -> custody hold stated.
    await h.host.deliverMessage("agent-1", message("m-auth", { channel_id: CH1, message_id: M1, content: "trigger 401" }), {});
    await until(() => h.framesOf("agent:delivery:hold").at(-1)?.state === "held", "custody hold stated");

    // Non-ackOnTake message stays in pending so reconcileSpec takes the restartAfterEnd("credential_account") path.
    await h.host.deliverMessage("agent-1", message("m-pending", { channel_id: CH2, message_id: M2, content: "pending across restart" }), {});
    await until(() => turnFailedFrames(h).length === 2, "held delivery notice emitted");

    // Fix API key -> old session ends, custody hold MUST be released (NOT preserved by inPlaceRestarts),
    // and new session runs both the carried pending delivery and subsequent ackOnTake deliveries.
    h.host.applyConfig("agent-1", customConfig("sk-fixed-2"), 2);
    await until(() => h.framesOf("agent:delivery:hold").at(-1)?.state === "released", "custody hold released on credential_account restart");
    await until(() => sessionStarts === 2 && sessionIndexByInput.some((e) => e.session === 2 && e.input.includes("pending across restart")), "session 2 ran carried delivery");

    // Subsequent ackOnTake delivery must NOT be handed back as held.
    const M3 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const accepted = await h.host.deliverMessage(
      "agent-1",
      message("m-after", { channel_id: CH1, message_id: M3, content: "after recovery" }),
      { deliveryId: "deliv-after-1", ackOnTake: true },
    );
    assert.equal(accepted, true, "post-recovery ackOnTake delivery must be accepted (no stale custody hold)");
  } finally {
    await h.cleanup();
  }
});

test("#proj-runtime:#151 (OAR host): quota_reset retry arriving while a normal turn from released held messages is already running steers into it without duplicating turns", async () => {
  let call = 0;
  const releaseRef: { fn: (() => void) | null } = { fn: null };
  const steered: string[] = [];
  const seenInputs: string[] = [];
  const h = await harness({
    turn: async (turn) => {
      call += 1;
      seenInputs.push(turn.input);
      if (call === 1) {
        turn.say("ready");
        return;
      }
      if (call === 2) {
        await new Promise<void>((resolve) => { releaseRef.fn = resolve; });
        steered.push(...turn.steered);
        turn.say("handled once");
        return;
      }
      turn.say("resumed");
    },
    deps: { prepareLaunch: STEERING_LAUNCH },
  });
  try {
    await h.host.start(request({ config: makeConfig({ failedTurnNotice: true, transientFailureAutoRewake: false }) }));
    await until(() => h.inputs.length === 1, "startup turn ran");
    await sleep(20);

    // 1. Held message released at resets_at starts a normal turn (still running when server's +15s auto-resume arrives).
    await h.host.deliverMessage("agent-1", message("m-held", { channel_id: CH1, message_id: M1, content: "arrived during limit wait" }), {});
    await until(() => seenInputs.length === 2 && releaseRef.fn !== null, "normal turn started from held message");

    // 2. Server's quota_reset retry arrives 15s later while that turn is active -> must steer into the running turn, NOT start a second turn.
    const outcome = await h.host.retryFailedTurn("agent-1", {
      type: "agent:retry_turn",
      agentId: "agent-1",
      turnId: TURN_RETRY,
      targets: [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M1] }],
      targetRefs: ["#general"],
      partialOutput: false,
      reason: "quota_reset",
    });
    assert.equal(outcome, "steered");
    assert.equal(retryStartedFrames(h).length, 1, "daemon acks agent:retry_turn_started when steered");
    assert.equal(seenInputs.length, 2, "must not start a second concurrent turn");

    releaseRef.fn!();
    await until(() => steered.length > 0, "steered input delivered into running turn");
    assert.ok(
      steered.some((s) => s.includes("usage limit has reset") && s.includes("do not duplicate actions")),
      "steered input must carry quota_reset anti-duplication notice",
    );
    await sleep(30);
    assert.equal(seenInputs.length, 2, "still no duplicate turn after steered turn ended");

    // 3. Idle quota_reset retry starts cleanly with the quota_reset prompt.
    const idleQuota = await h.host.retryFailedTurn("agent-1", {
      type: "agent:retry_turn",
      agentId: "agent-1",
      turnId: TURN_RETRY_2,
      targets: [{ channelId: CH1, parentMessageId: null, triggerMessageIds: [M2] }],
      partialOutput: true,
      reason: "quota_reset",
    });
    assert.equal(idleQuota, "started");
    await until(() => seenInputs.length === 3, "idle quota_reset turn ran");
    assert.ok(seenInputs[2]!.includes("usage limit has reset") && seenInputs[2]!.includes("partial output"));
  } finally {
    await h.cleanup();
  }
});
