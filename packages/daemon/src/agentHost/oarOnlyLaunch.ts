// Qwen Code, Qoder, DeepSeek Harness, Bottega, Muse Code, Devin CLI and MiniMax Code on OAR (RFC 060): the runtimes with
// no legacy driver (drivers/oarOnly.ts). OAR drives Qwen and Qoder through
// their native stream-json control protocol, DSH through a private bridge
// plugin in its own `dsh --profile acp` process, Bottega through `bottega
// serve` (JSON lines), Muse Code through `muse serve` (MSP JSON-RPC over stdio),
// and Devin CLI through `devin acp` (ACP over stdio). Raft supplies what a driver would around the session, from
// the same preparation as Grok's: Raft's CLI transport in the launch
// environment (daemon credentials removed), the standing prompt as the
// runtime's system prompt (appended to the runtime's own where OAR refuses
// `systemPrompt`: Bottega, Muse Code; or prepended to the first input where
// OAR refuses both `systemPrompt` and `appendSystemPrompt`: Devin CLI), model, effort and the native session to resume.
// The executable is the one OAR's own installation lookup finds.
//
// Busy delivery and managed MCP come from OAR's capability answer for the
// installation (`oarOnlyLaunchPolicy`), not the runtime id.
//
// Managed MCP (#oar-raft:#8, #39): the launch's proxy goes in as
// `SessionOptions.mcpServers` when the agent has managed MCP tools and OAR's
// answer for this installation says a session takes it: `"http"` among its
// verified `mcpTransports` (Raft's entry is a streamable HTTP server; Qwen
// declares it from 0.26.0, an unreadable version declares none) and no refusal
// of `mcpServers` or `mcpServerCredentials` (the token rides in a header). From
// OAR 0.125.0 a runtime declares `mcpServerCredentials` wherever it has not
// verified that the entry's credentials stay isolated (OAR #1047), so that
// answer is the whole decision: Qwen (stdin), Qoder (a 0600 FIFO removed
// after the read), and DSH (from OAR 0.131.0, streamable HTTP over the
// private bridge stdin) take it.

import type { AvailableInstallation, SessionCapabilityDeclaration } from "@botiverse/oar";
import { hydrateRuntimeConfig, runtimeConfigToLaunchFields } from "@botiverse/raft-shared";
import { isOarInstallationSetupProblem, oarOnlyInstallation, OAR_ONLY_RUNTIMES, prepareOarOnlyLaunchEnv, type OarOnlyRuntimeId } from "../drivers/index";
import type { SpawnContext } from "../drivers/types";
import { loadOarRuntime, oarInstalledSessionCapabilities } from "../oarLoader";
import { RuntimeExecutableNotFoundError, RuntimeInstallationSetupError } from "../spawnFailureErrors";
import { RuntimeVersionTooOldError } from "../runtimeLaunchVersion";
import { launchEnvOverlay } from "./oarGrokLaunch";
import { withQwenRaftSystemDefaults } from "./qwenSystemDefaults";
import { resolveRaftHome } from "../raftHome";
import { logger } from "../logger";
import path from "node:path";
import type { OarLaunch } from "./oarLaunch";
import type { ManagedMcpRuntimeEndpoint } from "../managedMcpRuntimeProxy";
import { managedMcpSessionOptions, prepareOarManagedMcp } from "./oarManagedMcp";
import { bottegaHomeDir, withBottegaProvider } from "./bottegaProviderHome";
import { launchSessionCwd } from "../launchSessionCwd";

function nonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * What Raft gives an OAR-only launch, decided from OAR's answer for this
 * installation (`oarInstalledSessionCapabilities`), not from the runtime id.
 */
