/**
 * Failed Turn Notice & Retry service (#proj-runtime:#139, design artifact v5/v6).
 *
 * Owns persistence (`agent_failed_turns`), 24h TTL read filter & sweeper,
 * per-socket cross-replica fan-out (with wire-level outsider collapse,
 * `hideHumansFromMembers` gating, multi-target `canRetry` projection, and strict
 * omission of `rawDetail`), blocker-cleared transitions, transactional
 * conversation/agent clear hooks, stale `retrying` recovery, manager-only
 * diagnostic detail read, and atomic idempotent Retry with 3/5m per-agent
 * sliding-window rate limiting.
 */
import { randomUUID } from "node:crypto";
import type { Server as SocketServer } from "socket.io";
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import {
  AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT,
  AGENT_TURN_FAILED_SOCKET_EVENT,
  boundedRuntimeErrorDetail,
  FAILED_TURN_MAX_TARGETS,
  FAILED_TURN_MAX_TRIGGER_MESSAGE_IDS_PER_TARGET,
  FAILED_TURN_NOTICE_TTL_MS,
  FAILED_TURN_RESET_MAX_AHEAD_MS,
  FAILED_TURN_RETRY_LIMIT_MAX,
  FAILED_TURN_RETRY_LIMIT_WINDOW_MS,
  FAILED_TURN_RETRYING_STALE_MS,
  isFailedTurnFailureClass,
  isFailedTurnQuotaResetElapsed,
  isFailedTurnRetryPermitted,
  isQuotaAutoResumeEligible,
  projectFailedTurnForViewer,
  QUOTA_AUTO_RESUME_MAX_PER_TURN,
  QUOTA_AUTO_RESUME_MAX_UNATTENDED_STREAK,
  QUOTA_AUTO_RESUME_SKEW_BUFFER_MS,
  QUOTA_AUTO_RESUME_STAGGER_MS,
  QUOTA_AUTO_RESUME_TTL_MARGIN_MS,
  sharedCredentialsAuthRuntime,
  type AgentFailedTurnClearedWire,
  type AgentFailedTurnNoticeWire,
  type AgentRetryTurnReason,
  type AgentTurnFailedFrame,
  type FailedTurnAuthKind,
  type FailedTurnClearedReason,
  type FailedTurnFailureClass,
  type FailedTurnTarget,
  type FailedTurnViewerKind,
  type RuntimeConfigHydrationInput,
  type ServerRole,
  type Tracer,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { primaryJobReady } from "../db/primaryAvailability";
import { agentFailedTurns, agents, channels, messageMentions, messages, serverMembers, users } from "../db/schema";
import { userCanActOnAgentResource } from "../lib/actorPermissions";
import { getRedis, isRedisAvailable } from "../redis";
import { REPLICA_ID } from "../replicaRouter";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { recordTraceEvent, withTraceRoot } from "../tracing/semanticTrace";
import * as agentService from "./agentService";
import * as channelService from "./channelService";
import {
  evaluateFeatureFlag,
  FAILED_TURN_NOTICE_FEATURE_FLAG_KEY,
  QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY,
} from "./featureFlagService";
import { isHumanDirectoryHidden, shouldHideHumanDirectoryFromRequester } from "./serverService";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Replica-to-replica socket.io `serverSideEmit` event (never sent to clients; never carries `rawDetail`). */
export const FAILED_TURN_PEER_FANOUT_EVENT = "failed_turns:peer-fanout";

const RETRY_RATE_LIMIT_REDIS_KEY_PREFIX = "slock:agent:failed-turn-retry:";
const QUOTA_AUTO_RESUME_30M_WINDOW_MS = 30 * 60_000;
const QUOTA_AUTO_RESUME_30M_MAX = 2;
const QUOTA_AUTO_RESUME_TURN_COOLDOWN_MS = 60_000;
const QUOTA_AUTO_RESUME_STREAK_TTL_MS = 7 * 24 * 60 * 60_000;
const QUOTA_AUTO_RESUME_MAX_STAGGER_DELAY_MS = 45_000;
const EXPIRY_SWEEP_CLAIM_REDIS_KEY = "slock:failed-turns:expiry-sweep-claim";
const EXPIRY_SWEEP_CLAIM_TTL_MS = 55_000;
const EXPIRY_SWEEP_INTERVAL_MS = 60_000;
const SWEEP_BATCH_LIMIT = 500;

export const AGENT_TURN_FAILED_CLEARED_TRACE_EVENT = "server.agent.turn_failed.cleared";
export const AGENT_TURN_FAILED_BLOCKER_CLEARED_TRACE_EVENT = "server.agent.turn_failed.blocker_cleared";
export const AGENT_QUOTA_AUTO_RESUME_TRACE_EVENT = "server.agent.quota_auto_resume";

type FailedTurnClearScope =
  | "conversation"
  | "agent"
  | "agent_classes"
  | "superseded"
  | "retry"
  | "quota_auto_resume"
  | "reset_session"
  | "quota_reset_elapsed"
  | "ttl_sweep";

/**
 * SQL predicate for failed-turn rows that are still live:
 * - within the 24h TTL (`created_at > cutoff`), AND
 * - not a `quota_exhausted` row whose known `resets_at` has elapsed without a manager blocker-clear,
 *   EXCEPT on servers where `quota_reset_auto_resume_v0` is enabled AND the row is eligible
 *   (`resets_at` lands inside the 24h TTL with margin), so the row stays visible across the
 *   15s skew buffer, 5s stagger, and any offline Computer wait until auto-resume runs.
 */
function isActiveFailedTurnRowSql(
  now: Date,
  cutoff: Date,
  autoResumeServerIds: readonly string[] = [],
) {
  const eligibleAutoResumeSql = autoResumeServerIds.length > 0
    ? and(
      inArray(agentFailedTurns.serverId, [...autoResumeServerIds]),
      isNotNull(agentFailedTurns.resetsAt),
      sql`${agentFailedTurns.resetsAt} + (${QUOTA_AUTO_RESUME_TTL_MARGIN_MS} * interval '1 millisecond') < ${agentFailedTurns.createdAt} + (${FAILED_TURN_NOTICE_TTL_MS} * interval '1 millisecond')`,
    )
    : undefined;
  return and(
    gt(agentFailedTurns.createdAt, cutoff),
    or(
      ne(agentFailedTurns.failureClass, "quota_exhausted"),
      isNotNull(agentFailedTurns.blockerClearedAt),
      isNull(agentFailedTurns.resetsAt),
      gt(agentFailedTurns.resetsAt, now),
      ...(eligibleAutoResumeSql ? [eligibleAutoResumeSql] : []),
    ),
  );
}

function recordFailedTurnClearedTrace(input: {
  agentId: string;
  serverId: string;
  turnId: string;
  failureClass: FailedTurnFailureClass;
  previousState: "failed" | "retrying";
  partialOutput: boolean;
  blockerClearedAt: Date | null;
  createdAt: Date;
  reason: FailedTurnClearedReason;
  clearScope: FailedTurnClearScope;
  removedTargetsCount: number;
  remainingTargetsCount: number;
  rowDeleted: boolean;
  nowMs?: number;
}): void {
  const nowMs = input.nowMs ?? Date.now();
  recordTraceEvent(AGENT_TURN_FAILED_CLEARED_TRACE_EVENT, {
    agent_id: input.agentId,
    server_id: input.serverId,
    turn_id: input.turnId,
    failure_class: input.failureClass,
    reason: input.reason,
    clear_scope: input.clearScope,
    previous_state: input.previousState,
    partial_output: input.partialOutput,
    blocker_cleared: input.blockerClearedAt !== null,
    removed_targets_count: input.removedTargetsCount,
    remaining_targets_count: input.remainingTargetsCount,
    row_deleted: input.rowDeleted,
    age_ms: Math.max(0, nowMs - input.createdAt.getTime()),
  });
}

export type AgentFailedTurnRow = typeof agentFailedTurns.$inferSelect;

type AgentResourceMeta = {
  creatorType: "user" | "agent" | null;
  creatorId: string | null;
  assistantOwnerUserId: string | null;
};

type FanoutRoomTarget = {
  localChannelId: string;
  localServerId: string;
  parentMessageId: string | null;
};

type PeerFailedTurnFanoutMessage =
  | {
    kind: "upsert";
    notice: {
      turnId: string;
      agentId: string;
      serverId: string;
      failureClass: FailedTurnFailureClass;
      resetsAt: string | null;
      partialOutput: boolean;
      blockerClearedAt: string | null;
      managerDisplayName: string | null;
      hideHumansFromMembers: boolean;
      providerName: string | null;
      runtimeName: string | null;
      authKind: FailedTurnAuthKind;
      createdAt: string;
    };
    agentMeta: AgentResourceMeta;
    storedTargets: Array<{ channelId: string; parentMessageId: string | null }>;
    targets: FanoutRoomTarget[];
  }
  | {
    kind: "cleared";
    agentId: string;
    turnId: string;
    reason: FailedTurnClearedReason;
    targets: Array<{ localChannelId: string; parentMessageId: string | null }>;
  };

let _io: SocketServer | null = null;
let _peerListener: ((message: unknown) => void) | null = null;

/** Single-node in-memory fallback for per-agent 3/5m Retry sliding-window limiter. */
const localRetryWindows = new Map<string, Array<{ id: string; ts: number }>>();
/** Deduplicate `waiting_computer_offline` traces per `(agentId, turnId)` so offline Computers don't emit once/min. */
const loggedOfflineAutoResumeTurns = new Set<string>();
const MAX_LOGGED_OFFLINE_AUTO_RESUME_TURNS = 2_000;

function recordWaitingComputerOfflineOnce(agentId: string, serverId: string, turnId: string): void {
  const key = `${agentId}:${turnId}`;
  if (loggedOfflineAutoResumeTurns.has(key)) return;
  if (loggedOfflineAutoResumeTurns.size >= MAX_LOGGED_OFFLINE_AUTO_RESUME_TURNS) {
    loggedOfflineAutoResumeTurns.clear();
  }
  loggedOfflineAutoResumeTurns.add(key);
  recordTraceEvent(AGENT_QUOTA_AUTO_RESUME_TRACE_EVENT, {
    agent_id: agentId,
    server_id: serverId,
    turn_id: turnId,
    outcome: "waiting_computer_offline",
  });
}

function clearLoggedOfflineAutoResumeTurn(agentId: string, turnId: string): void {
  loggedOfflineAutoResumeTurns.delete(`${agentId}:${turnId}`);
}

/** Reset in-memory limiter state in tests. */
export function __resetFailedTurnRetryRateLimiterForTests(): void {
  localRetryWindows.clear();
  loggedOfflineAutoResumeTurns.clear();
}

export function setAgentFailedTurnIO(io: SocketServer | null): void {
  if (_io && _peerListener) {
    _io.off(FAILED_TURN_PEER_FANOUT_EVENT, _peerListener);
  }
  _io = io;
  _peerListener = null;
  if (io) {
    const listener = (message: unknown) => {
      if (!message || typeof message !== "object") return;
      void deliverPeerFanoutLocally(io, message as PeerFailedTurnFanoutMessage);
    };
    _peerListener = listener;
    io.on(FAILED_TURN_PEER_FANOUT_EVENT, listener);
  }
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_REGEX.test(value);
}

/** Validate and normalize an untrusted daemon `agent:turn_failed` frame. Returns null if invalid. */
export function parseAgentTurnFailedFrame(msg: unknown): {
  agentId: string;
  launchId?: string;
  turnId: string;
  failureClass: FailedTurnFailureClass;
  resetsAt: Date | null;
  partialOutput: boolean;
  rawDetail: string | null;
  targets: FailedTurnTarget[];
} | null {
  if (!msg || typeof msg !== "object") return null;
  const frame = msg as Partial<AgentTurnFailedFrame>;
  if (!isUuid(frame.agentId) || !isUuid(frame.turnId)) return null;
  if (!isFailedTurnFailureClass(frame.failureClass)) return null;
  if (typeof frame.partialOutput !== "boolean") return null;
  if (!Array.isArray(frame.targets) || frame.targets.length === 0) return null;

  const dedupedTargets = new Map<string, FailedTurnTarget>();
  for (const rawTarget of frame.targets.slice(0, FAILED_TURN_MAX_TARGETS)) {
    if (!rawTarget || typeof rawTarget !== "object") continue;
    const target = rawTarget as Partial<FailedTurnTarget>;
    if (!isUuid(target.channelId)) continue;
    const parentMessageId = target.parentMessageId === null || target.parentMessageId === undefined
      ? null
      : isUuid(target.parentMessageId)
        ? target.parentMessageId
        : null;
    if (target.parentMessageId !== null && target.parentMessageId !== undefined && parentMessageId === null) continue;
    const rawTriggerIds = Array.isArray(target.triggerMessageIds) ? target.triggerMessageIds : [];
    const triggerMessageIds: string[] = [];
    const seenIds = new Set<string>();
    for (const id of rawTriggerIds) {
      if (triggerMessageIds.length >= FAILED_TURN_MAX_TRIGGER_MESSAGE_IDS_PER_TARGET) break;
      if (isUuid(id) && !seenIds.has(id)) {
        seenIds.add(id);
        triggerMessageIds.push(id);
      }
    }
    const key = `${target.channelId}:${parentMessageId ?? ""}`;
    const existing = dedupedTargets.get(key);
    if (!existing) {
      dedupedTargets.set(key, { channelId: target.channelId, parentMessageId, triggerMessageIds });
    } else {
      const merged = new Set(existing.triggerMessageIds);
      for (const id of triggerMessageIds) {
        if (merged.size >= FAILED_TURN_MAX_TRIGGER_MESSAGE_IDS_PER_TARGET) break;
        merged.add(id);
      }
      existing.triggerMessageIds = [...merged];
    }
  }
  if (dedupedTargets.size === 0) return null;

  let resetsAt: Date | null = null;
  if (frame.failureClass === "quota_exhausted" && typeof frame.resetsAt === "string") {
    const parsedMs = Date.parse(frame.resetsAt);
    const nowMs = Date.now();
    if (Number.isFinite(parsedMs) && parsedMs > nowMs && parsedMs - nowMs <= FAILED_TURN_RESET_MAX_AHEAD_MS) {
      resetsAt = new Date(parsedMs);
    }
  }

  let rawDetail: string | null = null;
  if (typeof frame.rawDetail === "string" && frame.rawDetail.trim().length > 0) {
    const scrubbed = boundedRuntimeErrorDetail(frame.rawDetail).trim();
    if (scrubbed.length > 0) rawDetail = scrubbed;
  }

  return {
    agentId: frame.agentId,
    ...(typeof frame.launchId === "string" ? { launchId: frame.launchId } : {}),
    turnId: frame.turnId,
    failureClass: frame.failureClass,
    resetsAt,
    partialOutput: frame.partialOutput,
    rawDetail,
    targets: [...dedupedTargets.values()],
  };
}

const RUNTIME_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: "Grok",
  cursor: "Cursor",
  opencode: "OpenCode",
  pi: "Pi",
  builtin: "Built-in",
  "pi-sdk": "Built-in",
  kimi: "Kimi",
  antigravity: "Antigravity",
  qwen: "Qwen",
  gemini: "Gemini",
  copilot: "Copilot",
  qoder: "Qoder",
  openclaw: "OpenClaw",
};

