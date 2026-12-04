// Kimi Code (`kimi-sdk`) on OAR (#oar-raft:#66, behind `agent_runtime_oar_kimi`
// and `runtime-host:oar:kimi`), through the generic capability-driven launch
// builder (`genericOarLaunch`, #oar-raft:#39) backed by OAR 0.130.0+'s KAP
// adapter (`#1137`, `#1156`, `#1157`) and the pinned standalone native `kimi`
// CLI (`packages/daemon/src/runtimeNative/kimiNative.ts`, #oar-raft:#65).
//
// Launch flow:
// 1. Re-verify the pinned native binary via `resolveKimiNative()` (stream
//    sha256 on every start). On `unavailable`, fire-and-forget
//    `ensureKimiNativeInstalled({ trigger: "oar_launch" })` (single-flight,
//    never throws, 1 h failure backoff) and decline cleanly back to in-process
//    `KimiSdkDriver` without creating transport files or minting an MCP token.
// 2. Pass `{ kind: "available", via: "executable", command, version }` as
//    `OarLaunch.installation` so OAR 0.130.0's KAP version check selects KAP
//    (`isKimiKapBotiverseVersion` / `isKimiKapCandidate`).
// 3. Fail-safe decline BEFORE transport/proxy if OAR refuses `mcpServers`,
//    `mcpServerCredentials`, or `appendSystemPrompt` (prevents silent tool
//    drops or silent ACP fallback without standing prompt).
// 4. Prepare the standard per-agent CLI transport (`prepareCliTransport` +
//    `kimiToolBaseEnv`) and managed MCP proxy, then delegate to
//    `genericOarLaunch("kimi", ...)` with `standingPromptMode: "appendSystemPrompt"`.

import { mkdirSync } from "node:fs";
import type { AvailableInstallation, Runtime } from "@botiverse/oar";
import { hydrateRuntimeConfig, runtimeConfigToLaunchFields } from "@botiverse/raft-shared";
import { prepareKimiCliTransport, resolveKimiHome } from "../drivers/index";
import type { SpawnContext } from "../drivers/types";
import type { ManagedMcpRuntimeEndpoint } from "../managedMcpRuntimeProxy";
import { loadOarSessionRuntime, oarInstalledSessionCapabilities } from "../oarLoader";
import {
  ensureKimiNativeInstalled,
  resolveKimiNative,
  type KimiNativeInstallTrigger,
  type KimiNativeResolution,
} from "../runtimeNative/kimiNative";
import { genericOarLaunch } from "./oarGenericLaunch";
import { OarLaunchDeclined, type OarLaunch } from "./oarLaunch";
import { prepareOarManagedMcp } from "./oarManagedMcp";

function nonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Error names emitted by OAR's Kimi KAP adapter AFTER the native binary has
 * already booted and served HTTP/WebSocket responses (auth, session, model,
 * option, or API errors). These must NOT mark the pinned binary itself as
 * broken via `reportKimiNativeStartFailure`.
 */
const NON_BINARY_OPEN_ERROR_NAMES: ReadonlySet<string> = new Set([
  "AbortError",
  "KapApiError",
  "ModelConfirmationError",
  "ResumeCwdError",
  "RuntimeFailureError",
  "SessionNotFoundError",
  "SessionUnavailableError",
  "UnsupportedOptionError",
]);

/**
 * Classifies whether an OAR `openSession` error for `kimi-sdk` indicates the
 * pinned native `kimi` binary failed to start (blocked by AV/Smart App Control,
 * quarantined, missing, crashed before KAP boot). Returns a closed safe code
 * (never stderr or a path) for `reportKimiNativeStartFailure`, or `null` when
 * the binary booted normally and the failure came from auth/session/model/abort.
 */
export function kimiNativeStartFailureCause(error: unknown): string | null {
  if (!(error instanceof Error)) return "non_error";
  if (NON_BINARY_OPEN_ERROR_NAMES.has(error.name)) return null;
  const errnoCode = (error as NodeJS.ErrnoException).code;
  if (typeof errnoCode === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(errnoCode)) {
    return errnoCode;
  }
  const safeName = error.name.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64);
  return safeName.length > 0 ? safeName : "Error";
}

