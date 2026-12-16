/**
 * Canonical AI runtime, provider, and model-vendor logo resolution backed by
 * `@pika-lab/icons`. Pure data/logic module (no React/DOM imports) so every
 * web surface shares one mapping and it stays cheaply unit-testable.
 */
import type { LogoId } from "@pika-lab/icons";

/** Exact subset of `@pika-lab/icons` LogoIds mapped by Raft web surfaces. */
export type AiBrandIconId = Extract<
  LogoId,
  | "alibaba-cloud"
  | "amazon"
  | "anthropic"
  | "antigravity"
  | "aws"
  | "baidu"
  | "bytedance"
  | "claude"
  | "claude-code"
  | "codebuddy"
  | "codex"
  | "cohere"
  | "cursor"
  | "deepseek"
  | "devin"
  | "doubao"
  | "ernie"
  | "factory"
  | "gemini"
  | "gemini-cli"
  | "github-copilot"
  | "glm"
  | "google"
  | "grok"
  | "groq"
  | "hugging-face"
  | "hunyuan"
  | "kimi"
  | "kimi-code"
  | "meta"
  | "microsoft"
  | "mimo"
  | "minimax"
  | "mistral"
  | "moonshot"
  | "nvidia"
  | "ollama"
  | "openai"
  | "opencode"
  | "openrouter"
  | "perplexity"
  | "pi"
  | "qoder"
  | "qwen"
  | "stepfun"
  | "tencent"
  | "vercel"
  | "xai"
  | "xiaomi"
  | "zhipu"
>;

/**
 * Each Raft runtime's brand mark in `@pika-lab/icons`.
 * Runtimes of the same product share a mark (`pi` / `pi-sdk` / `builtin`;
 * `kimi` / `kimi-sdk`) so deduplicated runtime rows never draw the same brand
 * twice (#wg-agent-migration:b008a57f).
 */
export const RUNTIME_BRAND_ICON_IDS: Readonly<Record<string, AiBrandIconId>> = {
  claude: "claude-code",
  codex: "codex",
  grok: "grok",
  builtin: "pi",
  antigravity: "antigravity",
  "kimi-sdk": "kimi-code",
  kimi: "kimi-code",
  copilot: "github-copilot",
  cursor: "cursor",
  gemini: "gemini-cli",
  opencode: "opencode",
  pi: "pi",
  "pi-sdk": "pi",
  qwen: "qwen",
  qoder: "qoder",
  dsh: "deepseek",
  muse: "meta",
  codebuddy: "codebuddy",
  devin: "devin",
  // MiniMax Code: the MiniMax mark (the vendor's own; @pika-lab/icons has no separate MiniMax Code mark).
  "minimax-code": "minimax",
  factory: "factory",
};

/** Resolve a Raft runtime id to its `@pika-lab/icons` id, or `null` for runtimes without a logo. */
export function runtimeBrandIconId(runtimeId: string | null | undefined): AiBrandIconId | null {
  if (!runtimeId) return null;
  const normalized = runtimeId.trim().toLowerCase();
  return RUNTIME_BRAND_ICON_IDS[normalized] ?? null;
}

/**
 * Deduplication key for a computer's runtime marks: runtimes sharing a brand
 * mark collapse to one key (`pi`, `pi-sdk`, `builtin` → `"pi"`; `kimi`,
 * `kimi-sdk` → `"kimi-code"`), while a runtime with no mark keeps its own id so
 * two different products are never merged.
 */
export function runtimeMarkGroupKey(runtimeId: string): string {
  return runtimeBrandIconId(runtimeId) ?? runtimeId;
}

