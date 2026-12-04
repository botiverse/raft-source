import assert from "node:assert/strict";
import { test } from "vitest";
import {
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR,
  DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE,
} from "@botiverse/raft-shared";
import {
  AgentOrchestrator,
  mergeIncompleteRuntimeInventory,
  normalizeRuntimeCapabilities,
  normalizeRuntimeDetectionReport,
} from "./agentOrchestrator";

test("task #1268: normalizeRuntimeDetectionReport — absent = null (synchronous daemon), pending/complete/incomplete kept, junk defaults", () => {
  assert.equal(normalizeRuntimeDetectionReport(undefined, 5), null);
  assert.deepEqual(normalizeRuntimeDetectionReport({ status: "pending" }, 5), { status: "pending", updatedAtMs: 5 });
  assert.deepEqual(normalizeRuntimeDetectionReport({ status: "complete", durationMs: 10 }, 5), { status: "complete", updatedAtMs: 5 });
  assert.deepEqual(
    normalizeRuntimeDetectionReport({ status: "incomplete", reason: "deadline", unfinishedRuntimes: ["codex", 7, ""] }, 5),
    { status: "incomplete", reason: "deadline", unfinishedRuntimes: ["codex"], updatedAtMs: 5 },
  );
  assert.deepEqual(normalizeRuntimeDetectionReport({ status: "incomplete", reason: "bogus" }, 5), { status: "incomplete", reason: "child_failed", unfinishedRuntimes: [], updatedAtMs: 5 });
  assert.deepEqual(normalizeRuntimeDetectionReport({ status: "weird" }, 5), { status: "complete", updatedAtMs: 5 });
});

test("task #1268: mergeIncompleteRuntimeInventory keeps only the unfinished runtimes (and their versions) from the previous inventory", () => {
  const previous = { runtimes: ["codex", "grok"], runtimeVersions: { codex: "0.75.1", grok: "1.0" } };
  assert.deepEqual(
    mergeIncompleteRuntimeInventory(previous, { runtimes: ["claude"], runtimeVersions: { claude: "2.0.0" } }, ["codex"]),
    { runtimes: ["claude", "codex"], runtimeVersions: { claude: "2.0.0", codex: "0.75.1" } },
  );
  assert.deepEqual(mergeIncompleteRuntimeInventory(null, { runtimes: ["claude"], runtimeVersions: {} }, ["codex"]), { runtimes: ["claude"], runtimeVersions: {} });
  assert.deepEqual(mergeIncompleteRuntimeInventory(previous, { runtimes: ["codex"], runtimeVersions: { codex: "0.80.0" } }, ["codex"]), { runtimes: ["codex"], runtimeVersions: { codex: "0.80.0" } });
  assert.deepEqual(mergeIncompleteRuntimeInventory(previous, { runtimes: [], runtimeVersions: {} }, []), { runtimes: [], runtimeVersions: {} });
});

test("#proj-runtime:#94: normalizeRuntimeCapabilities validates untrusted wire data and mergeIncompleteRuntimeInventory retains unprobed capabilities", () => {
  const normalized = normalizeRuntimeCapabilities({
    opencode: {
      legacy: { midTurnSteering: false, subagents: false, compactionReported: false },
      oar: {
        midTurnSteering: true,
        subagents: false,
        compactionReported: false,
        internal: {
          turnTokensReported: false,
          accountUsageReadable: false,
          quotaDetection: "structured",
          quotaResetTime: "provider_dependent",
          authExpiryDetection: "structured",
          modelListSync: "live",
        },
      },
    },
    bogus: { legacy: { midTurnSteering: "yes", subagents: false, compactionReported: false } },
    unreported: { legacy: { midTurnSteering: true, subagents: true, compactionReported: true } },
  }, ["opencode", "bogus"]);
  assert.deepEqual(Object.keys(normalized), ["opencode"]);
  assert.equal(normalized.opencode?.oar?.midTurnSteering, true);
  assert.equal(normalized.opencode?.oar?.internal?.quotaDetection, "structured");

  const merged = mergeIncompleteRuntimeInventory(
    {
      runtimes: ["codex", "opencode"],
      runtimeVersions: { codex: "0.75.1", opencode: "2.0.30" },
      runtimeCapabilities: {
        codex: { oar: { midTurnSteering: true, subagents: true, compactionReported: true } },
        opencode: { legacy: { midTurnSteering: false, subagents: false, compactionReported: false } },
      },
    },
    {
      runtimes: ["claude"],
      runtimeVersions: { claude: "2.1.0" },
      runtimeCapabilities: {
        claude: { legacy: { midTurnSteering: true, subagents: true, compactionReported: true } },
      },
    },
    ["codex"],
  );
  assert.deepEqual(merged.runtimes, ["claude", "codex"]);
  assert.deepEqual(merged.runtimeCapabilities, {
    claude: { legacy: { midTurnSteering: true, subagents: true, compactionReported: true } },
    codex: { oar: { midTurnSteering: true, subagents: true, compactionReported: true } },
  });
});

