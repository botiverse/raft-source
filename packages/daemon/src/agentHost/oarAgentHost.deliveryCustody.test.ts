// #136 delivery custody on the OAR host (docs/contracts/agent-delivery-hold.md):
// to a server that reads delivery holds, a delivery is acked once the runtime
// took it, reported pending while it waits for a turn, and never kept through
// a delivery hold: the hold is stated (`agent:delivery:hold`), then the
// deliveries go back (`agent:delivery:rejected`, `held`). One trial per sign-in.
import assert from "node:assert/strict";
import type { Event, EventsOptions, Session } from "@botiverse/oar";
import type { AgentConfig, AgentMessage, MachineToServerMessage } from "@botiverse/raft-shared";
import { exampleThirdPartyEvent } from "../axExampleFixtures";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import { credentialTrialsFor } from "../credentialTrials";
import { ProviderLimitLedger, providerLimitCredentialKey, type ProviderLimitCredentialKey } from "../providerLimitLedger";
import { QUOTA_TEXT, codexShared, harness, message, request, sleep, startRequest, until, withFailure, type Harness } from "../testing/oarAgentHostHarness";
import type { AgentDeliveryContext } from "./agentLifecycleHost";
import type { OarAgentHostDeps, OpenOarSession } from "./oarAgentHost";
import type { DeliveryCustodyTimings } from "./oarDeliveryCustody";

type Frame = MachineToServerMessage & { atMs?: number };
type HoldFrame = Extract<MachineToServerMessage, { type: "agent:delivery:hold" }>;

const SHARED: ProviderLimitCredentialKey = "shared:codex";

/** How early a Node timer may fire relative to Date.now(). */
const TIMER_SLACK_MS = 10;

async function custodyHarness(options: {
  turn?: (turn: ScriptedTurn) => void | Promise<void>;
  ledger?: ProviderLimitLedger;
  custody?: Partial<DeliveryCustodyTimings>;
  capable?: boolean;
  wrapSession?: (session: Session) => Session;
  openSession?: OpenOarSession;
  firstOpenGate?: Promise<void>;
  deps?: Partial<OarAgentHostDeps>;
} = {}): Promise<{ h: Harness; ledger: ProviderLimitLedger }> {
  const ledger = options.ledger ?? new ProviderLimitLedger();
  const h = await harness({
    ...(options.turn ? { turn: options.turn } : {}),
    // A turn that throws QUOTA_TEXT is a used-up quota, as the runtime reports it.
    wrapSession: (session) => withFailure(options.wrapSession ? options.wrapSession(session) : session, "unknown"),
    ...(options.openSession ? { openSession: options.openSession } : {}),
    ...(options.firstOpenGate ? { firstOpenGate: options.firstOpenGate } : {}),
    deps: {
      providerLimits: ledger,
      providerLimitBackoff: { baseMs: 50, jitterRatio: 0 },
      // No sign-in usage read gets in the way (none is a trial here).
      credentialTrial: { firstDelayMs: 60 * 60_000, minGapMs: 0 },
      quotaHoldRecheck: { intervalMs: 60 * 60_000, deliveryCooldownMs: 60 * 60_000 },
      // #proj-runtime:#107: a used-up quota's trials wait as the sign-in's here, unless a test sets them.
      deliveryCustody: {
        trialFirstDelayMs: 60 * 60_000,
        trialMaxDelayMs: 60 * 60_000,
        trialWindowMs: 60 * 60_000,
        quotaTrialFirstDelayMs: options.custody?.trialFirstDelayMs ?? 60 * 60_000,
        quotaTrialMaxDelayMs: options.custody?.trialMaxDelayMs ?? 60 * 60_000,
        ...options.custody,
      },
      ...options.deps,
    },
  });
  h.host.setServerDeliveryHoldCapable(options.capable ?? true);
  return { h, ledger };
}

/** `agent:deliver` as the core hands it to the host for a capable server: its frames land in `h.frames` in order. */
function deliver(h: Harness, agentId: string, id: string, seq: number, { ackOnTake = true, msg }: { ackOnTake?: boolean; msg?: AgentMessage } = {}): Promise<boolean> {
  const deliveryId = `d-${id}`;
  const push = (frame: Frame) => { h.frames.push({ ...frame, atMs: Date.now() } as Frame); };
  const context: AgentDeliveryContext = {
    deliveryId,
    ...(ackOnTake ? {
      ackOnTake: true,
      onPending: () => push({ type: "agent:delivery:pending", agentId, seq, deliveryId }),
      onRejectedHeld: () => push({ type: "agent:delivery:rejected", agentId, seq, deliveryId, reason: "held" }),
    } : {}),
    onRejectedNoProcess: () => push({ type: "agent:delivery:rejected", agentId, seq, deliveryId, reason: "no_process" }),
  };
  return Promise.resolve(h.host.deliverMessage(agentId, msg ?? message(id, { seq, content: `about ${id}` }), context)).then((accepted) => {
    if (accepted) push({ type: "agent:deliver:ack", agentId, seq, deliveryId });
    return accepted;
  });
}

const holds = (h: Harness, agentId?: string) => h.framesOf("agent:delivery:hold").filter((frame) => !agentId || frame.agentId === agentId);
const acks = (h: Harness) => h.framesOf("agent:deliver:ack").map((frame) => frame.seq);
const heldBack = (h: Harness) => h.framesOf("agent:delivery:rejected").filter((frame) => frame.reason === "held").map((frame) => frame.seq);
const pendings = (h: Harness, seq: number) => (h.frames as Frame[]).filter((frame) => frame.type === "agent:delivery:pending" && frame.seq === seq);
const indexOf = (h: Harness, match: (frame: MachineToServerMessage) => boolean) => h.frames.findIndex(match);
const lastHold = (h: Harness, agentId: string): HoldFrame => holds(h, agentId).at(-1)!;
const quota = (untilMs: number, extra: Record<string, unknown> = {}) => ({ attempts: 1, reason: "quota", untilMs, providerLimitKind: "quota_exhausted" as const, recordedAtMs: Date.now(), ...extra });

function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

test("ack on take: acked once the runtime took it; one that waits behind a turn is reported pending and acked at its take", async () => {
  const busy = gate();
  const { h } = await custodyHarness({ turn: async (turn) => { if (turn.input.includes("m-busy")) await busy.wait; turn.say("ok"); } });
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    const first = deliver(h, "agent-1", "m-busy", 1);
    await until(() => h.inputs.length === 2, "the busy turn runs");
    assert.equal(await first, true);
    const waiting = deliver(h, "agent-1", "m-wait", 2);
    await until(() => pendings(h, 2).length === 1, "reported pending while the turn runs");
    await sleep(20);
    assert.equal(acks(h).includes(2), false, "no ack before the runtime took it");
    busy.open();
    assert.equal(await waiting, true);
    await until(() => h.inputs.length === 3 && h.inputs[2]!.includes("m-wait"), "its turn");
    assert.ok(indexOf(h, (frame) => frame.type === "agent:deliver:ack" && frame.seq === 2) > indexOf(h, (frame) => frame.type === "agent:delivery:pending" && frame.seq === 2));
    assert.equal(heldBack(h).length, 0);
  } finally {
    busy.open();
    await h.cleanup();
  }
});

