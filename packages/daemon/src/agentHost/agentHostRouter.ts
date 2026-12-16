// Two agent hosts behind one lifecycle surface (RFC 060): the legacy host
// (AgentProcessManager + drivers) and the OAR host.
//
// - A start goes to the OAR host only when the server asked for it
//   (`config.runtimeHost === "oar"`), the OAR host supports the start, and
//   the legacy host holds no process or start for the agent; otherwise it
//   goes to the legacy host, with the reason traced
//   (`daemon.agent.host.selected`).
// - A start for an agent a host already runs or starts stays on that host
//   (a rebind): a flag change never moves a running session; the next start
//   after the session ends follows the flag.
// - The OAR host hands a start back (`fallback`) when it cannot run it after
//   all: its resume was refused, the session did not open, or the RFC 071
//   gate would refuse it. The legacy host then runs that same start, with the
//   deliveries the OAR host was holding; nothing was started on OAR.
// - A start the legacy host takes while an OAR launch of the agent is still
//   being undone (a stopped start whose grok may still be opening the same
//   session, an ended session still disposing) waits for that first, and
//   reads as starting meanwhile; a stop cancels it.
// - A runtime with no legacy driver (`RuntimeDriver.oarOnly`: Codex, Qwen Code,
//   Qoder, DeepSeek Harness) always asks for the OAR host, and never reaches the legacy host: a
//   start the OAR host cannot run fails with `OarOnlyStartError`, which the
//   core reports as the start's failure (core.ts `reportAgentStartFailure`).
// - Every other lifecycle call goes to whichever host owns the agent now.

import { getRuntimeDisplayName, redactDiagnosticText } from "@botiverse/raft-shared";
import type {
  AgentCodexRealtimeStartRequest,
  AgentCodexRealtimeStopRequest,
  AgentSideAskOutcome,
  AgentSideAskRequest,
} from "@botiverse/raft-shared";
import type { CodexRealtimeStartResponse } from "./oarCodexRealtime";
import type {
  AgentConfig,
  AgentInboxAppItem,
  AgentMessage,
  AgentRetryTurnFrame,
  AgentServerFeatures,
  AgentStartActiveWorkbench,
  AgentStartNotSpawnedReason,
  AgentStartOpenTasks,
  AgentSubagentInterruptOutcome,
  TraceContext,
  Tracer,
} from "@botiverse/raft-shared";
import type { AgentAppInboxNoticeOptions } from "../agentAppInbox";
import { clampAgentDrainDeadlineMs, type AgentDrainOptions, type AgentDrainProgress, type AgentDrainSummary } from "../agentDrain";
import type { AgentStartOutcome } from "../agentStartCoordinator";
import type { AgentStartAcceptance } from "../agentStartDispatchProjection";
import { logger } from "../logger";
import { runtimeNotAllowedReason } from "../allowedRuntimes";
import { isOarOnlyRuntimeId, OAR_ONLY_RUNTIMES, tryGetDriver } from "../drivers/index";
import type { RecoveryGrant } from "../runtimeOutcomeOutbox";
import { RUNTIME_OUTCOME_STORAGE_BLOCKED_TEXT } from "../runtimeOutcomeOutbox";
import { classifyRuntimeStartupConfigFailure } from "../spawnFailureClassification";
import { OarOnlyStartError, RuntimeExecutableNotFoundError, RuntimeNotAllowedStartError, RuntimeInstallationSetupError, installationSetupUserMessage, spawnFailureCodeOf } from "../spawnFailureErrors";
import type {
  AgentDeliveryContext,
  AgentFailedTurnRetryOutcome,
  AgentIdleNoticeDelivery,
  AgentIdleNoticeFacts,
  AgentLifecycleHost,
  AgentStartRequest,
  AgentTurnInterruptReport,
  LegacyAgentHost,
} from "./agentLifecycleHost";
import type { OarAgentHost, OarStartOutcome } from "./oarAgentHost";
import { describeOarRuntimeFailure, oarRuntimeFailureFields } from "./oarRuntimeFailure";
import type { PendingServerWake } from "../serverStartLedgerService";

export interface AgentHostRouterDeps {
  /** Reconciler step 11c: any start of the agent, on either host, ends the handback its refusals report as a start (the shared session state's `specHandbacks`). */
  specHandbacks: { forget(agentId: string): void };
  recordEvent(name: string, attrs: Record<string, unknown>, status?: "ok" | "error" | "cancelled"): void;
  /** RFC 071: the result of an accepted launch no host ran (the legacy host's ledger). */
  settleNotSpawned(agentId: string, launchId: string, reason: AgentStartNotSpawnedReason): void;
  /** #wg-rbac:#27: revoke, once, the runner credential of a start no host ran (unless a process holds it). */
  releaseUnusedCredential(agentId: string, config: AgentConfig, launchId: string | null): void;
  /**
   * RFC 071: restore a recovery grant spent at OAR's start gate when that exact
   * launch hands back to the legacy host without starting (never when refused
   * or stopped).
   */
  restoreRecoveryGrant?(grant: RecoveryGrant | null | undefined): void;
  /**
   * Task #1103: the server wake parked for an agent (serverStartLedgerService.ts).
   * Any start settles it: the legacy host takes it in its own `startAgent`;
   * a start the OAR host carries or fails takes it here. A start the OAR host
   * hands back to the legacy host puts it back first, so the legacy start
   * takes it as before (task #925's `serverWakeStartsOwed`).
   */
  serverWakes?: {
    take(agentId: string): PendingServerWake | undefined;
    restore(agentId: string, pending: PendingServerWake): void;
  };
}

