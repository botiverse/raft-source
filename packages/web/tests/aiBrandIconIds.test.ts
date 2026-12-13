import assert from "node:assert/strict";
import { test } from "vitest";
import { RUNTIMES } from "@botiverse/raft-shared";
import {
  modelVendorIconId,
  runtimeBrandIconId,
  runtimeMarkGroupKey,
} from "../src/components/icons/aiBrandIconIds";

test("runtimeBrandIconId maps every Raft runtime except unbranded ones (bottega)", () => {
  const unbranded = new Set(["bottega"]);
  for (const runtime of RUNTIMES) {
    const iconId = runtimeBrandIconId(runtime.id);
    if (unbranded.has(runtime.id)) {
      assert.equal(iconId, null, `expected ${runtime.id} to fall back to terminal`);
    } else {
      assert.ok(iconId !== null, `expected ${runtime.id} to resolve a @pika-lab/icons logo`);
    }
  }
  assert.equal(runtimeBrandIconId("claude"), "claude-code");
  assert.equal(runtimeBrandIconId("codex"), "codex");
  assert.equal(runtimeBrandIconId("dsh"), "deepseek");
  assert.equal(runtimeBrandIconId("copilot"), "github-copilot");
  assert.equal(runtimeBrandIconId("gemini"), "gemini-cli");
  assert.equal(runtimeBrandIconId("unknown-future-runtime"), null);
  assert.equal(runtimeBrandIconId(null), null);
});

test("runtimeMarkGroupKey merges same-product variants and keeps unbranded runtimes distinct", () => {
  assert.equal(runtimeMarkGroupKey("pi"), runtimeMarkGroupKey("pi-sdk"));
  assert.equal(runtimeMarkGroupKey("pi"), runtimeMarkGroupKey("builtin"));
  assert.equal(runtimeMarkGroupKey("kimi"), runtimeMarkGroupKey("kimi-sdk"));
  assert.notEqual(runtimeMarkGroupKey("copilot"), runtimeMarkGroupKey("bottega"));
  assert.notEqual(runtimeMarkGroupKey("bottega"), runtimeMarkGroupKey("other-unknown"));
});

test("modelVendorIconId resolves direct, prefixed, router-wrapped, and grouped model ids", () => {
  // Default / sentinel values produce no misleading icon, even with a model in label.
  assert.equal(modelVendorIconId(""), null);
  assert.equal(modelVendorIconId("default"), null);
  assert.equal(modelVendorIconId("__default__"), null);
  assert.equal(modelVendorIconId("__hosted_default__", { label: "Default (Claude Sonnet 4.6)" }), null);
  assert.equal(modelVendorIconId("__runtime_form_v2_default__"), null);
  assert.equal(modelVendorIconId("auto"), null);

  // Bare model ids across families (including bracketed context suffixes and unhyphenated variants).
  assert.equal(modelVendorIconId("claude-opus-4-6"), "claude");
  assert.equal(modelVendorIconId("claude4"), "claude");
  assert.equal(modelVendorIconId("fusecode/opus[1m]"), "claude");
  assert.equal(modelVendorIconId("gpt-5.4"), "openai");
  assert.equal(modelVendorIconId("o3-mini"), "openai");
  assert.equal(modelVendorIconId("gemini-4-neon"), "gemini");
  assert.equal(modelVendorIconId("grok-4.7"), "grok");
  assert.equal(modelVendorIconId("deepseek-chat"), "deepseek");
  assert.equal(modelVendorIconId("kimi-k2.5"), "kimi");
  assert.equal(modelVendorIconId("qwen3-coder-plus"), "qwen");
  assert.equal(modelVendorIconId("glm-4.7"), "glm");
  assert.equal(modelVendorIconId("MiniMax-M2.5"), "minimax");
  assert.equal(modelVendorIconId("composer-2"), "cursor");
  assert.equal(modelVendorIconId("doubao-seed-code"), "doubao");
  assert.equal(modelVendorIconId("seed-code"), "doubao");
  assert.equal(modelVendorIconId("openrouter/bytedance-seed/seed-2-1-turbo"), "doubao");
  assert.equal(modelVendorIconId("phi4"), "microsoft");
  assert.equal(modelVendorIconId("command-r-plus"), "cohere");
  assert.equal(modelVendorIconId("ollama/command-r7b"), "cohere");
  assert.equal(modelVendorIconId("nova-pro-v1"), "amazon");
  assert.equal(modelVendorIconId("step-2-16k"), "stepfun");
  assert.equal(modelVendorIconId("opencode-go/step-5-preview"), "stepfun");

  // Direct provider/model prefixes.
  assert.equal(modelVendorIconId("anthropic/claude-sonnet-4-6"), "claude");
  assert.equal(modelVendorIconId("openai/gpt-5.4"), "openai");
  assert.equal(modelVendorIconId("zai/glm-4.7"), "glm");
  assert.equal(modelVendorIconId("opencode-go/hy4"), "opencode");
  assert.equal(modelVendorIconId("kimi-coding/k3"), "kimi-code");

  // Router / cloud wrapped models prefer the underlying model family, falling back to router/vendor.
  assert.equal(modelVendorIconId("openrouter/anthropic/claude-sonnet-4-6"), "claude");
  assert.equal(modelVendorIconId("bedrock/anthropic.claude-3-7-sonnet-v1"), "claude");
  assert.equal(modelVendorIconId("openrouter/custom-model-v1"), "openrouter");
  assert.equal(modelVendorIconId("ollama/my-custom-finetune"), "ollama");

  // Space-separated display labels and group fallbacks.
  assert.equal(modelVendorIconId("custom-alias", { label: "Claude Sonnet 4.6" }), "claude");
  assert.equal(modelVendorIconId("custom-alias", { label: "Opus 1M · FuseCode" }), "claude");
  assert.equal(modelVendorIconId("custom-alias", { label: "GPT 5.4" }), "openai");
  assert.equal(modelVendorIconId("custom-alias", { label: "Gemini 2.5 Pro" }), "gemini");
  assert.equal(modelVendorIconId("custom-alias", { label: "DeepSeek R1" }), "deepseek");
  assert.equal(modelVendorIconId("custom-alias", { label: "Kimi K2.5" }), "kimi");
  assert.equal(modelVendorIconId("custom-alias", { label: "MiniMax M2.5" }), "minimax");
  assert.equal(modelVendorIconId("custom-alias", { label: "Phi 4" }), "microsoft");
  assert.equal(modelVendorIconId("custom-alias", { label: "Command R" }), "cohere");
  assert.equal(modelVendorIconId("custom-alias", { group: "Anthropic" }), "anthropic");

  // False-positive guards: unrelated ids must return null.
  assert.equal(modelVendorIconId("o10"), null);
  assert.equal(modelVendorIconId("o365"), null);
  assert.equal(modelVendorIconId("custom-o42"), null);
  assert.equal(modelVendorIconId("command-runner"), null);
  assert.equal(modelVendorIconId("command-router"), null);
  assert.equal(modelVendorIconId("command-agent"), null);
  assert.equal(modelVendorIconId("step-router"), null);
  assert.equal(modelVendorIconId("my-finetune-step-5000"), null);
  assert.equal(modelVendorIconId("eval-seed-123"), null);
  assert.equal(modelVendorIconId("model-seed-2026"), null);
  assert.equal(modelVendorIconId("nova-project"), null);
  assert.equal(modelVendorIconId("nova-prod"), null);
  assert.equal(modelVendorIconId("nova-2026"), null);
  assert.equal(modelVendorIconId("my-private-endpoint", { group: "Not available on this computer" }), null);
});
