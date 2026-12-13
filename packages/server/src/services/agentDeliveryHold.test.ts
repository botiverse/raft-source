import assert from "node:assert/strict";

import {
  InMemoryAgentDeliveryHoldStore,
  decodeAgentDeliveryHold,
  deliveryHoldActivityOf,
  deliveryHoldDescription,
  deliveryHoldForMachine,
  encodeAgentDeliveryHold,
  isDeliveryHoldTrialDue,
  isNewDeliveryHold,
  updateAgentDeliveryHold,
  type AgentDeliveryHold,
} from "./agentDeliveryHold";

const hold: AgentDeliveryHold = {
  machineId: "machine-1",
  daemonInstanceId: "daemon-a",
  launchId: "launch-1",
  reason: "provider_limit",
  untilMs: 5_000,
  nextTrialAtMs: 3_000,
  heldAtMs: 1_000,
  detail: null,
  model: null,
  window: null,
  resetsAtMs: null,
  source: "hold_frame",
};

test("a stored hold reads back as written; a released one as null; anything else as unreadable", () => {
  assert.deepEqual(decodeAgentDeliveryHold(encodeAgentDeliveryHold(hold)), hold);
  assert.equal(decodeAgentDeliveryHold(encodeAgentDeliveryHold(null)), null);
  for (const raw of [undefined, "{", "[]", JSON.stringify({ ...hold, reason: "maintenance" }), JSON.stringify({ ...hold, machineId: "" }), JSON.stringify({ ...hold, heldAtMs: "1" })]) {
    assert.equal(decodeAgentDeliveryHold(raw), undefined, String(raw));
  }
  assert.deepEqual(decodeAgentDeliveryHold(JSON.stringify({ ...hold, untilMs: -1, nextTrialAtMs: "x", launchId: 7, daemonInstanceId: undefined })), { ...hold, untilMs: null, nextTrialAtMs: null, launchId: null, daemonInstanceId: null });
});

test("a record written before the description fields reads as a hold frame's naming none; the description reads back", () => {
  const { detail: _d, model: _m, window: _w, resetsAtMs: _r, source: _s, ...older } = hold;
  assert.deepEqual(decodeAgentDeliveryHold(JSON.stringify(older)), hold);
  const described = { ...hold, detail: "quota_exhausted" as const, model: "Fable", window: "seven_day" as const, resetsAtMs: 4_000, source: "activity" as const };
  assert.deepEqual(decodeAgentDeliveryHold(encodeAgentDeliveryHold(described)), described);
  // A sub-reason of the other reason, an unknown window, a model too long: not named.
  assert.deepEqual(
    decodeAgentDeliveryHold(JSON.stringify({ ...described, detail: "billing", window: "monthly", model: "x".repeat(65), source: "other" })),
    { ...described, detail: null, window: null, model: null, source: "hold_frame" },
  );
  const credential = { ...hold, reason: "credential_invalid" as const, untilMs: null };
  assert.deepEqual(decodeAgentDeliveryHold(JSON.stringify({ ...credential, detail: "user_reauth", model: "Fable", window: "seven_day", resetsAtMs: 1 })), { ...credential, detail: "user_reauth" });
});

test("the shown hold: since is the server's latest held; a passed end or reset is dropped (still held)", () => {
  const described = { ...hold, detail: "quota_exhausted" as const, model: "Fable", window: "seven_day" as const, resetsAtMs: 4_000 };
  assert.deepEqual(deliveryHoldActivityOf(described, 1_000), { reason: "provider_limit", detail: "quota_exhausted", untilMs: 5_000, since: 1_000, model: "Fable", window: "seven_day", resetsAtMs: 4_000 });
  assert.deepEqual(deliveryHoldActivityOf(described, 6_000), { reason: "provider_limit", detail: "quota_exhausted", since: 1_000, model: "Fable", window: "seven_day" });
  assert.deepEqual(deliveryHoldActivityOf({ ...hold, reason: "credential_invalid", untilMs: null, detail: "billing" }, 1_000), { reason: "credential_invalid", detail: "billing", since: 1_000 });
});

test("the carrier describes a hold of its own reason only", () => {
  const carrier = { reason: "provider_limit" as const, detail: "quota_exhausted" as const, since: 1, model: "Fable", window: "five_hour" as const, resetsAtMs: 9 };
  assert.deepEqual(deliveryHoldDescription(carrier, "provider_limit"), { detail: "quota_exhausted", model: "Fable", window: "five_hour", resetsAtMs: 9 });
  assert.deepEqual(deliveryHoldDescription(carrier, "credential_invalid"), { detail: null, model: null, window: null, resetsAtMs: null });
  assert.deepEqual(deliveryHoldDescription(null, "provider_limit"), { detail: null, model: null, window: null, resetsAtMs: null });
});

test("a new hold (a log row) is one that starts or names another cause; a re-statement or one naming more is not", () => {
  const quota = { ...hold, detail: "quota_exhausted" as const, model: "Fable", window: "seven_day" as const };
  assert.equal(isNewDeliveryHold(null, hold), true, "starts");
  assert.equal(isNewDeliveryHold({ ...hold, machineId: "machine-0" }, hold), true, "another machine's");
  assert.equal(isNewDeliveryHold(hold, { ...hold, reason: "credential_invalid" }), true, "another reason");
  assert.equal(isNewDeliveryHold(quota, { ...quota, model: "Opus" }), true, "another model's window");
  assert.equal(isNewDeliveryHold(quota, { ...quota, detail: "transient_rate_limit" }), true, "another sub-reason");
  assert.equal(isNewDeliveryHold(hold, quota), false, "the carrier names what the hold frame did not");
  assert.equal(isNewDeliveryHold(quota, { ...quota, untilMs: 9_000, nextTrialAtMs: 8_000, heldAtMs: 7_000, resetsAtMs: 8_500 }), false, "a re-statement with a later end and trial");
});

test("a hold holds the agent only on the machine that stated it; its trial is due from nextTrialAtMs", () => {
  assert.equal(deliveryHoldForMachine({ hold, version: 1 }, "machine-1"), hold);
  assert.equal(deliveryHoldForMachine({ hold, version: 1 }, "machine-2"), null);
  assert.equal(deliveryHoldForMachine({ hold, version: 1 }, null), null);
  assert.equal(deliveryHoldForMachine({ hold: null, version: 2 }, "machine-1"), null);
  assert.equal(isDeliveryHoldTrialDue(hold, 2_999), false);
  assert.equal(isDeliveryHoldTrialDue(hold, 3_000), true);
  assert.equal(isDeliveryHoldTrialDue({ ...hold, nextTrialAtMs: null }, 1e12), false);
});

test("updates are compare-and-set: a writer that read an older version retries on the current one", async () => {
  const store = new InMemoryAgentDeliveryHoldStore();
  assert.deepEqual(await updateAgentDeliveryHold(store, "agent-1", () => hold), { previous: null, next: hold, version: 1 });
  // Another replica releases between this writer's read and its write.
  let raced = false;
  const wrote = await updateAgentDeliveryHold(store, "agent-1", (current) => {
    if (!raced) {
      raced = true;
      void store.compareAndSetAgentDeliveryHold("agent-1", 1, null);
    }
    return current?.machineId === "machine-1" ? null : undefined;
  });
  assert.equal(wrote, null, "the retry sees it released already and writes nothing");
  assert.deepEqual(await store.getAgentDeliveryHold("agent-1"), { hold: null, version: 2 });
  assert.equal(await store.compareAndSetAgentDeliveryHold("agent-1", 1, hold), false, "a stale version cannot bring the hold back");
});