test("a server that does not read delivery holds: custody acks at once and no hold frame, as before", async () => {
  const busy = gate();
  const { h, ledger } = await custodyHarness({ capable: false, turn: async (turn) => { if (turn.input.includes("m-busy")) await busy.wait; turn.say("ok"); } });
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    void deliver(h, "agent-1", "m-busy", 1, { ackOnTake: false });
    await until(() => h.inputs.length === 2, "the busy turn runs");
    assert.equal(h.host.deliverMessage("agent-1", message("m-wait", { seq: 2 }), { deliveryId: "d-2" }), true, "custody: acked when held");
    ledger.record(providerLimitCredentialKey("agent-1", request().config), quota(Date.now() + 60 * 60_000), { host: "legacy", agentId: "elsewhere" });
    await sleep(20);
    assert.equal(holds(h).length, 0);
    assert.equal(heldBack(h).length, 0);
  } finally {
    busy.open();
    await h.cleanup();
  }
});

test("a hold states itself first, then hands back every delivery it held; a delivery while held goes back at once; the release says so", async () => {
  const busy = gate();
  const { h, ledger } = await custodyHarness({ turn: async (turn) => { if (turn.input.includes("m-busy")) await busy.wait; turn.say("ok"); } });
  const key = providerLimitCredentialKey("agent-1", request().config);
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    void deliver(h, "agent-1", "m-busy", 1);
    await until(() => h.inputs.length === 2, "the busy turn runs");
    const a = deliver(h, "agent-1", "m-a", 2);
    const b = deliver(h, "agent-1", "m-b", 3);
    await until(() => pendings(h, 3).length === 1, "both wait behind the turn");

    const untilMs = Date.now() + 60 * 60_000;
    ledger.record(key, quota(untilMs), { host: "legacy", agentId: "elsewhere" });
    assert.equal(await a, false);
    assert.equal(await b, false);
    assert.equal(holds(h).length, 1);
    const held = holds(h)[0]!;
    assert.equal(held.state, "held");
    assert.equal(held.reason, "provider_limit");
    assert.equal(held.launchId, "launch-1");
    assert.equal(held.untilMs, untilMs);
    assert.ok(held.nextTrialAtMs! >= untilMs, "no trial before the wait ends");
    const holdAt = indexOf(h, (frame) => frame.type === "agent:delivery:hold");
    assert.deepEqual(heldBack(h), [2, 3]);
    assert.ok(holdAt < indexOf(h, (frame) => frame.type === "agent:delivery:rejected"), "the hold frame before the held rejections");

    assert.equal(await deliver(h, "agent-1", "m-c", 4), false, "handed back at once");
    assert.deepEqual(heldBack(h), [2, 3, 4]);
    assert.equal(holds(h).length, 1, "the gate is closed: nothing to state again");
    assert.equal(acks(h).some((seq) => seq >= 2), false);

    ledger.releaseMatching(key, "account_usage_available", { host: "daemon" }, () => true, Date.now());
    assert.deepEqual(holds(h).map((frame) => frame.state), ["held", "released"]);
    assert.equal(holds(h)[1]!.releaseCause, "ledger", "#106: a ledger release is evidence");
    busy.open();
    assert.equal(await deliver(h, "agent-1", "m-d", 5), true, "delivered as usual after the release");
  } finally {
    busy.open();
    await h.cleanup();
  }
});

test("one trial per sign-in: a failed one delays every agent on it and hands its delivery back held; a passed one acks it and releases them all", async () => {
  let failTrial = true;
  const turnInputs = new Map<string, string[]>();
  const { h, ledger } = await custodyHarness({
    custody: { trialFirstDelayMs: 150, trialMaxDelayMs: 1_200, trialWindowMs: 60_000 },
    turn: (turn) => {
      const agentId = String(turn.options.cwd).split("/").at(-1)!;
      turnInputs.set(agentId, [...(turnInputs.get(agentId) ?? []), turn.input]);
      if (failTrial && turn.input.includes("m-1")) throw new Error(QUOTA_TEXT);
      turn.say("ok");
    },
  });
  try {
    await h.host.start(startRequest("agent-1", codexShared()));
    await h.host.start(startRequest("agent-2", codexShared()));
    await until(() => turnInputs.get("agent-1")?.length === 1 && turnInputs.get("agent-2")?.length === 1, "both agents' first turns");
    ledger.record(SHARED, quota(Date.now() + 30), { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h, "agent-1").length === 1 && holds(h, "agent-2").length === 1, "both agents state the hold");
    const firstTrialAt = lastHold(h, "agent-1").nextTrialAtMs!;
    assert.equal(lastHold(h, "agent-2").nextTrialAtMs, firstTrialAt, "one breaker for the sign-in");
    assert.equal(await deliver(h, "agent-1", "m-early", 10), false, "before the trial time: handed back");

    // The trial time: the server sends each agent its oldest held delivery.
    await until(() => Date.now() >= firstTrialAt, "the trial time", 2_000);
    const trial = deliver(h, "agent-1", "m-1", 11);
    assert.equal(await deliver(h, "agent-2", "m-2", 12), false, "the second agent's waits: one trial at a time");
    assert.ok(lastHold(h, "agent-2").nextTrialAtMs! > firstTrialAt, "its gate closed before its delivery went back");
    assert.equal(await trial, false, "the trial failed: its delivery back to the server, not lost");
    assert.deepEqual(heldBack(h).slice(-2), [12, 11]);
    assert.equal(turnInputs.get("agent-1")!.filter((input) => input.includes("m-1")).length, 1, "the trial ran once");
    assert.equal(turnInputs.get("agent-2")!.length, 1, "nothing reached the other agent");
    const afterFail = lastHold(h, "agent-1");
    const rejectedAt = indexOf(h, (frame) => frame.type === "agent:delivery:rejected" && frame.seq === 11);
    assert.ok(h.frames.lastIndexOf(afterFail) < rejectedAt, "the later trial is stated before the hand-back");
    const failedAtMs = (h.frames[rejectedAt] as Frame).atMs!;
    assert.ok(afterFail.nextTrialAtMs! - failedAtMs >= 250, "the wait doubled (150 ms, then 300 ms)");
    assert.equal(lastHold(h, "agent-2").nextTrialAtMs, afterFail.nextTrialAtMs, "every agent on the sign-in waits for it");

    // The next trial: the server sends the handed-back delivery again; it passes.
    failTrial = false;
    await until(() => Date.now() >= afterFail.nextTrialAtMs!, "the next trial time", 3_000);
    assert.equal(await deliver(h, "agent-1", "m-1", 11), true, "acked once the trial passed");
    await until(() => holds(h, "agent-2").at(-1)?.state === "released", "the other agent released too");
    assert.equal(holds(h, "agent-1").at(-1)?.state, "released");
    assert.equal(acks(h).filter((seq) => seq === 11).length, 1);
    assert.equal(await deliver(h, "agent-2", "m-2", 12), true, "the other agent takes its deliveries again");
  } finally {
    await h.cleanup();
  }
});