const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  anthropic: "Claude",
  claude: "Claude",
  openai: "OpenAI",
  "openai-codex": "OpenAI",
  mistral: "Mistral",
  google: "Google",
  gemini: "Google",
  xai: "xAI",
  grok: "xAI",
  moonshot: "Kimi",
  kimi: "Kimi",
  deepseek: "DeepSeek",
  openrouter: "OpenRouter",
  bedrock: "Amazon Bedrock",
  vertex: "Google Vertex",
  qwen: "Qwen",
  dashscope: "Qwen",
  cursor: "Cursor",
  antigravity: "Antigravity",
};

export function resolveProviderAndRuntimeNames(agent: {
  runtime: string | null;
  runtimeConfig: unknown;
}): { providerName: string | null; runtimeName: string | null } {
  const runtimeKey = (agent.runtime ?? "").trim().toLowerCase();
  const runtimeName = RUNTIME_DISPLAY_NAMES[runtimeKey] ?? (runtimeKey || null);
  const rc = agent.runtimeConfig && typeof agent.runtimeConfig === "object"
    ? agent.runtimeConfig as { provider?: unknown }
    : null;
  const rawProvider = typeof rc?.provider === "string"
    ? rc.provider
    : rc?.provider && typeof rc.provider === "object" && "providerId" in rc.provider && typeof (rc.provider as { providerId?: unknown }).providerId === "string"
      ? (rc.provider as { providerId: string }).providerId
      : "";
  const explicitProvider = rawProvider.trim().toLowerCase();
  if (explicitProvider) {
    return {
      providerName: PROVIDER_DISPLAY_NAMES[explicitProvider] ?? rawProvider.trim(),
      runtimeName,
    };
  }
  const inferred = runtimeKey === "claude" ? "Claude"
    : runtimeKey === "codex" ? "OpenAI"
    : runtimeKey === "grok" ? "xAI"
    : runtimeKey === "gemini" ? "Google"
    : runtimeKey === "kimi" ? "Kimi"
    : runtimeKey === "qwen" ? "Qwen"
    : runtimeKey === "cursor" ? "Cursor"
    : runtimeKey === "antigravity" ? "Antigravity"
    : runtimeName;
  return { providerName: inferred, runtimeName };
}

/**
 * Determine whether an agent authenticates via a machine-shared CLI login
 * (`machine_sign_in`, Sign in dialog) or its own API key / custom provider
 * (`api_key`, Open settings). Uses the shared `sharedCredentialsAuthRuntime`
 * contract so daemon and server cannot drift (#proj-runtime:#139).
 */
export function resolveFailedTurnAuthKind(agent: {
  runtime: string | null;
  runtimeConfig: unknown;
  envVars?: unknown;
}): FailedTurnAuthKind {
  const input: RuntimeConfigHydrationInput = {
    runtime: agent.runtime ?? undefined,
    runtimeConfig: agent.runtimeConfig as RuntimeConfigHydrationInput["runtimeConfig"],
    envVars: agent.envVars as RuntimeConfigHydrationInput["envVars"],
  };
  return sharedCredentialsAuthRuntime(input) !== null ? "machine_sign_in" : "api_key";
}

async function resolveManagerDisplayName(agent: {
  serverId: string;
  creatorType: "user" | "agent" | null;
  creatorId: string | null;
  assistantOwnerUserId: string | null;
}): Promise<string | null> {
  const db = getDb();
  const preferredUserIds = [
    agent.assistantOwnerUserId,
    agent.creatorType === "user" ? agent.creatorId : null,
  ].filter((id): id is string => typeof id === "string" && id.length > 0);

  for (const userId of preferredUserIds) {
    const [row] = await db
      .select({
        displayName: users.displayName,
        name: users.name,
      })
      .from(serverMembers)
      .innerJoin(users, eq(users.id, serverMembers.userId))
      .where(and(eq(serverMembers.serverId, agent.serverId), eq(serverMembers.userId, userId)))
      .limit(1);
    const label = row?.displayName?.trim() || row?.name?.trim();
    if (label) return label;
  }

  // Fallback per design v5 section 3 & section 6 #3: server owner, then admin.
  const adminRows = await db
    .select({
      role: serverMembers.role,
      displayName: users.displayName,
      name: users.name,
    })
    .from(serverMembers)
    .innerJoin(users, eq(users.id, serverMembers.userId))
    .where(and(eq(serverMembers.serverId, agent.serverId), inArray(serverMembers.role, ["owner", "admin"])))
    .limit(10);
  const sorted = adminRows.sort((a, b) => (a.role === "owner" ? 0 : 1) - (b.role === "owner" ? 0 : 1));
  for (const row of sorted) {
    const label = row.displayName?.trim() || row.name?.trim();
    if (label) return label;
  }
  return null;
}

/**
 * Resolve every local channel room (including mirrored joint-channel projections)
 * that a stored `(channelId, parentMessageId)` target maps to.
 */
async function expandTargetsForFanout(targets: readonly Pick<FailedTurnTarget, "channelId" | "parentMessageId">[]): Promise<FanoutRoomTarget[]> {
  const byKey = new Map<string, FanoutRoomTarget>();
  for (const target of targets) {
    const channel = await channelService.getChannel(target.channelId);
    if (!channel) continue;
    const projections = await channelService.getActiveJointChannelProjectionsByLocalChannel(target.channelId);
    if (projections.length > 0) {
      for (const proj of projections) {
        const key = `${proj.localChannelId}:${target.parentMessageId ?? ""}`;
        byKey.set(key, {
          localChannelId: proj.localChannelId,
          localServerId: proj.serverId,
          parentMessageId: target.parentMessageId,
        });
      }
    } else {
      const key = `${channel.id}:${target.parentMessageId ?? ""}`;
      byKey.set(key, {
        localChannelId: channel.id,
        localServerId: channel.serverId,
        parentMessageId: target.parentMessageId,
      });
    }
  }
  return [...byKey.values()];
}

function classifyViewerForAgent(
  viewerServerId: string | null | undefined,
  viewerRole: ServerRole | null | undefined,
  viewerUserId: string,
  agentServerId: string,
  agentMeta: AgentResourceMeta,
): FailedTurnViewerKind {
  if (!viewerServerId || viewerServerId !== agentServerId) return "outsider";
  if (!viewerRole || viewerRole === "guest") return "outsider";
  if (userCanActOnAgentResource(viewerRole, viewerUserId, agentMeta, "editAgents")) return "manager";
  return "member";
}

/**
 * Check whether a user on `viewerServerId` can post in EVERY stored target of a
 * failed turn (mapping joint-channel targets to their local projection on `viewerServerId`).
 * Used identically for both `canRetry` projection and `POST .../retry` authorization.
 */
async function userCanPostInAllTargetsForServer(
  storedTargets: readonly Pick<FailedTurnTarget, "channelId" | "parentMessageId">[],
  viewerServerId: string,
  viewerUserId: string,
): Promise<boolean> {
  const checkedChannelIds = new Set<string>();
  for (const target of storedTargets) {
    if (checkedChannelIds.has(target.channelId)) continue;
    checkedChannelIds.add(target.channelId);

    const channel = await channelService.getChannel(target.channelId);
    if (!channel) return false;
    if (channel.serverId === viewerServerId) {
      if (!await channelService.canUserPostToChannel(channel.id, viewerUserId)) return false;
      continue;
    }
    // Cross-server target: only postable if it is a joint channel mirrored onto viewerServerId.
    const projections = await channelService.getActiveJointChannelProjectionsByLocalChannel(channel.id);
    const localProj = projections.find((p) => p.serverId === viewerServerId);
    if (!localProj) return false;
    if (!await channelService.canUserPostToChannel(localProj.localChannelId, viewerUserId)) return false;
  }
  return true;
}

async function deliverPeerFanoutLocally(io: SocketServer, message: PeerFailedTurnFanoutMessage): Promise<void> {
  try {
    if (message.kind === "cleared") {
      for (const target of message.targets) {
        const payload: AgentFailedTurnClearedWire = {
          agentId: message.agentId,
          turnId: message.turnId,
          channelId: target.localChannelId,
          parentMessageId: target.parentMessageId,
          reason: message.reason,
        };
        io.local.in(`channel:${target.localChannelId}`).emit(AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT, payload);
      }
      return;
    }

    const nowMs = Date.now();
    const multiTarget = message.storedTargets.length > 1;
    const postAccessCache = new Map<string, boolean>();
    const retryPermitted = isFailedTurnRetryPermitted(
      {
        failureClass: message.notice.failureClass,
        resetsAt: message.notice.resetsAt,
        blockerClearedAt: message.notice.blockerClearedAt,
      },
      nowMs,
    );

    for (const target of message.targets) {
      const sockets = await io.local.in(`channel:${target.localChannelId}`).fetchSockets();
      for (const socket of sockets) {
        const { userId, serverId, serverRole } = socket.data as {
          userId?: unknown;
          serverId?: unknown;
          serverRole?: ServerRole;
          accessRevoked?: unknown;
        };
        if (typeof userId !== "string" || socket.data.accessRevoked) continue;
        const viewerServerId = typeof serverId === "string" ? serverId : target.localServerId;
        const viewerKind = classifyViewerForAgent(
          viewerServerId,
          serverRole,
          userId,
          message.notice.serverId,
          message.agentMeta,
        );

        let callerCanRetryTargets = true;
        if (retryPermitted && viewerKind !== "manager") {
          const cacheKey = multiTarget ? `multi:${viewerServerId}:${userId}` : `single:${target.localChannelId}:${userId}`;
          let allowed = postAccessCache.get(cacheKey);
          if (allowed === undefined) {
            allowed = multiTarget
              ? await userCanPostInAllTargetsForServer(message.storedTargets, viewerServerId, userId)
              : await channelService.canUserPostToChannel(target.localChannelId, userId);
            postAccessCache.set(cacheKey, allowed);
          }
          callerCanRetryTargets = allowed;
        }

        const managerDisplayName = viewerKind === "member" && message.notice.hideHumansFromMembers
          ? null
          : message.notice.managerDisplayName;

        const projected = projectFailedTurnForViewer(
          {
            ...message.notice,
            managerDisplayName,
            callerCanRetryTargets,
            channelId: target.localChannelId,
            parentMessageId: target.parentMessageId,
          },
          viewerKind,
          nowMs,
        );
        socket.emit(AGENT_TURN_FAILED_SOCKET_EVENT, projected);
      }
    }
  } catch (error) {
    console.error("[failed-turn] socket fan-out degraded:", serializeErrorForLog(error));
  }
}

async function publishPeerFanout(message: PeerFailedTurnFanoutMessage): Promise<void> {
  const io = _io;
  if (!io) return;
  await deliverPeerFanoutLocally(io, message);
  if (isRedisAvailable()) {
    try {
      io.serverSideEmit(FAILED_TURN_PEER_FANOUT_EVENT, message);
    } catch (error) {
      console.error("[failed-turn] peer fan-out emit failed:", serializeErrorForLog(error));
    }
  }
}

/**
 * Server-side expectation filter (#proj-runtime:#139, Tenny + Warden):
 * validates `triggerMessageIds` against `messages` in the target conversation
 * (stripping nonexistent, deleted, or cross-channel message IDs) and strictly
 * narrows validated targets using ONLY stored channel, message, and
 * `message_mentions` records (never viewer permissions).
 * - If daemon supplied non-empty `triggerMessageIds` and none belong to this
 *   target conversation, fails closed (`null`).
 * - DM (including threads in a DM): always expecting this agent.
 * - Thread this agent participated in (root author or any reply): always expecting.
 * - Top-level channel / unjoined thread: expecting if any valid trigger message
 *   either explicitly mentions this agent OR mentions nobody; suppressed only
 *   when every valid trigger message explicitly mentions other recipient(s)
 *   and NOT this agent.
 */
async function validateTriggerIdsAndCheckExpectingAgent(
  agentId: string,
  input: {
    channelId: string;
    channelType: string;
    parentMessageId: string | null;
    threadChannelId: string | null;
    triggerMessageIds: readonly string[];
  },
): Promise<string[] | null> {
  const db = getDb();

  let resolvedThreadChannelId = input.threadChannelId;
  if (input.parentMessageId !== null && !resolvedThreadChannelId) {
    const [threadRow] = await db
      .select({ id: channels.id })
      .from(channels)
      .where(and(
        eq(channels.type, "thread"),
        eq(channels.parentMessageId, input.parentMessageId),
      ))
      .limit(1);
    resolvedThreadChannelId = threadRow?.id ?? null;
  }

  let validTriggerIds: string[] = [];
  if (input.triggerMessageIds.length > 0) {
    let conversationPredicate;
    if (input.parentMessageId !== null) {
      if (resolvedThreadChannelId) {
        const threadChannelIds = [...await resolveEquivalentChannelIds(resolvedThreadChannelId)];
        conversationPredicate = or(
          inArray(messages.channelId, threadChannelIds),
          eq(messages.id, input.parentMessageId),
        );
      } else {
        conversationPredicate = eq(messages.id, input.parentMessageId);
      }
    } else {
      const channelIds = [...await resolveEquivalentChannelIds(input.channelId)];
      conversationPredicate = inArray(messages.channelId, channelIds);
    }

    const validRows = await db
      .select({ id: messages.id })
      .from(messages)
      .where(and(
        inArray(messages.id, [...input.triggerMessageIds]),
        conversationPredicate,
        isNull(messages.deletedAt),
      ));
    const validSet = new Set(validRows.map((row) => row.id));
    validTriggerIds = input.triggerMessageIds.filter((id) => validSet.has(id));
    if (validTriggerIds.length === 0) return null;
  }

  if (input.channelType === "dm") return validTriggerIds;

  if (input.parentMessageId !== null) {
    const [rootMatch] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(and(
        eq(messages.id, input.parentMessageId),
        isNull(messages.deletedAt),
        or(
          and(eq(messages.senderType, "agent"), eq(messages.senderId, agentId)),
          eq(messages.delegatedByAgentId, agentId),
        ),
      ))
      .limit(1);
    if (rootMatch) return validTriggerIds;

    if (resolvedThreadChannelId) {
      const [replyMatch] = await db
        .select({ id: messages.id })
        .from(messages)
        .where(and(
          eq(messages.channelId, resolvedThreadChannelId),
          isNull(messages.deletedAt),
          or(
            and(eq(messages.senderType, "agent"), eq(messages.senderId, agentId)),
            eq(messages.delegatedByAgentId, agentId),
          ),
        ))
        .limit(1);
      if (replyMatch) return validTriggerIds;
    }
  }

  if (validTriggerIds.length === 0) return validTriggerIds;

  const mentionRows = await db
    .select({
      messageId: messageMentions.messageId,
      targetType: messageMentions.targetType,
      targetId: messageMentions.targetId,
    })
    .from(messageMentions)
    .where(inArray(messageMentions.messageId, validTriggerIds));

  const mentionsByMessage = new Map<string, Array<{ targetType: string; targetId: string }>>();
  for (const row of mentionRows) {
    const list = mentionsByMessage.get(row.messageId);
    if (list) list.push(row);
    else mentionsByMessage.set(row.messageId, [row]);
  }

  for (const messageId of validTriggerIds) {
    const mentions = mentionsByMessage.get(messageId);
    if (!mentions || mentions.length === 0) return validTriggerIds;
    if (mentions.some((m) => m.targetType === "agent" && m.targetId === agentId)) return validTriggerIds;
  }
  return null;
}