/** A start for the legacy host waiting until a stopped OAR start of the agent is undone. */
interface WaitingLegacyStart {
  abort: AbortController;
  /** Settles once this start went to the legacy host or was cancelled; the next waiting start runs after it. */
  passed: Promise<void>;
  pass(): void;
  /** Its start's runner credential, held while it waits (#wg-rbac:#27). */
  config: AgentConfig;
}

/**
 * An OAR start a stop or the shutdown ended (a start held by a drain, say)
 * carried nothing to a process. A stop that lands while the first input is
 * being written also ends as `stopped`: the session is disposed before the
 * agent acts on it, so the wake counts as not delivered and may be sent again.
 */
function oarStartOutcome(outcome: OarStartOutcome): AgentStartOutcome {
  return outcome.kind === "stopped" ? "cancelled" : "started";
}

/** Resolves when `promise` settles or `signal` aborts, whichever is first. */
function settledOrAborted(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => { signal.removeEventListener("abort", done); resolve(); };
    signal.addEventListener("abort", done, { once: true });
    promise.then(done, done);
  });
}

export class AgentHostRouter implements AgentLifecycleHost {
  private readonly waitingForOarUnwind = new Map<string, Set<WaitingLegacyStart>>();

  constructor(
    private readonly legacy: LegacyAgentHost,
    private readonly oar: OarAgentHost,
    private readonly deps: AgentHostRouterDeps,
  ) {}

  private hostFor(agentId: string): AgentLifecycleHost | OarAgentHost {
    return this.oar.owns(agentId) ? this.oar : this.legacy;
  }

  /** As `startAgent` decides: OAR's session or start, or the legacy host's (or a start waiting for it). */
  holdsAgentStart(agentId: string): boolean {
    return this.oar.owns(agentId) || this.waitingForOarUnwind.has(agentId) || this.legacy.agentHostState(agentId) === "active";
  }

  async startAgent(
    agentId: string,
    config: AgentConfig,
    wakeMessage?: AgentMessage,
    unreadSummary?: Record<string, number>,
    resumePrompt?: string,
    launchId?: string,
    wakeMessageTransient = false,
    resumeMessages?: AgentMessage[],
    startDispatchId?: string,
    traceParent?: TraceContext | null,
    catchupBatchId?: string,
    recoveryGrant: RecoveryGrant | null = null,
    claimedConnectionEpochId: string | null = null,
    openTasks?: AgentStartOpenTasks,
    activeWorkbench?: AgentStartActiveWorkbench,
  ): Promise<AgentStartOutcome> {
    const request: AgentStartRequest = {
      agentId, config, wakeMessage, unreadSummary, resumePrompt, launchId, wakeMessageTransient,
      resumeMessages, startDispatchId, traceParent, catchupBatchId, recoveryGrant, claimedConnectionEpochId,
      ...(openTasks ? { openTasks } : {}),
      ...(activeWorkbench ? { activeWorkbench } : {}),
    };
    // RAFT_DAEMON_ALLOWED_RUNTIMES: a runtime this Computer leaves out runs on neither host.
    const notAllowed = runtimeNotAllowedReason(config.runtime || "claude");
    if (notAllowed) this.failNotAllowed(request, notAllowed);
    const oarOnly = tryGetDriver(config.runtime || "claude")?.oarOnly === true;
    const requested = config.runtimeHost === "oar" || oarOnly ? "oar" : "legacy";
    // A start on either host ends a legacy handback (a start moved to OAR never reaches the legacy host).
    this.deps.specHandbacks.forget(agentId);
    if (this.oar.owns(agentId)) {
      // Running or starting on OAR: this start is carried by that session.
      this.deps.serverWakes?.take(agentId);
      this.traceSelection(request, requested, "oar", requested === "oar" ? undefined : "oar_holds_agent");
      return oarStartOutcome(await this.oar.start(request));
    }
    // A start waiting to run on the legacy host holds the agent there.
    const legacyState = this.waitingForOarUnwind.has(agentId) ? "active" : this.legacy.agentHostState(agentId);
    if (requested === "legacy") {
      this.traceSelection(request, requested, "legacy");
      return this.startOnLegacy(request);
    }
    if (legacyState === "active") {
      // Never two runtimes for one agent: the legacy process or start carries it.
      if (oarOnly) return this.failOarOnly(request, "legacy_holds_agent");
      this.traceSelection(request, requested, "legacy", "legacy_holds_agent");
      return this.startOnLegacy(request);
    }
    const support = this.oar.supports(request);
    if (!support.ok) {
      if (oarOnly) return this.failOarOnly(request, support.reason);
      this.traceSelection(request, requested, "legacy", support.reason);
      return this.startOnLegacy(request);
    }
    this.traceSelection(request, requested, "oar");
    // An idle restart config would let the legacy host restart the agent on
    // its own at the next message. Its stop runs synchronously for an agent
    // with no process, so the OAR host registers the start right after it,
    // before `getAgentStartAcceptance` is read.
    const releasedIdle = legacyState === "idle" ? this.legacy.stopAgent(agentId, { silent: true }) : Promise.resolve();
    // Any start settles a parked server wake, as the legacy host's does: taken
    // before the OAR start runs, so a wake parked during it (the #116 Cursor
    // `runtime_installed` wake) is a new one and survives.
    const answeredServerWake = this.deps.serverWakes?.take(agentId);
    const started = this.oar.start(request);
    await releasedIdle;
    const outcome = await started;
    if (outcome.kind !== "fallback") return oarStartOutcome(outcome);
    if (outcome.failHere) return this.failKeptOnOar(outcome, outcome.failHere);
    // The legacy host would launch the same unusable executable: the start fails here, saying what to fix.
    if (outcome.cause instanceof RuntimeInstallationSetupError) return this.failInstallationSetup(outcome, outcome.cause);
    if (oarOnly) return this.failOarOnlyFallback(outcome);
    // Nothing runs on OAR: the legacy host runs this start, as it would have.
    if (outcome.prelaunchRoute) {
      logger.info(`[Agent ${agentId}] OAR pre-launch check routed start to the legacy host (${outcome.reason})`);
      this.traceSelection(outcome.request, requested, "legacy", outcome.reason, "oar_prelaunch_route");
    } else {
      // oar#1270: OAR's class, the runtime's words and the native call, not only the error's name.
      const runtimeFailure = oarRuntimeFailureFields(outcome.cause);
      const failureText = runtimeFailure ? `: ${redactDiagnosticText(describeOarRuntimeFailure(runtimeFailure), { urls: "drop" })}` : "";
      logger.warn(`[Agent ${agentId}] OAR host handed the start back (${outcome.reason}${failureText}); starting on the legacy host`);
      this.traceSelection(outcome.request, requested, "legacy", outcome.reason, "oar_fallback");
    }
    // The legacy start takes the wake itself (it may owe the wake's item a
    // spawn, task #925): put back only when that start runs, so a start
    // cancelled while it waits for the OAR unwind leaves no wake to resend.
    const restoreWake = answeredServerWake ? () => this.deps.serverWakes?.restore(agentId, answeredServerWake) : undefined;
    const beforeLegacyRun = () => {
      restoreWake?.();
      if (outcome.spentRecoveryGrant && !outcome.refusal) {
        this.deps.restoreRecoveryGrant?.(outcome.spentRecoveryGrant);
      }
    };
    const legacyStart = this.startOnLegacy(outcome.request, beforeLegacyRun);
    for (const held of outcome.held) held.settle(this.legacy.deliverMessage(agentId, held.message, held.context));
    return legacyStart;
  }