test("a trial at once when the sign-in changes on disk (a terminal login to the same account)", async () => {
  const { h, ledger } = await custodyHarness();
  try {
    await h.host.start(startRequest("agent-1", codexShared()));
    await until(() => h.inputs.length === 1, "the first turn");
    ledger.record(SHARED, quota(Date.now() + 2 * 60 * 60_000), { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h, "agent-1").length === 1, "held");
    // #proj-runtime:#107: a used-up quota's first trial comes during its 2 h wait (the quota wait, 1 h here).
    assert.ok(lastHold(h, "agent-1").nextTrialAtMs! > Date.now() + 30 * 60_000, "the first trial waits");
    // credentialDiskWatch: the same account read again asks the hosts to re-read the quota.
    credentialTrialsFor(ledger).requestQuotaRecheck(SHARED);
    assert.equal(holds(h, "agent-1").length, 2);
    assert.ok(lastHold(h, "agent-1").nextTrialAtMs! <= Date.now(), "a trial due now");
    assert.equal(await deliver(h, "agent-1", "m-1", 1), true, "the server's trial delivery runs, past the ledger's wait, and passes");
    await until(() => lastHold(h, "agent-1").state === "released", "released");
    // #106: evidence (the trial's model output may release the ledger before the trial's own verdict).
    assert.ok(["ledger", "trial_passed"].includes(String(lastHold(h, "agent-1").releaseCause)), "a passed trial is evidence");
  } finally {
    await h.cleanup();
  }
});

test("a trial at once when an agent starts on a held sign-in (a restart, an agent arriving on this machine)", async () => {
  const { h, ledger } = await custodyHarness();
  try {
    await h.host.start(startRequest("agent-1", codexShared()));
    await until(() => h.inputs.length === 1, "the first turn");
    ledger.record(SHARED, quota(Date.now() + 2 * 60 * 60_000), { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h, "agent-1").length === 1, "held");
    assert.ok(lastHold(h, "agent-1").nextTrialAtMs! > Date.now() + 30 * 60_000);
    await h.host.start(startRequest("agent-2", codexShared()));
    await until(() => holds(h, "agent-2").length >= 1 && lastHold(h, "agent-2").nextTrialAtMs! <= Date.now(), "the arriving agent states a trial due now");
    assert.ok(lastHold(h, "agent-1").nextTrialAtMs! <= Date.now(), "for every agent on the sign-in");
    assert.equal(h.inputs.length, 1, "its first input is held meanwhile");
  } finally {
    await h.cleanup();
  }
});

test("the open gate is bounded: an overdue slow trial gives way to a new one, which closes the gate before any hand-back; a window with no delivery closes on its own", async () => {
  const slow = gate();
  const { h, ledger } = await custodyHarness({
    custody: { trialFirstDelayMs: 100, trialMaxDelayMs: 100, trialWindowMs: 150 },
    turn: async (turn) => { if (turn.input.includes("m-trial")) await slow.wait; turn.say("ok"); },
  });
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    const key = providerLimitCredentialKey("agent-1", request().config);
    ledger.record(key, quota(Date.now() + 10), { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h).length === 1, "held");

    // No delivery at the trial time: DELIVERY_HOLD_TRIAL_WINDOW_MS later the gate closes (a later time, no failure).
    const opened = lastHold(h, "agent-1").nextTrialAtMs!;
    await until(() => holds(h).length === 2, "the window passed with no trial", 2_000);
    const closed = lastHold(h, "agent-1");
    // Node timers may fire a few milliseconds before Date.now() reads the target time, so allow
    // timer slack here; the later trial is stated from the close time (+ trialMaxDelayMs).
    assert.ok(Date.now() >= opened + 150 - TIMER_SLACK_MS, "closed after the window");
    assert.ok(closed.nextTrialAtMs! >= opened + 150 + 100 - TIMER_SLACK_MS, "with a later trial, stated from the close");

    // A slow trial: the runtime takes it and says nothing for a while.
    await until(() => Date.now() >= closed.nextTrialAtMs!, "the next trial time", 2_000);
    const trial = deliver(h, "agent-1", "m-trial", 20);
    await until(() => h.inputs.some((input) => input.includes("m-trial")), "the trial runs");
    await until(() => Date.now() > lastHold(h, "agent-1").nextTrialAtMs!, "the trial runs past its stated time: the server's gate is open again", 2_000);
    const before = holds(h).length;
    // Overdue: the first arrival is a new trial (it waits behind the slow turn), which closes the gate again.
    const x = deliver(h, "agent-1", "m-x", 21);
    const backs = await Promise.all([deliver(h, "agent-1", "m-y", 22), deliver(h, "agent-1", "m-z", 23)]);
    assert.deepEqual(backs, [false, false], "the rest go back while the new trial runs");
    assert.equal(holds(h).length, before + 1, "one restatement closes the gate, before the first hand-back");
    const restated = lastHold(h, "agent-1");
    assert.ok(restated.nextTrialAtMs! > Date.now(), "the gate is closed");
    assert.ok(h.frames.lastIndexOf(restated) < indexOf(h, (frame) => frame.type === "agent:delivery:rejected" && frame.seq === 22));
    assert.ok(!h.inputs.some((input) => /m-[yz]/.test(input)));

    slow.open();
    assert.equal(await trial, true, "the overdue trial's output still passes it: acked");
    assert.equal(await x, true, "the newer trial's delivery acked at its take");
    await until(() => lastHold(h, "agent-1").state === "released", "released");
  } finally {
    slow.open();
    await h.cleanup();
  }
});

test("after a ready every hold is stated again, unchanged ones too", async () => {
  const { h, ledger } = await custodyHarness();
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    ledger.recordInvalid(providerLimitCredentialKey("agent-1", request().config), { invalidReason: "user_reauth", recordedAtMs: Date.now() }, { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h).length === 1, "held");
    assert.equal(holds(h)[0]!.reason, "credential_invalid");
    assert.equal(holds(h)[0]!.untilMs, undefined);
    h.host.restateDeliveryHolds();
    assert.equal(holds(h).length, 2);
    assert.deepEqual({ ...holds(h)[1]! }, { ...holds(h)[0]! });
    // A reconnect to a capable server states them as well.
    h.host.setServerDeliveryHoldCapable(false);
    h.host.setServerDeliveryHoldCapable(true);
    assert.equal(holds(h).length, 3);
  } finally {
    await h.cleanup();
  }
});

test("a 40-minute turn with 3 messages arriving in it: each renewed pending within the lapse, taken once and acked once, nothing handed back", async () => {
  // 1 minute = 10 ms: renewals every 10 min (100 ms), the server re-sends after 30 min without one (300 ms).
  const MIN = 10;
  const LAPSE = 30 * MIN;
  const { h } = await custodyHarness({
    custody: { pendingRenewMs: 10 * MIN },
    turn: async (turn) => {
      if (turn.input.includes("m-long")) await sleep(40 * MIN);
      turn.say("ok");
    },
  });
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    const long = deliver(h, "agent-1", "m-long", 1);
    await until(() => h.inputs.length === 2, "the long turn runs");
    const startedAt = Date.now();
    await sleep(5 * MIN);
    const arrivals = [deliver(h, "agent-1", "m-a", 2)];
    await sleep(10 * MIN);
    arrivals.push(deliver(h, "agent-1", "m-b", 3));
    await sleep(10 * MIN);
    arrivals.push(deliver(h, "agent-1", "m-c", 4));
    assert.deepEqual(await Promise.all([long, ...arrivals]), [true, true, true, true]);
    assert.ok(Date.now() - startedAt >= 35 * MIN, "they waited out the turn");

    for (const seq of [2, 3, 4]) {
      const times = pendings(h, seq).map((frame) => (frame as Frame).atMs!);
      const ack = (h.frames as Frame[]).find((frame) => frame.type === "agent:deliver:ack" && frame.seq === seq)!.atMs!;
      assert.ok(times.length >= 1, `seq ${seq} reported pending`);
      const gaps = [...times.slice(1), ack].map((at, index) => at - times[index]!);
      assert.ok(gaps.every((gap) => gap < LAPSE), `seq ${seq}: no gap reaches the lapse (${gaps.join(", ")})`);
    }
    assert.ok(pendings(h, 2).length >= 3, "the earliest one was renewed while it waited");
    assert.deepEqual(acks(h).sort(), [1, 2, 3, 4], "one ack each");
    assert.equal(h.framesOf("agent:delivery:rejected").length, 0, "nothing handed back");
    await until(() => h.inputs.length >= 3, "the turn of what waited");
    await sleep(20);
    // No duplicate and no loss: the three are handed over once, together, after the long turn.
    assert.equal(h.inputs.length, 3);
    assert.match(h.inputs[2]!, /3 messages pending/);
    assert.ok(h.inputs[2]!.includes("first msg=m-a") && h.inputs[2]!.includes("latest msg=m-c"));
  } finally {
    await h.cleanup();
  }
});