test("#proj-runtime:#94: resolveRuntimeCapabilityContext handles local connections, stale-Redis isolation, cross-replica MachineMeta, and offline fallback", async () => {
  let metaCalls = 0;
  const metaByMachine = new Map<string, { probeCapabilities?: string | null; runtimeCapabilities?: string | null }>();
  const orchestrator = new AgentOrchestrator({
    isAvailable: () => true,
    getMachineMeta: async (machineId: string) => {
      metaCalls += 1;
      return metaByMachine.get(machineId) ?? null;
    },
  } as never);

  // 1. Live local older Computer (no runtimeCapabilities) must NOT hit Redis or inherit stale meta.
  metaByMachine.set("m-old-local", {
    probeCapabilities: JSON.stringify([DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE]),
    runtimeCapabilities: JSON.stringify({ opencode: { oar: { midTurnSteering: true, subagents: false, compactionReported: false } } }),
  });
  (orchestrator as unknown as { machineConnections: Map<string, unknown> }).machineConnections.set("m-old-local", {
    capabilities: new Set<string>(),
    runtimeCapabilities: {},
  });
  const oldLocal = await orchestrator.resolveRuntimeCapabilityContext("srv-1", "m-old-local", ["opencode", "codex"]);
  assert.equal(metaCalls, 0, "owner replica trusts live local connection without falling through to Redis");
  assert.equal(oldLocal.hostRoutes.get("opencode"), "legacy");
  assert.equal(oldLocal.hostRoutes.get("codex"), "legacy");
  assert.deepEqual(oldLocal.reportedCapabilities, {});

  // 2. Non-owner replica reads MachineMeta probeCapabilities + runtimeCapabilities from Redis.
  metaByMachine.set("m-remote", {
    probeCapabilities: JSON.stringify([DAEMON_CAPABILITY_RUNTIME_HOST_OAR, DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE]),
    runtimeCapabilities: JSON.stringify({
      opencode: { oar: { midTurnSteering: true, subagents: false, compactionReported: false } },
    }),
  });
  const remote = await orchestrator.resolveRuntimeCapabilityContext("srv-1", "m-remote", ["opencode", "codex"]);
  assert.equal(metaCalls, 1);
  assert.equal(remote.hostRoutes.get("opencode"), "oar");
  assert.equal(remote.hostRoutes.get("codex"), "legacy", "missing runtime-host:oar:codex stays legacy");
  assert.equal(remote.reportedCapabilities.opencode?.oar?.midTurnSteering, true);

  // 3. Offline machine (no local connection, no Redis meta) falls back conservatively to legacy.
  const offline = await orchestrator.resolveRuntimeCapabilityContext("srv-1", "m-offline", ["opencode", "codex"]);
  assert.equal(offline.hostRoutes.get("opencode"), "legacy");
  assert.equal(offline.hostRoutes.get("codex"), "legacy");
  assert.deepEqual(offline.reportedCapabilities, {});

  // 4. Server-default host routes assume a current Computer (OAR active for codex/opencode/antigravity/qwen).
  const defaults = await orchestrator.resolveServerDefaultHostRoutes("srv-1", ["codex", "opencode", "antigravity", "qwen", "builtin"]);
  assert.equal(defaults.get("codex"), "oar");
  assert.equal(defaults.get("opencode"), "oar");
  assert.equal(defaults.get("antigravity"), "oar");
  assert.equal(defaults.get("qwen"), "oar");
  assert.equal(defaults.get("builtin"), "legacy");
});
