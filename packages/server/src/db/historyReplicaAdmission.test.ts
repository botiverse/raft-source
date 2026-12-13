import { describe, expect, it } from "vitest";
import { canReadHistoryReplica, hasHistoryReplicaQuorum } from "./historyReplicaAdmission";

const now = 100_000;
const sample = { observedAtMs: now, receivedWalFullyReplayed: true, replayCommitMicros: 123000001n };

describe("degraded channel history admission", () => {
  it("counts unique current serving tasks, including silent tasks in the denominator", () => {
    const fleet = { rolloutComplete: true, primaryCommitMicros: 123000001n, healthyProbeAtMs: new Map<string, number>(), observedAtMs: now, desiredCount: 3, servingTaskIds: ["a", "b", "c"], unavailableProbeAtMs: new Map([["a", now], ["old", now]]) };
    expect(hasHistoryReplicaQuorum("a", fleet, now)).toBe(false);
    fleet.unavailableProbeAtMs.set("b", now - 15_000);
    expect(hasHistoryReplicaQuorum("a", fleet, now)).toBe(false);
    fleet.unavailableProbeAtMs.set("b", now);
    expect(hasHistoryReplicaQuorum("a", fleet, now)).toBe(true);
    expect(hasHistoryReplicaQuorum("c", fleet, now)).toBe(false);
    fleet.healthyProbeAtMs.set("c", now);
    expect(hasHistoryReplicaQuorum("a", fleet, now)).toBe(false);
    fleet.healthyProbeAtMs.clear();
    expect(hasHistoryReplicaQuorum("a", { ...fleet, rolloutComplete: false }, now)).toBe(false);
    expect(hasHistoryReplicaQuorum("a", null, now)).toBe(false);
  });


});

it("requires local probe failures even when request failures triggered fast-fail and peers voted", () => {
  const snapshot = { fastFail: true, consecutiveProbeFailures: 3, firstFailedProbeAtMs: now - 11_000, lastProbeAtMs: now };
  const fleet = { rolloutComplete: true, primaryCommitMicros: 123000001n, healthyProbeAtMs: new Map<string, number>(), observedAtMs: now, desiredCount: 1, servingTaskIds: ["a"], unavailableProbeAtMs: new Map([["a", now]]) };
  expect(canReadHistoryReplica(snapshot, "a", fleet, sample, now)).toBe(true);
  // Votes and fully replayed received WAL may look good while the replica
  // still lacks the primary commit containing the latest observed revocation.
  expect(canReadHistoryReplica(snapshot, "a", fleet, { ...sample, replayCommitMicros: 122700000n }, now)).toBe(false);
  expect(canReadHistoryReplica(snapshot, "a", fleet, { ...sample, replayCommitMicros: 123300002n }, now)).toBe(false);
  expect(canReadHistoryReplica(snapshot, "a", fleet, { ...sample, replayCommitMicros: 123300001n }, now)).toBe(true);
  expect(canReadHistoryReplica(snapshot, "a", { ...fleet, primaryCommitMicros: null }, sample, now)).toBe(false);
  for (const override of [{ fastFail: false }, { consecutiveProbeFailures: 0 }, { lastProbeAtMs: null }]) {
    expect(canReadHistoryReplica({ ...snapshot, ...override }, "a", fleet, sample, now)).toBe(false);
  }
});
