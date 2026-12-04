import assert from "node:assert/strict";
import { createIntl, createIntlCache } from "react-intl";
import { en } from "../src/i18n/messages/en";
import { useAgentStore } from "../src/store/agentStore";
import { deliveryHoldOf, formatDeliveryHoldText } from "../src/utils/activity";
import type { DeliveryHoldActivityDiagnostic } from "@botiverse/raft-shared";

// The daemon states its delivery hold on every frame; the web shows
// "Can't respond: <reason>" whatever the activity, so whoever mentions the
// agent sees it at once.

const intl = createIntl({ locale: "en", messages: en }, createIntlCache());
const quota: DeliveryHoldActivityDiagnostic = { reason: "provider_limit", detail: "quota_exhausted", untilMs: 10_000, since: 1_000 };
const signIn: DeliveryHoldActivityDiagnostic = { reason: "credential_invalid", detail: "user_reauth", since: 1_000 };

afterEach(() => {
  useAgentStore.setState(useAgentStore.getInitialState(), true);
});

function push(seq: number, activity: string, detailKind: string, deliveryHold?: DeliveryHoldActivityDiagnostic) {
  useAgentStore.getState().updateActivity("agent-held", activity, {
    serverSeq: seq, timestamp: 500 + seq, joinKeys: { launchId: "launch-1", clientSeq: seq }, activityKind: activity, detailKind,
    traceJoin: { clientEventId: `evt-${seq}` }, isHeartbeat: false, isRefreshOnly: false, deliveryHold,
  });
  return useAgentStore.getState().agentActivities["agent-held"];
}

test("the store keeps the hold on any frame and drops it with the first frame without it", () => {
  assert.deepEqual(push(1, "online", "idle", signIn)?.deliveryHold, signIn);
  assert.deepEqual(push(2, "working", "running_command", signIn)?.deliveryHold, signIn, "a working frame keeps it");
  assert.deepEqual(push(3, "working", "running_command", quota)?.deliveryHold, quota, "a new hold on the same activity is a change");
  assert.equal(push(4, "working", "running_command")?.deliveryHold, undefined, "the release clears it");
});

test("deliveryHoldOf shows the hold on online and working, not offline or after the wait ended", () => {
  assert.deepEqual(deliveryHoldOf({ activity: "working", deliveryHold: signIn }), signIn);
  assert.deepEqual(deliveryHoldOf({ activity: "online", deliveryHold: quota, nowMs: 9_999 }), quota);
  assert.equal(deliveryHoldOf({ activity: "online", deliveryHold: quota, nowMs: 10_000 }), null, "the wait is over");
  assert.equal(deliveryHoldOf({ activity: "offline", deliveryHold: signIn }), null);
  assert.equal(deliveryHoldOf({ activity: "online" }), null, "an older daemon: nothing new");
});

test("the text names the reason, the runtime and the end of a usage limit", () => {
  const agent = { runtime: "claude", model: null };
  assert.equal(formatDeliveryHoldText(intl.formatMessage, signIn, agent), "Can't respond: Claude Code sign-in needs attention");
  const now = new Date(2026, 10, 23, 9, 0);
  const until = new Date(2026, 10, 23, 14, 5).getTime();
  assert.match(
    formatDeliveryHoldText(intl.formatMessage, { ...quota, untilMs: until }, agent, { now }),
    /^Can't respond: Claude Code usage limit reached, until .*(14:05|2:05)/,
  );
  assert.equal(formatDeliveryHoldText(intl.formatMessage, { reason: "provider_limit", since: 1 }, agent), "Can't respond: Claude Code usage limit reached");
  assert.equal(
    formatDeliveryHoldText(intl.formatMessage, { reason: "credential_invalid", detail: "billing", since: 1 }, agent),
    "Can't respond: Provider balance exhausted",
  );
});

test("#106: a limit the daemon scoped names the model's own window and its reported reset", () => {
  const agent = { runtime: "claude", model: "fable" };
  const now = new Date(2026, 10, 23, 9, 0);
  const reset = new Date(2026, 10, 23, 19, 0).getTime();
  const fable: DeliveryHoldActivityDiagnostic = { ...quota, untilMs: reset + 30_000, model: "Fable", window: "seven_day", resetsAtMs: reset };
  assert.match(
    formatDeliveryHoldText(intl.formatMessage, fable, agent, { now }),
    /^Can't respond: Claude Code Fable weekly limit, resets .*(19:00|7:00)/,
    "the reported reset, not the wait's end",
  );
  assert.match(
    formatDeliveryHoldText(intl.formatMessage, { ...fable, window: undefined, resetsAtMs: undefined, untilMs: reset }, agent, { now }),
    /^Can't respond: Claude Code Fable weekly limit, resets .*(19:00|7:00)/,
    "a model's own window is weekly; without a reported reset, the wait's end",
  );
  assert.match(
    formatDeliveryHoldText(intl.formatMessage, { ...fable, resetsAtMs: now.getTime() - 1, untilMs: reset }, agent, { now }),
    /^Can't respond: Claude Code Fable weekly limit, resets .*(19:00|7:00)/,
    "a reported reset that passed while the wait runs: the wait's end",
  );
  assert.equal(
    formatDeliveryHoldText(intl.formatMessage, { reason: "provider_limit", detail: "quota_exhausted", since: 1, window: "five_hour" }, agent),
    "Can't respond: Claude Code 5-hour limit reached",
  );
  assert.equal(
    formatDeliveryHoldText(intl.formatMessage, { reason: "provider_limit", detail: "transient_rate_limit", since: 1, window: "five_hour" }, agent),
    "Can't respond: Claude Code rate limit, retrying soon",
    "a rate limit keeps its words",
  );
});