/**
 * Normalize daemon-reported targets against `channels`:
 * - Thread channel IDs (`channels.type === 'thread'`) are normalized to `(parentChannelId, parentMessageId)`.
 * - Non-thread targets carrying a `parentMessageId` must reference an actual message in `canonicalChannelId`.
 * - Targets where the agent cannot post (or channels that do not exist) are dropped.
 * - Strictly narrows remaining targets to conversations where the triggering message(s)
 *   expected this agent (DM, participated thread, mentions this agent, or mentions nobody).
 */
async function normalizeAndValidateIngestTargets(
  agentId: string,
  rawTargets: readonly FailedTurnTarget[],
): Promise<FailedTurnTarget[]> {
  const db = getDb();
  const normalized = new Map<string, {
    target: FailedTurnTarget;
    channelType: string;
    threadChannelId: string | null;
  }>();
  for (const target of rawTargets) {
    const [row] = await db
      .select({
        id: channels.id,
        type: channels.type,
        parentChannelId: channels.parentChannelId,
        parentMessageId: channels.parentMessageId,
      })
      .from(channels)
      .where(eq(channels.id, target.channelId))
      .limit(1);
    if (!row) continue;

    let canonicalChannelId = row.id;
    let canonicalChannelType: string = row.type;
    let canonicalParentMessageId = target.parentMessageId;
    let threadChannelId: string | null = null;

    if (row.type === "thread") {
      threadChannelId = row.id;
      let resolvedParentChannelId = row.parentChannelId;
      if (!resolvedParentChannelId && row.parentMessageId) {
        const [pm] = await db
          .select({ channelId: messages.channelId })
          .from(messages)
          .where(eq(messages.id, row.parentMessageId))
          .limit(1);
        resolvedParentChannelId = pm?.channelId ?? null;
      }
      if (!resolvedParentChannelId || !row.parentMessageId) continue;
      const [parentRow] = await db
        .select({ type: channels.type })
        .from(channels)
        .where(eq(channels.id, resolvedParentChannelId))
        .limit(1);
      if (!parentRow) continue;
      canonicalChannelId = resolvedParentChannelId;
      canonicalChannelType = parentRow.type;
      canonicalParentMessageId = row.parentMessageId;
    } else if (canonicalParentMessageId !== null) {
      // Verify the referenced parent message actually belongs to this channel (or a joint projection of it).
      const equivalentIds = await resolveEquivalentChannelIds(canonicalChannelId);
      const [pm] = await db
        .select({ id: messages.id, channelId: messages.channelId })
        .from(messages)
        .where(eq(messages.id, canonicalParentMessageId))
        .limit(1);
      if (!pm || !equivalentIds.has(pm.channelId)) continue;
    }

    const canPost = await channelService.canAgentPostToChannel(canonicalChannelId, agentId);
    if (!canPost) continue;

    const key = `${canonicalChannelId}:${canonicalParentMessageId ?? ""}`;
    const existing = normalized.get(key);
    if (!existing) {
      normalized.set(key, {
        target: {
          channelId: canonicalChannelId,
          parentMessageId: canonicalParentMessageId,
          triggerMessageIds: target.triggerMessageIds,
        },
        channelType: canonicalChannelType,
        threadChannelId,
      });
    } else {
      const merged = new Set(existing.target.triggerMessageIds);
      for (const id of target.triggerMessageIds) {
        if (merged.size >= FAILED_TURN_MAX_TRIGGER_MESSAGE_IDS_PER_TARGET) break;
        merged.add(id);
      }
      existing.target.triggerMessageIds = [...merged];
      if (!existing.threadChannelId && threadChannelId) {
        existing.threadChannelId = threadChannelId;
      }
    }
  }

  const expectedTargets: FailedTurnTarget[] = [];
  for (const entry of normalized.values()) {
    const validTriggerIds = await validateTriggerIdsAndCheckExpectingAgent(agentId, {
      channelId: entry.target.channelId,
      channelType: entry.channelType,
      parentMessageId: entry.target.parentMessageId,
      threadChannelId: entry.threadChannelId,
      triggerMessageIds: entry.target.triggerMessageIds,
    });
    if (validTriggerIds !== null) {
      expectedTargets.push({
        ...entry.target,
        triggerMessageIds: validTriggerIds,
      });
    }
  }
  return expectedTargets;
}

export async function isFailedTurnNoticeEnabledForServer(serverId: string): Promise<boolean> {
  const decision = await evaluateFeatureFlag({ key: FAILED_TURN_NOTICE_FEATURE_FLAG_KEY, serverId });
  return decision.enabled;
}

export async function isQuotaResetAutoResumeEnabledForServer(serverId: string): Promise<boolean> {
  const decision = await evaluateFeatureFlag({ key: QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY, serverId });
  return decision.enabled;
}

/**
 * Ingest a validated `agent:turn_failed` frame from a capable Computer.
 * Persists the row and fans out per-socket notices (never logging or emitting `rawDetail`).
 */
export async function recordAgentFailedTurn(
  agent: {
    id: string;
    serverId: string;
    runtime: string | null;
    runtimeConfig: unknown;
    envVars?: unknown;
    creatorType: "user" | "agent" | null;
    creatorId: string | null;
    assistantOwnerUserId: string | null;
  },
  frame: ReturnType<typeof parseAgentTurnFailedFrame> & {},
): Promise<AgentFailedTurnRow | null> {
  if (!await isFailedTurnNoticeEnabledForServer(agent.serverId)) return null;
  const targets = await normalizeAndValidateIngestTargets(agent.id, frame.targets);
  if (targets.length === 0) return null;

  const equivalentChannelIdsByTarget = new Map<string, Set<string>>();
  for (const target of targets) {
    if (!equivalentChannelIdsByTarget.has(target.channelId)) {
      equivalentChannelIdsByTarget.set(target.channelId, await resolveEquivalentChannelIds(target.channelId));
    }
  }
  const targetMatchesNewTurn = (candidate: FailedTurnTarget): boolean =>
    targets.some((incoming) =>
      (equivalentChannelIdsByTarget.get(incoming.channelId)?.has(candidate.channelId) ?? incoming.channelId === candidate.channelId)
      && (candidate.parentMessageId ?? null) === (incoming.parentMessageId ?? null));

  const db = getDb();
  const now = new Date();
  const { inserted, supersededEvents } = await db.transaction(async (tx) => {
    // Serialize per-agent failed-turn mutations (insert+supersede and conversation clears)
    // so concurrent failures on the same (agent, conversation) cannot both survive under READ COMMITTED.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-failed-turns:${agent.id}`}, 0))`);
    const existingRows = await tx
      .select()
      .from(agentFailedTurns)
      .where(eq(agentFailedTurns.agentId, agent.id))
      .for("update");

    const [row] = await tx
      .insert(agentFailedTurns)
      .values({
        agentId: agent.id,
        turnId: frame.turnId,
        serverId: agent.serverId,
        failureClass: frame.failureClass,
        resetsAt: frame.resetsAt,
        hasPartialOutput: frame.partialOutput,
        rawDetail: frame.rawDetail,
        targets,
        state: "failed",
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: [agentFailedTurns.agentId, agentFailedTurns.turnId] })
      .returning();

    type SupersededEvent = {
      agentId: string;
      serverId: string;
      turnId: string;
      failureClass: FailedTurnFailureClass;
      previousState: "failed" | "retrying";
      partialOutput: boolean;
      blockerClearedAt: Date | null;
      createdAt: Date;
      removed: FailedTurnTarget[];
      remainingTargetsCount: number;
      rowDeleted: boolean;
    };

    if (!row) return { inserted: null as AgentFailedTurnRow | null, supersededEvents: [] as SupersededEvent[] };

    // #proj-runtime:#139: keep at most one active failed-turn notice per
    // `(agent, conversation)` by superseding any older row's overlapping targets
    // so retrying or clearing the latest failure never resurrects an older one.
    const events: SupersededEvent[] = [];
    for (const existing of existingRows) {
      if (existing.turnId === row.turnId) continue;
      const removed: FailedTurnTarget[] = [];
      const remaining: FailedTurnTarget[] = [];
      for (const target of existing.targets) {
        if (targetMatchesNewTurn(target)) removed.push(target);
        else remaining.push(target);
      }
      if (removed.length === 0) continue;
      if (remaining.length === 0) {
        await tx
          .delete(agentFailedTurns)
          .where(and(eq(agentFailedTurns.agentId, existing.agentId), eq(agentFailedTurns.turnId, existing.turnId)));
      } else {
        await tx
          .update(agentFailedTurns)
          .set({ targets: remaining, updatedAt: now })
          .where(and(eq(agentFailedTurns.agentId, existing.agentId), eq(agentFailedTurns.turnId, existing.turnId)));
      }
      events.push({
        agentId: existing.agentId,
        serverId: existing.serverId,
        turnId: existing.turnId,
        failureClass: existing.failureClass,
        previousState: existing.state,
        partialOutput: existing.hasPartialOutput,
        blockerClearedAt: existing.blockerClearedAt,
        createdAt: existing.createdAt,
        removed,
        remainingTargetsCount: remaining.length,
        rowDeleted: remaining.length === 0,
      });
    }
    return { inserted: row, supersededEvents: events };
  });

  if (!inserted) return null;

  for (const event of supersededEvents) {
    recordFailedTurnClearedTrace({
      agentId: event.agentId,
      serverId: event.serverId,
      turnId: event.turnId,
      failureClass: event.failureClass,
      previousState: event.previousState,
      partialOutput: event.partialOutput,
      blockerClearedAt: event.blockerClearedAt,
      createdAt: event.createdAt,
      reason: "new_turn",
      clearScope: "superseded",
      removedTargetsCount: event.removed.length,
      remainingTargetsCount: event.remainingTargetsCount,
      rowDeleted: event.rowDeleted,
      nowMs: now.getTime(),
    });
    const clearedFanoutTargets = await expandTargetsForFanout(event.removed);
    await publishPeerFanout({
      kind: "cleared",
      agentId: event.agentId,
      turnId: event.turnId,
      reason: "new_turn",
      targets: clearedFanoutTargets.map((t) => ({ localChannelId: t.localChannelId, parentMessageId: t.parentMessageId })),
    });
  }

  const [managerDisplayName, hideHumansFromMembers, fanoutTargets] = await Promise.all([
    resolveManagerDisplayName(agent),
    isHumanDirectoryHidden(agent.serverId),
    expandTargetsForFanout(targets),
  ]);
  const { providerName, runtimeName } = resolveProviderAndRuntimeNames(agent);
  const authKind = resolveFailedTurnAuthKind(agent);

  await publishPeerFanout({
    kind: "upsert",
    notice: {
      turnId: inserted.turnId,
      agentId: inserted.agentId,
      serverId: inserted.serverId,
      failureClass: inserted.failureClass,
      resetsAt: inserted.resetsAt ? inserted.resetsAt.toISOString() : null,
      partialOutput: inserted.hasPartialOutput,
      blockerClearedAt: inserted.blockerClearedAt ? inserted.blockerClearedAt.toISOString() : null,
      managerDisplayName,
      hideHumansFromMembers,
      providerName,
      runtimeName,
      authKind,
      createdAt: inserted.createdAt.toISOString(),
    },
    agentMeta: {
      creatorType: agent.creatorType,
      creatorId: agent.creatorId,
      assistantOwnerUserId: agent.assistantOwnerUserId,
    },
    storedTargets: targets.map((t) => ({ channelId: t.channelId, parentMessageId: t.parentMessageId })),
    targets: fanoutTargets,
  });

  return inserted;
}

/**
 * Resolve every channel ID that represents the same conversation as `viewerChannelId`
 * (itself plus any active joint-channel projection siblings).
 */
async function resolveEquivalentChannelIds(viewerChannelId: string): Promise<Set<string>> {
  const ids = new Set<string>([viewerChannelId]);
  const projections = await channelService.getActiveJointChannelProjectionsByLocalChannel(viewerChannelId);
  for (const proj of projections) ids.add(proj.localChannelId);
  return ids;
}

/**
 * List active failed turns for a conversation `(channelId, parentMessageId)`,
 * filtered by target in SQL (no server-wide cap before filtering), treating stale
 * `retrying` rows (> `FAILED_TURN_RETRYING_STALE_MS`) as `failed` again, and
 * projected per viewer (outsider collapse, `hideHumansFromMembers`, multi-target
 * `canRetry`, never `rawDetail`).
 */