test("one message waiting out a 45-minute turn alone is renewed every 10 minutes, never reaching the 30-minute lapse", async () => {
  const MIN = 10;
  const { h } = await custodyHarness({
    custody: { pendingRenewMs: 10 * MIN },
    turn: async (turn) => {
      if (turn.input.includes("m-long")) await sleep(45 * MIN);
      turn.say("ok");
    },
  });
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    const long = deliver(h, "agent-1", "m-long", 1);
    await until(() => h.inputs.length === 2, "the long turn runs");
    await sleep(MIN);
    assert.deepEqual(await Promise.all([long, deliver(h, "agent-1", "m-a", 2)]), [true, true]);
    const times = pendings(h, 2).map((frame) => (frame as Frame).atMs!);
    const ack = (h.frames as Frame[]).find((frame) => frame.type === "agent:deliver:ack" && frame.seq === 2)!.atMs!;
    const gaps = [...times.slice(1), ack].map((at, index) => at - times[index]!);
    assert.ok(times.length >= 4, `renewed while it waited (${times.length} reports)`);
    assert.ok(gaps.every((gap) => gap < 30 * MIN), `no gap reaches the lapse (${gaps.join(", ")})`);
  } finally {
    await h.cleanup();
  }
});

test("an agent stopped while held says released; a shutdown does not (the next daemon's ready clears it)", async () => {
  const { h, ledger } = await custodyHarness();
  try {
    await h.host.start(request());
    await h.host.start(request({ agentId: "agent-2", launchId: "launch-2", config: { ...request().config } as AgentConfig }));
    await until(() => h.inputs.length === 2, "both first turns");
    for (const agentId of ["agent-1", "agent-2"]) {
      ledger.recordInvalid(providerLimitCredentialKey(agentId, request().config), { invalidReason: "user_model_access", recordedAtMs: Date.now(), model: "default" }, { host: "legacy", agentId: "elsewhere" });
    }
    await until(() => holds(h, "agent-1").length === 1 && holds(h, "agent-2").length === 1, "both held");
    await h.host.stopAgent("agent-1", { wait: true, silent: true });
    assert.equal(lastHold(h, "agent-1").state, "released", "a silent stop (a move to the other host) releases it");
    assert.equal(lastHold(h, "agent-1").releaseCause, "stopped", "#106: no evidence");
    await h.host.stopAll();
    assert.equal(lastHold(h, "agent-2").state, "held", "no release at a shutdown");
  } finally {
    await h.cleanup();
  }
});

// ---- Review fixes: releases across a drop, ends of a delivery not taken, in-place restarts, renewals ----

test("a release while disconnected reaches the server after the next ready; one sent on the live connection is not sent again; one sent before a drop is", async () => {
  const { h, ledger } = await custodyHarness();
  const key = providerLimitCredentialKey("agent-1", request().config);
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    ledger.record(key, quota(Date.now() + 60 * 60_000), { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h).length === 1, "held");
    h.host.setServerDeliveryHoldCapable(false);
    ledger.releaseMatching(key, "account_usage_available", { host: "daemon" }, () => true, Date.now());
    assert.equal(holds(h).filter((frame) => frame.state === "released").length, 0, "nothing sent while disconnected");
    // The same daemon instance reconnects: the server still holds its record until it hears the release.
    h.host.setServerDeliveryHoldCapable(true);
    h.host.restateDeliveryHolds();
    assert.deepEqual(holds(h).map((frame) => frame.state), ["held", "released"], "released once, after the reconnect");

    // Sent on the live connection, a ready follows on it: not sent again (the server's release re-runs its catch-up).
    ledger.record(key, quota(Date.now() + 60 * 60_000), { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h).length === 3, "held again");
    ledger.releaseMatching(key, "account_usage_available", { host: "daemon" }, () => true, Date.now());
    h.host.restateDeliveryHolds();
    assert.deepEqual(holds(h).map((frame) => frame.state), ["held", "released", "held", "released"]);

    // Sent just before the connection dropped (into a socket maybe already dead): sent once more on the next one.
    ledger.record(key, quota(Date.now() + 60 * 60_000), { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h).length === 5, "held a third time");
    ledger.releaseMatching(key, "account_usage_available", { host: "daemon" }, () => true, Date.now());
    h.host.setServerDeliveryHoldCapable(false);
    h.host.setServerDeliveryHoldCapable(true);
    h.host.restateDeliveryHolds();
    assert.deepEqual(holds(h).map((frame) => frame.state), ["held", "released", "held", "released", "held", "released", "released"]);
  } finally {
    await h.cleanup();
  }
});

test("a stop with an app event waiting acks it as custody did and reports it dropped (the server queues it); no no_process", async () => {
  const busy = gate();
  const { h } = await custodyHarness({ turn: async (turn) => { if (turn.input.includes("m-busy")) await busy.wait; turn.say("ok"); } });
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    void deliver(h, "agent-1", "m-busy", 1);
    await until(() => h.inputs.length === 2, "the busy turn runs");
    const event = exampleThirdPartyEvent(2);
    const waiting = deliver(h, "agent-1", "app", 2, { msg: event });
    await until(() => pendings(h, 2).length === 1, "the app event waits");
    await h.host.stopAgent("agent-1", { wait: true });
    assert.equal(await waiting, true, "answered: acked");
    const dropped = h.framesOf("agent:inbox:dropped_app_events");
    assert.deepEqual(dropped.flatMap((frame) => frame.eventIds), [event.third_party_event!.id]);
    assert.equal(h.framesOf("agent:delivery:rejected").length, 0, "no start asked for a stopped agent");
  } finally {
    busy.open();
    await h.cleanup();
  }
});

test("a message too large for one input is answered once (acked, the hint shown), not left to the server's re-sends", async () => {
  const refused: string[] = [];
  const { h } = await custodyHarness({
    wrapSession: (session) => new Proxy(session, {
      get: (target, prop, receiver) => prop === "prompt"
        ? async (...args: Parameters<Session["prompt"]>) => {
          if (String(args[0]).includes("m-big")) {
            refused.push(String(args[0]));
            return { kind: "rejected", code: "unsupported", failure: "input_too_large", reason: "too large", seq: 0, requestId: `r-${refused.length}` };
          }
          return target.prompt(...args);
        }
        : Reflect.get(target, prop, receiver),
    }),
  });
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    assert.equal(await deliver(h, "agent-1", "m-big", 1), true);
    await sleep(50);
    assert.equal(refused.length, 1, "offered once");
    assert.deepEqual(acks(h), [1]);
    assert.equal(h.framesOf("agent:delivery:rejected").length, 0);
  } finally {
    await h.cleanup();
  }
});

