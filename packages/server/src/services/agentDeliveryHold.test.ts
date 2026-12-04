import assert from "node:assert/strict";

import {
  InMemoryAgentDeliveryHoldStore,
  decodeAgentDeliveryHold,
  deliveryHoldForMachine,
  encodeAgentDeliveryHold,
  isDeliveryHoldTrialDue,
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
};

test("a stored hold reads back as written; a released one as null; anything else as unreadable", () => {
  assert.deepEqual(decodeAgentDeliveryHold(encodeAgentDeliveryHold(hold)), hold);
  assert.equal(decodeAgentDeliveryHold(encodeAgentDeliveryHold(null)), null);
  for (const raw of [undefined, "{", "[]", JSON.stringify({ ...hold, reason: "maintenance" }), JSON.stringify({ ...hold, machineId: "" }), JSON.stringify({ ...hold, heldAtMs: "1" })]) {
    assert.equal(decodeAgentDeliveryHold(raw), undefined, String(raw));
  }
  assert.deepEqual(decodeAgentDeliveryHold(JSON.stringify({ ...hold, untilMs: -1, nextTrialAtMs: "x", launchId: 7, daemonInstanceId: undefined })), { ...hold, untilMs: null, nextTrialAtMs: null, launchId: null, daemonInstanceId: null });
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
  assert.equal(await updateAgentDeliveryHold(store, "agent-1", () => hold), true);
  // Another replica releases between this writer's read and its write.
  let raced = false;
  const wrote = await updateAgentDeliveryHold(store, "agent-1", (current) => {
    if (!raced) {
      raced = true;
      void store.compareAndSetAgentDeliveryHold("agent-1", 1, null);
    }
    return current?.machineId === "machine-1" ? null : undefined;
  });
  assert.equal(wrote, false, "the retry sees it released already and writes nothing");
  assert.deepEqual(await store.getAgentDeliveryHold("agent-1"), { hold: null, version: 2 });
  assert.equal(await store.compareAndSetAgentDeliveryHold("agent-1", 1, hold), false, "a stale version cannot bring the hold back");
});
