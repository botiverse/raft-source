/**
 * Unified AI runtime & model-vendor icons backed by `@pika-lab/icons` mono SVGs.
 *
 * Renders each brand mark as a CSS mask over `currentColor` (`bg-current`), so:
 * - Every mark follows Raft's ink/paper theme tokens in light and dark mode.
 * - Only the mapped mono SVGs are bundled (no unused brand SVGs or color sets).
 * - No inline SVG whitespace text nodes leak into ancestor `textContent`, and
 *   raft-ui's `[&_svg]:stroke-2` rules never alter stroke-based logos like Codex.
 */
import alibabaCloudSvg from "@pika-lab/icons/svg/alibaba-cloud.svg";
import amazonSvg from "@pika-lab/icons/svg/amazon.svg";
import anthropicSvg from "@pika-lab/icons/svg/anthropic.svg";
import antigravitySvg from "@pika-lab/icons/svg/antigravity.svg";
import awsSvg from "@pika-lab/icons/svg/aws.svg";
import baiduSvg from "@pika-lab/icons/svg/baidu.svg";
import bytedanceSvg from "@pika-lab/icons/svg/bytedance.svg";
import claudeCodeSvg from "@pika-lab/icons/svg/claude-code.svg";
import claudeSvg from "@pika-lab/icons/svg/claude.svg";
import codebuddySvg from "@pika-lab/icons/svg/codebuddy.svg";
import codexSvg from "@pika-lab/icons/svg/codex.svg";
import cohereSvg from "@pika-lab/icons/svg/cohere.svg";
import cursorSvg from "@pika-lab/icons/svg/cursor.svg";
import deepseekSvg from "@pika-lab/icons/svg/deepseek.svg";
import devinSvg from "@pika-lab/icons/svg/devin.svg";
import doubaoSvg from "@pika-lab/icons/svg/doubao.svg";
import ernieSvg from "@pika-lab/icons/svg/ernie.svg";
import factorySvg from "@pika-lab/icons/svg/factory.svg";
import geminiCliSvg from "@pika-lab/icons/svg/gemini-cli.svg";
import geminiSvg from "@pika-lab/icons/svg/gemini.svg";
import githubCopilotSvg from "@pika-lab/icons/svg/github-copilot.svg";
import glmSvg from "@pika-lab/icons/svg/glm.svg";
import googleSvg from "@pika-lab/icons/svg/google.svg";
import grokSvg from "@pika-lab/icons/svg/grok.svg";
import groqSvg from "@pika-lab/icons/svg/groq.svg";
import huggingFaceSvg from "@pika-lab/icons/svg/hugging-face.svg";
import hunyuanSvg from "@pika-lab/icons/svg/hunyuan.svg";
import kimiCodeSvg from "@pika-lab/icons/svg/kimi-code.svg";
import kimiSvg from "@pika-lab/icons/svg/kimi.svg";
import metaSvg from "@pika-lab/icons/svg/meta.svg";
import microsoftSvg from "@pika-lab/icons/svg/microsoft.svg";
import mimoSvg from "@pika-lab/icons/svg/mimo.svg";
import minimaxSvg from "@pika-lab/icons/svg/minimax.svg";
import mistralSvg from "@pika-lab/icons/svg/mistral.svg";
import moonshotSvg from "@pika-lab/icons/svg/moonshot.svg";
import nvidiaSvg from "@pika-lab/icons/svg/nvidia.svg";
import ollamaSvg from "@pika-lab/icons/svg/ollama.svg";
import openaiSvg from "@pika-lab/icons/svg/openai.svg";
import opencodeSvg from "@pika-lab/icons/svg/opencode.svg";
import openrouterSvg from "@pika-lab/icons/svg/openrouter.svg";
import perplexitySvg from "@pika-lab/icons/svg/perplexity.svg";
import piSvg from "@pika-lab/icons/svg/pi.svg";
import qoderSvg from "@pika-lab/icons/svg/qoder.svg";
import qwenSvg from "@pika-lab/icons/svg/qwen.svg";
import stepfunSvg from "@pika-lab/icons/svg/stepfun.svg";
import tencentSvg from "@pika-lab/icons/svg/tencent.svg";
import vercelSvg from "@pika-lab/icons/svg/vercel.svg";
import xaiSvg from "@pika-lab/icons/svg/xai.svg";
import xiaomiSvg from "@pika-lab/icons/svg/xiaomi.svg";
import zhipuSvg from "@pika-lab/icons/svg/zhipu.svg";
import { SquareTerminal } from "lucide-react";
import { modelVendorIconId, runtimeBrandIconId } from "./aiBrandIconIds";
import type { AiBrandIconId } from "./aiBrandIconIds";

