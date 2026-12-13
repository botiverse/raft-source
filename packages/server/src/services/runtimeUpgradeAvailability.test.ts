import assert from "node:assert/strict";

import {
  DAEMON_CAPABILITY_RUNTIME_UPGRADE,
  DAEMON_CAPABILITY_RUNTIME_UPGRADE_BROKEN_CHECK,
} from "@botiverse/raft-shared";

import { AgentOrchestrator } from "./agentOrchestrator";

function fakeOrchestrator(capabilities: readonly string[] | null) {
  const self = {
    readProbeCarrierFact: async () => (capabilities === null ? null : { capabilities }),
  };
  return {
    runtimeUpgradeAvailability: (machineId: string) =>
      AgentOrchestrator.prototype.runtimeUpgradeAvailability.call(self as unknown as AgentOrchestrator, machineId),
  };
}

test("runtimeUpgradeAvailability requires both DAEMON_CAPABILITY_RUNTIME_UPGRADE and DAEMON_CAPABILITY_RUNTIME_UPGRADE_BROKEN_CHECK", async () => {
  assert.equal(await fakeOrchestrator(null).runtimeUpgradeAvailability("m1"), "computer_offline");
  assert.equal(await fakeOrchestrator([]).runtimeUpgradeAvailability("m1"), "computer_upgrade_required");
  assert.equal(
    await fakeOrchestrator([DAEMON_CAPABILITY_RUNTIME_UPGRADE]).runtimeUpgradeAvailability("m1"),
    "computer_upgrade_required",
    "older Computers without #18017's broken-CLI check must not get the Upgrade button",
  );
  assert.equal(
    await fakeOrchestrator([DAEMON_CAPABILITY_RUNTIME_UPGRADE_BROKEN_CHECK]).runtimeUpgradeAvailability("m1"),
    "computer_upgrade_required",
  );
  assert.equal(
    await fakeOrchestrator([
      DAEMON_CAPABILITY_RUNTIME_UPGRADE,
      DAEMON_CAPABILITY_RUNTIME_UPGRADE_BROKEN_CHECK,
    ]).runtimeUpgradeAvailability("m1"),
    "ok",
  );
});
