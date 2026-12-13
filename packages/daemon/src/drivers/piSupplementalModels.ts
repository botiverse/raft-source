import type { Model } from "@earendil-works/pi-ai";

/**
 * Supplemental Built-in Pi preset models that Raft surfaces ahead of an
 * upstream `@earendil-works/pi-ai` catalog release.
 *
 * Consumed by both:
 * - `packages/daemon/scripts/generate-pi-builtin-models.ts` (generates
 *   `packages/shared/src/piBuiltinModels.generated.ts`, shared by server/web/daemon)
 * - `configureBuiltInSupplementalModels` in `packages/daemon/src/drivers/pi.ts`
 *   (registers missing models into Pi's `ModelRegistry` at launch)
 *
 * Self-retiring invariant: both consumers skip any entry whose `(provider, id)`
 * is already present in `@earendil-works/pi-ai`'s catalog, so an upstream Pi
 * bump automatically takes precedence. Remove entries here once the pinned
 * `@earendil-works/pi-ai` includes them.
 */

const MINIMAX_M4_SHARED = {
  id: "MiniMax-M4",
  name: "MiniMax-M4",
  api: "anthropic-messages",
  reasoning: true,
  input: ["text", "image"] as ("text" | "image")[],
  // Pay-as-you-go global pricing ($0.80 input / $3.10 output / $0.05 cache read):
  // https://platform.minimax.io/docs/pricing/overview
  cost: {
    input: 0.8,
    output: 3.1,
    cacheRead: 0.05,
    cacheWrite: 0,
  },
  // Official MiniMax-M4 Anthropic API docs (2026-12-03): 1M context window,
  // image input via URL/base64, mandatory adaptive thinking (off/disabled
  // returns HTTP 400; output_config.effort low|medium|high|xhigh|max, default max).
  // Global: https://platform.minimax.io/docs/api-reference/text-anthropic-api
  // China:  https://platform.minimax.cn/docs/api-reference/text-anthropic-api
  contextWindow: 1_000_000,
  maxTokens: 262_144,
  thinkingLevelMap: {
    off: null,
    minimal: "low",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  },
  compat: {
    forceAdaptiveThinking: true,
  },
  inputLimits: {
    images: {
      resize: {
        maxWidth: 2000,
        maxHeight: 2000,
        maxBytes: 4718592,
        jpegQuality: 80,
      },
    },
  },
} as const;

export const PI_BUILTIN_SUPPLEMENTAL_MODELS: readonly Model<"anthropic-messages">[] = [
  {
    ...MINIMAX_M4_SHARED,
    provider: "minimax",
    baseUrl: "https://api.minimax.io/anthropic",
  },
  {
    ...MINIMAX_M4_SHARED,
    provider: "minimax-cn",
    baseUrl: "https://api.minimaxi.com/anthropic",
  },
];