/**
 * A launch whose first input the ledger holds (a start on a used-up sign-in)
 * and whose hold is stated with no trial due: started while the server did not
 * read holds, then a capable connection (its restatement begins the hold).
 */
async function heldFirstInput(h: Harness, ledger: ProviderLimitLedger, untilMs: number, extra: Record<string, unknown> = {}, start = request()): Promise<void> {
  h.host.setServerDeliveryHoldCapable(false);
  ledger.record(providerLimitCredentialKey("agent-1", request().config), quota(untilMs, extra), { host: "legacy", agentId: "elsewhere" });
  await h.host.start(start);
  await until(() => h.events.some((event) => event.name === "daemon.agent.oar.first_input" && event.attrs.outcome === "held_for_provider_limit"), "the first input held");
  h.host.setServerDeliveryHoldCapable(true);
  await until(() => holds(h).length === 1, "held");
}

test("a crash restart while held keeps the hold and its backoff: no release, no trial at once, the same next trial", async () => {
  const { h, ledger } = await custodyHarness();
  try {
    await heldFirstInput(h, ledger, Date.now() + 60 * 60_000);
    const next = holds(h)[0]!.nextTrialAtMs;
    assert.equal(h.inputs.length, 0);
    // The exit has work (the held first input): the host restarts the agent in place.
    await h.sessions[0]!.dispose();
    await until(() => h.events.some((event) => event.name === "daemon.agent.oar.restart_scheduled"), "restarted in place");
    await sleep(50);
    assert.ok(holds(h).every((frame) => frame.state === "held"), "no release");
    assert.equal(lastHold(h, "agent-1").nextTrialAtMs, next, "no trial at once after an automatic restart");
    h.host.restateDeliveryHolds();
    assert.equal(lastHold(h, "agent-1").nextTrialAtMs, next, "the breaker kept its time (not reset)");
  } finally {
    await h.cleanup();
  }
});

test("an exit with no restart while held releases the hold; a later server start that is still limited is tried at once, its wake answered", async () => {
  const { h, ledger } = await custodyHarness();
  const key = providerLimitCredentialKey("agent-1", request().config);
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    ledger.record(key, quota(Date.now() + 60 * 60_000), { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h).length === 1, "held");
    // Nothing waits: the exit leaves the next wake to the server (as an idle or warm recycle does).
    await h.sessions[0]!.dispose();
    await until(() => !h.host.owns("agent-1"), "the agent is gone from the host");
    assert.equal(lastHold(h, "agent-1").state, "released", "no hold outlives the process");
    h.host.restateDeliveryHolds();
    assert.equal(lastHold(h, "agent-1").state, "released", "and none is stated again");

    // The server's wake, with a message: still out of quota, held again, and its first input is the trial at once.
    await h.host.start(request({ launchId: "launch-2", wakeMessage: message("m-wake", { content: "about m-wake" }) }));
    await until(() => h.inputs.some((input) => input.includes("m-wake")), "the wake's message reaches the runtime");
    await until(() => lastHold(h, "agent-1").state === "released", "the trial passed");
  } finally {
    await h.cleanup();
  }
});

test("a breaker that comes due with a held first input tries that input", async () => {
  const { h, ledger } = await custodyHarness({ custody: { trialFirstDelayMs: 150, trialMaxDelayMs: 150, trialWindowMs: 60_000 } });
  try {
    // A reported reset 200 ms away: the trial time, with nothing on the server to send for it.
    await heldFirstInput(h, ledger, Date.now() + 200, { resetsAt: new Date(Date.now() + 200).toISOString() });
    assert.equal(h.inputs.length, 0, "held until the trial time");
    await until(() => h.inputs.length === 1, "the held first input runs as the trial", 3_000);
    await until(() => lastHold(h, "agent-1").state === "released", "it passed: released");
  } finally {
    await h.cleanup();
  }
});

test("a failed first-input trial is held again, nothing of it settled: the next trial writes the wake again and passes", async () => {
  let failures = 0;
  const { h, ledger } = await custodyHarness({
    custody: { trialFirstDelayMs: 150, trialMaxDelayMs: 150, trialWindowMs: 60_000 },
    turn: (turn) => {
      if (turn.input.includes("m-wake") && failures === 0) {
        failures += 1;
        throw new Error(QUOTA_TEXT);
      }
      turn.say("ok");
    },
  });
  try {
    await heldFirstInput(h, ledger, Date.now() + 200, { resetsAt: new Date(Date.now() + 200).toISOString() }, request({ wakeMessage: message("m-wake", { content: "about m-wake" }) }));
    await until(() => h.inputs.length === 1, "the first trial: the wake runs and fails", 3_000);
    await sleep(30);
    assert.equal(lastHold(h, "agent-1").state, "held", "still held after the failed trial");
    await until(() => h.inputs.length === 2, "the next trial writes it again", 3_000);
    assert.ok(h.inputs[1]!.includes("m-wake"), "the wake message reaches the runtime again");
    await until(() => lastHold(h, "agent-1").state === "released", "it passed: released");
    await sleep(50);
    assert.equal(h.inputs.filter((input) => input.includes("m-wake")).length, 2, "twice (at-least-once), not more");
  } finally {
    await h.cleanup();
  }
});

test("a held first input refused before the runtime took it answers the ack-on-take delivery it carries at once (acked, no pending lapse)", async () => {
  const opening = gate();
  const refused: string[] = [];
  const { h, ledger } = await custodyHarness({
    firstOpenGate: opening.wait,
    // The start's first input (the standing context) is refused; anything else runs.
    wrapSession: (session) => new Proxy(session, {
      get: (target, prop, receiver) => prop === "prompt"
        ? async (...args: Parameters<Session["prompt"]>) => {
          if (String(args[0]).includes("memory-index")) {
            refused.push(String(args[0]));
            return { kind: "rejected", code: "unsupported", reason: "refused", seq: 0, requestId: `r-${refused.length}` };
          }
          return target.prompt(...args);
        }
        : Reflect.get(target, prop, receiver),
    }),
  });
  try {
    // A short rate-limit backoff (no stated hold): the first input is held at the commit, carrying what arrived meanwhile.
    ledger.record(providerLimitCredentialKey("agent-1", request().config), { attempts: 1, reason: "rate", untilMs: Date.now() + 300, providerLimitKind: "transient_rate_limit", recordedAtMs: Date.now() }, { host: "legacy", agentId: "elsewhere" });
    const started = h.host.start(request());
    await until(() => h.host.owns("agent-1"), "launching");
    const carried = deliver(h, "agent-1", "m-carried", 7);
    opening.open();
    await started;
    await until(() => h.events.some((event) => event.name === "daemon.agent.oar.first_input" && event.attrs.carried_deliveries === 1), "carried by the held first input");
    assert.equal(holds(h).length, 0, "no stated hold");
    await until(() => refused.length >= 1, "the first input refused at the wait's end", 3_000);
    assert.equal(await carried, true, "acked at once");
    assert.deepEqual(acks(h), [7]);
    assert.equal(heldBack(h).length, 0);
  } finally {
    opening.open();
    await h.cleanup();
  }
});