  /**
   * A start of a runtime `RAFT_DAEMON_ALLOWED_RUNTIMES` leaves out: refused
   * before either host, settling the wake and releasing the runner credential
   * as an OAR-only refusal does.
   */
  private failNotAllowed(request: AgentStartRequest, reason: string): never {
    this.deps.serverWakes?.take(request.agentId);
    const requested = request.config.runtimeHost === "oar" ? "oar" : "legacy";
    this.traceSelection(request, requested, "none", "runtime_not_allowed", "runtime_not_allowed");
    this.releaseCredential(request);
    throw new RuntimeNotAllowedStartError({ runtimeId: request.config.runtime || "claude", reason });
  }

  /**
   * An OAR-only start the OAR host will not take (`supports`, or the legacy
   * host holding the agent): it fails with the reason, never reaching the
   * legacy host. Nothing was taken for it, so the core settles its launch.
   */
  private failOarOnly(request: AgentStartRequest, reason: string): never {
    // A failed start settles the wake too, as on the legacy host.
    this.deps.serverWakes?.take(request.agentId);
    this.traceSelection(request, "oar", "none", reason, "oar_only_refused");
    this.releaseCredential(request);
    const runtime = request.config.runtime;
    throw new OarOnlyStartError({
      runtimeId: runtime,
      hostReason: reason,
      userMessage: reason === "platform_unsupported"
        ? `${runtimeLabel(runtime)} does not run on Windows Computers yet. Move the agent to a macOS or Linux Computer.`
        : `${runtimeLabel(runtime)} could not start on this Computer (${reason}). Retry, or check the Computer's status.`,
    });
  }

  /**
   * #oar-raft:#10: a start the OAR host could not run whose session only it
   * can resume (a Cursor SDK session): the legacy host would drop that
   * session, so the start fails with the OAR host's sentence, as an OAR-only
   * one does, and the next start tries the OAR host again.
   */
  private failKeptOnOar(outcome: Extract<OarStartOutcome, { kind: "fallback" }>, userMessage: string): never {
    const { request, reason } = outcome;
    this.traceSelection(request, "oar", "none", reason, "oar_kept_failed");
    this.oar.reportDroppedAppEvents(request.agentId, request.launchId ?? null, "oar_kept_failed", outcome.held.flatMap((held) => held.droppedAppEventIds ?? []));
    for (const held of outcome.held) held.settle(false);
    this.releaseCredential(request);
    throw new OarOnlyStartError({
      runtimeId: request.config.runtime,
      hostReason: reason,
      userMessage,
      ...(outcome.failHereReason ? { spawnFailureCode: outcome.failHereReason } : {}),
    });
  }

