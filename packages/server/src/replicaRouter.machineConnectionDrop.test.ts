// computer_key_rotated (adoption, handover) carries the new key's fingerprint
// to every replica: published with the drop, and handed to the handler by a
// foreign replica's subscriber, so no replica closes the new key's socket.
import assert from "node:assert/strict";

const published = vi.hoisted(() => [] as Array<{ channel: string; message: string }>);
vi.mock("./redis", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./redis")>()),
  getBoundedRedis: () => ({
    publish: async (channel: string, message: string) => {
      published.push({ channel, message });
      return 1;
    },
  }),
}));

import {
  REPLICA_ID,
  dropMachineConnectionEverywhere,
  handleReplicaMessage,
  setMachineConnectionDropHandler,
  type MachineConnectionDropOptions,
  type MachineConnectionDropReason,
} from "./replicaRouter";

afterEach(() => {
  setMachineConnectionDropHandler(null);
  published.length = 0;
});

test("a computer_key_rotated drop reaches this replica and, through the broadcast, every other one with the key to keep", async () => {
  const calls: Array<[string, MachineConnectionDropReason, MachineConnectionDropOptions | undefined]> = [];
  setMachineConnectionDropHandler((machineId, reason, options) => {
    calls.push([machineId, reason, options]);
  });

  await dropMachineConnectionEverywhere("machine-1", "computer_key_rotated", { keepComputerKeyFingerprint: "fp-new" });
  assert.deepEqual(calls, [["machine-1", "computer_key_rotated", { keepComputerKeyFingerprint: "fp-new" }]], "this replica first");
  assert.equal(published.length, 1);
  const signal = JSON.parse(published[0]!.message) as Record<string, unknown>;
  assert.deepEqual(signal, { machineId: "machine-1", reason: "computer_key_rotated", from: REPLICA_ID, keepComputerKeyFingerprint: "fp-new" });

  // Another replica receiving that broadcast.
  handleReplicaMessage(published[0]!.channel, JSON.stringify({ ...signal, from: "other-replica" }));
  assert.deepEqual(calls.at(-1), ["machine-1", "computer_key_rotated", { keepComputerKeyFingerprint: "fp-new" }]);
  // The replica's own broadcast is not handled twice.
  handleReplicaMessage(published[0]!.channel, published[0]!.message);
  assert.equal(calls.length, 2);
});

test("the older reasons publish and dispatch without a key to keep, as before", async () => {
  const calls: Array<[string, MachineConnectionDropReason, MachineConnectionDropOptions | undefined]> = [];
  setMachineConnectionDropHandler((machineId, reason, options) => {
    calls.push([machineId, reason, options]);
  });
  await dropMachineConnectionEverywhere("machine-1", "credential_revoked");
  assert.deepEqual(JSON.parse(published[0]!.message), { machineId: "machine-1", reason: "credential_revoked", from: REPLICA_ID });
  handleReplicaMessage(published[0]!.channel, JSON.stringify({ machineId: "machine-1", reason: "credential_revoked", from: "other-replica", keepComputerKeyFingerprint: 7 }));
  assert.deepEqual(calls, [["machine-1", "credential_revoked", undefined], ["machine-1", "credential_revoked", undefined]], "a malformed fingerprint is no fingerprint");
});
