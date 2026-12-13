import { spawnRuntimeChild, takeEarlyChildEvents } from "./runtimeChild";
import { hydrateRuntimeConfig, runtimeConfigToLaunchFields, type AgentConfig, type AxSurfaceText, type RuntimeModelSourceOutcome } from "@botiverse/raft-shared";
import type { RuntimeDriver, SpawnContext, SpawnResult, ParsedEvent, RuntimeProbeResult } from "./types";
import { buildCliTransportSystemPrompt, prepareCliTransport } from "./cliTransport";
import { ClaudeEventNormalizer } from "./claudeEventNormalizer";
import { assertClaudeStartupPayloadWithinBudget } from "./claudeInputBudget";
import { buildClaudeArgs, buildClaudeManagedMcpConfig, buildClaudeSpawnSpec, probeClaude, probeClaudeInstallation, probeClaudeLaunch, readClaudeInstallation, resolveClaudeLaunchCommand, resolveClaudeLaunchCommandAsync, writeClaudeSystemPromptFile } from "./claudeLaunch";
import { detectClaudeModelSource } from "./claudeModels";
import { ProbeChildError } from "./probeChild";
import {
  buildClaudeProviderIsolationEnv,
  isClaudeCustomProviderConfig,
  LEGACY_CLAUDE_PROVIDER_CONFIG_DIR,
  shouldWarnLegacyClaudeProviderConfigDir,
} from "./claudeProviderIsolation";
import { logger } from "../logger";
import { resolveRaftHome } from "../raftHome";
import {
  prepareManagedMcpRuntimeProxy,
  writeManagedMcpRuntimeConfigFile,
} from "../managedMcpRuntimeProxy";
import { continuationAnswerRunnerForLaunch } from "../continuationAnswerTool";
import { CONTINUATION_ANSWER_TOOL_NAME, RAFT_CONTINUATION_TOOL_ENV } from "@botiverse/raft-shared/src/continuations/index";
import path from "node:path";
import type { InstallationSnapshot } from "@botiverse/oar";

export {
  buildClaudeArgs,
  buildClaudeSpawnSpec,
  CLAUDE_DISALLOWED_TOOLS,
  probeClaude,
  resolveClaudeCommand,
  resolveClaudeLaunchCommand,
  resolveClaudeLaunchCommandAsync,
  resolveClaudeLaunchInstallationAsync,
  type ResolvedClaudeInstallation,
} from "./claudeLaunch";
export { assertClaudeStartupPayloadWithinBudget } from "./claudeInputBudget";
export {
  buildClaudeProviderIsolationEnv,
  CLAUDE_CUSTOM_PROVIDER_HOST_ENV_KEYS,
  isClaudeCustomProviderConfig,
  LEGACY_CLAUDE_PROVIDER_CONFIG_DIR,
  shouldWarnLegacyClaudeProviderConfigDir,
} from "./claudeProviderIsolation";

export function prepareClaudeCliTransport(
  ctx: SpawnContext,
  extraEnv: Record<string, string | undefined>,
): ReturnType<typeof prepareCliTransport> {
  return prepareCliTransport(ctx, extraEnv);
}

export const CLAUDE_CODE_ENTRYPOINT = "raft";

/**
 * #raft-airwing-1:#35: Claude Code's own silent-turn reminder ("The user
 * hasn't heard from you in a while ...") has no audience inside a Worker: its
 * progress goes through `raft worker report`, and its free text reaches no one.
 *
 * This variable is internal to Claude Code, not documented. Checked in 2.1.330
 * and 2.1.337: it is read as true/false before the per-model
 * `silent_turn_reminder` gate, and that gate covers every form of the reminder
 * (by turn count, timed, and the ephemeral progress one). The tests below prove
 * Raft sets it, not that Claude Code still obeys it: after a Claude Code bump,
 * look for `CLAUDE_CODE_SILENT_TURN_REMINDER` in the new build.
 */
export const CLAUDE_SILENT_TURN_REMINDER_ENV = "CLAUDE_CODE_SILENT_TURN_REMINDER";

/**
 * Every Claude Code launch a Worker gets (the legacy driver and OAR's, on any
 * provider, DeepSeek or others through `ANTHROPIC_BASE_URL` too): the reminder
 * off. An agent's own launch is left as Claude Code decides, and a value the
 * launch environment already carries (the operator's or the agent's `envVars`)
 * is never overridden.
 */
export function applyClaudeWorkerLaunchEnv(ctx: Pick<SpawnContext, "worker">, spawnEnv: Record<string, string | undefined>): void {
  if (!ctx.worker) return;
  if (spawnEnv[CLAUDE_SILENT_TURN_REMINDER_ENV] !== undefined) return;
  spawnEnv[CLAUDE_SILENT_TURN_REMINDER_ENV] = "0";
}