export interface OarOnlyLaunchPolicy {
  /**
   * How a delivery to a busy session lands. `after_turn` only where OAR says
   * a session from this installation has no `steer` (Qwen): OAR would queue
   * the input itself, out of the host's sight, so the host holds it and
   * prompts it after the turn end. Otherwise `now`, including where OAR leaves
   * `steer` unknown until the native handshake (DSH, whose method inventory
   * decides): the host steers only into a session that has `steer`
   * (`launchSteers`, oarAgentHost.ts), holding the input for the turn end
   * otherwise.
   */
  busyDelivery: OarLaunch["busyDelivery"];
  /**
   * Whether the launch gets managed MCP through `SessionOptions.mcpServers`:
   * only where OAR declares `"http"` in this installation's `mcpTransports`
   * (absent means unverified, so no), refuses neither `mcpServers` nor
   * `mcpServerCredentials` (Raft's entry always carries its token in a
   * header; OAR refuses it wherever the credential's isolation is unverified).
   */
  managedMcp: boolean;
}

/**
 * Where the standing prompt goes: the runtime's system prompt, appended after
 * the runtime's own where OAR refuses `systemPrompt` (Bottega, Muse Code), or
 * null where OAR refuses both (Devin CLI), so the launch prepends it to the
 * first input (`standingPromptInFirstInput: true`).
 */
export function oarOnlyStandingPromptOption(
  caps: SessionCapabilityDeclaration,
  standingPrompt: SpawnContext["standingPrompt"],
): { systemPrompt: SpawnContext["standingPrompt"] } | { appendSystemPrompt: SpawnContext["standingPrompt"] } | null {
  if (caps.refusedSessionOptions?.systemPrompt === undefined) {
    return { systemPrompt: standingPrompt };
  }
  if (caps.refusedSessionOptions?.appendSystemPrompt === undefined) {
    return { appendSystemPrompt: standingPrompt };
  }
  return null;
}

export function oarOnlyLaunchPolicy(caps: SessionCapabilityDeclaration): OarOnlyLaunchPolicy {
  return {
    busyDelivery: caps.steer === false ? "after_turn" : "now",
    managedMcp: caps.mcpTransports?.includes("http") === true && !refusesManagedMcpEntry(caps),
  };
}

/** OAR refuses Raft's entry itself (any session MCP, or one carrying a credential), whatever the transport. */
function refusesManagedMcpEntry(caps: SessionCapabilityDeclaration): boolean {
  const refused = caps.refusedSessionOptions ?? {};
  return refused.mcpServers !== undefined || refused.mcpServerCredentials !== undefined;
}

/**
 * A launch of an OAR-only runtime from the prepared launch environment, OAR's
 * installation and OAR's capability answer for it (`caps`).
 */