export interface PrepareKimiOarLaunchDeps {
  resolveNative?: () => Promise<KimiNativeResolution>;
  ensureInstalled?: (options: { trigger: KimiNativeInstallTrigger }) => Promise<KimiNativeResolution>;
  loadRuntime?: () => Promise<Runtime>;
  prepareTransport?: (ctx: SpawnContext) => Promise<{ slockDir: string; slockHome: string; wrapperPath: string; spawnEnv: Record<string, string> }>;
  prepareManagedMcp?: (ctx: SpawnContext) => Promise<ManagedMcpRuntimeEndpoint | null>;
  ensureHomeDir?: (homeDir: string) => void;
  inheritedEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

/**
 * Prepares a Kimi Code (`kimi-sdk`) launch on OAR (`agent_runtime_oar_kimi`,
 * `#oar-raft:#66`) backed by the pinned native binary (`#oar-raft:#65`).
 */
export async function prepareKimiOarLaunch(
  ctx: SpawnContext,
  deps: PrepareKimiOarLaunchDeps = {},
): Promise<OarLaunch> {
  if ((ctx.config.runtime || "claude") !== "kimi-sdk") {
    throw new OarLaunchDeclined("kimi_runtime_mismatch", `Expected runtime "kimi-sdk", got ${ctx.config.runtime || "claude"}`);
  }

  const hydrated = hydrateRuntimeConfig(ctx.config);
  if (hydrated.runtime !== "kimi-sdk") {
    throw new OarLaunchDeclined("kimi_runtime_mismatch", `Hydrated runtime config is ${hydrated.runtime}, not kimi-sdk`);
  }

  const native = await (deps.resolveNative ? deps.resolveNative() : resolveKimiNative());
  if (native.kind === "unavailable") {
    // Fire-and-forget: single-flight, never throws, bounded by internal 1 h / 3-strike backoff.
    // This start runs immediately on in-process KimiSdkDriver with zero network delay.
    void (deps.ensureInstalled
      ? deps.ensureInstalled({ trigger: "oar_launch" })
      : ensureKimiNativeInstalled({ trigger: "oar_launch" }));
    throw new OarLaunchDeclined(
      `kimi_native_${native.cause}`,
      `Pinned native kimi binary unavailable (${native.cause}); falling back to legacy KimiSdkDriver`,
    );
  }

  const installation: AvailableInstallation = {
    kind: "available",
    via: "executable",
    command: native.command,
    version: native.version,
  };
  const runtime = await (deps.loadRuntime ? deps.loadRuntime() : loadOarSessionRuntime("kimi"));
  const refused = oarInstalledSessionCapabilities(runtime, installation).refusedSessionOptions ?? {};
  // Fail-safe until legacy KimiSdkDriver is removed: never silently drop managed
  // MCP or fall back to ACP without standing prompt.
  if (refused.mcpServers || refused.mcpServerCredentials) {
    throw new OarLaunchDeclined(
      "kimi_managed_mcp_refused",
      `OAR refuses managed MCP for this Kimi installation (${refused.mcpServers ?? refused.mcpServerCredentials}); falling back to legacy KimiSdkDriver`,
    );
  }
  if (refused.appendSystemPrompt) {
    throw new OarLaunchDeclined(
      "kimi_kap_unsupported",
      `OAR refuses appendSystemPrompt for Kimi ${native.version} (${refused.appendSystemPrompt}); falling back to legacy KimiSdkDriver`,
    );
  }

  const { spawnEnv } = await (deps.prepareTransport ? deps.prepareTransport(ctx) : prepareKimiCliTransport(ctx));
  const homeDir = resolveKimiHome(spawnEnv);
  if (deps.ensureHomeDir) deps.ensureHomeDir(homeDir);
  else mkdirSync(homeDir, { recursive: true });

  const managedMcp = await (deps.prepareManagedMcp ? deps.prepareManagedMcp(ctx) : prepareOarManagedMcp(ctx));
  const launchFields = runtimeConfigToLaunchFields(hydrated);
  const model = launchFields.model === "default" ? null : nonEmpty(launchFields.model);
  const effort = nonEmpty(launchFields.reasoningEffort);
  const resume = nonEmpty(ctx.config.sessionId);

  return genericOarLaunch("kimi", runtime, installation, ctx, spawnEnv, {
    inherited: deps.inheritedEnv,
    platform: deps.platform,
    managedMcp,
    standingPromptMode: "appendSystemPrompt",
    model,
    effort,
    resume,
  });
}