/** Direct model-provider / vendor slug → `@pika-lab/icons` logo id. */
const VENDOR_SLUG_ICON_IDS: Readonly<Record<string, AiBrandIconId>> = {
  anthropic: "anthropic",
  claude: "claude",
  openai: "openai",
  google: "google",
  "google-ai": "google",
  "google-genai": "google",
  "google-gemini": "gemini",
  "google-vertex": "google",
  vertex: "google",
  gemini: "gemini",
  deepseek: "deepseek",
  xai: "xai",
  "x-ai": "xai",
  grok: "grok",
  moonshot: "moonshot",
  moonshotai: "moonshot",
  "moonshot-ai": "moonshot",
  kimi: "kimi",
  "kimi-coding": "kimi-code",
  "kimi-for-coding": "kimi-code",
  zhipu: "zhipu",
  zhipuai: "zhipu",
  "zhipu-ai": "zhipu",
  zai: "zhipu",
  "z-ai": "zhipu",
  "z.ai": "zhipu",
  glm: "glm",
  minimax: "minimax",
  mistral: "mistral",
  mistralai: "mistral",
  meta: "meta",
  "meta-llama": "meta",
  qwen: "qwen",
  alibaba: "alibaba-cloud",
  "alibaba-cloud": "alibaba-cloud",
  aliyun: "alibaba-cloud",
  dashscope: "alibaba-cloud",
  bytedance: "bytedance",
  "bytedance-seed": "doubao",
  volcengine: "bytedance",
  ark: "bytedance",
  doubao: "doubao",
  tencent: "tencent",
  hunyuan: "hunyuan",
  baidu: "baidu",
  qianfan: "baidu",
  ernie: "ernie",
  stepfun: "stepfun",
  xiaomi: "xiaomi",
  mimo: "mimo",
  nvidia: "nvidia",
  cohere: "cohere",
  perplexity: "perplexity",
  amazon: "amazon",
  aws: "aws",
  bedrock: "aws",
  "amazon-bedrock": "aws",
  microsoft: "microsoft",
  azure: "microsoft",
  "azure-openai": "microsoft",
  cursor: "cursor",
  factory: "factory",
  opencode: "opencode",
  "opencode-go": "opencode",
  "opencode-zen": "opencode",
  "github-copilot": "github-copilot",
  copilot: "github-copilot",
  openrouter: "openrouter",
  ollama: "ollama",
  groq: "groq",
  huggingface: "hugging-face",
  "hugging-face": "hugging-face",
  vercel: "vercel",
  "vercel-ai-gateway": "vercel",
};

/** Sentinel values that mean "runtime default" rather than a named model. */
const NON_MODEL_SENTINELS = new Set([
  "",
  "default",
  "__default__",
  "__hosted_default__",
  "__runtime_form_v2_default__",
  "auto",
]);