  /**
   * OAR refused the runtime's installation for a setup problem
   * (RuntimeInstallationSetupError): `runtime_config_invalid`, so the server
   * stops automatic relaunches until a person fixes it and restarts the
   * agent, with the sentence for OAR's code. Held deliveries are left as an
   * OAR-only start's failure leaves them.
   */
  private failInstallationSetup(outcome: Extract<OarStartOutcome, { kind: "fallback" }>, cause: RuntimeInstallationSetupError): never {
    const { request, reason } = outcome;
    this.traceSelection(request, "oar", "none", reason, "oar_installation_setup");
    this.oar.reportDroppedAppEvents(request.agentId, request.launchId ?? null, "oar_installation_setup", outcome.held.flatMap((held) => held.droppedAppEventIds ?? []));
    for (const held of outcome.held) held.settle(false);
    this.releaseCredential(request);
    const runtime = request.config.runtime;
    throw new OarOnlyStartError({
      runtimeId: runtime,
      hostReason: `installation_${cause.setupCode}`,
      spawnFailureCode: "runtime_config_invalid",
      userMessage: installationSetupUserMessage(runtimeLabel(runtime), cause),
      // Manager-only (scrubbed and capped): the raw path stays out of the sentence everyone reads.
      startErrorText: `${cause.setupCode}${cause.command ? ` ${cause.command}` : ""}: ${cause.setupReason}`,
    });
  }

  /**
   * The OAR host handed back an OAR-only start: there is no legacy host to
   * run it, so it fails with the launch's own error where there is one (a
   * missing executable stays `runtime_not_found`), the RFC 071 gate's
   * refusal, or the reason. The deliveries the OAR host held are not taken:
   * chat stays unread on the server for the next start's catch-up, and app
   * events are reported (`reportDroppedAppEvents`) to be sent again at that start.
   */
  private failOarOnlyFallback(outcome: Extract<OarStartOutcome, { kind: "fallback" }>): never {
    const { request, reason } = outcome;
    this.traceSelection(request, "oar", "none", reason, "oar_only_failed");
    this.oar.reportDroppedAppEvents(request.agentId, request.launchId ?? null, "oar_only_failed", outcome.held.flatMap((held) => held.droppedAppEventIds ?? []));
    for (const held of outcome.held) held.settle(false);
    this.releaseCredential(request);
    const runtime = request.config.runtime;
    const label = runtimeLabel(runtime);
    if (outcome.refusal) {
      throw new OarOnlyStartError({
        runtimeId: runtime,
        hostReason: reason,
        userMessage: outcome.refusal.detail,
        notSpawnedReason: outcome.refusal.reason,
      });
    }
    if (reason === "outcome_storage_blocked") {
      throw new OarOnlyStartError({
        runtimeId: runtime,
        hostReason: reason,
        userMessage: RUNTIME_OUTCOME_STORAGE_BLOCKED_TEXT,
        notSpawnedReason: "terminal_failure_outcome_storage_blocked",
      });
    }
    // A launch preparation that refused the start in the owner's words (a Codex
    // access mode this Computer can't run, oarCodexAccess.ts) says it as it is.
    if (outcome.cause instanceof OarOnlyStartError) throw outcome.cause;
    const code = spawnFailureCodeOf(outcome.cause);
    // The refusal names the variables and the fix itself (agentEnvVarPolicy.ts).
    if (code === "env_var_not_allowed" && outcome.cause instanceof Error) throw outcome.cause;
    // Version-floor refusals (e.g. Pi < 1.4.0, DSH, Qoder) carry their own code and upgrade sentence.
    if (code === "runtime_version_too_old" && outcome.cause instanceof Error) throw outcome.cause;
    if (code === "runtime_not_found") {
      // task #1242 / #1358 / #proj-runtime:#149: preserve undecided lookup verdicts
      // (e.g. Codex probe_timeout, permission_denied, probe_failed, or wrapper
      // rejection) so classifySpawnFailure keeps lookupReason and the resolver's
      // path-free message instead of claiming the CLI is not installed.
      if (
        outcome.cause instanceof RuntimeExecutableNotFoundError
        && outcome.cause.reason
        && outcome.cause.reason !== "not_on_path"
        && outcome.cause.reason !== "not_installed"
      ) {
        throw outcome.cause;
      }
      throw new OarOnlyStartError({
        runtimeId: runtime,
        hostReason: reason,
        spawnFailureCode: code,
        userMessage: `${label} is not installed on this Computer. Install its CLI there, then restart the agent.`,
      });
    }
    if (reason === "resume_failed:SessionNotFoundError") {
      throw new OarOnlyStartError({
        runtimeId: runtime,
        hostReason: reason,
        spawnFailureCode: "session_needs_reset",
        userMessage: `${label} could not resume this agent's saved session, and a new session is never started in its place. Reset the agent's session to start a new one.`,
      });
    }
    const startupConfigFailure = classifyRuntimeStartupConfigFailure(outcome.cause, runtime, label);
    if (startupConfigFailure) {
      throw new OarOnlyStartError({
        runtimeId: runtime,
        hostReason: reason,
        spawnFailureCode: startupConfigFailure.reason,
        userMessage: startupConfigFailure.userMessage,
        startErrorText: startupConfigFailure.errorText,
      });
    }
    // The runtime's own words say what to fix (10-29: Qoder named the model
    // it was asked for and the one it reported); the reason alone said "Error".
    const detail = oarOpenFailureDetail(outcome.cause);
    const startErrorText = outcome.cause instanceof Error && outcome.cause.message.trim()
      ? outcome.cause.message.trim()
      : undefined;
    throw new OarOnlyStartError({
      runtimeId: runtime,
      hostReason: reason,
      userMessage: detail
        ? `${label} failed to start on this Computer: ${detail}. Check the Computer logs for details and retry.`
        : `${label} failed to start on this Computer (${reason}). Check the Computer logs for details and retry.`,
      ...(startErrorText ? { startErrorText } : {}),
    });
  }

