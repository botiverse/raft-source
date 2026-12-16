// The lifecycle surface the daemon core drives an agent through (RFC 060).
// AgentProcessManager (the legacy host) satisfies it as it is;
// AgentHostRouter puts the OAR host beside it.

import type {
  AgentCodexRealtimeStartRequest,
  AgentCodexRealtimeStopRequest,
  AgentConfig,
  AgentInboxAppItem,
  AgentInboxMessageUpdate,
  AgentRetryTurnFrame,
  AgentServerFeatures,
  AgentMessage,
  AgentStartActiveWorkbench,
  AgentStartOpenTasks,
  AgentSubagentInterruptOutcome,
  AgentTurnInterruptOutcome,
  MentionDeliveryIdentitySnapshot,
  MentionDeliveryTerminalErrorCode,
  MentionDeliveryTransitionStage,
  TraceContext,
  Tracer,
} from "@botiverse/raft-shared";

import type { CodexRealtimeStartResponse } from "./oarCodexRealtime";

export interface AgentInboxPurgeRequest {
  channelIds?: readonly string[];
  messageIds?: readonly string[];
  messageUpdates?: readonly AgentInboxMessageUpdate[];
  deletedAt?: string;
  deletedAtByMessageId?: Readonly<Record<string, string>>;
  contextDropPlaceholder?: string;
  dropWithoutMessageId?: boolean;
  reason?: string;
}

export interface AgentInboxPurgeResult {
  removedCount: number;
  updatedCount: number;
}
import type { AgentSideAskOutcome, AgentSideAskRequest } from "@botiverse/raft-shared";
import type { AgentAppInboxNoticeOptions } from "../agentAppInbox";
import type { AgentDrainOptions, AgentDrainProgress, AgentDrainSummary } from "../agentDrain";
import type { AgentStartOutcome } from "../agentStartCoordinator";
import type { AgentStartAcceptance } from "../agentStartDispatchProjection";
import type { RecoveryGrant } from "../runtimeOutcomeOutbox";

/** How the core tracks one delivery through a host. */
export interface AgentDeliveryContext {
  deliveryId?: string;
  transient?: boolean;
  mentionDelivery?: MentionDeliveryIdentitySnapshot;
  onMentionTransition?: (stage: MentionDeliveryTransitionStage, outcome: "accepted" | "coalesced") => void;
  onMentionTerminalError?: (code: MentionDeliveryTerminalErrorCode) => void;
  onMentionAck?: () => void;
  /** No process to take it: the server must wake the agent with its config. */
  onRejectedNoProcess?: () => void;
  /**
   * #136: the connected server reads delivery holds (SERVER_CAPABILITY_DELIVERY_HOLD_V1):
   * a host that can acks this delivery only once the runtime took it, never
   * keeps it through a delivery hold, and reports it pending while it waits
   * for a busy runtime. Both hosts honor it (the legacy host tracks a plain
   * delivery as it tracks a mention: acked once the runtime was told it).
   */
  ackOnTake?: boolean;
  /** #136: held for a busy runtime (`agent:delivery:pending`); sent again every AGENT_DELIVERY_PENDING_RENEW_MS. */
  onPending?: () => void;
  /** #136: handed back to the server while the agent's deliveries are held (`agent:delivery:rejected`, reason `held`). */
  onRejectedHeld?: () => void;
}

export interface AgentTurnInterruptReport {
  outcome: AgentTurnInterruptOutcome;
  toolName?: string;
  stuckForMs?: number;
}

/** A session another host runs, as the legacy host's transcript and runtime-profile reads need it (RFC 060). */
export interface HostedAgentSession {
  config: AgentConfig;
  sessionId: string | null;
  launchId: string | null;
  processInstanceId: string;
}

/**
 * Idle task reminder (#wg-task-v2:#9): the agent's live session as the
 * reminder needs it on the agent's Working→Idle edge.
 */
