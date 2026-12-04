import type { AgentConfig } from "@botiverse/raft-shared";
import { AgentConfigRevisions } from "./agentConfigRevisions";
import { agentEnvVarsRefusal } from "./agentEnvVarPolicy";
import { InterruptedTurnStore } from "./interruptedTurnStore";
import { LastSessionStore } from "./lastSessionStore";
import { logger } from "./logger";
import { resolvePassiveAx } from "./passiveAxGate";
import { ExitStreaks } from "./planExit";
import { SessionSpecMemory } from "./runtimeSpec";
import { SpecHandbacks } from "./specHandbacks";
import { StalledReplacementStreaks } from "./stalledWithWork";
import { WakeRecycleFailureMemory } from "./wakeSessionRecycle";

/**
 * What the legacy host (`AgentProcessManager`) binds (`bindHost`): its own
 * facts and inputs, which both hosts' reads below go through.
 */
export interface AgentSessionHost {
  /**
   * The spawn config's server URL: the daemon's live connection target (the
   * legacy host's `serverUrl`, the one core passes it).
   */
  serverUrl: () => string;
  /** Machine-level env var defaults merged under the agent's own (the legacy host's `defaultAgentEnvVarsProvider`). */
  defaultAgentEnvVars: ((config: Pick<AgentConfig, "runtime" | "model" | "envVars">) => Promise<Record<string, string> | null> | Record<string, string> | null) | null;
  /**
   * The launch's runner credential: the config as is when it carries one,
   * else one minted for it. The legacy host's own mint (its tracer span, its
   * retry and failure events, and the test teardown's fence on it).
   */
  ensureRunnerCredential: (agentId: string, config: AgentConfig) => Promise<AgentConfig>;
  /** The legacy host's daemon events (`recordDaemonEvent`). */
  recordEvent: (name: string, attrs: Record<string, unknown>, status: "ok" | "error") => void;
  /**
   * The legacy host's running agents whose runtime runs inside the daemon
   * process (SDK transport), for the process memory sample's
   * `agents_in_process`. Only the legacy host runs a runtime in process.
   */
  inProcessAgentCount: () => number;
  /** How long a spec handback waits for the server's start (tests shorten it); `SPEC_HANDBACK_START_DEADLINE_MS` when unset. */
  specHandbackDeadlineMs?: number;
  /**
   * A handback whose refusal reported a start reached its deadline with no
   * start: the legacy host reports the runtime unavailable with its own
   * status and activity frames (`specHandbacks`' `onDeadline`).
   */
  reportSpecHandbackDeadline: (agentId: string) => void;
}

/**
 * The per-agent session state both agent hosts share (the legacy
 * `AgentProcessManager` and the OAR host): an agent runs on one host at a
 * time, and what one host learns about its session must hold on the other.
 * core.ts creates one and hands it to both; a legacy host constructed on its
 * own (tests) makes its own.
 *
 * The clock is the legacy host's (`useClock`): the stores below have always
 * read the legacy host's clock, also when the OAR host used them.
 *
 * Track A (task #proj-raft-computer:#151): the spawn config every launch
 * runs with (`buildSpawnConfig`), the spec handbacks (`specHandbacks`) and
 * the in-process agent count (`inProcessAgentCount`) live here too, so core
 * and the OAR host reach them without the legacy host. What in them is the
 * legacy host's own (its runner credential mint, its events, its frames for
 * a handback's deadline, its count) it binds (`bindHost`); until then
 * there is none: a spawn config fails, a handback arms no deadline report,
 * and the in-process count is 0.
 */
export class AgentSessionState {
  /**
   * Reconciler step 7: the runtime and model each agent's last session
   * started on (memory only); a start that would resume it on another
   * runtime, or a Codex one on another model, opens a new session.
   */
  readonly sessionSpecs = new SessionSpecMemory();
  /**
   * Reconciler step 11: the order of the configs the server sends each agent
   * (`agent:config` revisions, `agent:start` configRevision). The core drops
   * a stale push before any host sees it.
   */
  readonly configRevisions = new AgentConfigRevisions();
  /** #wg-ax:#3: prior sessions whose recycled replacement failed before startup readiness. */
  readonly wakeRecycleFailures: WakeRecycleFailureMemory;
  /** #proj-runtime:#80: last committed `(runtime, sessionId)` per agent on disk. */
  readonly lastSessions: LastSessionStore;
  /** #proj-runtime:#80: one-shot note when an explicit config change interrupts an active turn. */
  readonly interruptedTurns: InterruptedTurnStore;
  /**
   * Reconciler step 10b: the crash and cap streaks and the early-crash record
   * (planExit.ts): an agent's exits on either host count into the same streaks.
   */
  readonly exitStreaks: ExitStreaks;
  /** Reconciler step 9: stalled-with-work replacements in a row per agent (stalledWithWork.ts). */
  readonly stalledReplacementStreaks = new StalledReplacementStreaks();
  /**
   * RFC 069 §8: the per-agent client sequence that activity, status and the
   * RFC 071 frames share. Every agent host draws from this one counter, or
   * the server drops frames of an agent that moved between hosts as out of
   * order. The legacy host's lifecycle records keep it in their snapshot.
   */
  readonly activityClientSeqs = new Map<string, number>();
  /**
   * Reconciler step 11c: agents a host released for a config no host
   * restarts itself (the legacy host: another runtime or host, or a new
   * session from an idle snapshot; the OAR host: every spec stop). On the
   * legacy host's clock: its deadline is read by the legacy host's refusal,
   * and its deadline timer reports there (`reportSpecHandbackDeadline`).
   */
  readonly specHandbacks: SpecHandbacks;
  private clock: () => number;
  private host: AgentSessionHost | null = null;