export async function listActiveFailedTurnsForConversation(input: {
  viewerChannelId: string;
  parentMessageId: string | null;
  viewerServerId: string;
  viewerUserId: string;
  viewerRole: ServerRole | null;
  nowMs?: number;
  /** Optional check returning true ONLY when an agent's Computer is currently connected WITHOUT `failed_turn_notice` capability. */
  isConnectedComputerWithoutCapability?: (machineId: string | null) => Promise<boolean>;
}): Promise<AgentFailedTurnNoticeWire[]> {
  const nowMs = input.nowMs ?? Date.now();
  const now = new Date(nowMs);
  const equivalentChannelIds = await resolveEquivalentChannelIds(input.viewerChannelId);
  const cutoff = new Date(nowMs - FAILED_TURN_NOTICE_TTL_MS);
  const staleRetryingCutoff = new Date(nowMs - FAILED_TURN_RETRYING_STALE_MS);

  // Determine the server IDs that may have rows referencing this conversation
  // (viewer's server + any joint-channel peer servers), and skip servers where the flag is off.
  const candidateServerIds = new Set<string>([input.viewerServerId]);
  const projections = await channelService.getActiveJointChannelProjectionsByLocalChannel(input.viewerChannelId);
  for (const proj of projections) candidateServerIds.add(proj.serverId);

  const enabledServerIds: string[] = [];
  const autoResumeServerIds: string[] = [];
  for (const sid of candidateServerIds) {
    if (await isFailedTurnNoticeEnabledForServer(sid)) {
      enabledServerIds.push(sid);
      if (await isQuotaResetAutoResumeEnabledForServer(sid)) {
        autoResumeServerIds.push(sid);
      }
    }
  }
  if (enabledServerIds.length === 0) return [];

  const eqIdsArray = [...equivalentChannelIds];
  const targetMatchSql = sql`EXISTS (
    SELECT 1
    FROM jsonb_array_elements(${agentFailedTurns.targets}) AS t
    WHERE (t->>'channelId') IN (${sql.join(eqIdsArray.map((id) => sql`${id}`), sql`, `)})
      AND COALESCE(t->>'parentMessageId', '') = ${input.parentMessageId ?? ""}
  )`;

  const db = getDb();
  const rows = await db
    .select({
      row: agentFailedTurns,
      agent: {
        id: agents.id,
        serverId: agents.serverId,
        machineId: agents.machineId,
        runtime: agents.runtime,
        runtimeConfig: agents.runtimeConfig,
        envVars: agents.envVars,
        creatorType: agents.creatorType,
        creatorId: agents.creatorId,
        assistantOwnerUserId: agents.assistantOwnerUserId,
        deletedAt: agents.deletedAt,
      },
    })
    .from(agentFailedTurns)
    .innerJoin(agents, eq(agents.id, agentFailedTurns.agentId))
    .where(and(
      inArray(agentFailedTurns.serverId, enabledServerIds),
      isActiveFailedTurnRowSql(now, cutoff, autoResumeServerIds),
      or(
        eq(agentFailedTurns.state, "failed"),
        and(eq(agentFailedTurns.state, "retrying"), lte(agentFailedTurns.retryDispatchedAt, staleRetryingCutoff)),
      ),
      targetMatchSql,
    ))
    .orderBy(desc(agentFailedTurns.createdAt));

  const unsupportedMachineCache = new Map<string, boolean>();
  const hiddenDirectoryCache = new Map<string, boolean>();
  const managerNameCache = new Map<string, string | null>();
  let singleChannelPostable: boolean | undefined;
  const seenAgents = new Set<string>();
  const results: AgentFailedTurnNoticeWire[] = [];

  for (const { row, agent } of rows) {
    if (agent.deletedAt) continue;
    if (seenAgents.has(agent.id)) continue;

    if (input.isConnectedComputerWithoutCapability && agent.machineId) {
      let unsupported = unsupportedMachineCache.get(agent.machineId);
      if (unsupported === undefined) {
        unsupported = await input.isConnectedComputerWithoutCapability(agent.machineId);
        unsupportedMachineCache.set(agent.machineId, unsupported);
      }
      if (unsupported) continue;
    }

    seenAgents.add(agent.id);

    const viewerKind = classifyViewerForAgent(
      input.viewerServerId,
      input.viewerRole,
      input.viewerUserId,
      agent.serverId,
      {
        creatorType: agent.creatorType,
        creatorId: agent.creatorId,
        assistantOwnerUserId: agent.assistantOwnerUserId,
      },
    );

    let managerDisplayName: string | null = null;
    if (viewerKind === "member") {
      let hideDirectory = hiddenDirectoryCache.get(agent.serverId);
      if (hideDirectory === undefined) {
        hideDirectory = await shouldHideHumanDirectoryFromRequester(agent.serverId, input.viewerUserId);
        hiddenDirectoryCache.set(agent.serverId, hideDirectory);
      }
      if (!hideDirectory) {
        if (managerNameCache.has(agent.id)) {
          managerDisplayName = managerNameCache.get(agent.id) ?? null;
        } else {
          managerDisplayName = await resolveManagerDisplayName(agent);
          managerNameCache.set(agent.id, managerDisplayName);
        }
      }
    }

    const allowElapsedQuotaRetry = autoResumeServerIds.includes(row.serverId) && isQuotaAutoResumeEligible(row);
    let callerCanRetryTargets = true;
    if (viewerKind !== "manager" && isFailedTurnRetryPermitted({
      failureClass: row.failureClass,
      resetsAt: row.resetsAt,
      blockerClearedAt: row.blockerClearedAt,
      allowElapsedQuotaRetry,
    }, nowMs)) {
      if (row.targets.length <= 1) {
        if (singleChannelPostable === undefined) {
          singleChannelPostable = await channelService.canUserPostToChannel(input.viewerChannelId, input.viewerUserId);
        }
        callerCanRetryTargets = singleChannelPostable;
      } else {
        callerCanRetryTargets = await userCanPostInAllTargetsForServer(row.targets, input.viewerServerId, input.viewerUserId);
      }
    }

    const { providerName, runtimeName } = resolveProviderAndRuntimeNames(agent);
    const authKind = resolveFailedTurnAuthKind(agent);
    results.push(projectFailedTurnForViewer(
      {
        turnId: row.turnId,
        agentId: row.agentId,
        serverId: row.serverId,
        channelId: input.viewerChannelId,
        parentMessageId: input.parentMessageId,
        failureClass: row.failureClass,
        resetsAt: row.resetsAt,
        partialOutput: row.hasPartialOutput,
        blockerClearedAt: row.blockerClearedAt,
        allowElapsedQuotaRetry,
        callerCanRetryTargets,
        managerDisplayName,
        providerName,
        runtimeName,
        authKind,
        createdAt: row.createdAt,
      },
      viewerKind,
      nowMs,
    ));
  }

  return results;
}

/**
 * Manager-only HTTP diagnostic detail read. Caller must already have verified
 * `agent.serverId === viewerServerId && userCanActOnAgentResource(..., "editAgents")`.
 * Re-scrubs `rawDetail` on read.
 */
export async function getManagerFailedTurnDetail(agentId: string, turnId: string): Promise<{
  turnId: string;
  rawDetail: string | null;
} | null> {
  const nowMs = Date.now();
  const now = new Date(nowMs);
  const cutoff = new Date(nowMs - FAILED_TURN_NOTICE_TTL_MS);
  const db = getDb();
  const [row] = await db
    .select({
      turnId: agentFailedTurns.turnId,
      serverId: agentFailedTurns.serverId,
      failureClass: agentFailedTurns.failureClass,
      resetsAt: agentFailedTurns.resetsAt,
      blockerClearedAt: agentFailedTurns.blockerClearedAt,
      createdAt: agentFailedTurns.createdAt,
      rawDetail: agentFailedTurns.rawDetail,
    })
    .from(agentFailedTurns)
    .where(and(
      eq(agentFailedTurns.agentId, agentId),
      eq(agentFailedTurns.turnId, turnId),
      gt(agentFailedTurns.createdAt, cutoff),
    ))
    .limit(1);
  if (!row) return null;
  if (isFailedTurnQuotaResetElapsed(row, nowMs)) {
    const autoResumeOn = await isQuotaResetAutoResumeEnabledForServer(row.serverId);
    if (!autoResumeOn || !isQuotaAutoResumeEligible(row)) return null;
  }
  const rawDetail = row.rawDetail ? boundedRuntimeErrorDetail(row.rawDetail).trim() || null : null;
  return { turnId: row.turnId, rawDetail };
}

/**
 * Remove matching conversation target(s) from an agent's active failed turns
 * inside a `FOR UPDATE` transaction so concurrent clears for two conversations
 * on the same row never lose an update. Returns immediately with 0 DB work when
 * `serverId` is passed and `failed_turn_notice` is off for that server.
 */
export async function clearFailedTurnsForConversation(input: {
  agentId: string;
  /** Optional home server ID; when provided and flag is off, skips all DB work on hot paths. */
  serverId?: string;
  channelId: string;
  parentMessageId: string | null;
  /** When true (e.g. removed from channel), clears both top-level channel and any threads under it. */
  includeThreads?: boolean;
  reason: FailedTurnClearedReason;
}): Promise<number> {
  if (input.serverId && !await isFailedTurnNoticeEnabledForServer(input.serverId)) return 0;

  const equivalentChannelIds = await resolveEquivalentChannelIds(input.channelId);
  const db = getDb();
  type ConversationClearEvent = {
    agentId: string;
    serverId: string;
    turnId: string;
    failureClass: FailedTurnFailureClass;
    previousState: "failed" | "retrying";
    partialOutput: boolean;
    blockerClearedAt: Date | null;
    createdAt: Date;
    removed: FailedTurnTarget[];
    remainingTargetsCount: number;
    rowDeleted: boolean;
  };

  const clearedEvents = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-failed-turns:${input.agentId}`}, 0))`);
    const rows = await tx
      .select()
      .from(agentFailedTurns)
      .where(eq(agentFailedTurns.agentId, input.agentId))
      .for("update");
    if (rows.length === 0) return [] as ConversationClearEvent[];

    const events: ConversationClearEvent[] = [];
    for (const row of rows) {
      const removed: FailedTurnTarget[] = [];
      const remaining: FailedTurnTarget[] = [];
      for (const target of row.targets) {
        const channelMatch = equivalentChannelIds.has(target.channelId);
        const threadMatch = input.includeThreads === true
          ? true
          : (target.parentMessageId ?? null) === input.parentMessageId;
        if (channelMatch && threadMatch) removed.push(target);
        else remaining.push(target);
      }
      if (removed.length === 0) continue;

      if (remaining.length === 0) {
        await tx
          .delete(agentFailedTurns)
          .where(and(eq(agentFailedTurns.agentId, row.agentId), eq(agentFailedTurns.turnId, row.turnId)));
      } else {
        await tx
          .update(agentFailedTurns)
          .set({ targets: remaining, updatedAt: new Date() })
          .where(and(eq(agentFailedTurns.agentId, row.agentId), eq(agentFailedTurns.turnId, row.turnId)));
      }
      events.push({
        agentId: row.agentId,
        serverId: row.serverId,
        turnId: row.turnId,
        failureClass: row.failureClass,
        previousState: row.state,
        partialOutput: row.hasPartialOutput,
        blockerClearedAt: row.blockerClearedAt,
        createdAt: row.createdAt,
        removed,
        remainingTargetsCount: remaining.length,
        rowDeleted: remaining.length === 0,
      });
    }
    return events;
  });

  const clearedAtMs = Date.now();
  for (const event of clearedEvents) {
    recordFailedTurnClearedTrace({
      agentId: event.agentId,
      serverId: event.serverId,
      turnId: event.turnId,
      failureClass: event.failureClass,
      previousState: event.previousState,
      partialOutput: event.partialOutput,
      blockerClearedAt: event.blockerClearedAt,
      createdAt: event.createdAt,
      reason: input.reason,
      clearScope: "conversation",
      removedTargetsCount: event.removed.length,
      remainingTargetsCount: event.remainingTargetsCount,
      rowDeleted: event.rowDeleted,
      nowMs: clearedAtMs,
    });
    const fanoutTargets = await expandTargetsForFanout(event.removed);
    await publishPeerFanout({
      kind: "cleared",
      agentId: event.agentId,
      turnId: event.turnId,
      reason: input.reason,
      targets: fanoutTargets.map((t) => ({ localChannelId: t.localChannelId, parentMessageId: t.parentMessageId })),
    });
  }

  return clearedEvents.length;
}

/**
 * Clear failed-turn notices matching a newly delivered chat message (which starts a new turn there).
 * Skips all DB work when `failed_turn_notice` is off for `serverId`.
 */
export async function clearFailedTurnsForDeliveredAgentMessage(
  agentId: string,
  message: { channel_id?: string | null; channel_type?: string | null; parent_channel_id?: string | null; sender_type?: string | null },
  serverId?: string,
): Promise<number> {
  if (message.sender_type === "user" || message.sender_type === "human") {
    void resetQuotaAutoResumeUnattendedStreak(agentId);
  }
  if (serverId && !await isFailedTurnNoticeEnabledForServer(serverId)) return 0;
  if (!isUuid(message.channel_id)) return 0;
  let channelId = message.channel_id;
  let parentMessageId: string | null = null;
  if (message.channel_type === "thread") {
    const thread = await channelService.getChannel(message.channel_id);
    if (thread?.type === "thread" && thread.parentMessageId) {
      let resolvedParentChannelId = thread.parentChannelId ?? (isUuid(message.parent_channel_id) ? message.parent_channel_id : null);
      if (!resolvedParentChannelId) {
        const [pm] = await getDb()
          .select({ channelId: messages.channelId })
          .from(messages)
          .where(eq(messages.id, thread.parentMessageId))
          .limit(1);
        resolvedParentChannelId = pm?.channelId ?? null;
      }
      if (!resolvedParentChannelId) return 0;
      channelId = resolvedParentChannelId;
      parentMessageId = thread.parentMessageId;
    }
  }
  return clearFailedTurnsForConversation({
    agentId,
    serverId,
    channelId,
    parentMessageId,
    reason: "new_turn",
  });
}

/** Clear every failed-turn record for an agent (stop, delete, migrate). */
export async function clearAllFailedTurnsForAgent(
  agentId: string,
  reason: FailedTurnClearedReason,
  serverId?: string,
): Promise<number> {
  if (serverId && !await isFailedTurnNoticeEnabledForServer(serverId)) return 0;
  const db = getDb();
  const deleted = await db
    .delete(agentFailedTurns)
    .where(eq(agentFailedTurns.agentId, agentId))
    .returning();
  const clearedAtMs = Date.now();
  for (const row of deleted) {
    recordFailedTurnClearedTrace({
      agentId: row.agentId,
      serverId: row.serverId,
      turnId: row.turnId,
      failureClass: row.failureClass,
      previousState: row.state,
      partialOutput: row.hasPartialOutput,
      blockerClearedAt: row.blockerClearedAt,
      createdAt: row.createdAt,
      reason,
      clearScope: "agent",
      removedTargetsCount: row.targets.length,
      remainingTargetsCount: 0,
      rowDeleted: true,
      nowMs: clearedAtMs,
    });
    const fanoutTargets = await expandTargetsForFanout(row.targets);
    await publishPeerFanout({
      kind: "cleared",
      agentId: row.agentId,
      turnId: row.turnId,
      reason,
      targets: fanoutTargets.map((t) => ({ localChannelId: t.localChannelId, parentMessageId: t.parentMessageId })),
    });
  }
  return deleted.length;
}

/**
 * Clear failed-turn records matching specific agent-wide failure classes across
 * every conversation for this agent (e.g. a completed turn disproving prior
 * `quota_exhausted` / `AuthError` / `BillingError` / `ModelConfigError` notices).
 */
export async function clearFailedTurnsByClassesForAgent(
  agentId: string,
  failureClasses: readonly FailedTurnFailureClass[],
  reason: FailedTurnClearedReason,
  serverId?: string,
): Promise<number> {
  if (failureClasses.length === 0) return 0;
  if (serverId && !await isFailedTurnNoticeEnabledForServer(serverId)) return 0;
  const db = getDb();
  const deleted = await db
    .delete(agentFailedTurns)
    .where(and(
      eq(agentFailedTurns.agentId, agentId),
      inArray(agentFailedTurns.failureClass, [...failureClasses]),
    ))
    .returning();
  const clearedAtMs = Date.now();
  for (const row of deleted) {
    recordFailedTurnClearedTrace({
      agentId: row.agentId,
      serverId: row.serverId,
      turnId: row.turnId,
      failureClass: row.failureClass,
      previousState: row.state,
      partialOutput: row.hasPartialOutput,
      blockerClearedAt: row.blockerClearedAt,
      createdAt: row.createdAt,
      reason,
      clearScope: "agent_classes",
      removedTargetsCount: row.targets.length,
      remainingTargetsCount: 0,
      rowDeleted: true,
      nowMs: clearedAtMs,
    });
    const fanoutTargets = await expandTargetsForFanout(row.targets);
    await publishPeerFanout({
      kind: "cleared",
      agentId: row.agentId,
      turnId: row.turnId,
      reason,
      targets: fanoutTargets.map((t) => ({ localChannelId: t.localChannelId, parentMessageId: t.parentMessageId })),
    });
  }
  return deleted.length;
}