  /**
   * An OAR launch the agent no longer holds may still be undone: a stopped
   * start may still be opening its session, an ended session may still be
   * disposing. Two runtimes never run one session on these hosts, so the
   * legacy start waits for that unwind (behind any start already waiting)
   * unless it is stopped first. (Reconciler step 5: the legacy host's own
   * next start waits for its stopped process's exit itself, and an OAR
   * launch waits for it through `legacyRuntimeExited`.)
   */
  private startOnLegacy(request: AgentStartRequest, beforeRun?: () => void): Promise<AgentStartOutcome> {
    const { agentId } = request;
    if (!this.oar.isUnwinding(agentId) && !this.waitingForOarUnwind.has(agentId)) {
      beforeRun?.();
      return this.runOnLegacy(request);
    }
    const queue = this.waitingForOarUnwind.get(agentId) ?? new Set<WaitingLegacyStart>();
    const previous = [...queue].at(-1);
    let pass!: () => void;
    const passed = new Promise<void>((resolve) => { pass = resolve; });
    const waiting: WaitingLegacyStart = { abort: new AbortController(), passed, pass, config: request.config };
    queue.add(waiting);
    this.waitingForOarUnwind.set(agentId, queue);
    this.deps.recordEvent("daemon.agent.host.waiting_for_oar_unwind", { agentId, launchId: request.launchId });
    return this.runAfterOarUnwind(request, waiting, previous, beforeRun).finally(pass);
  }

  private async runAfterOarUnwind(request: AgentStartRequest, waiting: WaitingLegacyStart, previous: WaitingLegacyStart | undefined, beforeRun?: () => void): Promise<AgentStartOutcome> {
    const { agentId } = request;
    const { signal } = waiting.abort;
    await this.oar.unwound(agentId, signal);
    if (previous) await settledOrAborted(previous.passed, signal);
    const queue = this.waitingForOarUnwind.get(agentId);
    queue?.delete(waiting);
    if (queue?.size === 0) this.waitingForOarUnwind.delete(agentId);
    if (signal.aborted) {
      if (request.launchId) this.deps.settleNotSpawned(agentId, request.launchId, "cancelled");
      this.deps.recordEvent("daemon.agent.host.start_cancelled", { agentId, launchId: request.launchId, stage: "oar_unwind" });
      this.releaseCredential(request);
      return "cancelled";
    }
    beforeRun?.();
    const started = this.runOnLegacy(request);
    waiting.pass();
    return started;
  }

  /** A start no host runs: its runner credential is revoked (#wg-rbac:#27). */
  private releaseCredential(request: AgentStartRequest): void {
    this.deps.releaseUnusedCredential(request.agentId, request.config, request.launchId || null);
  }

  private runOnLegacy(request: AgentStartRequest): Promise<AgentStartOutcome> {
    return this.legacy.startAgent(
      request.agentId,
      request.config,
      request.wakeMessage,
      request.unreadSummary,
      request.resumePrompt,
      request.launchId,
      request.wakeMessageTransient,
      request.resumeMessages,
      request.startDispatchId,
      request.traceParent,
      request.catchupBatchId,
      request.recoveryGrant,
      request.claimedConnectionEpochId,
      request.openTasks,
      request.activeWorkbench,
    );
  }

  private traceSelection(
    request: AgentStartRequest,
    requested: "oar" | "legacy",
    host: "oar" | "legacy" | "none",
    fallbackReason?: string,
    stage: "start" | "oar_fallback" | "oar_prelaunch_route" | "oar_only_refused" | "oar_only_failed" | "oar_kept_failed" | "oar_installation_setup" | "runtime_not_allowed" = "start",
  ): void {
    logger.info(`[Agent ${request.agentId}] Host ${host} (requested ${requested}${fallbackReason ? `, fallback ${fallbackReason}` : ""})`);
    this.deps.recordEvent("daemon.agent.host.selected", {
      agentId: request.agentId,
      launchId: request.launchId,
      runtime: request.config.runtime,
      requested,
      host,
      stage,
      session_id_present: Boolean(request.config.sessionId),
      ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
    });
  }