export interface AgentIdleNoticeFacts {
  /** The runtime session the agent runs; null before the runtime reported one. */
  sessionId: string | null;
  launchId: string | null;
  /** This launch resumed `sessionId` (a new session, a wake recycle or a resume that fell back to a new session: false). */
  resumed: boolean;
  /** Background tasks the runtime reports running (Claude Code); 0 where the runtime reports none. */
  backgroundTasks: number;
  /** Worker v1: the agent's running Workers and what each holds (the idle task reminder leaves their tasks out). */
  runningWorkers?: ReadonlyArray<{ name: string; object: string; since: string }>;
  /** The agent cannot take a turn now (provider-limit backoff). */
  blocked: boolean;
  /** The session is idle now (absent: the host cannot tell). #431: an end-of-spacing ask is made only when true. */
  idle?: boolean;
  /** Messages or notices wait to be handed to the session (absent: the host cannot tell). */
  deliveriesPending?: boolean;
  /**
   * The model context the session is in (context-generation, RFC 072): a new
   * id on every new session, compaction and handoff. Null or absent when the
   * runtime does not report compaction or the id is unknown: then no notice
   * may count on an earlier one still being in the context.
   */
  contextId?: string | null;
}

/**
 * What became of an idle notice. It is written only into a running, idle
 * session with nothing else waiting for it; it is never queued, never
 * interrupts a turn and never starts an agent.
 */
export type AgentIdleNoticeDelivery =
  | "written"
  | "busy"
  | "messages_pending"
  | "not_running"
  | "unsupported"
  | "write_failed";

/** One server (or internal) start, with everything the start message carried. */
export interface AgentStartRequest {
  agentId: string;
  config: AgentConfig;
  wakeMessage?: AgentMessage;
  unreadSummary?: Record<string, number>;
  /** The open tasks the server's resume start named (`agent:start` `openTasks`). */
  openTasks?: AgentStartOpenTasks;
  /** Live Raft workbench snapshot for the recycle screen's `<active-state>` block (`#proj-runtime:#128`). */
  activeWorkbench?: AgentStartActiveWorkbench;
  resumePrompt?: string;
  launchId?: string;
  wakeMessageTransient: boolean;
  resumeMessages?: AgentMessage[];
  startDispatchId?: string;
  traceParent?: TraceContext | null;
  catchupBatchId?: string;
  recoveryGrant: RecoveryGrant | null;
  claimedConnectionEpochId: string | null;
}

export type AgentFailedTurnRetryOutcome =
  | "started"
  | "steered"
  | "already_running"
  | "queued_until_ready"
  | "not_running"
  | "unsupported"
  | "send_failed";

