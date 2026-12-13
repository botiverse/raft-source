import assert from "node:assert/strict";
import { test } from "vitest";

import type { MachineToServerMessage } from "@botiverse/raft-shared";

import { planReadyInventoryOnly, readyReconcileFingerprint } from "./readyInventoryOnly";

type Ready = Extract<MachineToServerMessage, { type: "ready" }>;
const ready = (fields: Partial<Ready> = {}): Ready => ({
  type: "ready",
  lifecycleAcks: [{ operationId: "op-1" }] as unknown as Ready["lifecycleAcks"],
  capabilities: ["agent:start"],
  daemonInstanceId: "instance-1",
  runningAgents: ["a", "b"],
  daemonVersion: "1.60.0",
  computerVersion: "1.60.0",
  migrationTransport: { provisioned: false, endpoint: null, leaseSource: null, capabilities: [], observedAt: "2026-12-07T00:00:00.000Z" } as Ready["migrationTransport"],
  ...fields,
});

test("the fingerprint ignores inventory, host facts, first-ready-only fields, running-agent order and the transport's observedAt", () => {
  const base = readyReconcileFingerprint(ready({ runtimeDetection: { status: "pending" } }));
  assert.equal(readyReconcileFingerprint(ready({
    runningAgents: ["b", "a"],
    runtimes: ["claude"],
    runtimeVersions: { claude: "2.1.0" },
    runtimeDetection: { status: "complete", durationMs: 1 },
    hostname: "h", os: "linux x64", deviceClass: "server" as Ready["deviceClass"], osRelease: "Ubuntu 26.04", nodeOnPath: true,
    runnerCredentialIds: ["cred-1"],
    migrationTransport: { provisioned: false, endpoint: null, leaseSource: null, capabilities: [], observedAt: "2026-12-07T00:00:09.000Z" } as Ready["migrationTransport"],
  })), base);
});

test("the fingerprint changes with anything else the reconcile reads, including fields it does not name", () => {
  const base = readyReconcileFingerprint(ready());
  for (const changed of [
    { runningAgents: ["a"] },
    { daemonInstanceId: "instance-2" },
    { daemonVersion: "1.60.1" },
    { computerVersion: "1.60.1" },
    { capabilities: ["agent:start", "agent:stop"] },
    { runningAgentConfigRevisions: { a: 2 } },
    { runtimeOutcomeUnreliableAgents: ["a"] },
    { lifecycleAcks: [{ operationId: "op-2" }] },
    { upgradeScope: { status: "unavailable" } },
    { migrationTransport: { provisioned: true, endpoint: null, leaseSource: "server", capabilities: [], observedAt: "2026-12-07T00:00:00.000Z" } },
    { someFutureField: 1 },
  ] as Array<Partial<Ready>>) {
    assert.notEqual(readyReconcileFingerprint(ready(changed)), base, JSON.stringify(changed));
  }
});

test("only a detection round's inventory ready on a connection that settled with the same fingerprint is light", () => {
  const plan = (input: Partial<Parameters<typeof planReadyInventoryOnly>[0]>) => planReadyInventoryOnly({ runtimeDetectionStatus: "complete", firstReady: false, settledFingerprint: "f", fingerprint: "f", settledRuntimes: ["claude", "codex"], runtimes: ["claude"], ...input });
  assert.deepEqual(plan({}), { inventoryOnly: true });
  assert.deepEqual(plan({ runtimeDetectionStatus: "incomplete" }), { inventoryOnly: true });
  assert.deepEqual(plan({ runtimeDetectionStatus: "pending" }), { inventoryOnly: false, refusal: "no_inventory" });
  assert.deepEqual(plan({ runtimeDetectionStatus: null }), { inventoryOnly: false, refusal: "no_inventory" });
  assert.deepEqual(plan({ firstReady: true }), { inventoryOnly: false, refusal: "first_ready" });
  assert.deepEqual(plan({ settledFingerprint: null }), { inventoryOnly: false, refusal: "not_reconciled" });
  assert.deepEqual(plan({ settledFingerprint: undefined }), { inventoryOnly: false, refusal: "not_reconciled" });
  assert.deepEqual(plan({ fingerprint: "g" }), { inventoryOnly: false, refusal: "changed" });
  // A runtime the settled reconcile did not know may lift a wake block: only the full reconcile retries those wakes.
  assert.deepEqual(plan({ runtimes: ["claude", "gemini"] }), { inventoryOnly: false, refusal: "runtimes_added" });
  assert.deepEqual(plan({ settledRuntimes: null }), { inventoryOnly: false, refusal: "runtimes_added" });
  assert.deepEqual(plan({ runtimes: [] }), { inventoryOnly: true }, "a runtime gone is no reason");
});