export class ClaudeDriver implements RuntimeDriver {
  readonly id = "claude";
  readonly lifecycle = {
    kind: "persistent",
    stdin: "direct",
    inFlightWake: "steer",
  } as const;
  readonly communication = {
    chat: "slock_cli",
    runtimeControl: "none",
  } as const;
  readonly session = {
    recovery: "resume_or_fresh",
    // ClaudeEventNormalizer emits the compaction events.
    compaction: "reported",
    compactionFailure: "does_not_stick",
  } as const;
  readonly model = {
    detectedModelsVerifiedAs: "launchable",
    toLaunchSpec: (modelId: string) => ({ args: ["--model", modelId] }),
  } as const;
  readonly supportsStdinNotification = true;
  readonly acceptsStdinDuringCompaction = true;
  // Claude Code owns same-turn input ordering through its native stream-json
  // queued-command path. The daemon may therefore write a content-free inbox
  // update while output is active instead of duplicating Claude's queue with a
  // tool-boundary timing gate.
  readonly busyDeliveryMode = "direct" as const;
  // Claude can report a new session id before the conversation is resumable.
  // Treat fresh session ids as delivery-ready only after the producing turn
  // reaches a boundary; existing --resume sessions are ready at launch.
  readonly liveSessionReadyAt = "turn_end" as const;
  readonly supportsNativeStandingPrompt = true;
  // Claude Code's `Agent` tool is not in CLAUDE_DISALLOWED_TOOLS.
  readonly supportsSubagents = true;
  // Field receipts prove Claude Code 2.1.59 fails Raft first-run launch with the
  // thinking.type.adaptive request shape and that upgrading to 2.1.220 fixes the
  // failing install. The true minimum fixed version is unknown and may be below
  // 2.1.220, so 2.1.220 is only the tested-good upgrade target, not a hard floor.
  readonly launchVersionPolicy = {
    displayName: "Claude Code",
    knownBadVersions: ["2.1.59"],
    testedGoodVersion: "2.1.220",
    probe: (config: AgentConfig, context: { workingDirectory: string }) => probeClaudeLaunch(config, { cwd: context.workingDirectory }),
  } as const;
  private readonly eventNormalizer = new ClaudeEventNormalizer();
  private readonly readInstallation: () => Promise<InstallationSnapshot>;

  constructor(options: { readInstallation?: () => Promise<InstallationSnapshot> } = {}) {
    this.readInstallation = options.readInstallation ?? (() => readClaudeInstallation());
  }

  /**
   * The synchronous inventory, only for a server without asynchronous runtime
   * detection (`emitReady`'s in-process round): Raft's own PATH lookup. The
   * detection round (`detectRuntimesAsync`) uses probeAsync.
   */
  probe(): RuntimeProbeResult {
    return probeClaude();
  }

  /** The runtime inventory from OAR's installation (readClaudeInstallation): only a `claude` that reports Claude Code counts. */
  probeAsync(): Promise<RuntimeProbeResult> {
    return probeClaudeInstallation(this.readInstallation);
  }

  async detectModels(): Promise<RuntimeModelSourceOutcome> {
    return detectClaudeModelSource();
  }

  buildClaudeArgs(
    config: AgentConfig,
    opts: { standingPromptFilePath: string; managedMcpConfigPath?: string | null },
  ): string[] {
    return buildClaudeArgs(config, opts);
  }