test("an overdue trial stops blocking the sign-in: a newer one passes and releases all three; the first is acked once at its take", async () => {
  const longTurn = gate();
  const turnInputs = new Map<string, string[]>();
  const { h, ledger } = await custodyHarness({
    custody: { trialFirstDelayMs: 150, trialMaxDelayMs: 150, trialWindowMs: 60_000 },
    turn: async (turn) => {
      const agentId = String(turn.options.cwd).split("/").at(-1)!;
      turnInputs.set(agentId, [...(turnInputs.get(agentId) ?? []), turn.input]);
      // A: its first turn runs long (40 minutes, say) and says nothing yet.
      if (agentId === "agent-1" && turnInputs.get(agentId)!.length === 1) await longTurn.wait;
      turn.say("ok");
    },
  });
  try {
    for (const agentId of ["agent-1", "agent-2", "agent-3"]) await h.host.start(startRequest(agentId, codexShared()));
    await until(() => ["agent-1", "agent-2", "agent-3"].every((id) => turnInputs.get(id)?.length === 1), "every first turn (A's still running)");
    // B hits the quota: all three hold; the quota resets soon after.
    ledger.record(SHARED, quota(Date.now() + 30), { host: "legacy", agentId: "agent-2" });
    await until(() => ["agent-1", "agent-2", "agent-3"].every((id) => holds(h, id).length === 1), "all three held");
    await until(() => Date.now() >= lastHold(h, "agent-1").nextTrialAtMs!, "the trial time", 2_000);

    // A's delivery is the trial; it waits behind A's turn.
    const a = deliver(h, "agent-1", "m-a", 1);
    await until(() => pendings(h, 1).length >= 1, "the trial waits behind A's turn");
    assert.equal(await deliver(h, "agent-2", "m-b0", 2), false, "before its deadline, another delivery waits");

    // Past the trial's deadline with no verdict: B's delivery is the trial now, and passes.
    await until(() => Date.now() >= lastHold(h, "agent-2").nextTrialAtMs!, "the overdue trial's deadline", 2_000);
    assert.equal(await deliver(h, "agent-2", "m-b", 3), true, "B's trial taken and passed");
    await until(() => ["agent-1", "agent-2", "agent-3"].every((id) => lastHold(h, id).state === "released"), "all three released");
    assert.equal(acks(h).includes(1), false, "A's not taken yet: not acked");

    longTurn.open();
    assert.equal(await a, true, "A's acked at its take");
    assert.equal(acks(h).filter((seq) => seq === 1).length, 1, "exactly once");
    assert.equal(heldBack(h).includes(1), false, "never handed back");
  } finally {
    longTurn.open();
    await h.cleanup();
  }
});

test("an agent's own overdue trial, taken, is acked when its newer trial is taken: both acked exactly once", async () => {
  const quiet = gate();
  const { h, ledger } = await custodyHarness({
    custody: { trialFirstDelayMs: 150, trialMaxDelayMs: 150, trialWindowMs: 60_000 },
    // The launch steers a delivery into the running turn.
    deps: {
      prepareLaunch: async (ctx) => ({
        runtimeId: "grok",
        installation: { kind: "available", via: "bundled" },
        options: { cwd: ctx.workingDirectory, systemPrompt: ctx.standingPrompt },
        busyDelivery: "now",
      }),
    },
    // The first trial's turn says nothing until the gate opens.
    turn: async (turn) => { if (turn.input.includes("m-t1")) await quiet.wait; turn.say("ok"); },
  });
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    ledger.record(providerLimitCredentialKey("agent-1", request().config), quota(Date.now() + 30), { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h).length === 1, "held");
    await until(() => Date.now() >= lastHold(h, "agent-1").nextTrialAtMs!, "the trial time", 2_000);
    const t1 = deliver(h, "agent-1", "m-t1", 1);
    await until(() => h.events.some((event) => event.name === "daemon.agent.delivery_hold.trial" && event.attrs.outcome === "taken"), "trial 1 taken, no verdict");
    await until(() => Date.now() >= lastHold(h, "agent-1").nextTrialAtMs!, "trial 1 overdue", 2_000);
    // The same agent's next delivery is trial 2, steered into the running turn and taken.
    const t2 = deliver(h, "agent-1", "m-t2", 2);
    await until(() => h.events.filter((event) => event.name === "daemon.agent.delivery_hold.trial" && event.attrs.outcome === "taken").length === 2, "trial 2 taken");
    await until(() => acks(h).includes(1), "trial 1 acked when trial 2 took its place");
    quiet.open();
    assert.deepEqual(await Promise.all([t1, t2]), [true, true]);
    await until(() => lastHold(h, "agent-1").state === "released", "released");
    await sleep(30);
    assert.equal(acks(h).filter((seq) => seq === 1).length, 1);
    assert.equal(acks(h).filter((seq) => seq === 2).length, 1);
    assert.equal(heldBack(h).length, 0);
  } finally {
    quiet.open();
    await h.cleanup();
  }
});

// Tenny's note on #16460 (f18b3758): a launch ending with the agent's own
// superseded trial taken AND its newer trial still waiting in `pending` left
// the newer one carried as a trial, with the breaker still naming the agent.
test("a crash with a superseded taken trial and the agent's newer trial still waiting: the old one acked, the newer one fails (handed back held, the wait doubled)", async () => {
  const quiet = gate();
  // The process dies with no turn end of its own: only the session's end settles the trials.
  let crashing = false;
  const { h, ledger } = await custodyHarness({
    custody: { trialFirstDelayMs: 150, trialMaxDelayMs: 1_000, trialWindowMs: 60_000 },
    turn: async (turn) => { if (turn.input.includes("m-t1")) await quiet.wait; turn.say("ok"); },
    wrapSession: (session) => new Proxy(session, {
      get(target, property, receiver) {
        if (property === "events") {
          return (observer: (event: Event) => void, options?: EventsOptions) => target.events((event: Event) => {
            if (crashing && event.kind === "turn_ended") return;
            observer(event);
          }, options);
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    }),
  });
  const trialEvents = (outcome: string) => h.events.filter((event) => event.name === "daemon.agent.delivery_hold.trial" && event.attrs.outcome === outcome);
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    ledger.record(providerLimitCredentialKey("agent-1", request().config), quota(Date.now() + 30), { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h).length === 1, "held");
    await until(() => Date.now() >= lastHold(h, "agent-1").nextTrialAtMs!, "the trial time", 2_000);
    const t1 = deliver(h, "agent-1", "m-t1", 1);
    await until(() => trialEvents("taken").length === 1, "trial 1 taken, its turn quiet");
    await until(() => Date.now() >= lastHold(h, "agent-1").nextTrialAtMs!, "trial 1 overdue", 2_000);
    // The same agent's next delivery is trial 2: it waits behind trial 1's turn, not taken.
    const t2 = deliver(h, "agent-1", "m-t2", 2);
    await until(() => trialEvents("started").length === 2, "trial 2 started");
    await until(() => pendings(h, 2).length === 1, "trial 2 waits");
    const beforeCrash = lastHold(h, "agent-1").nextTrialAtMs!;
    crashing = true;
    await h.sessions[0]!.dispose();
    assert.equal(await t1, true, "the superseded trial the runtime took is acked");
    assert.equal(await t2, false, "the newer trial failed with the session: handed back");
    assert.deepEqual(heldBack(h), [2]);
    assert.equal(acks(h).filter((seq) => seq === 1).length, 1);
    assert.equal(trialEvents("failed").length, 1, "the newer trial counted as failed");
    const after = holds(h, "agent-1").filter((frame) => frame.state === "held").at(-1)!;
    assert.ok(after.nextTrialAtMs! > beforeCrash, "a later trial time stated: the breaker no longer runs trial 2");
    assert.ok(h.frames.lastIndexOf(after) < h.frames.findIndex((frame) => frame.type === "agent:delivery:rejected"), "stated before the hand-back");
  } finally {
    quiet.open();
    await h.cleanup();
  }
});

test("a shutdown hands nothing back as no_process: a waiting delivery is acked as custody did (unread on the server for the next start)", async () => {
  const busy = gate();
  const { h } = await custodyHarness({ turn: async (turn) => { if (turn.input.includes("m-busy")) await busy.wait; turn.say("ok"); } });
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    void deliver(h, "agent-1", "m-busy", 1);
    await until(() => h.inputs.length === 2, "the busy turn runs");
    const waiting = deliver(h, "agent-1", "m-wait", 2);
    await until(() => pendings(h, 2).length === 1, "pending");
    await h.host.stopAll();
    assert.equal(await waiting, true);
    assert.equal(h.framesOf("agent:delivery:rejected").length, 0);
  } finally {
    busy.open();
    await h.cleanup();
  }
});

