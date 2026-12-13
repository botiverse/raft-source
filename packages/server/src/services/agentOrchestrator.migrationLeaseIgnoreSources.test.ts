import assert from "node:assert/strict";
import {
  AGENT_MIGRATION_CAPABILITY,
  AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY,
  AGENT_MIGRATION_TARGET_IGNORE_SOURCES_CAPABILITY,
  AGENT_MIGRATION_TARGET_IGNORED_PARTIAL_CAPABILITY,
  AGENT_MIGRATION_TARGET_SKIPPED_UNREADABLE_CAPABILITY,
  AGENT_MIGRATION_TARGET_IGNORE_LINES_NOT_APPLIED_CAPABILITY,
  AGENT_MIGRATION_TARGET_INCLUDED_LARGEST_CAPABILITY,
  AGENT_MIGRATION_TARGET_PHASE0_MEASURE_CAPABILITY,
  AGENT_MIGRATION_SOURCE_PRECOPY_CAPABILITY,
  AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY,
} from "@botiverse/raft-shared";
import { AgentOrchestrator } from "./agentOrchestrator";

// .raftbackupignore (#wg-agent-migration:7746de27): the target validates the
// source's summary with its own strict schema, so the source lease says whether
// the target accepts `excludedIgnoredBySource`.

type LeaseMessage = Parameters<AgentOrchestrator["sendAgentMigrationTransportLease"]>[1];

type UserIgnoreAdditions = NonNullable<LeaseMessage["userIgnoreAdditions"]>;

function harness(
  transports: Record<string, string[] | null>,
  userIgnore: Record<string, UserIgnoreAdditions> = {},
  disks: Record<string, { availableBytes: number; totalBytes: number }> = {},
  options: { bundleEncryptionPeer?: boolean } = {},
) {
  const sent: Array<{ machineId: string; message: LeaseMessage }> = [];
  const closed: Array<{ migrationId: string; sourceMachineId: string }> = [];
  const h = {
    sent,
    closed,
    // The Server's single-pass close (agentMigrationService, DB-tested there):
    // ends pass 1 at 04:30, so the drain runs to 04:40.
    closeSourcePrecopyForSinglePass: async (migrationId: string, sourceMachineId: string) => {
      closed.push({ migrationId, sourceMachineId });
      return {
        createdAt: new Date("2026-11-05T04:00:00.000Z"),
        prepDeadlineAt: new Date("2026-11-05T04:50:00.000Z"),
        sourceQuiescedAt: null,
        precopyEndedAt: new Date("2026-11-05T04:30:00.000Z"),
      };
    },
    getMachineDiskStatus: async (machineId: string) => disks[machineId] ?? null,
    getSourceLeaseUserIgnoreAdditions: async (migrationId: string) => userIgnore[migrationId] ?? null,
    getMachineMigrationTransport: async (machineId: string) => {
      const capabilities = transports[machineId];
      return capabilities === undefined ? null : { capabilities };
    },
    sendRequiredToMachine: async (machineId: string, message: LeaseMessage) => {
      sent.push({ machineId, message });
    },
  };
  Object.assign(h, {
    withTargetIgnoreSourcesAcceptance: (AgentOrchestrator.prototype as unknown as {
      withTargetIgnoreSourcesAcceptance: (msg: LeaseMessage) => Promise<LeaseMessage>;
    }).withTargetIgnoreSourcesAcceptance,
    withPrecopyAcceptance: (AgentOrchestrator.prototype as unknown as {
      withPrecopyAcceptance: (machineId: string, msg: LeaseMessage) => Promise<LeaseMessage>;
    }).withPrecopyAcceptance,
    // Its own test below; the others pin their own fields.
    withBundleEncryptionPeer: options.bundleEncryptionPeer
      ? (AgentOrchestrator.prototype as unknown as {
        withBundleEncryptionPeer: (msg: LeaseMessage) => Promise<LeaseMessage>;
      }).withBundleEncryptionPeer
      : async (msg: LeaseMessage) => msg,
  });
  return h;
}

