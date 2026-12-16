// Antigravity on OAR (RFC 060; #oar-raft:#2).
//
// OAR runs `agy acp --dangerously-skip-permissions --process-per-session`: one
// session that lives across turns, where the legacy driver starts `agy` per
// turn. Raft supplies what the driver supplies around it, from the same
// preparation (`prepareAntigravityEnvironment`): the executable, the launch
// environment, and the managed MCP server in the workspace's
// `.agents/mcp_config.json`. The standing prompt goes as `appendSystemPrompt`;
// OAR refuses `systemPrompt` here, and refuses an MCP entry with credentials,
// because `agy` would keep them in its conversation database. Raft's managed
// MCP entry always carries the launch token, so it stays in the workspace
// file and is never passed as `SessionOptions.mcpServers` (#oar-raft:#8,
// oarManagedMcp.ts).
//
// Sign-in is the user's own `agy` login on that machine (tygg, #oar-raft:e4bc9c95),
// made on the Computer or from the web (OAR 0.97 `login`, runtimeAuth/
// runtimeAuthHost.ts); the launch itself reads none of it.
//
// Resume: OAR's `resume` is `agy`'s own session id. The driver's id is its own
// (it resumes with `--continue`), so `agy` doesn't list it and OAR refuses the
// resume (`ResumeCwdError`, `not_listed`). That start opens a new OAR session
// instead of falling back (`newSessionOnResumeNotListed`): the agent moves here
// once, losing its runtime context but not its memory or Raft history.
// A session `agy` lists under another folder (`other_cwd`: the agent's workspace
// folder changed on this Computer) does the same
// (`newSessionOnResumeConfirmedElsewhere`, #proj-raft-computer:#151): `agy`
// resumes only in its saved folder, so the driver was its only way back. An
// unconfirmed read (`listing_unavailable`, `cwd_unreported`) or a refusal with
// no reason is still handed back.

import type { InstallationSnapshot } from "@botiverse/oar";
import { getRuntimeDisplayName, hydrateRuntimeConfig, runtimeConfigToLaunchFields } from "@botiverse/raft-shared";
import { prepareAntigravityEnvironment, resolveAntigravitySpawn } from "../drivers/index";
import type { SpawnContext } from "../drivers/types";
import { loadOarRuntime } from "../oarLoader";
import { launchEnvOverlay } from "./oarGrokLaunch";
import { OarLaunchDeclined, type OarLaunch } from "./oarLaunch";
import { RuntimeInstallationSetupError } from "../spawnFailureErrors";

/** A prepared Antigravity launch as an OAR launch. */
export function antigravityOarLaunch(
  ctx: SpawnContext,
  plan: { command: string; env: NodeJS.ProcessEnv; version?: string },
  inherited: NodeJS.ProcessEnv = process.env,
): OarLaunch {
  const { model, reasoningEffort } = runtimeConfigToLaunchFields(hydrateRuntimeConfig(ctx.config));
  const resume = ctx.config.sessionId?.trim();
  const version = plan.version?.trim();
  const pinned = Boolean(model) && model !== "default";
  return {
    runtimeId: "antigravity",
    installation: {
      kind: "available",
      via: "executable",
      command: plan.command,
      ...(version ? { version } : {}),
    },
    options: {
      cwd: ctx.workingDirectory,
      env: launchEnvOverlay(plan.env, inherited),
      appendSystemPrompt: ctx.standingPrompt,
      // "default" leaves the model, and so its thought level, to agy; no effort
      // leaves the chosen model's own level.
      ...(pinned ? { model } : {}),
      ...(pinned && reasoningEffort ? { effort: reasoningEffort } : {}),
      ...(resume ? { resume } : {}),
    },
    // A second native prompt steers the same loop (OAR runtimes/antigravity/session.js).
    busyDelivery: "now",
    newSessionOnResumeNotListed: true,
    newSessionOnResumeConfirmedElsewhere: true,
  };
}

/**
 * Resolves the `agy` executable and detected version OAR will launch: prefers
 * OAR's own installation probe (which checks `OAR_ANTIGRAVITY_BIN`, PATH,
 * `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows / `~/.local/bin/agy` on POSIX,
 * and rejects unsupported versions) so Windows launches pass the actual
 * executable/shim to OAR rather than a node-host wrapper and turn/stall
 * telemetry records `runtime_cli_version`. Falls back to
 * `resolveAntigravitySpawn` only when OAR reports no installation.
 */
export async function resolveAntigravityOarInstallation(
  env: NodeJS.ProcessEnv,
  deps: {
    readInstallation?: (env: NodeJS.ProcessEnv) => Promise<InstallationSnapshot | null>;
    fallbackResolve?: () => string;
  } = {},
): Promise<{ command: string; version?: string }> {
  let installation: InstallationSnapshot | null = null;
  try {
    installation = deps.readInstallation
      ? await deps.readInstallation(env)
      : await (await loadOarRuntime("antigravity")).installation?.({ env: launchEnvOverlay(env) }) ?? null;
  } catch {
    installation = null;
  }
  if (installation?.kind === "available" && installation.via === "executable") {
    const version = installation.version?.trim();
    return {
      command: installation.command,
      ...(version ? { version } : {}),
    };
  }
  // A setup problem (not agy, a failed readiness check, a host it cannot run on): the legacy host would launch the same executable, so the start fails saying so.
  if (installation?.kind === "unsupported" && installation.code !== "version_unsupported") {
    throw new RuntimeInstallationSetupError({
      runtimeId: "antigravity",
      displayName: getRuntimeDisplayName("antigravity"),
      setupCode: installation.code,
      setupReason: installation.reason,
      ...("command" in installation ? { command: installation.command } : {}),
    });
  }
  if (installation?.kind === "unsupported") {
    throw new OarLaunchDeclined(`antigravity_installation_unsupported:${installation.code}`);
  }
  return { command: (deps.fallbackResolve ?? (() => resolveAntigravitySpawn([]).command))() };
}

/** Resolves only the `agy` command path OAR will launch. */
export async function resolveAntigravityOarCommand(
  env: NodeJS.ProcessEnv,
  deps: {
    readInstallation?: (env: NodeJS.ProcessEnv) => Promise<InstallationSnapshot | null>;
    fallbackResolve?: () => string;
  } = {},
): Promise<string> {
  return (await resolveAntigravityOarInstallation(env, deps)).command;
}

export async function prepareAntigravityOarLaunch(ctx: SpawnContext): Promise<OarLaunch> {
  const env = await prepareAntigravityEnvironment(ctx);
  const { command, version } = await resolveAntigravityOarInstallation(env);
  return antigravityOarLaunch(ctx, { command, env, version });
}