/**
 * Mark matching non-retryable failed turns as blocker-cleared so their notice
 * flips to Retry (`canRetry: true`) instead of disappearing (re-sign-in, model
 * change, billing resolved, or InputTooLargeError on reset session).
 */
export async function markFailedTurnBlockerCleared(
  agentId: string,
  failureClasses: readonly FailedTurnFailureClass[],
  serverId?: string,
): Promise<number> {
  if (failureClasses.length === 0) return 0;
  if (serverId && !await isFailedTurnNoticeEnabledForServer(serverId)) return 0;
  let autoResumeServerIds: string[] = [];
  if (serverId) {
    if (await isQuotaResetAutoResumeEnabledForServer(serverId)) autoResumeServerIds = [serverId];
  } else {
    const agentForFlag = await agentService.getAgent(agentId, true);
    if (agentForFlag && await isQuotaResetAutoResumeEnabledForServer(agentForFlag.serverId)) {
      autoResumeServerIds = [agentForFlag.serverId];
    }
  }
  const db = getDb();
  const now = new Date();
  const cutoff = new Date(now.getTime() - FAILED_TURN_NOTICE_TTL_MS);
  const updated = await db
    .update(agentFailedTurns)
    .set({ blockerClearedAt: now, updatedAt: now })
    .where(and(
      eq(agentFailedTurns.agentId, agentId),
      eq(agentFailedTurns.state, "failed"),
      inArray(agentFailedTurns.failureClass, [...failureClasses]),
      isActiveFailedTurnRowSql(now, cutoff, autoResumeServerIds),
    ))
    .returning();

  if (updated.length === 0) return 0;
  for (const row of updated) {
    recordTraceEvent(AGENT_TURN_FAILED_BLOCKER_CLEARED_TRACE_EVENT, {
      agent_id: row.agentId,
      server_id: row.serverId,
      turn_id: row.turnId,
      failure_class: row.failureClass,
      partial_output: row.hasPartialOutput,
      targets_count: row.targets.length,
      age_ms: Math.max(0, now.getTime() - row.createdAt.getTime()),
    });
  }
  const agent = await agentService.getAgent(agentId, true);
  if (!agent) return updated.length;
  const [managerDisplayName, hideHumansFromMembers] = await Promise.all([
    resolveManagerDisplayName(agent),
    isHumanDirectoryHidden(agent.serverId),
  ]);
  const { providerName, runtimeName } = resolveProviderAndRuntimeNames(agent);
  const authKind = resolveFailedTurnAuthKind(agent);

  for (const row of updated) {
    const fanoutTargets = await expandTargetsForFanout(row.targets);
    await publishPeerFanout({
      kind: "upsert",
      notice: {
        turnId: row.turnId,
        agentId: row.agentId,
        serverId: row.serverId,
        failureClass: row.failureClass,
        resetsAt: row.resetsAt ? row.resetsAt.toISOString() : null,
        partialOutput: row.hasPartialOutput,
        blockerClearedAt: row.blockerClearedAt ? row.blockerClearedAt.toISOString() : null,
        managerDisplayName,
        hideHumansFromMembers,
        providerName,
        runtimeName,
        authKind,
        createdAt: row.createdAt.toISOString(),
      },
      agentMeta: {
        creatorType: agent.creatorType,
        creatorId: agent.creatorId,
        assistantOwnerUserId: agent.assistantOwnerUserId,
      },
      storedTargets: row.targets.map((t) => ({ channelId: t.channelId, parentMessageId: t.parentMessageId })),
      targets: fanoutTargets,
    });
  }
  return updated.length;
}

/**
 * Reset-session rule (design v5 section 4 & 5):
 * Clears every failed-turn record of the agent EXCEPT active `InputTooLargeError`
 * records, which flip to Retry (`blockerClearedAt = now()`) on the fresh session.
 */
export async function handleAgentSessionResetFailedTurns(agentId: string, serverId?: string): Promise<void> {
  if (serverId && !await isFailedTurnNoticeEnabledForServer(serverId)) return;
  const db = getDb();
  const rows = await db
    .select()
    .from(agentFailedTurns)
    .where(eq(agentFailedTurns.agentId, agentId));
  if (rows.length === 0) return;

  const toClear = rows.filter((row) => row.failureClass !== "InputTooLargeError");
  const hasInputTooLarge = rows.some((row) => row.failureClass === "InputTooLargeError");

  if (toClear.length > 0) {
    const turnIds = toClear.map((r) => r.turnId);
    const deleted = await db
      .delete(agentFailedTurns)
      .where(and(eq(agentFailedTurns.agentId, agentId), inArray(agentFailedTurns.turnId, turnIds)))
      .returning();
    const clearedAtMs = Date.now();
    for (const row of deleted) {
      recordFailedTurnClearedTrace({
        agentId: row.agentId,
        serverId: row.serverId,
        turnId: row.turnId,
        failureClass: row.failureClass,
        previousState: row.state,
        partialOutput: row.hasPartialOutput,
        blockerClearedAt: row.blockerClearedAt,
        createdAt: row.createdAt,
        reason: "reset_session",
        clearScope: "reset_session",
        removedTargetsCount: row.targets.length,
        remainingTargetsCount: 0,
        rowDeleted: true,
        nowMs: clearedAtMs,
      });
      const fanoutTargets = await expandTargetsForFanout(row.targets);
      await publishPeerFanout({
        kind: "cleared",
        agentId: row.agentId,
        turnId: row.turnId,
        reason: "reset_session",
        targets: fanoutTargets.map((t) => ({ localChannelId: t.localChannelId, parentMessageId: t.parentMessageId })),
      });
    }
  }

  if (hasInputTooLarge) {
    await markFailedTurnBlockerCleared(agentId, ["InputTooLargeError"], serverId);
  }
}

// ---------------------------------------------------------------------------
// Per-agent sliding-window Retry rate limiter (3 presses / 5 minutes)

type RateLimitReservation =
  | { allowed: true; token: string }
  | { allowed: false; retryAfterSeconds: number };

const RETRY_LIMIT_ACQUIRE_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local windowStart = now - tonumber(ARGV[2])
local maxCount = tonumber(ARGV[3])
local member = ARGV[4]
local ttlMs = tonumber(ARGV[2]) + 60000
redis.call('ZREMRANGEBYSCORE', key, '-inf', windowStart)
local count = redis.call('ZCARD', key)
if count >= maxCount then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldestScore = oldest[2] and tonumber(oldest[2]) or now
  return {0, oldestScore}
end
redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, ttlMs)
return {1, now}
`;

async function acquireAgentRetryRateLimitSlot(agentId: string, nowMs = Date.now()): Promise<RateLimitReservation> {
  const token = `${nowMs}:${randomUUID()}`;
  if (isRedisAvailable()) {
    try {
      const redis = getRedis();
      const key = `${RETRY_RATE_LIMIT_REDIS_KEY_PREFIX}${agentId}`;
      const res = await redis.eval(
        RETRY_LIMIT_ACQUIRE_LUA,
        1,
        key,
        String(nowMs),
        String(FAILED_TURN_RETRY_LIMIT_WINDOW_MS),
        String(FAILED_TURN_RETRY_LIMIT_MAX),
        token,
      ) as [number, number];
      if (Number(res?.[0]) === 1) return { allowed: true, token };
      const oldestMs = Number(res?.[1] ?? nowMs);
      const retryAfterSeconds = Math.max(1, Math.ceil((oldestMs + FAILED_TURN_RETRY_LIMIT_WINDOW_MS - nowMs) / 1000));
      return { allowed: false, retryAfterSeconds };
    } catch {
      // Fall through to local in-memory limiter if Redis transiently fails.
    }
  }

  const windowStart = nowMs - FAILED_TURN_RETRY_LIMIT_WINDOW_MS;
  const entries = (localRetryWindows.get(agentId) ?? []).filter((e) => e.ts > windowStart);
  if (entries.length >= FAILED_TURN_RETRY_LIMIT_MAX) {
    localRetryWindows.set(agentId, entries);
    const oldest = entries[0]!.ts;
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((oldest + FAILED_TURN_RETRY_LIMIT_WINDOW_MS - nowMs) / 1000)),
    };
  }
  entries.push({ id: token, ts: nowMs });
  localRetryWindows.set(agentId, entries);
  return { allowed: true, token };
}

async function releaseAgentRetryRateLimitSlot(agentId: string, token: string): Promise<void> {
  if (isRedisAvailable()) {
    try {
      await getRedis().zrem(`${RETRY_RATE_LIMIT_REDIS_KEY_PREFIX}${agentId}`, token);
    } catch {
      // Best effort.
    }
  }
  const entries = localRetryWindows.get(agentId);
  if (entries) {
    const next = entries.filter((e) => e.id !== token);
    if (next.length === 0) localRetryWindows.delete(agentId);
    else localRetryWindows.set(agentId, next);
  }
}

export type RetryFailedTurnResult =
  | { kind: "retrying"; turnId: string }
  | { kind: "already_retrying"; turnId: string }
  | { kind: "already_cleared"; turnId: string }
  | { kind: "feature_disabled" }
  | { kind: "forbidden"; code: string; error: string }
  | { kind: "not_found"; code: string; error: string }
  | { kind: "conflict"; code: string; error: string }
  | { kind: "rate_limited"; retryAfterSeconds: number }
  | { kind: "computer_offline" };

export type RetryDispatchFn = (input: {
  agentId: string;
  machineId: string | null;
  turnId: string;
  targets: FailedTurnTarget[];
  targetRefs?: string[];
  partialOutput: boolean;
  reason?: AgentRetryTurnReason;
}) => Promise<"dispatched" | "computer_offline" | "computer_upgrade_required">;

export type RetryCapabilityCheckFn = (machineId: string | null) => Promise<"ready" | "computer_offline" | "computer_upgrade_required">;

export type QuotaAutoResumeBudgetFailureReason =
  | "unattended_streak_cap"
  | "turn_cap"
  | "turn_cooldown"
  | "agent_30m_cap"
  | "redis_unavailable";

export interface QuotaAutoResumeBudgetReservation {
  agentId: string;
  turnId: string;
  windowToken: string;
  prevTurnAttempts: number;
  prevTurnLastAttemptMs: number;
  turnAttempts: number;
  streak: number;
  incrementedStreak: boolean;
}

export interface QuotaAutoResumeBudgetStore {
  acquire(agentId: string, turnId: string, nowMs: number): Promise<
    | { ok: true; reservation: QuotaAutoResumeBudgetReservation }
    | { ok: false; reason: QuotaAutoResumeBudgetFailureReason }
  >;
  rollback(reservation: QuotaAutoResumeBudgetReservation): Promise<void>;
  resetUnattendedStreak(agentId: string): Promise<void>;
}

export interface FailedTurnAutoResumeDeps {
  checkComputer: RetryCapabilityCheckFn;
  dispatchRetry: RetryDispatchFn;
  budgetStore?: QuotaAutoResumeBudgetStore;
  /** Optional delay scheduler for stagger (default: setTimeout). Tests may inject a synchronous or recording scheduler. */
  scheduleDelay?: (delayMs: number, fn: () => void) => void;
}

function quotaAutoResumeTurnKey(agentId: string, turnId: string): string {
  return `slock:agent:quota-auto-resume:{${agentId}}:turn:${turnId}`;
}

function quotaAutoResume30mKey(agentId: string): string {
  return `slock:agent:quota-auto-resume:{${agentId}}:30m`;
}

function quotaAutoResumeStreakKey(agentId: string): string {
  return `slock:agent:quota-auto-resume:{${agentId}}:streak`;
}

const QUOTA_AUTO_RESUME_ACQUIRE_LUA = `
local turnKey = KEYS[1]
local winKey = KEYS[2]
local streakKey = KEYS[3]
local now = tonumber(ARGV[1])
local winMs = tonumber(ARGV[2])
local max30m = tonumber(ARGV[3])
local maxPerTurn = tonumber(ARGV[4])
local turnCooldownMs = tonumber(ARGV[5])
local maxStreak = tonumber(ARGV[6])
local turnTtlMs = tonumber(ARGV[7])
local streakTtlMs = tonumber(ARGV[8])
local windowToken = ARGV[9]

local streak = tonumber(redis.call('GET', streakKey) or '0') or 0
local turnAttempts = tonumber(redis.call('HGET', turnKey, 'attempts') or '0') or 0
local lastAttemptMs = tonumber(redis.call('HGET', turnKey, 'lastAttemptMs') or '0') or 0

if turnAttempts == 0 and streak >= maxStreak then
  return {'unattended_streak_cap', turnAttempts, lastAttemptMs, streak, 0}
end
if turnAttempts >= maxPerTurn then
  return {'turn_cap', turnAttempts, lastAttemptMs, streak, 0}
end
if turnAttempts > 0 and (now - lastAttemptMs) < turnCooldownMs then
  return {'turn_cooldown', turnAttempts, lastAttemptMs, streak, 0}
end

redis.call('ZREMRANGEBYSCORE', winKey, '-inf', now - winMs)
local count30m = redis.call('ZCARD', winKey)
if count30m >= max30m then
  return {'agent_30m_cap', turnAttempts, lastAttemptMs, streak, 0}
end

local nextAttempts = turnAttempts + 1
redis.call('HSET', turnKey, 'attempts', nextAttempts, 'lastAttemptMs', now)
redis.call('PEXPIRE', turnKey, turnTtlMs)
redis.call('ZADD', winKey, now, windowToken)
redis.call('PEXPIRE', winKey, winMs)
local nextStreak = streak
local incrementedStreak = 0
if turnAttempts == 0 then
  nextStreak = streak + 1
  incrementedStreak = 1
  redis.call('SET', streakKey, nextStreak, 'PX', streakTtlMs)
end
return {'ok', turnAttempts, lastAttemptMs, nextStreak, incrementedStreak}
`;

const QUOTA_AUTO_RESUME_ROLLBACK_LUA = `
local turnKey = KEYS[1]
local winKey = KEYS[2]
local streakKey = KEYS[3]
local windowToken = ARGV[1]
local prevAttempts = tonumber(ARGV[2])
local prevLastAttemptMs = tonumber(ARGV[3])
local turnTtlMs = tonumber(ARGV[4])
local incrementedStreak = tonumber(ARGV[5])
local streakTtlMs = tonumber(ARGV[6])

redis.call('ZREM', winKey, windowToken)
if prevAttempts <= 0 then
  redis.call('DEL', turnKey)
else
  redis.call('HSET', turnKey, 'attempts', prevAttempts, 'lastAttemptMs', prevLastAttemptMs)
  redis.call('PEXPIRE', turnKey, turnTtlMs)
end
if incrementedStreak == 1 then
  local cur = tonumber(redis.call('GET', streakKey) or '0') or 0
  if cur <= 1 then
    redis.call('DEL', streakKey)
  else
    redis.call('SET', streakKey, cur - 1, 'PX', streakTtlMs)
  end