  getAgentStartAcceptance(agentId: string): AgentStartAcceptance {
    if (!this.oar.owns(agentId) && this.waitingForOarUnwind.has(agentId)) return { queueState: "starting", queueDepth: 0, queueAgeMs: 0 };
    return this.hostFor(agentId).getAgentStartAcceptance(agentId);
  }

  private cancelWaitingStarts(agentId?: string): void {
    const queues = agentId === undefined ? [...this.waitingForOarUnwind.values()] : [this.waitingForOarUnwind.get(agentId)];
    for (const queue of queues) for (const waiting of queue ?? []) waiting.abort.abort();
  }

  /**
   * Stop wherever the agent has state, so neither host restarts it
   * afterwards. `wait` also waits for an OAR launch of the agent still being
   * undone, even one an earlier stop already gave up (a migration uploads the
   * workspace next).
   */
  async stopAgent(agentId: string, options?: { wait?: boolean; silent?: boolean }): Promise<void> {
    this.cancelWaitingStarts(agentId);
    if (!this.oar.owns(agentId)) {
      await this.legacy.stopAgent(agentId, options);
    } else {
      await Promise.all([
        this.oar.stopAgent(agentId, options),
        this.legacy.agentHostState(agentId) === "none" ? Promise.resolve() : this.legacy.stopAgent(agentId, { ...options, silent: true }),
      ]);
    }
    if (options?.wait) await this.oar.unwound(agentId);
  }

  async stopAll(): Promise<void> {
    this.cancelWaitingStarts();
    await Promise.all([this.oar.stopAll(), this.legacy.stopAll()]);
  }

  deliverMessage(agentId: string, message: AgentMessage, context?: AgentDeliveryContext): boolean | Promise<boolean> {
    return this.hostFor(agentId).deliverMessage(agentId, message, context);
  }

  purgeInboxMessagesForChannels(agentId: string, channelIds: readonly string[], reason?: string): { removedCount: number } {
    return this.hostFor(agentId).purgeInboxMessagesForChannels(agentId, channelIds, reason);
  }

  purgeInboxMessages(
    agentId: string,
    request: Parameters<NonNullable<AgentLifecycleHost["purgeInboxMessages"]>>[1],
  ): { removedCount: number; updatedCount: number } {
    const host = this.hostFor(agentId);
    if (host.purgeInboxMessages) return host.purgeInboxMessages(agentId, request);
    const { removedCount } = host.purgeInboxMessagesForChannels(agentId, request.channelIds ?? [], request.reason);
    return { removedCount, updatedCount: 0 };
  }

  setServerDisconnected(disconnected: boolean): void {
    this.oar.setServerDisconnected?.(disconnected);
    this.legacy.setServerDisconnected?.(disconnected);
  }

  setReconnectRevalidating(agentId: string, active: boolean): void {
    this.oar.setReconnectRevalidating?.(agentId, active);
    this.legacy.setReconnectRevalidating?.(agentId, active);
  }

  listHeldInboxMessages(agentId: string): readonly AgentMessage[] {
    const oarHeld = this.oar.listHeldInboxMessages?.(agentId) ?? [];
    const legacyHeld = this.legacy.listHeldInboxMessages?.(agentId) ?? [];
    if (oarHeld.length === 0) return legacyHeld;
    if (legacyHeld.length === 0) return oarHeld;
    return [...oarHeld, ...legacyHeld];
  }

  getAgentsWithHeldInboxMessages(): string[] {
    const ids = new Set<string>();
    for (const id of this.oar.getAgentsWithHeldInboxMessages?.() ?? []) ids.add(id);
    for (const id of this.legacy.getAgentsWithHeldInboxMessages?.() ?? []) ids.add(id);
    return [...ids];
  }

  respondToActivityProbe(agentId: string, probeId: string): void {
    this.hostFor(agentId).respondToActivityProbe(agentId, probeId);
  }

  interruptTurn(agentId: string): Promise<AgentTurnInterruptReport> {
    return this.hostFor(agentId).interruptTurn(agentId);
  }

  /** #wg-runtime-form:#22 / #oar-raft:#48: status now for any running agent, or one read-only fork question on Claude. */
  sideAsk(request: AgentSideAskRequest): Promise<{ outcome: AgentSideAskOutcome; text?: string }> {
    return this.hostFor(request.agentId).sideAsk(request);
  }

  /** Kill the agent's side-question fork on either host (its stop, delete or migration). */
  stopSideAsk(agentId: string): void {
    this.legacy.stopSideAsk(agentId);
    this.oar.stopSideAsk(agentId);
  }

  /** #proj-raft-computer:#180: a side question of the agent's is running on either host. */
  sideAskRunning(agentId: string): boolean {
    return (this.legacy.sideAskRunning?.(agentId) ?? false) || this.oar.sideAskRunning(agentId);
  }

  /** #proj-raft-computer:#180: every home either host keeps voice sessions in. */
  voiceSessionHomeDirs(): string[] {
    return [...new Set([...(this.legacy.voiceSessionHomeDirs?.() ?? []), ...this.oar.voiceSessionHomeDirs()])];
  }

