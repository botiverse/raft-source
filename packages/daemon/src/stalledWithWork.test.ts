// Reconciler step 9: the pure stalled-with-work rule (rows C14, C15). The
// host-side triggers are in agentProcessManager.stalledWithWork.test.ts.
import { OPEN_TOOL_CAP_MS, STALLED_WITH_WORK_THRESHOLDS, openToolCapVerdict, stalledWithWork, type StalledWithWorkFacts } from "./stalledWithWork";

const MIN = 60_000;

/** A direct-stdin runtime in a turn, a message queued, silent past the threshold. */
function facts(overrides: Partial<StalledWithWorkFacts> = {}): StalledWithWorkFacts {
  return {
    inboxLength: 1,
    appInboxNoticeWaiting: false,
    turnInProgress: true,
    recoveryUnderway: false,
    deliveryHold: null,
    supportsStdinNotification: true,
    busyDeliveryMode: "direct",
    hasSession: true,
    outstandingToolUses: 0,
    hasDirectStdinRecoveryEvidence: false,
    openToolHoldsNoLiveWork: false,
    processAlive: undefined,
    runtimeProgressIsStale: false,
    staleForMs: 16 * MIN,
    ...overrides,
  };
}

test("stalled with work queued past the threshold is broken; at exactly the threshold too", () => {
  expect(stalledWithWork(facts())).toEqual({ broken: true, reason: "stalled_with_work", thresholdMs: 15 * MIN });
  expect(stalledWithWork(facts({ staleForMs: 15 * MIN })).broken).toBe(true);
});

test("before the threshold: not broken, with the time left until it (the deadline)", () => {
  expect(stalledWithWork(facts({ staleForMs: 15 * MIN - 1 }))).toEqual({ broken: false, reason: "runtime_progress_recent", deadlineInMs: 1 });
  expect(stalledWithWork(facts({ staleForMs: 4 * MIN }))).toEqual({ broken: false, reason: "runtime_progress_recent", deadlineInMs: 11 * MIN });
});

test("a stall the host latched counts as past the threshold", () => {
  expect(stalledWithWork(facts({ staleForMs: MIN, runtimeProgressIsStale: true })).broken).toBe(true);
});

test("stalled without queued work is only a fact (C15)", () => {
  expect(stalledWithWork(facts({ inboxLength: 0, staleForMs: 10 * 60 * MIN }))).toEqual({ broken: false, reason: "empty_inbox" });
});

test("an app Inbox notice waiting for the turn is queued work as a message is (C14); with neither, C15", () => {
  const noticeOnly = { inboxLength: 0, appInboxNoticeWaiting: true };
  expect(stalledWithWork(facts(noticeOnly))).toEqual({ broken: true, reason: "stalled_with_work", thresholdMs: 15 * MIN });
  expect(stalledWithWork(facts({ ...noticeOnly, staleForMs: 4 * MIN }))).toEqual({ broken: false, reason: "runtime_progress_recent", deadlineInMs: 11 * MIN });
  expect(stalledWithWork(facts({ ...noticeOnly, deliveryHold: "drain" })).reason).toBe("delivery_held");
  expect(stalledWithWork(facts({ ...noticeOnly, turnInProgress: false })).reason).toBe("turn_not_in_progress");
  expect(stalledWithWork(facts({ ...noticeOnly, outstandingToolUses: 1 })).reason).toBe("runtime_not_restartable");
  expect(stalledWithWork(facts({ inboxLength: 0, appInboxNoticeWaiting: false })).reason).toBe("empty_inbox");
});

test("an idle process with unread messages, or one already being stopped, is not stalled", () => {
  expect(stalledWithWork(facts({ turnInProgress: false })).reason).toBe("turn_not_in_progress");
  expect(stalledWithWork(facts({ recoveryUnderway: true })).reason).toBe("recovery_underway");
});

test.each(["provider_limit", "credential_invalid", "runtime_error_backoff"] as const)("held deliveries (%s) wait by design: never stalled", (deliveryHold) => {
  expect(stalledWithWork(facts({ deliveryHold, staleForMs: 5 * 60 * MIN }))).toEqual({ broken: false, reason: "delivery_held" });
});