end
return 1
`;

/**
 * Fail-closed Redis budget store for automatic quota-reset continuation (#proj-runtime:#151):
 * - Enforces per-turn cap (2 attempts, 60s between attempts), per-agent 30m cap (2),
 *   and per-agent unattended consecutive-round cap (3 rounds across reset windows
 *   with no human message or manual Retry in between).
 * - If Redis is unavailable or any Redis read/write fails, fails CLOSED (`redis_unavailable`)
 *   so auto-resume never runs unbounded and the DB row stays untouched.
 */
const defaultRedisQuotaAutoResumeBudgetStore: QuotaAutoResumeBudgetStore = {
  async acquire(agentId, turnId, nowMs) {
    if (!isRedisAvailable()) {
      return { ok: false, reason: "redis_unavailable" };
    }
    const windowToken = `${nowMs}:${randomUUID()}`;
    try {
      const redis = getRedis();
      const res = await redis.eval(
        QUOTA_AUTO_RESUME_ACQUIRE_LUA,
        3,
        quotaAutoResumeTurnKey(agentId, turnId),
        quotaAutoResume30mKey(agentId),
        quotaAutoResumeStreakKey(agentId),
        String(nowMs),
        String(QUOTA_AUTO_RESUME_30M_WINDOW_MS),
        String(QUOTA_AUTO_RESUME_30M_MAX),
        String(QUOTA_AUTO_RESUME_MAX_PER_TURN),
        String(QUOTA_AUTO_RESUME_TURN_COOLDOWN_MS),
        String(QUOTA_AUTO_RESUME_MAX_UNATTENDED_STREAK),
        String(FAILED_TURN_NOTICE_TTL_MS),
        String(QUOTA_AUTO_RESUME_STREAK_TTL_MS),
        windowToken,
      ) as [string, number, number, number, number];
      const status = String(res?.[0] ?? "");
      if (status === "ok") {
        const prevTurnAttempts = Number(res?.[1] ?? 0);
        const prevTurnLastAttemptMs = Number(res?.[2] ?? 0);
        const streak = Number(res?.[3] ?? 1);
        const incrementedStreak = Number(res?.[4] ?? 0) === 1;
        return {
          ok: true,
          reservation: {
            agentId,
            turnId,
            windowToken,
            prevTurnAttempts,
            prevTurnLastAttemptMs,
            turnAttempts: prevTurnAttempts + 1,
            streak,
            incrementedStreak,
          },
        };
      }
      if (
        status === "unattended_streak_cap"
        || status === "turn_cap"
        || status === "turn_cooldown"
        || status === "agent_30m_cap"
      ) {
        return { ok: false, reason: status };
      }
      return { ok: false, reason: "redis_unavailable" };
    } catch {
      return { ok: false, reason: "redis_unavailable" };
    }
  },
  async rollback(reservation) {
    if (!isRedisAvailable()) return;
    try {
      const redis = getRedis();
      await redis.eval(
        QUOTA_AUTO_RESUME_ROLLBACK_LUA,
        3,
        quotaAutoResumeTurnKey(reservation.agentId, reservation.turnId),
        quotaAutoResume30mKey(reservation.agentId),
        quotaAutoResumeStreakKey(reservation.agentId),
        reservation.windowToken,
        String(reservation.prevTurnAttempts),
        String(reservation.prevTurnLastAttemptMs),
        String(FAILED_TURN_NOTICE_TTL_MS),
        reservation.incrementedStreak ? "1" : "0",
        String(QUOTA_AUTO_RESUME_STREAK_TTL_MS),
      );
    } catch {
      // Best-effort rollback; row was already reverted in Postgres.
    }
  },
  async resetUnattendedStreak(agentId) {
    if (!isRedisAvailable()) return;
    try {
      await getRedis().del(quotaAutoResumeStreakKey(agentId));
    } catch {
      // Best-effort reset.
    }
  },
};

let activeQuotaAutoResumeBudgetStore: QuotaAutoResumeBudgetStore = defaultRedisQuotaAutoResumeBudgetStore;

/** Override the quota auto-resume budget store in tests (pass `null` to restore fail-closed Redis default). */
export function __setQuotaAutoResumeBudgetStoreForTests(store: QuotaAutoResumeBudgetStore | null): void {
  activeQuotaAutoResumeBudgetStore = store ?? defaultRedisQuotaAutoResumeBudgetStore;
}

/** Deterministic in-memory mirror of the Redis budget Lua semantics for unit/DB tests without Redis. */
export function __createInMemoryQuotaAutoResumeBudgetStoreForTests(): QuotaAutoResumeBudgetStore {
  const turns = new Map<string, { attempts: number; lastAttemptMs: number }>();
  const windows = new Map<string, Array<{ token: string; ts: number }>>();
  const streaks = new Map<string, number>();
  return {
    async acquire(agentId, turnId, nowMs) {
      const tKey = `${agentId}:${turnId}`;
      const turn = turns.get(tKey) ?? { attempts: 0, lastAttemptMs: 0 };
      const streak = streaks.get(agentId) ?? 0;
      if (turn.attempts === 0 && streak >= QUOTA_AUTO_RESUME_MAX_UNATTENDED_STREAK) {
        return { ok: false, reason: "unattended_streak_cap" };
      }
      if (turn.attempts >= QUOTA_AUTO_RESUME_MAX_PER_TURN) {
        return { ok: false, reason: "turn_cap" };
      }
      if (turn.attempts > 0 && nowMs - turn.lastAttemptMs < QUOTA_AUTO_RESUME_TURN_COOLDOWN_MS) {
        return { ok: false, reason: "turn_cooldown" };
      }
      const win = (windows.get(agentId) ?? []).filter((e) => e.ts > nowMs - QUOTA_AUTO_RESUME_30M_WINDOW_MS);
      if (win.length >= QUOTA_AUTO_RESUME_30M_MAX) {
        windows.set(agentId, win);
        return { ok: false, reason: "agent_30m_cap" };
      }
      const windowToken = `${nowMs}:${randomUUID()}`;
      win.push({ token: windowToken, ts: nowMs });
      windows.set(agentId, win);
      turns.set(tKey, { attempts: turn.attempts + 1, lastAttemptMs: nowMs });
      const incrementedStreak = turn.attempts === 0;
      const nextStreak = incrementedStreak ? streak + 1 : streak;
      if (incrementedStreak) streaks.set(agentId, nextStreak);
      return {
        ok: true,
        reservation: {
          agentId,
          turnId,
          windowToken,
          prevTurnAttempts: turn.attempts,
          prevTurnLastAttemptMs: turn.lastAttemptMs,
          turnAttempts: turn.attempts + 1,
          streak: nextStreak,
          incrementedStreak,
        },
      };
    },
    async rollback(reservation) {
      const tKey = `${reservation.agentId}:${reservation.turnId}`;
      const win = (windows.get(reservation.agentId) ?? []).filter((e) => e.token !== reservation.windowToken);
      if (win.length === 0) windows.delete(reservation.agentId);
      else windows.set(reservation.agentId, win);
      if (reservation.prevTurnAttempts <= 0) turns.delete(tKey);
      else turns.set(tKey, { attempts: reservation.prevTurnAttempts, lastAttemptMs: reservation.prevTurnLastAttemptMs });
      if (reservation.incrementedStreak) {
        const cur = streaks.get(reservation.agentId) ?? 0;
        if (cur <= 1) streaks.delete(reservation.agentId);
        else streaks.set(reservation.agentId, cur - 1);
      }
    },
    async resetUnattendedStreak(agentId) {
      streaks.delete(agentId);
    },
  };
}

/** Reset an agent's unattended consecutive auto-resume streak (on human message or manual Retry). */
export async function resetQuotaAutoResumeUnattendedStreak(agentId: string): Promise<void> {
  await activeQuotaAutoResumeBudgetStore.resetUnattendedStreak(agentId);
}

/**
 * Idempotent manual Retry for a failed turn (design v5/v6 section 5):
 * 1. Verifies feature flag, caller post permission (`canUserPostToChannel`),
 *    agent post permission (`canAgentPostToChannel`), and target membership.
 * 2. On multi-target turns, requires either that the caller is the agent's manager
 *    (same server + `editAgents`/creator/owner) OR passes `canUserPostToChannel`
 *    in EVERY stored target; otherwise refuses with 403 `retry_needs_manager`
 *    BEFORE rate limit and CAS.
 * 3. Treats stale `retrying` rows (> `FAILED_TURN_RETRYING_STALE_MS`) as retryable again.
 * 4. Verifies retryability, Computer online & capability, and 3/5m rate limit BEFORE CAS.
 * 5. Runs atomic compare-and-set in Postgres, broadcasts `agent:turn_failed_cleared`,
 *    and dispatches `agent:retry_turn` to the daemon.
 */
export async function retryAgentFailedTurn(input: {
  agentId: string;
  turnId: string;
  channelId: string;
  parentMessageId: string | null;
  userId: string;
  callerServerId: string;
  callerRole: ServerRole | null;
  checkComputer: RetryCapabilityCheckFn;
  dispatchRetry: RetryDispatchFn;
  nowMs?: number;
}): Promise<RetryFailedTurnResult> {
  const nowMs = input.nowMs ?? Date.now();
  const agent = await agentService.getAgent(input.agentId, true);
  if (!agent || agent.deletedAt) {
    return { kind: "not_found", code: "agent_not_found", error: "Agent not found" };
  }

  if (!await isFailedTurnNoticeEnabledForServer(agent.serverId)) {
    return { kind: "feature_disabled" };
  }

  // 1. Caller post permission in the clicked conversation.
  const canUserPost = await channelService.canUserPostToChannel(input.channelId, input.userId);
  if (!canUserPost) {
    return { kind: "forbidden", code: "channel_post_forbidden", error: "You cannot post in this conversation" };
  }

  // 2. Agent can still post in that conversation (resolving its local projection on agent.serverId for joint channels).
  let agentPostChannelId = input.channelId;
  const clickedChannel = await channelService.getChannel(input.channelId);
  if (clickedChannel && clickedChannel.serverId !== agent.serverId) {
    const projections = await channelService.getActiveJointChannelProjectionsByLocalChannel(input.channelId);
    const agentProj = projections.find((p) => p.serverId === agent.serverId);
    if (!agentProj) {
      return { kind: "not_found", code: "agent_not_found", error: "Agent not found" };
    }
    agentPostChannelId = agentProj.localChannelId;
  }
  const canAgentPost = await channelService.canAgentPostToChannel(agentPostChannelId, agent.id);
  if (!canAgentPost) {
    return { kind: "conflict", code: "agent_cannot_post", error: "Agent can no longer post in this conversation" };
  }

  // 3. Load current active row (within 24h TTL and not an elapsed quota reset).
  const db = getDb();
  const now = new Date(nowMs);
  const cutoff = new Date(nowMs - FAILED_TURN_NOTICE_TTL_MS);
  const staleRetryingCutoff = new Date(nowMs - FAILED_TURN_RETRYING_STALE_MS);
  const autoResumeServerIds = await isQuotaResetAutoResumeEnabledForServer(agent.serverId) ? [agent.serverId] : [];
  const [existing] = await db
    .select()
    .from(agentFailedTurns)
    .where(and(
      eq(agentFailedTurns.agentId, agent.id),
      eq(agentFailedTurns.turnId, input.turnId),
      isActiveFailedTurnRowSql(now, cutoff, autoResumeServerIds),
    ))
    .limit(1);

  if (!existing) {
    return { kind: "already_cleared", turnId: input.turnId };
  }

  // Verify the clicked conversation is actually in this failed turn's targets
  // (accounting for mirrored joint-channel local projections).
  const equivalentChannelIds = await resolveEquivalentChannelIds(input.channelId);
  const matchesTarget = existing.targets.some((t) => (
    equivalentChannelIds.has(t.channelId)
    && (t.parentMessageId ?? null) === input.parentMessageId
  ));
  if (!matchesTarget) {
    return { kind: "forbidden", code: "target_mismatch", error: "Failed turn does not belong to this conversation" };
  }

  // 3b. Multi-target rule: must be the agent's manager OR able to post in every stored target.
  const viewerKind = classifyViewerForAgent(
    input.callerServerId,
    input.callerRole,
    input.userId,
    agent.serverId,
    {
      creatorType: agent.creatorType,
      creatorId: agent.creatorId,
      assistantOwnerUserId: agent.assistantOwnerUserId,
    },
  );
  if (existing.targets.length > 1 && viewerKind !== "manager") {
    const canPostAll = await userCanPostInAllTargetsForServer(existing.targets, input.callerServerId, input.userId);
    if (!canPostAll) {
      return {
        kind: "forbidden",
        code: "retry_needs_manager",
        error: "Only this agent's manager can retry a turn spanning conversations you cannot post in",
      };
    }
  }

  const isFreshlyRetrying = existing.state === "retrying"
    && existing.retryDispatchedAt !== null
    && existing.retryDispatchedAt.getTime() > staleRetryingCutoff.getTime();
  if (isFreshlyRetrying) {
    return { kind: "already_retrying", turnId: input.turnId };
  }

  // 4. Verify retryability (non-retryable active blocker -> 409).
  const allowElapsedQuotaRetry = autoResumeServerIds.length > 0 && isQuotaAutoResumeEligible(existing);
  if (!isFailedTurnRetryPermitted({
    failureClass: existing.failureClass,
    resetsAt: existing.resetsAt,
    blockerClearedAt: existing.blockerClearedAt,
    allowElapsedQuotaRetry,
  }, nowMs)) {
    return { kind: "conflict", code: "retry_not_permitted", error: "Retry is not available until the underlying issue is resolved" };
  }

  // 5. Verify Computer online & capable BEFORE transitioning row state.
  const computerState = await input.checkComputer(agent.machineId);
  if (computerState === "computer_offline") {
    return { kind: "computer_offline" };
  }
  if (computerState === "computer_upgrade_required") {
    return { kind: "conflict", code: "computer_upgrade_required", error: "Agent's Computer does not support failed turn retry" };
  }

  // 6. Enforce per-agent 3/5m sliding-window rate limit BEFORE transitioning state.
  const reservation = await acquireAgentRetryRateLimitSlot(agent.id, nowMs);
  if (!reservation.allowed) {
    return { kind: "rate_limited", retryAfterSeconds: reservation.retryAfterSeconds };
  }

  // 7. Atomic Postgres compare-and-set (claims `failed`, or stale `retrying` past FAILED_TURN_RETRYING_STALE_MS).
  const [claimed] = await db
    .update(agentFailedTurns)
    .set({
      state: "retrying",
      retryDispatchedAt: now,
      updatedAt: now,
    })
    .where(and(
      eq(agentFailedTurns.agentId, agent.id),
      eq(agentFailedTurns.turnId, input.turnId),
      isActiveFailedTurnRowSql(now, cutoff, autoResumeServerIds),
      or(
        eq(agentFailedTurns.state, "failed"),
        and(eq(agentFailedTurns.state, "retrying"), lte(agentFailedTurns.retryDispatchedAt, staleRetryingCutoff)),
      ),
    ))
    .returning();

  if (!claimed) {
    await releaseAgentRetryRateLimitSlot(agent.id, reservation.token);
    const [latest] = await db
      .select({ state: agentFailedTurns.state })
      .from(agentFailedTurns)
      .where(and(eq(agentFailedTurns.agentId, agent.id), eq(agentFailedTurns.turnId, input.turnId)))
      .limit(1);
    if (latest?.state === "retrying") {
      return { kind: "already_retrying", turnId: input.turnId };
    }
    return { kind: "already_cleared", turnId: input.turnId };
  }

  // Resolve agent-facing conversation refs (`#channel`, `#channel:shortid`, `dm:@peer`) on the fly for the retry prompt.
  const targetRefs: string[] = [];
  const seenRefs = new Set<string>();
  for (const target of claimed.targets) {
    const baseRef = await channelService.resolveAgentFacingChannelRef(agent.serverId, agent.id, target.channelId);
    if (!baseRef) continue;
    const ref = target.parentMessageId ? `${baseRef}:${target.parentMessageId.slice(0, 8)}` : baseRef;
    if (!seenRefs.has(ref)) {
      seenRefs.add(ref);
      targetRefs.push(ref);
    }
  }

  // 8. Dispatch `agent:retry_turn` to the daemon. If Computer dropped in the narrow window, roll back state so notice stays visible.
  const dispatchOutcome = await input.dispatchRetry({
    agentId: agent.id,
    machineId: agent.machineId,
    turnId: claimed.turnId,
    targets: claimed.targets,
    ...(targetRefs.length > 0 ? { targetRefs } : {}),
    partialOutput: claimed.hasPartialOutput,
  });

  if (dispatchOutcome !== "dispatched") {
    await releaseAgentRetryRateLimitSlot(agent.id, reservation.token);
    await db
      .update(agentFailedTurns)
      .set({ state: "failed", retryDispatchedAt: null, updatedAt: new Date() })
      .where(and(eq(agentFailedTurns.agentId, agent.id), eq(agentFailedTurns.turnId, claimed.turnId)));
    if (dispatchOutcome === "computer_offline") return { kind: "computer_offline" };
    return { kind: "conflict", code: "computer_upgrade_required", error: "Agent's Computer does not support failed turn retry" };
  }

  // 9. Reset unattended auto-resume streak (human intervened), record clear trace, and broadcast `agent:turn_failed_cleared`.
  void resetQuotaAutoResumeUnattendedStreak(claimed.agentId);
  recordFailedTurnClearedTrace({
    agentId: claimed.agentId,
    serverId: claimed.serverId,
    turnId: claimed.turnId,
    failureClass: claimed.failureClass,
    previousState: existing.state,
    partialOutput: claimed.hasPartialOutput,
    blockerClearedAt: claimed.blockerClearedAt,
    createdAt: claimed.createdAt,
    reason: "retrying",
    clearScope: "retry",
    removedTargetsCount: claimed.targets.length,
    remainingTargetsCount: 0,
    rowDeleted: false,
    nowMs,
  });
  const fanoutTargets = await expandTargetsForFanout(claimed.targets);
  await publishPeerFanout({
    kind: "cleared",
    agentId: claimed.agentId,
    turnId: claimed.turnId,
    reason: "retrying",
    targets: fanoutTargets.map((t) => ({ localChannelId: t.localChannelId, parentMessageId: t.parentMessageId })),
  });

  return { kind: "retrying", turnId: claimed.turnId };
}