/** Ordered model-family matchers for model ids / labels (lowercase). */
const MODEL_FAMILY_PATTERNS: ReadonlyArray<readonly [RegExp, AiBrandIconId]> = [
  [/\bclaude(?:[-_./:\s[\d]|$)|(?:^|[-_./:\s])(opus|sonnet|haiku)(?:[-_./:\s[\d]|$)/, "claude"],
  [/\b(?:gpt|chatgpt|codex|davinci)(?:[-_./:\s[\d]|$)|\bo[134](?:[-_./:\s[]|$)/, "openai"],
  [/\b(?:gemini|gemma|palm)(?:[-_./:\s[\d]|$)/, "gemini"],
  [/\bgrok(?:[-_./:\s[\d]|$)/, "grok"],
  [/\bdeepseek(?:[-_./:\s[\d]|$)/, "deepseek"],
  [/\b(?:kimi|moonshot)(?:[-_./:\s[\d]|$)/, "kimi"],
  [/\b(?:qwen|qwq|qvq)(?:[-_./:\s[\d]|$)/, "qwen"],
  [/\b(?:glm|chatglm|cogview|zhipu)(?:[-_./:\s[\d]|$)/, "glm"],
  [/\b(?:minimax|abab)(?:[-_./:\s[\d]|$)/, "minimax"],
  [/\b(?:mistral|mixtral|codestral|devstral|pixtral|ministral|magistral)(?:[-_./:\s[\d]|$)/, "mistral"],
  [/\b(?:llama|meta-llama)(?:[-_./:\s[\d]|$)/, "meta"],
  [/\bdoubao(?:[-_./:\s[\d]|$)|(?:^|[/\s])seed[- ](?:thinking|coder|code|oss|[12](?:[.-]\d)?)(?:[-_./:\s[]|$)/, "doubao"],
  [/\bhunyuan(?:[-_./:\s[\d]|$)/, "hunyuan"],
  [/\bernie(?:[-_./:\s[\d]|$)/, "ernie"],
  [/(?:^|[/\s])step[- ](?:flash|pro|mini|r[1-9]?|[1-9](?:\.\d)?)(?:[-_./:\s[]|$)|\bstepfun(?:[-_./:\s[\d]|$)/, "stepfun"],
  [/\bmimo(?:[-_./:\s[\d]|$)/, "mimo"],
  [/\bcomposer(?:[-_./:\s[\d]|$)/, "cursor"],
  [/\bcommand[- ](?:r(?:\+|\d+b\b|[-_./:\s]|$)|a(?:[-_./:\s]|$)|light\b|nightly\b)|\bcohere(?:[-_./:\s[\d]|$)/, "cohere"],
  [/\bsonar(?:[-_./:\s[\d]|$)|\bperplexity(?:[-_./:\s[\d]|$)/, "perplexity"],
  [/\bnova[- ](?:micro|lite|pro|premier|2)(?:[-_./:\s[]|$)/, "amazon"],
  [/\bnemotron(?:[-_./:\s[\d]|$)/, "nvidia"],
  [/\bphi[- ]?(?:[1-9](?:[-_./:\s[]|$)|mini\b|medium\b|small\b)/, "microsoft"],
];

function matchModelFamily(text: string): AiBrandIconId | null {
  const lower = text.trim().toLowerCase();
  if (!lower) return null;
  for (const [pattern, iconId] of MODEL_FAMILY_PATTERNS) {
    if (pattern.test(lower)) return iconId;
  }
  return null;
}

function matchVendorSlug(text: string): AiBrandIconId | null {
  const normalized = text.trim().toLowerCase().replace(/\s+/g, "-");
  if (!normalized) return null;
  return VENDOR_SLUG_ICON_IDS[normalized] ?? null;
}

/**
 * Resolve a model choice to its AI model-family or vendor icon id in
 * `@pika-lab/icons`. Returns `null` for default sentinels (`""`, `"default"`,
 * `"auto"`) or unrecognized custom model ids so we never show a misleading mark.
 */
export function modelVendorIconId(
  modelId: string | null | undefined,
  options?: { group?: string | null; label?: string | null },
): AiBrandIconId | null {
  const raw = (modelId ?? "").trim();
  const lower = raw.toLowerCase();
  if (NON_MODEL_SENTINELS.has(lower)) return null;

  // 1. Slash-delimited provider/model ids (e.g. `openrouter/anthropic/claude-sonnet-4-6`,
  //    `anthropic/claude-opus-4-6`, `bedrock/anthropic.claude-3-5-sonnet`, `ollama/llama3`).
  //    Prefer the model family inside the tail so router-hosted models still show their
  //    model brand, falling back to the provider/router logo when the tail is generic.
  if (raw.includes("/")) {
    const parts = raw.split("/").filter(Boolean);
    const tail = parts.slice(1).join("/");
    const tailFamily = matchModelFamily(tail);
    if (tailFamily) return tailFamily;
    // Check intermediate vendor segment (e.g. `openrouter/anthropic/custom-id`).
    for (let index = parts.length - 2; index >= 0; index -= 1) {
      const segmentVendor = matchVendorSlug(parts[index]!);
      if (segmentVendor) return segmentVendor;
    }
  }

  // 2. Direct model-family match on the model id itself (e.g. `claude-sonnet-4-6`,
  //    `gpt-5.4`, `gemini-4-neon`, `grok-4.7`, `composer-2`).
  const directFamily = matchModelFamily(raw);
  if (directFamily) return directFamily;

  // 3. Direct model-family match on the display label (e.g. "Claude Opus 4.6").
  if (options?.label) {
    const labelFamily = matchModelFamily(options.label);
    if (labelFamily) return labelFamily;
  }

  // 4. Provider group heading fallback (e.g. "Anthropic", "OpenAI", "DeepSeek").
  if (options?.group) {
    const groupVendor = matchVendorSlug(options.group);
    if (groupVendor) return groupVendor;
  }

  return null;
}