test("a crash mid-trial is a failed trial: the next time stated, its delivery handed back held, then (no restart) released", async () => {
  const slow = gate();
  // The process dies with no turn end of its own: only the session's end can fail the trial.
  let crashing = false;
  const { h, ledger } = await custodyHarness({
    custody: { trialFirstDelayMs: 100, trialMaxDelayMs: 1_000, trialWindowMs: 60_000 },
    turn: async (turn) => { if (turn.input.includes("m-trial")) await slow.wait; turn.say("ok"); },
    wrapSession: (session) => new Proxy(session, {
      get(target, property, receiver) {
        if (property === "events") {
          return (observer: (event: Event) => void, options?: EventsOptions) => target.events((event: Event) => {
            if (crashing && event.kind === "turn_ended") return;
            observer(event);
          }, options);
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    }),
  });
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    ledger.record(providerLimitCredentialKey("agent-1", request().config), quota(Date.now() + 10), { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h).length === 1, "held");
    await until(() => Date.now() >= holds(h)[0]!.nextTrialAtMs!, "the trial time", 2_000);
    const trial = deliver(h, "agent-1", "m-trial", 5);
    await until(() => h.inputs.some((input) => input.includes("m-trial")), "the trial runs");
    crashing = true;
    await h.sessions[0]!.dispose();
    assert.equal(await trial, false, "handed back");
    assert.deepEqual(heldBack(h), [5]);
    const after = holds(h, "agent-1").filter((frame) => frame.state === "held").at(-1)!;
    const failedAt = (h.frames as Frame[]).find((frame) => frame.type === "agent:delivery:rejected")!.atMs!;
    assert.ok(after.nextTrialAtMs! - failedAt >= 150, "the wait doubled (100 ms, then 200 ms)");
    assert.ok(h.frames.lastIndexOf(after) < h.frames.findIndex((frame) => frame.type === "agent:delivery:rejected"), "stated before the hand-back");
    await until(() => lastHold(h, "agent-1").state === "released", "the exit leaves nothing held");
    assert.ok(h.frames.findIndex((frame) => frame.type === "agent:delivery:rejected") < h.frames.lastIndexOf(lastHold(h, "agent-1")), "the hand-back before the release");
  } finally {
    slow.open();
    await h.cleanup();
  }
});

test("the fallback to the legacy host releases the stated hold", async () => {
  const opening = gate();
  const { h, ledger } = await custodyHarness({
    openSession: async () => { await opening.wait; throw new Error("open failed"); },
  });
  try {
    const started = h.host.start(request());
    await until(() => h.host.owns("agent-1"), "the start is registered");
    ledger.record(providerLimitCredentialKey("agent-1", request().config), quota(Date.now() + 60 * 60_000), { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h).length === 1, "held while it launches");
    opening.open();
    const outcome = await started;
    assert.equal(outcome.kind, "fallback");
    assert.equal(lastHold(h, "agent-1").state, "released", "the legacy host runs it now: released");
  } finally {
    opening.open();
    await h.cleanup();
  }
});

test("pending renewals go on across a disconnect (renewed at once after the ready) and a coalesced re-send is reported pending", async () => {
  const busy = gate();
  const { h } = await custodyHarness({
    custody: { pendingRenewMs: 40 },
    turn: async (turn) => { if (turn.input.includes("m-busy")) await busy.wait; turn.say("ok"); },
  });
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    void deliver(h, "agent-1", "m-busy", 1);
    await until(() => h.inputs.length === 2, "the busy turn runs");
    const waiting = deliver(h, "agent-1", "m-wait", 2);
    await until(() => pendings(h, 2).length === 1, "pending");
    // The server's ack wait ran out: the same delivery again, coalesced, says pending at once.
    const resent = deliver(h, "agent-1", "m-wait", 2);
    assert.equal(pendings(h, 2).length, 2, "the re-send is reported pending");
    h.host.setServerDeliveryHoldCapable(false);
    const before = pendings(h, 2).length;
    await sleep(120);
    assert.equal(pendings(h, 2).length, before, "nothing sent while disconnected");
    h.host.setServerDeliveryHoldCapable(true);
    // One frame per context the delivery carries (the first send and its re-send).
    assert.equal(pendings(h, 2).length, before + 2, "renewed at once on the new connection");
    await sleep(100);
    assert.ok(pendings(h, 2).length >= before + 4, "and the renewals go on");
    busy.open();
    assert.deepEqual(await Promise.all([waiting, resent]), [true, true]);
    await until(() => h.inputs.length === 3, "its turn");
    await sleep(20);
    assert.equal(h.inputs.filter((input) => input.includes("m-wait")).length, 1, "taken once");
  } finally {
    busy.open();
    await h.cleanup();
  }
});

// ---- #proj-runtime:#107: every hold has an end, and a real request can end it ----

const BILLING_TEXT = "Your credit balance is too low to access the API";

