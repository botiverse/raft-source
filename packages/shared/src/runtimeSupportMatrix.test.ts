import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  RUNTIMES,
  RUNTIMES_REPORTING_TURN_TOKENS,
  RUNTIME_ACCOUNT_USAGE_PROVIDERS,
  RUNTIME_RAFT_CAPABILITIES,
  RUNTIME_RAFT_CAPABILITIES_BY_HOST,
  getRuntimeCapabilityRecord,
  getRuntimeDefaultCapabilityHost,
  hasStaticRuntimeModelSource,
} from "./index";
import { buildInternalRuntimeSupportMatrixMd, buildRuntimeSupportMatrixMdx } from "./runtimeSupportMatrix";

const TEST_DIR = resolve(fileURLToPath(import.meta.url), "..");
const REPO_ROOT = resolve(TEST_DIR, "..", "..", "..");
const COMMITTED_MANUAL_PATH = resolve(REPO_ROOT, "manual", "agent-knowledge", "runtime-support-matrix.md");
const COMMITTED_INTERNAL_PATH = resolve(REPO_ROOT, "docs", "runtime", "support-matrix-internal.md");

test("committed runtime-support-matrix manual topic matches the canonical builder byte-for-byte", () => {
  const committed = readFileSync(COMMITTED_MANUAL_PATH, "utf-8");
  const generated = buildRuntimeSupportMatrixMdx();
  assert.equal(
    committed,
    generated,
    [
      "manual/agent-knowledge/runtime-support-matrix.md is out of date.",
      "",
      "It is a generated artifact of packages/shared/src/runtimeCatalog.ts + runtimeSupportMatrix.ts.",
      "Do not hand-edit the .md — edit the catalog/builder and regenerate:",
      "",
      "  pnpm --filter @botiverse/raft-shared generate:runtime-support-matrix",
      "  git add manual/agent-knowledge/runtime-support-matrix.md docs/runtime/support-matrix-internal.md",
    ].join("\n"),
  );
});

test("committed internal runtime-support-matrix doc matches the canonical builder byte-for-byte", () => {
  const committed = readFileSync(COMMITTED_INTERNAL_PATH, "utf-8");
  const generated = buildInternalRuntimeSupportMatrixMd();
  assert.equal(
    committed,
    generated,
    [
      "docs/runtime/support-matrix-internal.md is out of date.",
      "",
      "It is a generated artifact of packages/shared/src/runtimeCatalog.ts + runtimeSupportMatrix.ts.",
      "Do not hand-edit the .md — edit the catalog/builder and regenerate:",
      "",
      "  pnpm --filter @botiverse/raft-shared generate:runtime-support-matrix",
      "  git add manual/agent-knowledge/runtime-support-matrix.md docs/runtime/support-matrix-internal.md",
    ].join("\n"),
  );
});

test("agent-facing runtime-support-matrix manual omits internal route and operational jargon", () => {
  const manual = buildRuntimeSupportMatrixMdx();
  for (const forbidden of [
    "Internal operational capabilities",
    "internal operational capabilities",
    "OAR adapter",
    "OAR-only",
    "Alternate host routes",
    "Alternate route",
    "source: \"machine\"",
    "| legacy |",
    "| oar |",
    "route switches",
    "Per-turn tokens",
    "Account usage read",
    "Quota detection",
  ]) {
    assert.equal(manual.includes(forbidden), false, `manual/agent-knowledge/runtime-support-matrix.md must not include ${JSON.stringify(forbidden)}`);
  }
});

test("unified capability catalog stays in lockstep with shared token, usage, and static-model lists", () => {
  const accountUsageSet = new Set<string>(RUNTIME_ACCOUNT_USAGE_PROVIDERS);
  for (const runtime of RUNTIMES) {
    const defaultHost = getRuntimeDefaultCapabilityHost(runtime.id);
    const byHost = RUNTIME_RAFT_CAPABILITIES_BY_HOST[runtime.id];
    assert.ok(byHost?.[defaultHost], `${runtime.id} must define its default host (${defaultHost})`);
    const record = getRuntimeCapabilityRecord(runtime.id)!;
    assert.deepEqual(
      RUNTIME_RAFT_CAPABILITIES[runtime.id],
      {
        midTurnSteering: record.midTurnSteering,
        subagents: record.subagents,
        compactionReported: record.compactionReported,
      },
      `${runtime.id} RUNTIME_RAFT_CAPABILITIES matches default host`,
    );
    assert.ok(record.internal, `${runtime.id} must define internal capabilities`);
    assert.equal(
      record.internal.turnTokensReported,
      RUNTIMES_REPORTING_TURN_TOKENS.includes(runtime.id),
      `${runtime.id} turnTokensReported matches RUNTIMES_REPORTING_TURN_TOKENS`,
    );
    const usageProvider = runtime.id === "kimi-sdk" ? "kimi" : runtime.id;
    assert.equal(
      record.internal.accountUsageReadable,
      accountUsageSet.has(usageProvider),
      `${runtime.id} accountUsageReadable matches RUNTIME_ACCOUNT_USAGE_PROVIDERS`,
    );
    assert.equal(
      record.internal.modelListSync,
      hasStaticRuntimeModelSource(runtime.id) ? "static" : "live",
      `${runtime.id} modelListSync matches STATIC_RUNTIME_MODEL_SOURCE_IDS`,
    );
  }
});