  constructor(options: { dataDir: string; exitStreaks?: ExitStreaks; now?: () => number }) {
    this.clock = options.now ?? Date.now;
    const now = () => this.clock();
    this.exitStreaks = options.exitStreaks ?? new ExitStreaks();
    this.wakeRecycleFailures = new WakeRecycleFailureMemory(now);
    this.lastSessions = new LastSessionStore(options.dataDir, now);
    this.interruptedTurns = new InterruptedTurnStore(options.dataDir, now);
    this.specHandbacks = new SpecHandbacks(now);
  }

  /** The legacy host's own facts and inputs (`AgentSessionHost`). */
  bindHost(host: AgentSessionHost): void {
    this.host = host;
    this.specHandbacks.bindDeadline({
      deadlineMs: host.specHandbackDeadlineMs,
      onDeadline: (agentId) => host.reportSpecHandbackDeadline(agentId),
    });
  }

  /** The process memory sample's `agents_in_process`, as the legacy host counts it (0 until one binds). */
  inProcessAgentCount(): number {
    return this.host?.inProcessAgentCount() ?? 0;
  }

  /** The config a launch runs with (daemon server URL, runner credential, provider, machine env defaults); every agent host launches with it. */
  async buildSpawnConfig(agentId: string, config: AgentConfig): Promise<AgentConfig> {
    const host = this.host;
    if (!host) throw new Error(`[Agent ${agentId}] no agent host is bound to build the spawn config`);
    // Every launch passes here. Env vars that can make this computer run other
    // code (agentEnvVarPolicy.ts) are recorded, by name only, and the agent
    // still starts: xxchan chose refusing new writes on the server over
    // blocking here (#proj-raft-computer:bbea62a0). Local defaults merged
    // below are not checked.
    const riskyEnvVars = agentEnvVarsRefusal(config);
    if (riskyEnvVars) {
      logger.warn(`[Agent ${agentId}] Settings set env vars that can make this computer run other code: ${riskyEnvVars.names.join(", ") || "(none by name)"}${riskyEnvVars.invalidNameCount > 0 ? `, ${riskyEnvVars.invalidNameCount} invalid name(s)` : ""}; starting anyway`);
      host.recordEvent("daemon.agent.spawn.risky_variables", {
        agentId,
        runtime: config.runtime,
        risky_variable_names: riskyEnvVars.names.join(","),
        invalid_variable_name_count: riskyEnvVars.invalidNameCount,
      }, "ok");
    }
    // The daemon's live connection target is authoritative for agent-side chat
    // bridge / CLI callbacks even when server config points at another origin.
    const serverUrl = host.serverUrl();
    const baseConfig = config.serverUrl === serverUrl
      ? config
      : { ...config, serverUrl };
    const runnerConfig = await host.ensureRunnerCredential(agentId, baseConfig);
    let effectiveConfig = runnerConfig;
    if (host.defaultAgentEnvVars) {
      try {
        const defaultEnvVars = await host.defaultAgentEnvVars({
          runtime: runnerConfig.runtime,
          model: runnerConfig.model,
          envVars: runnerConfig.envVars,
        });
        const mergedEnvVars = { ...(defaultEnvVars ?? {}), ...(runnerConfig.envVars ?? {}) };
        if (!sameEnvVars(mergedEnvVars, runnerConfig.envVars)) {
          effectiveConfig = { ...runnerConfig, envVars: mergedEnvVars };
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.warn(
          `[Agent ${agentId}] Failed to resolve default runtime env vars — continuing without machine-level defaults (${reason})`,
        );
      }
    }
    // task #359: the server's passive_ax flag composed with the local
    // RAFT_PASSIVE_AX kill switch (agent env_vars over process env). The
    // context-generation writer reads the effective value from here.
    const passiveAx = resolvePassiveAx(effectiveConfig.passiveAx, effectiveConfig.envVars);
    if ((effectiveConfig.passiveAx === true) !== passiveAx) {
      effectiveConfig = { ...effectiveConfig, passiveAx };
    }
    return effectiveConfig;
  }

  /** The clock the time-bound stores read from now on (the legacy host's, which tests fake). */
  useClock(now: () => number): void {
    this.clock = now;
  }

  nextClientSeq(agentId: string): number {
    const next = (this.activityClientSeqs.get(agentId) ?? 0) + 1;
    this.activityClientSeqs.set(agentId, next);
    return next;
  }
}

function sameEnvVars(left: Record<string, string> | null | undefined, right: Record<string, string> | null | undefined): boolean {
  const leftKeys = Object.keys(left ?? {});
  const rightKeys = Object.keys(right ?? {});
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  return leftKeys.every((key) => left?.[key] === right?.[key]);
}
