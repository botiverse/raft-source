import assert from "node:assert/strict";
import type { RuntimeConfig } from "@botiverse/raft-shared";

import { buildBulkAgentUpdate } from "../../../components/machine/bulkChangeModelPlan";

// #wg-runtime-form:#27: a Codex speed tier is per model.
const agent = (mode: RuntimeConfig["mode"]) => ({
  id: "agent-1",
  runtime: "codex",
  model: "gpt-6.2-astra",
  reasoningEffort: "medium" as const,
  running: false,
  runtimeConfig: {
    version: 1,
    runtime: "codex",
    model: { kind: "preset", id: "gpt-6.2-astra" },
    mode,
    reasoningEffort: "medium",
    envVars: null,
  } as RuntimeConfig,
});

test("an effort-only bulk change keeps the saved Codex speed tier", () => {
  const update = buildBulkAgentUpdate(agent({ kind: "fast", serviceTier: "ultrafast" }), { runtime: "codex", model: "gpt-6.2-astra", reasoningEffort: "high" });
  assert.deepEqual(update.runtimeConfig.mode, { kind: "fast", serviceTier: "ultrafast" });
});

test("a bulk change to another model keeps fast mode but not the tier", () => {
  const update = buildBulkAgentUpdate(agent({ kind: "fast", serviceTier: "ultrafast" }), { runtime: "codex", model: "gpt-6.2-sol", reasoningEffort: null });
  assert.deepEqual(update.runtimeConfig.mode, { kind: "fast" });
});

// Task #113: a bulk model change never switches a Codex agent to full access.
test("a bulk change keeps a Codex agent's access choice while it stays on Codex", () => {
  const auto = { ...agent({ kind: "default" }), runtimeConfig: { ...agent({ kind: "default" }).runtimeConfig, codexAccess: "auto" } as RuntimeConfig };
  const update = buildBulkAgentUpdate(auto, { runtime: "codex", model: "gpt-6.2-sol", reasoningEffort: null });
  assert.equal(update.runtimeConfig.runtime === "codex" ? update.runtimeConfig.codexAccess : "not codex", "auto");
  const off = buildBulkAgentUpdate(auto, { runtime: "claude", model: "sonnet", reasoningEffort: null });
  assert.equal("codexAccess" in off.runtimeConfig, false);
  const full = buildBulkAgentUpdate(agent({ kind: "default" }), { runtime: "codex", model: "gpt-6.2-sol", reasoningEffort: null });
  assert.equal("codexAccess" in full.runtimeConfig, false);
});