function lease(role: "source" | "target", targetMachineId = "target-1"): LeaseMessage {
  return {
    type: "machine:migration_transport:lease",
    agentId: "agent-1",
    migrationId: "migration-1",
    migrationRef: "mig_AAAAAAAAAAAAAAAAAAAAAA",
    migrationGeneration: "generation-1",
    sessionId: "session-1",
    role,
    provider: "object_store",
    transferKind: role === "source" ? "upload" : "download",
    leaseSource: "server",
    bearerToken: "token",
    expiresAt: "2026-11-05T05:00:00.000Z",
    maxBytes: 1,
    controlUrl: "/internal/computer/agent-migrations/by-id/migration-1/resumable",
    leaseId: "lease-1",
    transportGeneration: "transport-1",
    sourceMachineId: "source-1",
    targetMachineId,
    expectedMigrationRevision: 1,
  };
}

const send = (h: ReturnType<typeof harness>, machineId: string, message: LeaseMessage) =>
  AgentOrchestrator.prototype.sendAgentMigrationTransportLease.call(h as never, machineId, message);

test("the source lease says the target accepts ignore sources only when the target advertises it", async () => {
  const h = harness({
    "target-new": [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_IGNORE_SOURCES_CAPABILITY],
    "target-old": [AGENT_MIGRATION_CAPABILITY],
    "target-unknown": null,
  });

  await send(h, "source-1", lease("source", "target-new"));
  await send(h, "source-1", lease("source", "target-old"));
  await send(h, "source-1", lease("source", "target-unknown"));
  await send(h, "source-1", lease("source", "hosted:target"));
  await send(h, "target-new", lease("target", "target-new"));

  assert.deepEqual(h.sent.map((entry) => entry.message.targetAcceptsIgnoreSources), [true, undefined, undefined, undefined, undefined]);
  assert.deepEqual(h.sent[0]!.message, { ...lease("source", "target-new"), targetAcceptsIgnoreSources: true });
  assert.ok(!("targetAcceptsIgnoreSources" in h.sent[1]!.message), "an older target's source lease is unchanged");
  assert.deepEqual(h.sent.map((entry) => entry.machineId), ["source-1", "source-1", "source-1", "source-1", "target-new"]);
});

test("the source lease says the target accepts a partial ignored mark only when the target advertises it", async () => {
  const h = harness({
    "target-both": [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_IGNORE_SOURCES_CAPABILITY, AGENT_MIGRATION_TARGET_IGNORED_PARTIAL_CAPABILITY],
    "target-sources": [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_IGNORE_SOURCES_CAPABILITY],
  });

  await send(h, "source-1", lease("source", "target-both"));
  await send(h, "source-1", lease("source", "target-sources"));
  await send(h, "target-both", lease("target", "target-both"));

  assert.deepEqual(h.sent[0]!.message, {
    ...lease("source", "target-both"),
    targetAcceptsIgnoreSources: true,
    targetAcceptsIgnoredPartial: true,
  });
  assert.deepEqual(h.sent[1]!.message, { ...lease("source", "target-sources"), targetAcceptsIgnoreSources: true });
  assert.deepEqual(h.sent[2]!.message, lease("target", "target-both"), "a target lease never carries either");
});

test("the source lease says the target accepts named unreadable paths only when the target advertises it", async () => {
  const h = harness({
    "target-new": [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_SKIPPED_UNREADABLE_CAPABILITY],
    "target-old": [AGENT_MIGRATION_CAPABILITY],
  });

  await send(h, "source-1", lease("source", "target-new"));
  await send(h, "source-1", lease("source", "target-old"));
  await send(h, "target-new", lease("target", "target-new"));

  assert.deepEqual(h.sent[0]!.message, { ...lease("source", "target-new"), targetAcceptsSkippedUnreadable: true });
  assert.deepEqual(h.sent[1]!.message, lease("source", "target-old"));
  assert.deepEqual(h.sent[2]!.message, lease("target", "target-new"), "a target lease never carries it");
});

test("the source lease says the target accepts ignore lines not applied only when the target advertises it", async () => {
  const h = harness({
    "target-new": [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_IGNORE_LINES_NOT_APPLIED_CAPABILITY],
    "target-old": [AGENT_MIGRATION_CAPABILITY],
  });

  await send(h, "source-1", lease("source", "target-new"));
  await send(h, "source-1", lease("source", "target-old"));
  await send(h, "target-new", lease("target", "target-new"));

  assert.deepEqual(h.sent[0]!.message, { ...lease("source", "target-new"), targetAcceptsIgnoreLinesNotApplied: true });
  assert.deepEqual(h.sent[1]!.message, lease("source", "target-old"));
  assert.deepEqual(h.sent[2]!.message, lease("target", "target-new"), "a target lease never carries it");
});