  /** #oar-raft:#97: start a Codex Realtime WebRTC call on the agent's live OAR Codex session. */
  startCodexRealtime(request: AgentCodexRealtimeStartRequest): Promise<CodexRealtimeStartResponse> {
    if (!this.oar.owns(request.agentId)) return Promise.resolve({ outcome: "agent_not_running" });
    return this.oar.startCodexRealtime(request);
  }

  /** #oar-raft:#97: stop an active Codex Realtime WebRTC call on the OAR host. */
  stopCodexRealtime(request: AgentCodexRealtimeStopRequest): void {
    this.oar.stopCodexRealtime(request);
  }

  /** #oar-raft:#97: stop any active Codex Realtime WebRTC call on an agent (e.g. deleted). */
  stopCodexRealtimeForAgent(agentId: string, reason?: string): void {
    this.oar.stopCodexRealtimeForAgent(agentId, reason);
  }

  /** #oar-raft:#97: stop every active Codex Realtime WebRTC call (e.g. Computer WS disconnect). */
  stopAllCodexRealtime(reason?: string): void {
    this.oar.stopAllCodexRealtime(reason);
  }

  /** #oar-raft:#97: true while this agent has an active Codex Realtime call on the OAR host. */
  codexRealtimeRunning(agentId: string): boolean {
    return this.oar.codexRealtimeRunning(agentId);
  }

  interruptSubagent(agentId: string, subagentTaskId: string): Promise<AgentSubagentInterruptOutcome> {
    return this.hostFor(agentId).interruptSubagent(agentId, subagentTaskId);
  }

  notifyAgentAppInbox(agentId: string, item: AgentInboxAppItem, noticeOptions?: AgentAppInboxNoticeOptions): Promise<boolean> {
    return this.hostFor(agentId).notifyAgentAppInbox(agentId, item, noticeOptions);
  }

  idleNoticeFacts(agentId: string): AgentIdleNoticeFacts | null {
    return this.hostFor(agentId).idleNoticeFacts(agentId);
  }

  deliverIdleNotice(agentId: string, text: string): Promise<AgentIdleNoticeDelivery> {
    return this.hostFor(agentId).deliverIdleNotice(agentId, text);
  }

  async retryFailedTurn(agentId: string, frame: AgentRetryTurnFrame): Promise<AgentFailedTurnRetryOutcome> {
    return (await this.hostFor(agentId).retryFailedTurn?.(agentId, frame)) ?? "unsupported";
  }

  /** Release notices and deprecated migrations reach whichever host runs the agent. */
  deliverRuntimeProfileNotification(
    agentId: string,
    key: string,
    kind: "migration" | "daemon_release_notice",
    content: string,
    traceparent?: string,
    launchId?: string | null,
  ): boolean | Promise<boolean> {
    const host = this.oar.owns(agentId) ? this.oar : this.legacy;
    return host.deliverRuntimeProfileNotification(agentId, key, kind, content, traceparent, launchId);
  }

  getRunningAgentIds(): string[] {
    return [...this.legacy.getRunningAgentIds(), ...this.oar.getRunningAgentIds()];
  }

  showAgentCredentialRefusedNotice(agentId: string, launchId: string | null, text: string): boolean {
    return this.hostFor(agentId).showAgentCredentialRefusedNotice?.(agentId, launchId, text) ?? false;
  }

  clearAgentCredentialRefusedNotice(agentId: string, launchId: string | null): void {
    this.hostFor(agentId).clearAgentCredentialRefusedNotice?.(agentId, launchId);
  }

  /** Both hosts', and those of the starts waiting here for an OAR unwind. */
  getHeldRunnerCredentialIds(): string[] {
    const ids = new Set([...this.legacy.getHeldRunnerCredentialIds(), ...this.oar.getHeldRunnerCredentialIds()]);
    for (const queue of this.waitingForOarUnwind.values()) {
      for (const waiting of queue) if (waiting.config.agentCredentialId) ids.add(waiting.config.agentCredentialId);
    }
    return [...ids];
  }

  getAgentSessionId(agentId: string): string | null {
    return this.hostFor(agentId).getAgentSessionId(agentId);
  }

  getAgentLaunchId(agentId: string): string | null {
    return this.hostFor(agentId).getAgentLaunchId(agentId);
  }

  setTracer(tracer: Tracer): void {
    this.legacy.setTracer(tracer);
    this.oar.setTracer(tracer);
  }

  setCliTransportTraceDir(traceDir: string | null): void {
    this.legacy.setCliTransportTraceDir(traceDir);
    this.oar.setCliTransportTraceDir(traceDir);
  }

  setServerTurnEndedCapable(capable: boolean): void {
    // Optional on the process manager's test stand-ins (the core calls it as `?.`).
    this.legacy.setServerTurnEndedCapable?.(capable);
    this.oar.setServerTurnEndedCapable(capable);
  }

  /** #136: both hosts ack on take and state their delivery holds to a server that reads them. */
  setServerDeliveryHoldCapable(capable: boolean): void {
    this.legacy.setServerDeliveryHoldCapable?.(capable);
    this.oar.setServerDeliveryHoldCapable(capable);
  }

  restateDeliveryHolds(): void {
    this.legacy.restateDeliveryHolds?.();
    this.oar.restateDeliveryHolds();
  }