const BRAND_LOGO_SVGS: Readonly<Record<AiBrandIconId, string>> = {
  "alibaba-cloud": alibabaCloudSvg,
  amazon: amazonSvg,
  anthropic: anthropicSvg,
  antigravity: antigravitySvg,
  aws: awsSvg,
  baidu: baiduSvg,
  bytedance: bytedanceSvg,
  claude: claudeSvg,
  "claude-code": claudeCodeSvg,
  codebuddy: codebuddySvg,
  codex: codexSvg,
  cohere: cohereSvg,
  cursor: cursorSvg,
  deepseek: deepseekSvg,
  devin: devinSvg,
  doubao: doubaoSvg,
  ernie: ernieSvg,
  factory: factorySvg,
  gemini: geminiSvg,
  "gemini-cli": geminiCliSvg,
  "github-copilot": githubCopilotSvg,
  glm: glmSvg,
  google: googleSvg,
  grok: grokSvg,
  groq: groqSvg,
  "hugging-face": huggingFaceSvg,
  hunyuan: hunyuanSvg,
  kimi: kimiSvg,
  "kimi-code": kimiCodeSvg,
  meta: metaSvg,
  microsoft: microsoftSvg,
  mimo: mimoSvg,
  minimax: minimaxSvg,
  mistral: mistralSvg,
  moonshot: moonshotSvg,
  nvidia: nvidiaSvg,
  ollama: ollamaSvg,
  openai: openaiSvg,
  opencode: opencodeSvg,
  openrouter: openrouterSvg,
  perplexity: perplexitySvg,
  pi: piSvg,
  qoder: qoderSvg,
  qwen: qwenSvg,
  stepfun: stepfunSvg,
  tencent: tencentSvg,
  vercel: vercelSvg,
  xai: xaiSvg,
  xiaomi: xiaomiSvg,
  zhipu: zhipuSvg,
};

export interface AiBrandIconProps {
  iconId: AiBrandIconId;
  className?: string;
  title?: string;
  "data-runtime-mark"?: string;
  "data-model-vendor-mark"?: string;
}

/** Render a known `@pika-lab/icons` mono brand logo in `currentColor`. */
export function AiBrandIcon({
  iconId,
  className = "size-3.5",
  title,
  "data-runtime-mark": dataRuntimeMark,
  "data-model-vendor-mark": dataModelVendorMark,
}: AiBrandIconProps) {
  const src = BRAND_LOGO_SVGS[iconId];
  return (
    <span
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : "true"}
      className={`inline-block shrink-0 bg-current mask-contain mask-center mask-no-repeat ${className}`}
      style={{ maskImage: `url("${src}")`, WebkitMaskImage: `url("${src}")` }}
      data-logo={iconId}
      data-runtime-mark={dataRuntimeMark}
      data-model-vendor-mark={dataModelVendorMark}
    />
  );
}

/**
 * A Raft runtime's brand mark from `@pika-lab/icons` (mono `currentColor`).
 * Falls back to `SquareTerminal` when a runtime has no dedicated logo (e.g.
 * `bottega` or an unknown future runtime).
 */
export function RuntimeBrandIcon({
  runtimeId,
  className = "size-3.5",
  fallback = "terminal",
  "data-runtime-mark": dataRuntimeMark,
}: {
  runtimeId: string | null | undefined;
  className?: string;
  fallback?: "terminal" | "none";
  "data-runtime-mark"?: string;
}) {
  const iconId = runtimeBrandIconId(runtimeId);
  if (!iconId) {
    if (fallback === "none") return null;
    return (
      <SquareTerminal
        aria-hidden="true"
        className={`shrink-0 ${className}`}
        data-runtime-mark={dataRuntimeMark}
      />
    );
  }
  return (
    <AiBrandIcon
      iconId={iconId}
      className={className}
      data-runtime-mark={dataRuntimeMark}
    />
  );
}

/**
 * An AI model's vendor/family mark from `@pika-lab/icons` (mono `currentColor`).
 * Renders `null` when the model is a default sentinel or unrecognized custom id.
 */
export function ModelVendorIcon({
  modelId,
  label,
  group,
  className = "size-3.5",
}: {
  modelId: string | null | undefined;
  label?: string | null;
  group?: string | null;
  className?: string;
}) {
  const iconId = modelVendorIconId(modelId, { label, group });
  if (!iconId) return null;
  return (
    <AiBrandIcon
      iconId={iconId}
      className={className}
      data-model-vendor-mark={iconId}
    />
  );
}