export interface AgentLifecycleHost {
  startAgent(
    agentId: string,
    config: AgentConfig,
    wakeMessage?: AgentMessage,
    unreadSummary?: Record<string, number>,
    resumePrompt?: string,
    launchId?: string,
    wakeMessageTransient?: boolean,
    resumeMessages?: AgentMessage[],
    startDispatchId?: string,
    traceParent?: TraceContext | null,
    catchupBatchId?: string,
    recoveryGrant?: RecoveryGrant | null,
    claimedConnectionEpochId?: string | null,
    openTasks?: AgentStartOpenTasks,
    activeWorkbench?: AgentStartActiveWorkbench,
  ): Promise<AgentStartOutcome>;
  getAgentStartAcceptance(agentId: string): AgentStartAcceptance;
  stopAgent(agentId: string, options?: { wait?: boolean; silent?: boolean }): Promise<void>;
  stopAll(): Promise<void>;
  deliverMessage(agentId: string, message: AgentMessage, context?: AgentDeliveryContext): boolean | Promise<boolean>;
  purgeInboxMessagesForChannels(agentId: string, channelIds: readonly string[], reason?: string): { removedCount: number };
  purgeInboxMessages?(agentId: string, request: AgentInboxPurgeRequest): AgentInboxPurgeResult;
  /** #proj-runtime:#144 PR 2: hold all unreleased inbox updates while disconnected from the server. */
  setServerDisconnected?(disconnected: boolean): void;
  /** #proj-runtime:#144 PR 2: hold an agent's unreleased inbox updates while reconnect revalidation runs. */
  setReconnectRevalidating?(agentId: string, active: boolean): void;
  /** #proj-runtime:#144 PR 2: snapshot of held/pending messages awaiting release for `agentId`. */
  listHeldInboxMessages?(agentId: string): readonly AgentMessage[];
  /** #proj-runtime:#144 PR 2: agent IDs currently holding at least one unreleased inbox message. */
  getAgentsWithHeldInboxMessages?(): string[];
  respondToActivityProbe(agentId: string, probeId: string): void;
  interruptTurn(agentId: string): Promise<AgentTurnInterruptReport>;
  /** #proj-runtime:#41: stop one running sub-agent; the agent keeps running. */
  interruptSubagent(agentId: string, subagentTaskId: string): Promise<AgentSubagentInterruptOutcome>;
  notifyAgentAppInbox(agentId: string, item: AgentInboxAppItem, noticeOptions?: AgentAppInboxNoticeOptions): Promise<boolean>;
  /** Idle task reminder: the agent's live session, or null when none runs it. */
  idleNoticeFacts(agentId: string): AgentIdleNoticeFacts | null;
  /** Idle task reminder: write `text` as a new turn now, or not at all (AgentIdleNoticeDelivery). */
  deliverIdleNotice(agentId: string, text: string): Promise<AgentIdleNoticeDelivery>;
  deliverRuntimeProfileNotification(
    agentId: string,
    key: string,
    kind: "migration" | "daemon_release_notice",
    content: string,
    traceparent?: string,
    launchId?: string | null,
  ): boolean | Promise<boolean>;
  getRunningAgentIds(): string[];
  /**
   * #wg-rbac:#27: every runner credential id (`AgentConfig.agentCredentialId`)
   * this host's processes and starts hold now, deduplicated; the daemon's
   * `ready` lists them (DAEMON_CAPABILITY_RUNNER_CREDENTIAL_RECONCILE_V1).
   */
  getHeldRunnerCredentialIds(): string[];
  /**
   * #proj-o11y:#47: the server refused this agent's Raft credential for good
   * and the daemon now answers its requests locally: show `text` as the
   * agent's idle status, so its owner sees why it cannot act. Shown only
   * while the agent is idle on launch `launchId` (a busy agent's frames would
   * replace it at once); returns whether it was shown, and the caller tries
   * again with the agent's next refused request.
   */
  showAgentCredentialRefusedNotice?(agentId: string, launchId: string | null, text: string): boolean;
  /**
   * #proj-o11y:#47: the refused key is taken again: while the agent is still
   * idle on launch `launchId` showing that notice, say its idle status again
   * (without the notice and its typed hold).
   */
  clearAgentCredentialRefusedNotice?(agentId: string, launchId: string | null): void;
  /**
   * A start of the agent now would be carried by a process or start this
   * host already holds (a rebind), never spawn one: the core mints no runner
   * credential for it (#wg-rbac:#27).
   */
  holdsAgentStart(agentId: string): boolean;
  getAgentSessionId(agentId: string): string | null;
  getAgentLaunchId(agentId: string): string | null;
  setTracer(tracer: Tracer): void;
  setCliTransportTraceDir(traceDir: string | null): void;
  setServerTurnEndedCapable(capable: boolean): void;
  /**
   * Reconciler step 12: the connected server advertises
   * SERVER_CAPABILITY_STICKY_FAILURE_REASONS_V1 (it counts `model_unsupported`
   * and `runtime_repeated_failure`; without it they are sent as
   * `runtime_spawn_failed`). Optional for test stand-ins.
   */
  setServerStickyFailureReasonsCapable?(capable: boolean): void;
  /** The Screen view (docs/contracts/agent-screen.md): the current connection's server reads `agent:screen` (SERVER_CAPABILITY_AGENT_SCREEN_V2). */
  setServerAgentScreenCapable?(capable: boolean): void;
  /**
   * #136: the connected server reads delivery holds
   * (SERVER_CAPABILITY_DELIVERY_HOLD_V1). Becoming capable states every
   * current hold again. Optional for test stand-ins.
   */
  setServerDeliveryHoldCapable?(capable: boolean): void;
  /** #136: after every `ready`, every current delivery hold is stated again (the server clears a new daemon instance's). */
  restateDeliveryHolds?(): void;
  /**
   * The Server's current server features (`server:features`): every agent
   * the host holds should run with them; a running session that started on
   * other values is stopped once it is idle (reconciler step 6). Optional on
   * test stand-ins (the core calls it as `?.`).
   */
  applyServerFeatures?(features: AgentServerFeatures): void;
  /**
   * Reconciler step 11 (`agent:config`): the agent's current config, already
   * ordered by the core (AgentConfigRevisions). The host's process (or start)
   * of the agent takes it without waking; a session whose runtime spec
   * drifted is stopped once idle. Optional on test stand-ins (the core calls
   * it as `?.`).
   */
  applyConfig?(agentId: string, config: AgentConfig, revision: number, options?: { interrupt?: boolean }): void;
  /**
   * Reconciler step 13 (agentDrain.ts): hold new message deliveries,
   * reminders, notices and agent starts, and resolve once every live process
   * is quiet (agentIdle.ts with `ignoreUntoldInbox`) or the deadline (clamped
   * to AGENT_DRAIN_MAX_DEADLINE_MS) passed. Control (stop, turn interrupt,
   * sub-agent stop) is never held. Stops nothing: the shutdown that follows
   * does. A drain already running returns its own wait. Optional for test
   * stand-ins. Step 14 (Q-H): with `options.agentId`, the same drain for that
   * agent only (a /migrate source stop): no other agent and no start is held.
   */
  beginDrain?(options: AgentDrainOptions): Promise<AgentDrainSummary>;
  /** Reconciler step 13: end the drain; what it held is delivered or started. `agentId`: that agent's drain only. */
  endDrain?(agentId?: string): void;
  /** Reconciler step 13: the drain's progress now (live processes, the ones not quiet); null when no drain holds. `agentId`: that agent's drain. */
  drainProgress?(agentId?: string): AgentDrainProgress | null;
  /**
   * #140: whether every live process is quiet now, judged as a drain would
   * (computeDrainProgress) but read-only: holds nothing and works with no
   * drain. An upgrade prefetch waits for it. Optional for test stand-ins.
   */
  quietNow?(): AgentDrainProgress;
  /** #proj-runtime:#139: start a fresh retry turn for a failed-turn notice (never starts a second turn if already busy). */
  retryFailedTurn?(agentId: string, frame: AgentRetryTurnFrame): Promise<AgentFailedTurnRetryOutcome>;
  /** #wg-runtime-form:#22: status now, or one question to a read-only fork of the agent's Claude session (agentSideAsk.ts). */
  sideAsk(request: AgentSideAskRequest): Promise<{ outcome: AgentSideAskOutcome; text?: string }>;
  /** Kill the agent's side-question fork, if any. */
  stopSideAsk(agentId: string): void;
  /** #proj-raft-computer:#180: a side question of the agent's is running (its voice session is in use). */
  sideAskRunning?(agentId: string): boolean;
  /** #proj-raft-computer:#180: the homes this host plans and settles voice sessions with (their transcripts live there). */
  voiceSessionHomeDirs?(): string[];
  /** #oar-raft:#97: start an experimental Codex Realtime WebRTC sideband on a live OAR Codex session. */
  startCodexRealtime?(request: AgentCodexRealtimeStartRequest): Promise<CodexRealtimeStartResponse>;
  /** #oar-raft:#97: stop an active Codex Realtime WebRTC call by callId. */
  stopCodexRealtime?(request: AgentCodexRealtimeStopRequest): void;
  /** #oar-raft:#97: stop any active Codex Realtime WebRTC call on this agent (e.g. workspace deleted). */
  stopCodexRealtimeForAgent?(agentId: string, reason?: string): void;
  /** #oar-raft:#97: stop every active Codex Realtime WebRTC call (e.g. Computer WS disconnect). */
  stopAllCodexRealtime?(reason?: string): void;
  /** #oar-raft:#97: true while this agent has an active Codex Realtime call or in-flight WebRTC handshake. */
  codexRealtimeRunning?(agentId: string): boolean;
}

/** The legacy host as the router needs it: the lifecycle plus what it holds for an agent. */
export interface LegacyAgentHost extends AgentLifecycleHost {
  /** "active": a process, a start in progress or queued; "idle": only a cached restart config. */
  agentHostState(agentId: string): "none" | "idle" | "active";
}