  async spawn(ctx: SpawnContext): Promise<SpawnResult> {
    // This preflight covers only daemon-owned launch text. Native `--resume`
    // history is assembled inside Claude Code and is not visible at this seam.
    assertClaudeStartupPayloadWithinBudget(ctx.config, `${ctx.standingPrompt}\n${ctx.prompt}`);

    // The daemon resolves the bundled CLI once, then gives each agent a local
    // `slock` wrapper and prepends that directory to PATH. This keeps runtime
    // behavior deterministic: agents always hit the daemon-managed CLI rather
    // than whatever `slock` binary the host machine happens to have installed.
    const { slockDir, spawnEnv } = await prepareCliTransport(
      ctx,
      buildClaudeProviderIsolationEnv(ctx),
    );
    if (
      isClaudeCustomProviderConfig(ctx.config) &&
      shouldWarnLegacyClaudeProviderConfigDir(ctx.workingDirectory)
    ) {
      logger.warn(
        `[Agent ${ctx.agentId}] Legacy Claude custom-provider config directory ${LEGACY_CLAUDE_PROVIDER_CONFIG_DIR} is no longer used; custom-provider Claude now uses host Claude state plus explicit provider env.`,
      );
    }
    const systemPromptPath = writeClaudeSystemPromptFile(ctx.standingPrompt, slockDir);
    // The answer tool (continuations_pilot_v0): it runs this launch's own `raft`
    // wrapper with the environment this runtime gets, both fixed here, before
    // the proxy hands out the launch's token. Null when the launch does not offer it.
    const continuationRunner = continuationAnswerRunnerForLaunch({
      config: ctx.config,
      raftBin: path.join(slockDir, "raft"),
      env: spawnEnv,
      cwd: ctx.workingDirectory,
    });
    const managedMcp = await prepareManagedMcpRuntimeProxy({
      agentId: ctx.agentId,
      launchId: ctx.launchId,
      processInstanceId: ctx.processInstanceId,
      readTurnOrigin: ctx.readTurnOrigin,
      serverUrl: ctx.config.serverUrl,
      agentCredentialKey: ctx.config.agentCredentialKey,
      continuationRunner,
    });
    // Only once the tool is really on this launch's MCP server: its pause text then names it.
    if (managedMcp && continuationRunner) spawnEnv[RAFT_CONTINUATION_TOOL_ENV] = CONTINUATION_ANSWER_TOOL_NAME;
    const managedMcpConfigPath = managedMcp
      ? writeManagedMcpRuntimeConfigFile({
          agentId: ctx.agentId,
          launchId: ctx.launchId,
          slockHome: ctx.slockHome ?? resolveRaftHome(),
          runtime: "claude",
          filename: "mcp.json",
          content: JSON.stringify(buildClaudeManagedMcpConfig(managedMcp)),
        })
      : null;

    const args = this.buildClaudeArgs(ctx.config, {
      standingPromptFilePath: systemPromptPath,
      managedMcpConfigPath,
    });

    delete spawnEnv.CLAUDECODE;
    const launchFields = runtimeConfigToLaunchFields(hydrateRuntimeConfig(ctx.config));
    const explicitEnv = launchFields.envVars ?? {};
    if (
      launchFields.reasoningEffort?.trim()
      && !Object.entries(explicitEnv).some(
        ([key, value]) => (process.platform === "win32" ? key.toUpperCase() : key) === "CLAUDE_CODE_EFFORT_LEVEL"
          && typeof value === "string"
          && value.trim() !== "",
      )
    ) {
      for (const key of Object.keys(spawnEnv)) {
        if ((process.platform === "win32" ? key.toUpperCase() : key) === "CLAUDE_CODE_EFFORT_LEVEL") {
          delete spawnEnv[key];
        }
      }
    }
    // Name the client that runs this session (Claude Code records it as the
    // transcript `entrypoint`). Overwritten, not defaulted: a daemon started
    // from inside another Claude Code / SDK session inherits `sdk-cli` / `sdk-ts`.
    // Headless `sdk-*` sessions were measured to use a subscription's 5-hour
    // window ~2x faster per token (anthropics/claude-code#97074; #triage:c73bf864).
    spawnEnv.CLAUDE_CODE_ENTRYPOINT = CLAUDE_CODE_ENTRYPOINT;
    // Raft keeps agent memory in the workspace MEMORY.md. Claude Code's auto
    // memory adds a second MEMORY.md under ~/.claude/projects/<slug>/memory
    // with its own rules, so turn it off (as Qwen's managed memory is).
    spawnEnv.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
    applyClaudeWorkerLaunchEnv(ctx, spawnEnv);

    logger.info(
      `[Agent ${ctx.agentId}] transport=cli cli=${ctx.slockCliPath}`,
    );

    // task #1277: the command comes from OAR's installation (or the configured
    // command) under this start attempt's signal; a cancelled lookup is
    // rethrown, never a verdict.
    const claudeCommand = await resolveClaudeLaunchCommandAsync(ctx.config, { signal: ctx.launchSignal });
    const spawnSpec = buildClaudeSpawnSpec(claudeCommand, args, { env: spawnEnv as NodeJS.ProcessEnv });

    // task #365: after the last await, right before the child exists.
    ctx.assertLaunchCurrent?.();
    // A start stopped while the lookup ran must not create a child.
    if (ctx.launchSignal?.aborted) throw new ProbeChildError("claude launch cancelled before the child was created", { code: "ABORT_ERR" });
    const proc = spawnRuntimeChild(spawnSpec.command, spawnSpec.args, {
      cwd: ctx.workingDirectory,
      stdio: ["pipe", "pipe", "pipe"],
      env: spawnSpec.env ?? spawnEnv as NodeJS.ProcessEnv,
      shell: false,
    });

    // Send initial prompt via stdin (stream-json format)
    const stdinMsg = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text", text: ctx.prompt }],
      },
      ...(ctx.config.sessionId ? { session_id: ctx.config.sessionId } : {}),
    });
    proc.stdin?.write(stdinMsg + "\n");

    return { process: proc };
  }

  parseLine(line: string): ParsedEvent[] {
    return this.eventNormalizer.normalizeLine(line);
  }

  /**
   * #oar-raft:#67: unattended Claude Code stream-json sessions advertise MCP
   * `elicitation` capability and block on `control_request { subtype: "elicitation" }`
   * until answered (verified on claude 2.1.332 for both `form` and `url` modes).
   * Decline immediately so a user-configured external MCP server cannot hang
   * the agent turn.
   */
  encodeControlResponse(line: string): string | null {
    if (!line.includes('"control_request"')) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const msg = parsed as { type?: unknown; request_id?: unknown; request?: unknown };
    if (msg.type !== "control_request" || typeof msg.request_id !== "string" || msg.request_id.length === 0) return null;
    if (!msg.request || typeof msg.request !== "object" || Array.isArray(msg.request)) return null;
    if ((msg.request as { subtype?: unknown }).subtype !== "elicitation") return null;
    return JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: msg.request_id,
        response: { action: "decline" },
      },
    });
  }

  get currentSessionId(): string | null {
    return this.eventNormalizer.currentSessionId;
  }

  /**
   * task #25 step 2: Claude Code's stream-json interrupt. Checked on 2.1.299:
   * the turn ends with an `error_during_execution` result, Claude kills the
   * running tool's whole process tree (a `setsid` child included), and the
   * process takes the next message.
   */
  encodeInterruptRequest(): string {
    this.eventNormalizer.noteInterruptRequested();
    this.interruptRequests += 1;
    return JSON.stringify({
      type: "control_request",
      request_id: `raft-interrupt-${this.interruptRequests}`,
      request: { subtype: "interrupt" },
    });
  }

  private interruptRequests = 0;

  /**
   * #proj-runtime:#41: Claude Code's `stop_task` control request stops one
   * task by its `task_id` (the `task_started` envelope's, kept as the
   * subagent's `SubagentLineage.taskId`). Checked on 2.1.304, without an
   * initialize: a background or a foreground subagent ends with
   * `task_notification` status `stopped`; the agent's turn and its other
   * subagents carry on. Its control_response is not read.
   */
  encodeSubagentInterruptRequest(subagentTaskId: string): string {
    this.subagentStopRequests += 1;
    return JSON.stringify({
      type: "control_request",
      request_id: `raft-stop-task-${this.subagentStopRequests}`,
      request: { subtype: "stop_task", task_id: subagentTaskId },
    });
  }

  private subagentStopRequests = 0;

  encodeStdinMessage(
    text: string,
    sessionId: string | null,
    _opts?: { mode?: "idle" | "busy" },
  ): string | null {
    return JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text", text }],
      },
      ...(sessionId ? { session_id: sessionId } : {}),
    });
  }

  buildSystemPrompt(config: AgentConfig, _agentId: string): AxSurfaceText {
    return buildCliTransportSystemPrompt(config, {
      extraCriticalRules: [],
      supportsSubagents: this.supportsSubagents,
    });
  }

}

/**
 * #wg-runtime-form:#22: how to start a side-question fork of a Claude agent's
 * session (agentSideAsk.ts): the provider env its own model call uses (a
 * custom provider's, with the host's provider env cleared), and the command
 * for `args` with Windows shims resolved.
 */
export function claudeSideQuestionProviderEnv(config: AgentConfig): Record<string, string | undefined> {
  return {
    ...buildClaudeProviderIsolationEnv({ config } as SpawnContext),
    ...(runtimeConfigToLaunchFields(hydrateRuntimeConfig(config)).envVars ?? {}),
  };
}

/** Start the fork as a runtime child in the agent's workspace (disarms the 10s RuntimeSession orphan guard since SideQuestionRunner owns its lifecycle synchronously). */
export function startClaudeSideQuestion(config: AgentConfig, args: string[], env: NodeJS.ProcessEnv, cwd: string): import("node:child_process").ChildProcess {
  const spec = buildClaudeSpawnSpec(resolveClaudeLaunchCommand(config, { env }), args, { env });
  const child = spawnRuntimeChild(spec.command, spec.args, { cwd, env: (spec.env ?? env) as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"], shell: false });
  takeEarlyChildEvents(child);
  return child;
}