test("direct-stdin: an open tool holds the process unless stdin is broken or the tool holds no live work; no session holds it too", () => {
  expect(stalledWithWork(facts({ outstandingToolUses: 1 })).reason).toBe("runtime_not_restartable");
  expect(stalledWithWork(facts({ outstandingToolUses: 1, hasDirectStdinRecoveryEvidence: true })).broken).toBe(true);
  expect(stalledWithWork(facts({ outstandingToolUses: 1, openToolHoldsNoLiveWork: true })).broken).toBe(true);
  expect(stalledWithWork(facts({ hasSession: false })).reason).toBe("runtime_not_restartable");
  expect(stalledWithWork(facts({ busyDeliveryMode: "notification" })).reason).toBe("runtime_not_restartable");
});

test("non-stdin: alive waits 60 minutes with no open tool; not known alive, or latched, uses the stall threshold", () => {
  const nonStdin = { supportsStdinNotification: false, busyDeliveryMode: "none" as const };
  expect(stalledWithWork(facts({ ...nonStdin, processAlive: true, staleForMs: 16 * MIN }))).toEqual({ broken: false, reason: "runtime_progress_recent", deadlineInMs: 44 * MIN });
  expect(stalledWithWork(facts({ ...nonStdin, processAlive: true, staleForMs: 60 * MIN }))).toEqual({ broken: true, reason: "stalled_with_work", thresholdMs: 60 * MIN });
  expect(stalledWithWork(facts({ ...nonStdin, processAlive: true, outstandingToolUses: 1, staleForMs: 10 * 60 * MIN })).reason).toBe("runtime_not_restartable");
  expect(stalledWithWork(facts({ ...nonStdin, processAlive: false, staleForMs: 16 * MIN })).broken).toBe(true);
  expect(stalledWithWork(facts({ ...nonStdin, processAlive: undefined, outstandingToolUses: 1, staleForMs: 16 * MIN })).broken).toBe(true);
  expect(stalledWithWork(facts({ ...nonStdin, processAlive: true, runtimeProgressIsStale: true, staleForMs: 16 * MIN })).broken).toBe(true);
});

test("thresholds are the rule's input", () => {
  expect(STALLED_WITH_WORK_THRESHOLDS).toEqual({ stallMs: 15 * MIN, nonStdinAliveStallMs: 60 * MIN });
  expect(stalledWithWork(facts({ staleForMs: 2 * MIN }), { stallMs: MIN, nonStdinAliveStallMs: 4 * MIN }).broken).toBe(true);
});

// #proj-raft-computer:#183 step 2: the open tool cap.
describe("openToolCapVerdict", () => {
  const HOUR = 60 * MIN;
  /** A Claude turn with one open tool call, a message queued, silent past the cap. */
  const capFacts = (overrides: Partial<StalledWithWorkFacts> = {}) => facts({ outstandingToolUses: 1, staleForMs: 3 * HOUR, ...overrides });

  test("the cap is 3 hours", () => {
    expect(OPEN_TOOL_CAP_MS).toBe(3 * HOUR);
  });

  test("fires at and past the cap with every condition held; says how long it was silent", () => {
    expect(openToolCapVerdict(capFacts())).toEqual({ fire: true, silentMs: 3 * HOUR, capMs: 3 * HOUR });
    expect(openToolCapVerdict(capFacts({ staleForMs: 5 * HOUR }))).toEqual({ fire: true, silentMs: 5 * HOUR, capMs: 3 * HOUR });
    expect(openToolCapVerdict(capFacts({ inboxLength: 0, appInboxNoticeWaiting: true })).fire, "an app notice is queued work").toBe(true);
    expect(stalledWithWork(capFacts()), "the case it is for: stalledWithWork keeps the open tool").toMatchObject({ broken: false, reason: "runtime_not_restartable" });
  });

  test("before the cap: no fire, with the time left until it", () => {
    expect(openToolCapVerdict(capFacts({ staleForMs: 3 * HOUR - MIN }))).toEqual({ fire: false, deadlineInMs: MIN });
    expect(openToolCapVerdict(capFacts({ staleForMs: 2 * HOUR }), HOUR)).toEqual({ fire: true, silentMs: 2 * HOUR, capMs: HOUR });
  });

  test.each<[string, Partial<StalledWithWorkFacts>]>([
    ["no queued work", { inboxLength: 0, appInboxNoticeWaiting: false }],
    ["no turn under way", { turnInProgress: false }],
    ["a delivery hold", { deliveryHold: "provider_limit" }],
    ["a stop underway", { recoveryUnderway: true }],
    ["no open tool", { outstandingToolUses: 0 }],
  ])("%s: no fire, no deadline", (_label, overrides) => {
    expect(openToolCapVerdict(capFacts(overrides))).toEqual({ fire: false });
  });
});