/** Validate an untrusted daemon `agent:retry_turn_started` ack frame. */
export function parseAgentRetryTurnStartedFrame(raw: unknown): {
  agentId: string;
  turnId: string;
  launchId?: string;
} | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.type !== "agent:retry_turn_started") return null;
  if (!isUuid(r.agentId) || !isUuid(r.turnId)) return null;
  const launchId = typeof r.launchId === "string" && r.launchId.trim().length > 0 ? r.launchId.trim() : undefined;
  return { agentId: r.agentId, turnId: r.turnId, ...(launchId ? { launchId } : {}) };
}

/**
 * Acknowledge that the daemon started (or is already running) the retried turn
 * for `(agentId, turnId)`. Deletes the `retrying` row immediately so the 3-minute
 * stale-retrying window only covers lost dispatches, never healthy long-running retries.
 * Returns immediately with 0 DB work when `failed_turn_notice` is off for `serverId`.
 */
export async function ackAgentFailedTurnRetryStarted(input: {
  agentId: string;
  turnId: string;
  serverId: string;
}): Promise<boolean> {
  if (!await isFailedTurnNoticeEnabledForServer(input.serverId)) return false;
  const db = getDb();
  const deleted = await db
    .delete(agentFailedTurns)
    .where(and(
      eq(agentFailedTurns.agentId, input.agentId),
      eq(agentFailedTurns.turnId, input.turnId),
      eq(agentFailedTurns.state, "retrying"),
    ))
    .returning({ turnId: agentFailedTurns.turnId });
  return deleted.length > 0;
}

async function deleteExpiredFailedTurnRow(
  row: { agentId: string; turnId: string },
  now: Date,
  cutoff: Date,
  nowMs: number,
  extraCondition?: ReturnType<typeof and>,
): Promise<number> {
  const db = getDb();
  const res = await db
    .delete(agentFailedTurns)
    .where(and(
      eq(agentFailedTurns.agentId, row.agentId),
      eq(agentFailedTurns.turnId, row.turnId),
      extraCondition ?? or(
        lt(agentFailedTurns.createdAt, cutoff),
        and(
          eq(agentFailedTurns.failureClass, "quota_exhausted"),
          isNull(agentFailedTurns.blockerClearedAt),
          lte(agentFailedTurns.resetsAt, now),
        ),
      ),
    ))
    .returning({
      agentId: agentFailedTurns.agentId,
      serverId: agentFailedTurns.serverId,
      turnId: agentFailedTurns.turnId,
      failureClass: agentFailedTurns.failureClass,
      state: agentFailedTurns.state,
      hasPartialOutput: agentFailedTurns.hasPartialOutput,
      blockerClearedAt: agentFailedTurns.blockerClearedAt,
      resetsAt: agentFailedTurns.resetsAt,
      createdAt: agentFailedTurns.createdAt,
      targets: agentFailedTurns.targets,
    });
  for (const deletedRow of res) {
    const clearScope: FailedTurnClearScope = isFailedTurnQuotaResetElapsed({
      failureClass: deletedRow.failureClass,
      resetsAt: deletedRow.resetsAt,
      blockerClearedAt: deletedRow.blockerClearedAt,
    }, nowMs)
      ? "quota_reset_elapsed"
      : "ttl_sweep";
    recordFailedTurnClearedTrace({
      agentId: deletedRow.agentId,
      serverId: deletedRow.serverId,
      turnId: deletedRow.turnId,
      failureClass: deletedRow.failureClass,
      previousState: deletedRow.state,
      partialOutput: deletedRow.hasPartialOutput,
      blockerClearedAt: deletedRow.blockerClearedAt,
      createdAt: deletedRow.createdAt,
      reason: "expired",
      clearScope,
      removedTargetsCount: deletedRow.targets.length,
      remainingTargetsCount: 0,
      rowDeleted: true,
      nowMs,
    });
    const fanoutTargets = await expandTargetsForFanout(deletedRow.targets);
    await publishPeerFanout({
      kind: "cleared",
      agentId: deletedRow.agentId,
      turnId: deletedRow.turnId,
      reason: "expired",
      targets: fanoutTargets.map((t) => ({ localChannelId: t.localChannelId, parentMessageId: t.parentMessageId })),
    });
  }
  return res.length;
}

/**
 * Transition an auto-resume-capped `quota_exhausted` row to manual Retry
 * (`blockerClearedAt = now`, `state = "failed"`, `retryDispatchedAt = null`)
 * and fan out the updated notice so viewers see a manual Retry button instead
 * of an endless automatic-resume loop (#proj-runtime:#151).
 */
async function transitionQuotaRowToManualRetry(
  row: { agentId: string; turnId: string; serverId: string },
  agent: {
    id: string;
    serverId: string;
    runtime: string | null;
    runtimeConfig: unknown;
    envVars?: unknown;
    creatorType: "user" | "agent" | null;
    creatorId: string | null;
    assistantOwnerUserId: string | null;
  },
  now: Date,
): Promise<boolean> {
  const db = getDb();
  const [updated] = await db
    .update(agentFailedTurns)
    .set({
      blockerClearedAt: now,
      state: "failed",
      retryDispatchedAt: null,
      updatedAt: now,
    })
    .where(and(
      eq(agentFailedTurns.agentId, row.agentId),
      eq(agentFailedTurns.turnId, row.turnId),
      eq(agentFailedTurns.failureClass, "quota_exhausted"),
      isNull(agentFailedTurns.blockerClearedAt),
    ))
    .returning();
  if (!updated) return false;

  const [managerDisplayName, hideHumansFromMembers] = await Promise.all([
    resolveManagerDisplayName(agent),
    isHumanDirectoryHidden(agent.serverId),
  ]);
  const { providerName, runtimeName } = resolveProviderAndRuntimeNames(agent);
  const authKind = resolveFailedTurnAuthKind(agent);
  const fanoutTargets = await expandTargetsForFanout(updated.targets);
  await publishPeerFanout({
    kind: "upsert",
    notice: {
      turnId: updated.turnId,
      agentId: updated.agentId,
      serverId: updated.serverId,
      failureClass: updated.failureClass,
      resetsAt: updated.resetsAt ? updated.resetsAt.toISOString() : null,
      partialOutput: updated.hasPartialOutput,
      blockerClearedAt: updated.blockerClearedAt ? updated.blockerClearedAt.toISOString() : null,
      managerDisplayName,
      hideHumansFromMembers,
      providerName,
      runtimeName,
      authKind,
      createdAt: updated.createdAt.toISOString(),
    },
    agentMeta: {
      creatorType: agent.creatorType,
      creatorId: agent.creatorId,
      assistantOwnerUserId: agent.assistantOwnerUserId,
    },
    storedTargets: updated.targets.map((t) => ({ channelId: t.channelId, parentMessageId: t.parentMessageId })),
    targets: fanoutTargets,
  });
  return true;
}

async function attemptQuotaAutoResumeForRow(
  candidate: {
    agentId: string;
    serverId: string;
    turnId: string;
    state: "failed" | "retrying";
    resetsAt: Date | null;
    createdAt: Date;
    retryDispatchedAt: Date | null;
  },
  deps: FailedTurnAutoResumeDeps,
  nowMs: number,
): Promise<boolean> {
  const now = new Date(nowMs);
  const cutoff = new Date(nowMs - FAILED_TURN_NOTICE_TTL_MS);
  const staleRetryingCutoff = new Date(nowMs - FAILED_TURN_RETRYING_STALE_MS);

  const agent = await agentService.getAgent(candidate.agentId, true);
  if (!agent || agent.deletedAt || agent.status !== "active") {
    await deleteExpiredFailedTurnRow(candidate, now, cutoff, nowMs);
    recordTraceEvent(AGENT_QUOTA_AUTO_RESUME_TRACE_EVENT, {
      agent_id: candidate.agentId,
      server_id: candidate.serverId,
      turn_id: candidate.turnId,
      outcome: "skipped_inactive_agent",
    });
    return false;
  }

  const computerState = await deps.checkComputer(agent.machineId);
  if (computerState === "computer_offline") {
    recordWaitingComputerOfflineOnce(agent.id, agent.serverId, candidate.turnId);
    return false;
  }
  clearLoggedOfflineAutoResumeTurn(agent.id, candidate.turnId);
  if (computerState === "computer_upgrade_required") {
    await deleteExpiredFailedTurnRow(candidate, now, cutoff, nowMs);
    recordTraceEvent(AGENT_QUOTA_AUTO_RESUME_TRACE_EVENT, {
      agent_id: agent.id,
      server_id: agent.serverId,
      turn_id: candidate.turnId,
      outcome: "skipped_computer_upgrade_required",
    });
    return false;
  }

  const budgetStore = deps.budgetStore ?? activeQuotaAutoResumeBudgetStore;
  const budget = await budgetStore.acquire(agent.id, candidate.turnId, nowMs);
  if (!budget.ok) {
    if (budget.reason === "unattended_streak_cap" || budget.reason === "turn_cap") {
      await transitionQuotaRowToManualRetry(candidate, agent, now);
    }
    recordTraceEvent(AGENT_QUOTA_AUTO_RESUME_TRACE_EVENT, {
      agent_id: agent.id,
      server_id: agent.serverId,
      turn_id: candidate.turnId,
      outcome: budget.reason,
    });
    return false;
  }

  // Atomic Postgres CAS: claim `failed`, or stale `retrying` past FAILED_TURN_RETRYING_STALE_MS.
  const db = getDb();
  const [claimed] = await db
    .update(agentFailedTurns)
    .set({
      state: "retrying",
      retryDispatchedAt: now,
      updatedAt: now,
    })
    .where(and(
      eq(agentFailedTurns.agentId, agent.id),
      eq(agentFailedTurns.turnId, candidate.turnId),
      gt(agentFailedTurns.createdAt, cutoff),
      eq(agentFailedTurns.failureClass, "quota_exhausted"),
      isNull(agentFailedTurns.blockerClearedAt),
      or(
        eq(agentFailedTurns.state, "failed"),
        and(eq(agentFailedTurns.state, "retrying"), lte(agentFailedTurns.retryDispatchedAt, staleRetryingCutoff)),
      ),
    ))
    .returning();

  if (!claimed) {
    await budgetStore.rollback(budget.reservation);
    return false;
  }

  const targetRefs: string[] = [];
  const seenRefs = new Set<string>();
  for (const target of claimed.targets) {
    const baseRef = await channelService.resolveAgentFacingChannelRef(agent.serverId, agent.id, target.channelId);
    if (!baseRef) continue;
    const ref = target.parentMessageId ? `${baseRef}:${target.parentMessageId.slice(0, 8)}` : baseRef;
    if (!seenRefs.has(ref)) {
      seenRefs.add(ref);
      targetRefs.push(ref);
    }
  }

  let dispatchOutcome: "dispatched" | "computer_offline" | "computer_upgrade_required" = "computer_offline";
  try {
    dispatchOutcome = await deps.dispatchRetry({
      agentId: agent.id,
      machineId: agent.machineId,
      turnId: claimed.turnId,
      targets: claimed.targets,
      ...(targetRefs.length > 0 ? { targetRefs } : {}),
      partialOutput: claimed.hasPartialOutput,
      reason: "quota_reset",
    });
  } catch (err) {
    console.warn(`[failed-turn] quota auto-resume dispatch threw for ${agent.id}:`, serializeErrorForLog(err));
    dispatchOutcome = "computer_offline";
  }

  if (dispatchOutcome !== "dispatched") {
    // Computer checked ready before dispatch, so a failed dispatch (e.g. startAgent
    // returned `skipped` for crash-loop / retired runtime / revoked access, or socket
    // send threw) MUST stay counted against the per-turn attempt budget so we never
    // retry every minute for 24 hours. On the final attempt, flip immediately to manual Retry.
    if (budget.reservation.turnAttempts >= QUOTA_AUTO_RESUME_MAX_PER_TURN) {
      await transitionQuotaRowToManualRetry(candidate, agent, now);
    } else {
      await db
        .update(agentFailedTurns)
        .set({ state: "failed", retryDispatchedAt: null, updatedAt: new Date() })
        .where(and(
          eq(agentFailedTurns.agentId, agent.id),
          eq(agentFailedTurns.turnId, claimed.turnId),
          eq(agentFailedTurns.state, "retrying"),
        ));
    }
    recordTraceEvent(AGENT_QUOTA_AUTO_RESUME_TRACE_EVENT, {
      agent_id: agent.id,
      server_id: agent.serverId,
      turn_id: claimed.turnId,
      outcome: budget.reservation.turnAttempts >= QUOTA_AUTO_RESUME_MAX_PER_TURN
        ? "dispatch_failed_manual_retry"
        : "dispatch_failed_reverted",
      dispatch_outcome: dispatchOutcome,
      turn_attempts: budget.reservation.turnAttempts,
    });
    return false;
  }

  recordTraceEvent(AGENT_QUOTA_AUTO_RESUME_TRACE_EVENT, {
    agent_id: agent.id,
    server_id: agent.serverId,
    turn_id: claimed.turnId,
    outcome: "dispatched",
    turn_attempts: budget.reservation.turnAttempts,
    unattended_streak: budget.reservation.streak,
    stale_retrying_recovered: candidate.state === "retrying",
  });
  recordFailedTurnClearedTrace({
    agentId: claimed.agentId,
    serverId: claimed.serverId,
    turnId: claimed.turnId,
    failureClass: claimed.failureClass,
    previousState: candidate.state,
    partialOutput: claimed.hasPartialOutput,
    blockerClearedAt: claimed.blockerClearedAt,
    createdAt: claimed.createdAt,
    reason: "retrying",
    clearScope: "quota_auto_resume",
    removedTargetsCount: claimed.targets.length,
    remainingTargetsCount: 0,
    rowDeleted: false,
    nowMs,
  });
  const fanoutTargets = await expandTargetsForFanout(claimed.targets);
  await publishPeerFanout({
    kind: "cleared",
    agentId: claimed.agentId,
    turnId: claimed.turnId,
    reason: "retrying",
    targets: fanoutTargets.map((t) => ({ localChannelId: t.localChannelId, parentMessageId: t.parentMessageId })),
  });
  return true;
}