test("#107 a failed trial of a billing hold: its delivery goes back held (not acked, not lost, written once), the later trial is stated first, nothing else surfaces; the next trial passes", async () => {
  let failTrial = true;
  const { h, ledger } = await custodyHarness({
    custody: { trialFirstDelayMs: 150, trialMaxDelayMs: 1_200, trialWindowMs: 60_000 },
    turn: (turn) => {
      if (failTrial && turn.input.includes("m-trial")) throw new Error(BILLING_TEXT);
      turn.say("ok");
    },
  });
  const key = providerLimitCredentialKey("agent-1", request().config);
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    ledger.recordInvalid(key, { invalidReason: "billing", recordedAtMs: Date.now() }, { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h, "agent-1").length === 1, "held");
    const firstTrialAt = lastHold(h, "agent-1").nextTrialAtMs!;
    assert.ok(firstTrialAt > Date.now(), "a billing hold has a trial time (never tried before #107 on the legacy host; tried here since #136)");
    const exitedBefore = h.framesOf("agent:process_exited").length;
    await until(() => Date.now() >= firstTrialAt, "the trial time", 2_000);
    assert.equal(await deliver(h, "agent-1", "m-trial", 7), false, "the trial failed: back to the server");
    assert.deepEqual(heldBack(h), [7]);
    assert.equal(acks(h).includes(7), false, "not acked");
    assert.equal(h.inputs.filter((input) => input.includes("m-trial")).length, 1, "written once");
    const afterFail = lastHold(h, "agent-1");
    assert.equal(afterFail.state, "held");
    assert.ok(afterFail.nextTrialAtMs! > firstTrialAt, "a later trial");
    assert.ok(h.frames.lastIndexOf(afterFail) < indexOf(h, (frame) => frame.type === "agent:delivery:rejected" && frame.seq === 7), "stated before the hand-back");
    assert.equal(h.framesOf("agent:process_exited").length, exitedBefore, "the session is kept");
    assert.deepEqual(h.framesOf("agent:runtime:outcome").filter((frame) => frame.outcome.kind === "terminal_failure"), [], "no terminal failure for the server to report");
    assert.equal(ledger.invalidFor(key, null)?.invalidReason, "billing", "recorded again (its expiry moves)");

    failTrial = false;
    await until(() => Date.now() >= afterFail.nextTrialAtMs!, "the next trial time", 3_000);
    assert.equal(await deliver(h, "agent-1", "m-trial", 7), true, "the same delivery again: taken, acked");
    await until(() => lastHold(h, "agent-1").state === "released", "released");
    assert.ok(["ledger", "trial_passed"].includes(String(lastHold(h, "agent-1").releaseCause)));
    assert.equal(acks(h).filter((seq) => seq === 7).length, 1, "acked exactly once");
    assert.equal(ledger.hasInvalid(key), false, "model output released the record");
  } finally {
    await h.cleanup();
  }
});

test("#107 a used-up quota whose reset is days away is tried during its wait (the quota wait), not at the reset; a passing trial releases the sign-in", async () => {
  const { h, ledger } = await custodyHarness({
    custody: { trialFirstDelayMs: 60 * 60_000, quotaTrialFirstDelayMs: 150, quotaTrialMaxDelayMs: 600, trialWindowMs: 60_000 },
  });
  try {
    await h.host.start(startRequest("agent-1", codexShared()));
    await h.host.start(startRequest("agent-2", codexShared()));
    await until(() => h.inputs.length === 2, "both first turns");
    const reset = Date.now() + 3 * 24 * 60 * 60_000;
    ledger.record(SHARED, quota(reset, { resetsAt: new Date(reset).toISOString() }), { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h, "agent-1").length === 1 && holds(h, "agent-2").length === 1, "both held");
    const held = lastHold(h, "agent-1");
    assert.equal(held.untilMs, reset);
    assert.ok(held.nextTrialAtMs! < Date.now() + 1_000, "tried mid-wait, not at the reset 3 days out");
    await until(() => Date.now() >= held.nextTrialAtMs!, "the trial time", 2_000);
    assert.equal(await deliver(h, "agent-1", "m-1", 1), true, "the trial runs past the ledger's wait and passes");
    await until(() => lastHold(h, "agent-2").state === "released", "every agent on the sign-in released");
    assert.ok(["ledger", "trial_passed"].includes(String(lastHold(h, "agent-1").releaseCause)), "evidence");
    assert.equal(ledger.get(SHARED, Date.now(), undefined), undefined, "the limit is gone from the ledger");
  } finally {
    await h.cleanup();
  }
});

test("#107 an expired billing record: released as wait_ended (no evidence); the next delivery is the trial: failed, it is held again (not acked, not lost); a later trial passes", async () => {
  let failTrial = true;
  const ledger = new ProviderLimitLedger({ invalidHoldMaxMs: 400 });
  const { h } = await custodyHarness({
    ledger,
    custody: { trialFirstDelayMs: 150, trialMaxDelayMs: 1_200, trialWindowMs: 60_000 },
    turn: (turn) => {
      if (failTrial && turn.input.includes("m-after")) throw new Error(BILLING_TEXT);
      turn.say("ok");
    },
  });
  const key = providerLimitCredentialKey("agent-1", request().config);
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    ledger.recordInvalid(key, { invalidReason: "billing", recordedAtMs: Date.now() }, { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h, "agent-1").length === 1, "held");
    await until(() => lastHold(h, "agent-1").state === "released", "the record expired", 2_000);
    assert.equal(lastHold(h, "agent-1").releaseCause, "wait_ended", "no evidence the balance is paid");
    assert.equal(ledger.hasInvalid(key), false);

    assert.equal(await deliver(h, "agent-1", "m-after", 3), false, "the first request after the expiry failed: held again");
    assert.deepEqual(heldBack(h), [3]);
    assert.equal(acks(h).includes(3), false, "not acked");
    assert.equal(h.inputs.filter((input) => input.includes("m-after")).length, 1, "written once (as the trial)");
    const again = lastHold(h, "agent-1");
    assert.equal(again.state, "held");
    assert.ok(again.nextTrialAtMs! > Date.now(), "the next trial is stated");

    failTrial = false;
    await until(() => Date.now() >= again.nextTrialAtMs!, "the next trial time", 3_000);
    assert.equal(await deliver(h, "agent-1", "m-after", 3), true);
    await until(() => lastHold(h, "agent-1").state === "released", "released");
    assert.ok(["ledger", "trial_passed"].includes(String(lastHold(h, "agent-1").releaseCause)));
    assert.equal(acks(h).filter((seq) => seq === 3).length, 1, "acked exactly once");
  } finally {
    await h.cleanup();
    ledger.close();
  }
});

test("#107 review: an expired record's probation outlives an unrelated provider-limit change on the sign-in (another pool's limit released); the next delivery is still the trial", async () => {
  const ledger = new ProviderLimitLedger({ invalidHoldMaxMs: 300 });
  const { h } = await custodyHarness({
    ledger,
    custody: { trialFirstDelayMs: 150, trialMaxDelayMs: 1_200, trialWindowMs: 60_000 },
    turn: (turn) => {
      if (turn.input.includes("m-after")) throw new Error(BILLING_TEXT);
      turn.say("ok");
    },
  });
  const key = providerLimitCredentialKey("agent-1", request().config);
  try {
    await h.host.start(request());
    await until(() => h.inputs.length === 1, "the first turn");
    ledger.recordInvalid(key, { invalidReason: "billing", recordedAtMs: Date.now() }, { host: "legacy", agentId: "elsewhere" });
    await until(() => holds(h, "agent-1").length === 1, "held");
    await until(() => lastHold(h, "agent-1").state === "released", "the record expired", 2_000);
    // Another pool's limit on the same sign-in comes and goes: no news about the credential.
    ledger.record(key, quota(Date.now() + 60 * 60_000, { pool: "model:elsewhere" }), { host: "legacy", agentId: "elsewhere" });
    ledger.releaseMatching(key, "account_usage_available", { host: "daemon" }, () => true, Date.now());
    assert.equal(await deliver(h, "agent-1", "m-after", 4), false, "still taken as the trial: failed, held again");
    assert.deepEqual(heldBack(h), [4]);
    assert.equal(acks(h).includes(4), false);
    assert.equal(lastHold(h, "agent-1").state, "held");
  } finally {
    await h.cleanup();
    ledger.close();
  }
});
