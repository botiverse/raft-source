// Worker v1: the pure launch-config helpers (workerLaunchConfig.ts): the
// model a Worker's row shows, and the mode and launch config of a Worker on
// another model than its parent's.
import assert from "node:assert/strict";
import { hydrateRuntimeConfig, type AgentConfig } from "@botiverse/raft-shared";
import { makeConfig } from "../testing/oarAgentHostHarness";
import { workerLaunchConfig, workerModeFor, workerModelOf } from "./workerLaunchConfig";

test("a Worker's model: its launch's, but none for Raft's default placeholder (any case) or a blank one", () => {
  assert.equal(workerModelOf("claude-opus-5-5"), "claude-opus-5-5");
  assert.equal(workerModelOf("  gpt-5.1-codex "), "gpt-5.1-codex");
  for (const none of ["default", "Default", " DEFAULT ", "", "  ", null, undefined]) assert.equal(workerModelOf(none), null, String(none));
});

test("another model keeps the parent's fast mode only when it runs fast (its tier only when it lists it); a custom model's limits are not carried over", () => {
  const codex = (serviceTier?: string): AgentConfig => makeConfig({ runtime: "codex", model: "gpt-a", runtimeConfig: hydrateRuntimeConfig({ runtime: "codex", model: "gpt-a", reasoningEffort: null, runtimeConfig: { version: 1, runtime: "codex", model: { kind: "preset", id: "gpt-a" }, mode: { kind: "fast", ...(serviceTier ? { serviceTier } : {}) } } as AgentConfig["runtimeConfig"] }) });
  const listed = (id: string, tiers?: string[]) => ({ id, label: id, ...(tiers ? { serviceTiers: tiers } : {}) });
  // The named tier is listed: kept; only the primary: the primary; none: the standard speed; tiers not listed: the parent's.
  assert.equal(workerModeFor(codex("ultrafast"), "gpt-b", listed("gpt-b", ["priority", "ultrafast"])), undefined);
  assert.deepEqual(workerModeFor(codex("ultrafast"), "gpt-b", listed("gpt-b", ["priority"])), { kind: "fast" });
  assert.deepEqual(workerModeFor(codex(), "gpt-b", listed("gpt-b", ["flex"])), { kind: "default" });
  assert.equal(workerModeFor(codex(), "gpt-b", listed("gpt-b")), undefined);
  const launch = workerLaunchConfig(codex("ultrafast"), { model: "gpt-b", reasoningEffort: undefined, mode: { kind: "fast" } });
  assert.deepEqual(launch.runtimeConfig?.mode, { kind: "fast" });
  // Claude: a model it does not run fast runs at the standard speed.
  const claude = makeConfig({ runtime: "claude", model: "opus", runtimeConfig: { version: 1, runtime: "claude", model: { kind: "preset", id: "opus" }, mode: { kind: "fast" } } as AgentConfig["runtimeConfig"] });
  assert.deepEqual(workerModeFor(claude, "claude-opus-4-8", undefined), { kind: "default" });
  assert.equal(workerModeFor(claude, "sonnet", undefined), undefined, "not listed: the parent's");
  assert.deepEqual(workerModeFor(claude, "haiku", listed("haiku")), { kind: "default" }, "listed without the fast tier");
  assert.equal(workerModeFor(claude, "sonnet", listed("sonnet", ["fast"])), undefined);
  // A Built-in gateway's custom model: its declared context window and output limit were the parent model's.
  const builtin = makeConfig({ runtime: "builtin", model: "big", runtimeConfig: { version: 1, runtime: "builtin", model: { kind: "custom", name: "big", contextWindow: 1_000_000, maxOutputTokens: 64_000 }, mode: { kind: "default" }, provider: { kind: "gateway", providerId: "openai-compatible", baseUrl: "https://gw.example.test", apiKey: "k" }, hostUserState: "forbidden" } as unknown as AgentConfig["runtimeConfig"] });
  assert.deepEqual(workerLaunchConfig(builtin, { model: "small", reasoningEffort: undefined }).runtimeConfig?.model, { kind: "custom", name: "small" });
});