async function processDueQuotaAutoResumeRows(
  dueRows: ReadonlyArray<{
    agentId: string;
    serverId: string;
    turnId: string;
    state: "failed" | "retrying";
    resetsAt: Date | null;
    createdAt: Date;
    retryDispatchedAt: Date | null;
    machineId: string | null;
    runtime: string | null;
  }>,
  deps: FailedTurnAutoResumeDeps,
  nowMs: number,
): Promise<number> {
  const computerStateCache = new Map<string, "ready" | "computer_offline" | "computer_upgrade_required">();
  const groupCounts = new Map<string, number>();
  let dispatched = 0;

  for (const row of dueRows) {
    const machineKey = row.machineId ?? "";
    let computerState = computerStateCache.get(machineKey);
    if (computerState === undefined) {
      computerState = await deps.checkComputer(row.machineId);
      computerStateCache.set(machineKey, computerState);
    }
    if (computerState === "computer_offline") {
      recordWaitingComputerOfflineOnce(row.agentId, row.serverId, row.turnId);
      continue;
    }
    if (computerState === "computer_upgrade_required") {
      await attemptQuotaAutoResumeForRow(row, deps, nowMs);
      continue;
    }

    const groupKey = `${machineKey}:${row.runtime ?? ""}`;
    const staggerIndex = groupCounts.get(groupKey) ?? 0;
    groupCounts.set(groupKey, staggerIndex + 1);
    const delayMs = Math.min(staggerIndex * QUOTA_AUTO_RESUME_STAGGER_MS, QUOTA_AUTO_RESUME_MAX_STAGGER_DELAY_MS);
    if (delayMs === 0) {
      if (await attemptQuotaAutoResumeForRow(row, deps, nowMs)) dispatched += 1;
    } else if (deps.scheduleDelay) {
      deps.scheduleDelay(delayMs, () => {
        void attemptQuotaAutoResumeForRow(row, deps, nowMs + delayMs).catch((err) => {
          console.warn(`[failed-turn] staggered quota auto-resume failed for ${row.agentId}:`, serializeErrorForLog(err));
        });
      });
    } else {
      const timer = setTimeout(() => {
        void attemptQuotaAutoResumeForRow(row, deps, Date.now()).catch((err) => {
          console.warn(`[failed-turn] staggered quota auto-resume failed for ${row.agentId}:`, serializeErrorForLog(err));
        });
      }, delayMs);
      timer.unref?.();
    }
  }
  return dispatched;
}

/**
 * Trigger automatic quota-reset continuation for all eligible due rows belonging
 * to agents on `machineId` (called when a Computer reconnects / `machine:ready-accepted`,
 * so agents whose `resets_at` passed while the Computer was offline resume promptly).
 */
export async function triggerQuotaAutoResumeForMachine(
  machineId: string,
  deps: FailedTurnAutoResumeDeps,
  nowMs = Date.now(),
): Promise<number> {
  if (!isUuid(machineId)) return 0;
  const cutoff = new Date(nowMs - FAILED_TURN_NOTICE_TTL_MS);
  const skewCutoff = new Date(nowMs - QUOTA_AUTO_RESUME_SKEW_BUFFER_MS);
  const staleRetryingCutoff = new Date(nowMs - FAILED_TURN_RETRYING_STALE_MS);

  const db = getDb();
  const candidates = await db
    .select({
      agentId: agentFailedTurns.agentId,
      serverId: agentFailedTurns.serverId,
      turnId: agentFailedTurns.turnId,
      failureClass: agentFailedTurns.failureClass,
      state: agentFailedTurns.state,
      resetsAt: agentFailedTurns.resetsAt,
      blockerClearedAt: agentFailedTurns.blockerClearedAt,
      createdAt: agentFailedTurns.createdAt,
      retryDispatchedAt: agentFailedTurns.retryDispatchedAt,
      machineId: agents.machineId,
      runtime: agents.runtime,
    })
    .from(agentFailedTurns)
    .innerJoin(agents, eq(agents.id, agentFailedTurns.agentId))
    .where(and(
      eq(agents.machineId, machineId),
      isNull(agents.deletedAt),
      eq(agents.status, "active"),
      gt(agentFailedTurns.createdAt, cutoff),
      eq(agentFailedTurns.failureClass, "quota_exhausted"),
      isNull(agentFailedTurns.blockerClearedAt),
      lte(agentFailedTurns.resetsAt, skewCutoff),
      or(
        eq(agentFailedTurns.state, "failed"),
        and(eq(agentFailedTurns.state, "retrying"), lte(agentFailedTurns.retryDispatchedAt, staleRetryingCutoff)),
      ),
    ))
    .limit(SWEEP_BATCH_LIMIT);

  if (candidates.length === 0) return 0;

  const flagCache = new Map<string, boolean>();
  const dueRows: Array<{
    agentId: string;
    serverId: string;
    turnId: string;
    state: "failed" | "retrying";
    resetsAt: Date | null;
    createdAt: Date;
    retryDispatchedAt: Date | null;
    machineId: string | null;
    runtime: string | null;
  }> = [];

  for (const row of candidates) {
    if (!isQuotaAutoResumeEligible(row)) continue;
    let enabled = flagCache.get(row.serverId);
    if (enabled === undefined) {
      enabled = await isFailedTurnNoticeEnabledForServer(row.serverId)
        && await isQuotaResetAutoResumeEnabledForServer(row.serverId);
      flagCache.set(row.serverId, enabled);
    }
    if (!enabled) continue;
    dueRows.push(row);
  }
  if (dueRows.length === 0) return 0;
  return processDueQuotaAutoResumeRows(dueRows, deps, nowMs);
}

/**
 * Periodic sweeper for `agent_failed_turns`:
 * - Always deletes rows older than the 24h TTL (`clear_scope: "ttl_sweep"`).
 * - For `quota_exhausted` rows whose `resets_at` has elapsed without a manager blocker-clear:
 *   - Evaluates `quota_reset_auto_resume_v0` per row's `serverId`.
 *   - If OFF or the row is not auto-resume eligible (e.g. weekly limit > 24h TTL): deletes
 *     the row (`clear_scope: "quota_reset_elapsed"`) and broadcasts `reason: "expired"`.
 *   - If ON and eligible: keeps the row through the 15s skew buffer and offline Computer
 *     waits, recovers stale `retrying` rows past `FAILED_TURN_RETRYING_STALE_MS`, and
 *     dispatches `agent:retry_turn` (`reason: "quota_reset"`) with 5s same-machine/runtime
 *     stagger and fail-closed Redis caps.
 */
export async function sweepExpiredAgentFailedTurns(
  nowMs = Date.now(),
  autoResumeDeps?: FailedTurnAutoResumeDeps,
): Promise<number> {
  const now = new Date(nowMs);
  const cutoff = new Date(nowMs - FAILED_TURN_NOTICE_TTL_MS);
  const staleRetryingCutoff = new Date(nowMs - FAILED_TURN_RETRYING_STALE_MS);
  const db = getDb();
  const candidates = await db
    .select({
      agentId: agentFailedTurns.agentId,
      serverId: agentFailedTurns.serverId,
      turnId: agentFailedTurns.turnId,
      failureClass: agentFailedTurns.failureClass,
      state: agentFailedTurns.state,
      resetsAt: agentFailedTurns.resetsAt,
      blockerClearedAt: agentFailedTurns.blockerClearedAt,
      createdAt: agentFailedTurns.createdAt,
      retryDispatchedAt: agentFailedTurns.retryDispatchedAt,
      machineId: agents.machineId,
      runtime: agents.runtime,
    })
    .from(agentFailedTurns)
    .leftJoin(agents, eq(agents.id, agentFailedTurns.agentId))
    .where(or(
      lt(agentFailedTurns.createdAt, cutoff),
      and(
        eq(agentFailedTurns.failureClass, "quota_exhausted"),
        isNull(agentFailedTurns.blockerClearedAt),
        lte(agentFailedTurns.resetsAt, now),
      ),
    ))
    .limit(SWEEP_BATCH_LIMIT);
  if (candidates.length === 0) return 0;

  const autoResumeFlagCache = new Map<string, boolean>();
  const isAutoResumeOn = async (serverId: string): Promise<boolean> => {
    let cached = autoResumeFlagCache.get(serverId);
    if (cached === undefined) {
      cached = await isFailedTurnNoticeEnabledForServer(serverId)
        && await isQuotaResetAutoResumeEnabledForServer(serverId);
      autoResumeFlagCache.set(serverId, cached);
    }
    return cached;
  };

  let deleted = 0;
  const dueAutoResumeRows: typeof candidates = [];

  for (const row of candidates) {
    // 1. 24h TTL expiry always deletes unconditionally.
    if (row.createdAt.getTime() < cutoff.getTime()) {
      deleted += await deleteExpiredFailedTurnRow(row, now, cutoff, nowMs, lt(agentFailedTurns.createdAt, cutoff));
      continue;
    }

    // 2. Elapsed `quota_exhausted` row within 24h TTL: check per-server flag & eligibility.
    const autoResumeOn = isQuotaAutoResumeEligible(row) && await isAutoResumeOn(row.serverId);
    if (!autoResumeOn) {
      deleted += await deleteExpiredFailedTurnRow(row, now, cutoff, nowMs);
      continue;
    }

    // Freshly retrying (< 3m): wait for daemon ack or stale recovery.
    if (
      row.state === "retrying"
      && row.retryDispatchedAt !== null
      && row.retryDispatchedAt.getTime() > staleRetryingCutoff.getTime()
    ) {
      continue;
    }

    // Clock-skew buffer: wait 15s past resets_at before dispatching auto-resume.
    if (!row.resetsAt || nowMs < row.resetsAt.getTime() + QUOTA_AUTO_RESUME_SKEW_BUFFER_MS) {
      continue;
    }

    if (autoResumeDeps) {
      dueAutoResumeRows.push(row);
    }
  }

  if (autoResumeDeps && dueAutoResumeRows.length > 0) {
    await processDueQuotaAutoResumeRows(dueAutoResumeRows, autoResumeDeps, nowMs);
  }

  return deleted;
}

/**
 * Single-replica Redis-leased sweeper that runs `sweepExpiredAgentFailedTurns`
 * roughly once per minute across the fleet so elapsed `quota_exhausted` notices
 * either auto-resume (when `quota_reset_auto_resume_v0` is on for the row's server)
 * or clear live on every connected client within ~1 minute of `resetsAt`.
 */
export function startFailedTurnExpirySweeper(
  tracer?: Tracer,
  autoResumeDeps?: FailedTurnAutoResumeDeps,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let localClaimedUntil = 0;
  const pendingStaggerTimers = new Set<ReturnType<typeof setTimeout>>();

  const wiredDeps: FailedTurnAutoResumeDeps | undefined = autoResumeDeps
    ? {
      ...autoResumeDeps,
      scheduleDelay: autoResumeDeps.scheduleDelay ?? ((delayMs, fn) => {
        if (stopped) return;
        const handle = setTimeout(() => {
          pendingStaggerTimers.delete(handle);
          if (!stopped) fn();
        }, delayMs);
        handle.unref?.();
        pendingStaggerTimers.add(handle);
      }),
    }
    : undefined;

  const tryClaim = async (): Promise<boolean> => {
    if (isRedisAvailable()) {
      try {
        const res = await getRedis().set(EXPIRY_SWEEP_CLAIM_REDIS_KEY, REPLICA_ID, "PX", EXPIRY_SWEEP_CLAIM_TTL_MS, "NX");
        return res === "OK";
      } catch {
        return false;
      }
    }
    const now = Date.now();
    if (now < localClaimedUntil) return false;
    localClaimedUntil = now + EXPIRY_SWEEP_CLAIM_TTL_MS;
    return true;
  };

  const scheduleNext = () => {
    if (stopped) return;
    const jitterMs = Math.floor(Math.random() * 10_000);
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, EXPIRY_SWEEP_INTERVAL_MS + jitterMs);
    timer.unref?.();
  };

  const tick = async () => {
    if (stopped) return;
    try {
      if (primaryJobReady() && await tryClaim()) {
        await withTraceRoot(
          tracer,
          "server.background.maintenance",
          { kind: "internal", surface: "server", attrs: { site: "sweep_expired_agent_failed_turns" } },
          () => sweepExpiredAgentFailedTurns(Date.now(), wiredDeps),
        );
      }
    } catch (err) {
      console.error("[Slock] Failed turn expiry sweep failed:", serializeErrorForLog(err));
    } finally {
      scheduleNext();
    }
  };

  const initialDelayMs = 15_000 + Math.floor(Math.random() * 15_000);
  timer = setTimeout(() => {
    timer = null;
    void tick();
  }, initialDelayMs);
  timer.unref?.();

  return () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const handle of pendingStaggerTimers) {
      clearTimeout(handle);
    }
    pendingStaggerTimers.clear();
  };
}

/** Convenience helper used by tests to inspect raw rows without exposing `rawDetail` over HTTP/WS. */
export async function countAgentFailedTurnsForAgent(agentId: string): Promise<number> {
  const db = getDb();
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(agentFailedTurns)
    .where(eq(agentFailedTurns.agentId, agentId));
  return row?.count ?? 0;
}