test("the source lease says the target accepts the largest moved paths only when the target advertises it", async () => {
  const h = harness({
    "target-new": [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_INCLUDED_LARGEST_CAPABILITY],
    "target-old": [AGENT_MIGRATION_CAPABILITY],
  });

  await send(h, "source-1", lease("source", "target-new"));
  await send(h, "source-1", lease("source", "target-old"));
  await send(h, "target-new", lease("target", "target-new"));

  assert.deepEqual(h.sent[0]!.message, { ...lease("source", "target-new"), targetAcceptsIncludedLargest: true });
  assert.deepEqual(h.sent[1]!.message, lease("source", "target-old"));
  assert.deepEqual(h.sent[2]!.message, lease("target", "target-new"), "a target lease never carries it");
});

test("the source lease says the target accepts the Phase 0 measures only when the target advertises it", async () => {
  const h = harness({
    "target-new": [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_PHASE0_MEASURE_CAPABILITY],
    "target-old": [AGENT_MIGRATION_CAPABILITY],
  });

  await send(h, "source-1", lease("source", "target-new"));
  await send(h, "source-1", lease("source", "target-old"));
  await send(h, "target-new", lease("target", "target-new"));

  assert.deepEqual(h.sent[0]!.message, { ...lease("source", "target-new"), targetAcceptsPhase0Measure: true });
  assert.deepEqual(h.sent[1]!.message, lease("source", "target-old"));
  assert.deepEqual(h.sent[2]!.message, lease("target", "target-new"), "a target lease never carries it");
});

test("a source lease carries the paths the starter chose to leave out; a target lease never does", async () => {
  const additions = { paths: ["work/", "**/drizzle"], addedBy: "Artea", addedAt: "2026-11-26T10:30:00.000Z" };
  const h = harness({ "target-1": [AGENT_MIGRATION_CAPABILITY] }, { "migration-1": additions });

  await send(h, "source-1", lease("source"));
  await send(h, "target-1", lease("target"));
  await send(h, "source-1", { ...lease("source"), migrationId: "migration-2" });

  assert.deepEqual(h.sent[0]!.message.userIgnoreAdditions, additions);
  assert.ok(!("userIgnoreAdditions" in h.sent[1]!.message), "the target lease has none");
  assert.ok(!("userIgnoreAdditions" in h.sent[2]!.message), "a migration with none chosen sends none");
});

test("a source lease carries the target's disk report (#wg-agent-migration:#30); none without one, never on a target lease", async () => {
  const disk = { availableBytes: 2_000_000_000, totalBytes: 245_000_000_000 };
  const h = harness({ "target-1": [AGENT_MIGRATION_CAPABILITY], "target-2": [AGENT_MIGRATION_CAPABILITY] }, {}, { "target-1": disk });

  await send(h, "source-1", lease("source", "target-1"));
  await send(h, "source-1", lease("source", "target-2"));
  await send(h, "target-1", lease("target", "target-1"));

  assert.deepEqual(h.sent[0]!.message.targetDisk, disk);
  assert.ok(!("targetDisk" in h.sent[1]!.message), "a target with no disk report sends none: the source does not check");
  assert.ok(!("targetDisk" in h.sent[2]!.message), "the target lease has none");
});

// Two-pass move (#wg-agent-migration:#32 §C8): the Server puts `precopy` on
// both leases of a migration that offered it at start; each Computer gets it
// only while it advertises its own role's capability. RED proof: drop
// withPrecopyAcceptance and the old source and target receive `precopy`.
test("a lease carries precopy only to a Computer that advertises its role's precopy capability", async () => {
  const h = harness({
    "source-new": [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_SOURCE_PRECOPY_CAPABILITY],
    "source-old": [AGENT_MIGRATION_CAPABILITY],
    "target-new": [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY],
    "target-old": [AGENT_MIGRATION_CAPABILITY],
    // A target capability on a source (or the reverse) is not its role's.
    "source-target-cap": [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_TARGET_PRECOPY_CAPABILITY],
  });
  const precopy = { deadlineAt: "2026-11-05T04:00:00.000Z" };
  const withPrecopy = (role: "source" | "target", targetMachineId: string) => ({ ...lease(role, targetMachineId), precopy });

  await send(h, "source-new", withPrecopy("source", "target-old"));
  await send(h, "source-old", withPrecopy("source", "target-old"));
  await send(h, "source-target-cap", withPrecopy("source", "target-old"));
  await send(h, "target-new", withPrecopy("target", "target-new"));
  await send(h, "target-old", withPrecopy("target", "target-old"));
  await send(h, "source-new", lease("source", "target-old"));

  assert.deepEqual(h.sent.map((entry) => entry.message.precopy), [precopy, undefined, undefined, precopy, undefined, undefined]);
  assert.ok(!("precopy" in h.sent[1]!.message), "an older source's lease has no precopy key at all");
  assert.deepEqual(h.sent[4]!.message, lease("target", "target-old"), "an older target's lease is exactly today's");
});