  setServerStickyFailureReasonsCapable(capable: boolean): void {
    this.legacy.setServerStickyFailureReasonsCapable?.(capable);
    this.oar.setServerStickyFailureReasonsCapable?.(capable);
  }

  /** Only the OAR host runs Bottega, the one runtime with a screen. */
  setServerAgentScreenCapable(capable: boolean): void {
    this.oar.setServerAgentScreenCapable(capable);
  }

  /**
   * Reconciler step 11: to the host that owns the agent now, as every other
   * lifecycle call. Neither host restarts an agent for it; a spec stop that
   * needs another host is left to the server's next start, which this router
   * places (specChangeNeedsServerStart).
   */
  applyConfig(agentId: string, config: AgentConfig, revision: number, options?: { interrupt?: boolean }): void {
    this.hostFor(agentId).applyConfig?.(agentId, config, revision, options);
  }

  /**
   * Reconciler step 13: both hosts drain with the same (clamped) deadline;
   * the drain is quiet only when both are. A host with no drain (a test
   * stand-in) is quiet at once.
   */
  async beginDrain(options: AgentDrainOptions): Promise<AgentDrainSummary> {
    const deadlineMs = clampAgentDrainDeadlineMs(options.deadlineMs);
    // Step 14: a drain of one agent goes to both hosts too (the agent may
    // have state in both while it moves between them); the host it does not
    // run on is quiet at once.
    const scoped = { deadlineMs, ...(options.agentId === undefined ? {} : { agentId: options.agentId }) };
    const [oar, legacy] = await Promise.all([
      this.oar.beginDrain(scoped),
      this.legacy.beginDrain ? this.legacy.beginDrain(scoped) : null,
    ]);
    return mergeDrainSummaries(legacy ? [legacy, oar] : [oar]);
  }

  endDrain(agentId?: string): void {
    this.legacy.endDrain?.(agentId);
    this.oar.endDrain(agentId);
  }

  /** Both hosts' progress joined; null when neither holds (a host whose drain expired on its own counts as not holding). */
  drainProgress(agentId?: string): AgentDrainProgress | null {
    const progresses = [this.legacy.drainProgress?.(agentId) ?? null, this.oar.drainProgress(agentId)].filter((each): each is AgentDrainProgress => each !== null);
    if (progresses.length === 0) return null;
    return {
      live: progresses.reduce((sum, each) => sum + each.live, 0),
      notQuiet: progresses.flatMap((each) => each.notQuiet),
      notRunnable: progresses.flatMap((each) => each.notRunnable ?? []),
    };
  }

  /** #140: both hosts' quiet now, read-only (no drain needed). */
  quietNow(): AgentDrainProgress {
    const progresses = [this.legacy.quietNow?.() ?? null, this.oar.quietNow()].filter((each): each is AgentDrainProgress => each !== null);
    return {
      live: progresses.reduce((sum, each) => sum + each.live, 0),
      notQuiet: progresses.flatMap((each) => each.notQuiet),
      notRunnable: progresses.flatMap((each) => each.notRunnable ?? []),
    };
  }

  /** Both hosts: each decides its own sessions (reconciler step 6, rows A1 and A2). */
  applyServerFeatures(features: AgentServerFeatures): void {
    this.legacy.applyServerFeatures?.(features);
    this.oar.applyServerFeatures(features);
  }
}

/** One drain summary for both hosts: the worst ending (ended, then deadline, then quiet), the lists joined. */
function mergeDrainSummaries(summaries: readonly AgentDrainSummary[]): AgentDrainSummary {
  const rank = { quiet: 0, deadline: 1, ended: 2 } as const;
  return summaries.reduce((merged, each) => ({
    finished: rank[each.finished] > rank[merged.finished] ? each.finished : merged.finished,
    deadlineAtMs: Math.max(merged.deadlineAtMs, each.deadlineAtMs),
    durationMs: Math.max(merged.durationMs, each.durationMs),
    waitedFor: [...merged.waitedFor, ...each.waitedFor],
    notQuiet: [...merged.notQuiet, ...each.notQuiet],
    notRunnable: [...(merged.notRunnable ?? []), ...(each.notRunnable ?? [])],
    live: merged.live + each.live,
  }));
}

/** The runtime's user-facing name, OAR-only runtimes included. */
export function runtimeLabel(runtime: string): string {
  return isOarOnlyRuntimeId(runtime) ? OAR_ONLY_RUNTIMES[runtime].displayName : getRuntimeDisplayName(runtime);
}

/**
 * The first line of the error that ended an OAR-only start. It becomes the
 * agent's activity detail, which every member and agent of the server can
 * read, so credential shapes and URLs are masked (best effort, as for the
 * other diagnostic text that leaves a machine) and it is kept short.
 */
export function oarOpenFailureDetail(cause: unknown): string | undefined {
  if (!(cause instanceof Error)) return undefined;
  const line = cause.message.split("\n")[0]!.replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  const redacted = redactDiagnosticText(line, { urls: "drop" });
  const chars = Array.from(redacted);
  return chars.length > 200 ? `${chars.slice(0, 199).join("")}…` : redacted;
}