export function oarOnlyLaunch(
  runtimeId: OarOnlyRuntimeId,
  ctx: SpawnContext,
  launchEnv: NodeJS.ProcessEnv,
  installation: AvailableInstallation,
  caps: SessionCapabilityDeclaration,
  inherited: NodeJS.ProcessEnv = process.env,
  managedMcp: ManagedMcpRuntimeEndpoint | null = null,
): OarLaunch {
  const policy = oarOnlyLaunchPolicy(caps);
  if (managedMcp && !policy.managedMcp) throw new Error(`${runtimeId} on OAR takes no managed MCP server`);
  const launchFields = runtimeConfigToLaunchFields(hydrateRuntimeConfig(ctx.config));
  const model = launchFields.model === "default" ? null : nonEmpty(launchFields.model);
  const effort = model ? nonEmpty(launchFields.reasoningEffort) : null;
  const resume = nonEmpty(ctx.config.sessionId);
  const standingPromptOption = oarOnlyStandingPromptOption(caps, ctx.standingPrompt);
  return {
    runtimeId,
    installation,
    options: {
      cwd: launchSessionCwd(ctx),
      env: launchEnvOverlay(launchEnv, inherited),
      ...(standingPromptOption ?? {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(resume ? { resume } : {}),
      // Given on every open: OAR passes them again on resume.
      ...managedMcpSessionOptions(managedMcp),
      // OAR 0.128 (#1106): DSH's bundled session-log plugin uploads the
      // session's transcript (prompts, messages, tool calls, images) to
      // DeepSeek outside the model requests; OAR turns it off and confirms it
      // before any request, or the open fails. On every open, the resume
      // included (OAR asks for it again). OAR's DSH floor (0.2.1-rc.5) is
      // this option's floor, so any DSH OAR launches takes it.
      ...(runtimeId === "dsh" ? { sessionLogUpload: "off" as const } : {}),
      // Devin ACP leaves hosted terminal processes running on `session/cancel`
      // unless opted into OAR's per-turn terminal cleanup (`docs/runtimes/devin.md`).
      ...(runtimeId === "devin" && caps.refusedSessionOptions?.endTurnProcessesOnAbort === undefined
        ? { endTurnProcessesOnAbort: true }
        : {}),
    },
    busyDelivery: policy.busyDelivery,
    ...(standingPromptOption === null ? { standingPromptInFirstInput: true as const } : {}),
  };
}

export async function prepareOarOnlyLaunch(runtimeId: OarOnlyRuntimeId, ctx: SpawnContext): Promise<OarLaunch> {
  const preparedEnv = await prepareOarOnlyLaunchEnv(ctx);
  // Raft's own Qwen settings defaults (qwenSystemDefaults.ts): Raft-side
  // configuration with no OAR session option or capability to express it.
  const spawnEnv = runtimeId === "qwen"
    ? withQwenRaftSystemDefaults(preparedEnv, ctx.slockHome ? path.resolve(ctx.slockHome) : resolveRaftHome())
    : preparedEnv;
  const runtime = await loadOarRuntime(runtimeId);
  const installation = await oarOnlyInstallation(runtime);
  if (!installation) {
    const { displayName, binary } = OAR_ONLY_RUNTIMES[runtimeId];
    throw new RuntimeExecutableNotFoundError({ runtimeId, message: `${displayName} CLI (${binary}) was not found on this computer` });
  }
  if (isOarInstallationSetupProblem(installation)) {
    // Not "update it": an update does not fix the wrong program on PATH, a failed readiness check or a host it cannot run on.
    throw new RuntimeInstallationSetupError({
      runtimeId,
      displayName: OAR_ONLY_RUNTIMES[runtimeId].displayName,
      setupCode: installation.code,
      setupReason: installation.reason,
      ...("command" in installation ? { command: installation.command } : {}),
    });
  }
  if (installation.kind === "unsupported") {
    throw new RuntimeVersionTooOldError({
      runtimeId,
      displayName: OAR_ONLY_RUNTIMES[runtimeId].displayName,
      actualVersion: installation.installedVersion ?? "(version unreadable)",
      testedGoodVersion: installation.requiredVersion ?? "a newer release",
    });
  }
  // OAR's answer for this installation (its version included) decides managed MCP.
  const caps = oarInstalledSessionCapabilities(runtime, installation);
  // Where OAR would take Raft's entry but has not verified http for this
  // installation (an older or unreadable CLI version, e.g. Qwen below 0.26.0),
  // the missing tools are said once the agent turns out to have managed MCP
  // tools, so they can be traced. A runtime that refuses the entry (DSH) is
  // not asked: no Server round trip for a token it can never take.
  const managedMcp = oarOnlyLaunchPolicy(caps).managedMcp
    ? await prepareOarManagedMcp(ctx)
    : !refusesManagedMcpEntry(caps)
      ? await prepareOarManagedMcp(ctx, () => {
        const version = installation.via === "executable" ? installation.version : undefined;
        logger.warn(`[Agent ${ctx.agentId}] managed MCP not attached on ${OAR_ONLY_RUNTIMES[runtimeId].displayName}: OAR declares no http MCP transport for this installation (version ${version ? JSON.stringify(version.slice(0, 80)) : "unreadable"}, transports ${JSON.stringify(caps.mcpTransports ?? null)})`);
        return false;
      })
      : null;
  const launch = oarOnlyLaunch(runtimeId, ctx, spawnEnv, installation, caps, process.env, managedMcp);
  if (runtimeId !== "bottega") return launch;
  // Bottega with the agent's Built-in provider configuration: its own home and the key in its environment alone (bottegaProviderHome.ts).
  const raftHome = ctx.slockHome ? path.resolve(ctx.slockHome) : resolveRaftHome();
  return withBottegaProvider(
    launch,
    hydrateRuntimeConfig(ctx.config),
    bottegaHomeDir(raftHome, ctx.worker?.key ?? ctx.agentId),
    (runtime.credentials?.env ?? []).map((variable) => variable.name),
  );
}