// Tenny on #17739: a source that gets a single-pass lease must not keep the
// delivery window open. The source lease without `precopy` first ends pass 1
// on the Server and carries the single-pass drain from that end. RED proof:
// drop the close in withPrecopyAcceptance and nothing is closed and the old
// source keeps the pass-1 drain (05:10).
test("a source lease that drops precopy ends pass 1 on the Server and carries the single-pass drain", async () => {
  const h = harness({
    "source-new": [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_SOURCE_PRECOPY_CAPABILITY],
    "source-old": [AGENT_MIGRATION_CAPABILITY],
    "target-old": [AGENT_MIGRATION_CAPABILITY],
  });
  const precopyLease = (role: "source" | "target", precopy: NonNullable<LeaseMessage["precopy"]>) => ({
    ...lease(role, "target-old"),
    sourceDrainUntil: "2026-11-05T05:10:00.000Z",
    precopy,
  });
  const open = { deadlineAt: "2026-11-05T05:00:00.000Z" };

  await send(h, "source-old", precopyLease("source", open));
  assert.deepEqual(h.closed, [{ migrationId: "migration-1", sourceMachineId: "source-old" }]);
  assert.equal(h.sent[0]!.message.sourceDrainUntil, "2026-11-05T04:40:00.000Z", "drain from the close, as single pass");
  assert.ok(!("precopy" in h.sent[0]!.message));

  // No close: a capable source, a target, a pass 1 that already ended.
  await send(h, "source-new", precopyLease("source", open));
  await send(h, "target-old", precopyLease("target", open));
  await send(h, "source-old", precopyLease("source", { ...open, endedAt: "2026-11-05T04:20:00.000Z" }));
  assert.equal(h.closed.length, 1);
  assert.equal(h.sent[1]!.message.sourceDrainUntil, "2026-11-05T05:10:00.000Z");
  assert.equal(h.sent[3]!.message.sourceDrainUntil, "2026-11-05T05:10:00.000Z", "already ended: the lease was built after the end");
});

// #wg-agent-migration:#35 §4.2 step 1: for error text and counts only.
test("both leases say whether the other Computer advertises bundle encryption; unknown (hosted, never seen): left out; bundleEncryption untouched", async () => {
  const h = harness({
    "source-1": [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY],
    "target-new": [AGENT_MIGRATION_CAPABILITY, AGENT_MIGRATION_BUNDLE_ENCRYPTION_CAPABILITY],
    "target-old": [AGENT_MIGRATION_CAPABILITY],
  }, {}, {}, { bundleEncryptionPeer: true });
  const encrypted = (message: LeaseMessage): LeaseMessage => ({ ...message, bundleEncryption: { scheme: "agent-migration-aead/v1" } });

  await send(h, "source-1", encrypted(lease("source", "target-new")));
  await send(h, "source-1", lease("source", "target-old"));
  await send(h, "source-1", lease("source", "hosted:target"));
  await send(h, "target-new", encrypted(lease("target", "target-new")));
  await send(h, "target-old", lease("target", "target-old"));

  assert.deepEqual(h.sent.map((entry) => entry.message.peerAcceptsBundleEncryption), [true, false, undefined, true, true]);
  assert.deepEqual(h.sent.map((entry) => entry.message.bundleEncryption?.scheme), ["agent-migration-aead/v1", undefined, undefined, "agent-migration-aead/v1", undefined]);
  assert.ok(!("peerAcceptsBundleEncryption" in h.sent[2]!.message), "a hosted target is no Computer to ask");
});
