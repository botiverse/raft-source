/**
 * Experimental Codex Realtime WebRTC voice calls (#oar-raft:#97):
 * Server-side authorization, short-TTL single-call busy lock, SDP relay to
 * Raft Computer, user-scoped Socket.IO caption/close forwarding, and call
 * audit logging.
 *
 * Security & lifecycle invariants:
 * - Separate feature flag `codex_realtime_voice_v0` (server-scoped, default off).
 * - Stricter caller authorization than `agent_voice_v1`: server owner/admin or
 *   the agent's creator (`roleCanInspectAgentPrivateSurfaces`), never guests or
 *   ordinary non-creator members, plus `isAgentFindableBy`, `voiceCallable`,
 *   and `checkDirectMessageOpen`. Every authorization/flag/visibility refusal
 *   returns the uniform unknown-agent `not_found` (404) before runtime, status,
 *   rate-limit, or busy-lock checks so unauthorized callers cannot probe state.
 * - v0 active-session-only (Tenny #oar-raft:#97 choice B): sleeping or stopped
 *   agents return `agent_offline` without triggering wake/warm-recycle.
 * - Single-call busy lock per agent with short TTL (`CODEX_REALTIME_LOCK_TTL_SECONDS`,
 *   90 s) renewed on daemon `heartbeat` only after re-verifying live caller
 *   authorization (`authorizeCodexRealtimeAgent`), CAS-released by callId, and
 *   torn down immediately on caller hang-up, authorization revocation, daemon
 *   `closed`, Computer disconnect, or caller Socket.IO disconnect (after a
 *   brief reconnect grace). An unknown or lease-expired callId arriving from a
 *   Computer triggers an immediate `stop("unknown_call")`.
 * - Sideband events are emitted strictly to `user:<callerUserId>` (never channel
 *   or server rooms). Audit events record caller, agent, Computer, start/end
 *   timestamps, duration, and end reason — never SDP, audio, or transcript text.
 */
import { randomUUID } from "node:crypto";
import {
  AGENT_CODEX_REALTIME_SOCKET_EVENT,
  CODEX_REALTIME_CALL_MAX_MINUTES,
  CODEX_REALTIME_ERROR_MAX_CHARS,
  CODEX_REALTIME_LOCK_TTL_SECONDS,
  CODEX_REALTIME_SDP_MAX_CHARS,
  CODEX_REALTIME_TRANSCRIPT_MAX_CHARS,
  CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY,
  type AgentCodexRealtimeCaller,
  type AgentCodexRealtimeCallStarted,
  type AgentCodexRealtimeEventMessage,
  type AgentCodexRealtimeIceServersResponse,
  type AgentCodexRealtimeRefusalCode,
  type AgentCodexRealtimeSocketEvent,
  type AgentCodexRealtimeStartOutcome,
} from "@botiverse/raft-shared";
import type { Server as SocketServer } from "socket.io";
import { getActorServerRoleInServer, roleCanInspectAgentPrivateSurfaces } from "../lib/actorPermissions";
import { getRedis, isRedisAvailable } from "../redis";
import { serializeErrorForLog } from "../tracing/safeErrorLog";
import { isAgentFindableBy } from "./agentMemberListPolicy";
import type { AgentOrchestrator } from "./agentOrchestrator";
import * as agentService from "./agentService";
import { checkDirectMessageOpen } from "./directMessageOpenService";
import { issueCodexRealtimeIceServers } from "./codexRealtimeIceServers";
import { evaluateFeatureFlag } from "./featureFlagService";
import { recordIntegrationAuditEvent } from "./integrationAuditService";
import * as userService from "./userService";

export const AGENT_CODEX_REALTIME_CALL_STARTED = "agent.codex_realtime_call_started";
export const AGENT_CODEX_REALTIME_CALL_ENDED = "agent.codex_realtime_call_ended";

const CALL_INDEX_TTL_SECONDS = CODEX_REALTIME_CALL_MAX_MINUTES * 60 + 300;
const DEFAULT_CALLER_DISCONNECT_GRACE_MS = 5_000;

export interface CodexRealtimeCallRecord {
  callId: string;
  agentId: string;
  serverId: string;
  userId: string;
  machineId: string;
  startedAt: string;
  started: boolean;
}

export type StartAgentCodexRealtimeCallResult =
  | { ok: true; started: AgentCodexRealtimeCallStarted }
  | { ok: false; code: "not_found" }
  | { ok: false; code: "invalid_sdp" }
  | { ok: false; code: "rate_limited"; retryAfterSeconds: number }
  | { ok: false; code: AgentCodexRealtimeRefusalCode };

export type GetAgentCodexRealtimeIceServersResult =
  | { ok: true; response: AgentCodexRealtimeIceServersResponse }
  | { ok: false; code: "not_found" }
  | { ok: false; code: "rate_limited"; retryAfterSeconds: number }
  | { ok: false; code: "agent_offline" | "unsupported_runtime" };

export type CodexRealtimeStartOrchestratorOutcome =
  | AgentCodexRealtimeStartOutcome
  | "computer_offline"
  | "computer_upgrade_required";

export interface CodexRealtimeStartOrchestratorResult {
  outcome: CodexRealtimeStartOrchestratorOutcome;
  sdp?: string;
  realtimeSessionId?: string | null;
}

type CodexRealtimeOrchestratorLike = Pick<
  AgentOrchestrator,
  "startAgentCodexRealtime" | "stopAgentCodexRealtime"
>;

type StopSender = (agentId: string, machineId: string | null, callId: string, reason?: string) => Promise<boolean>;

let registeredStopSender: StopSender | null = null;
let callerDisconnectGraceMs = DEFAULT_CALLER_DISCONNECT_GRACE_MS;

export function registerCodexRealtimeStopSender(sender: StopSender | null): void {
  registeredStopSender = sender;
}

export function setCodexRealtimeCallerDisconnectGraceMsForTests(ms: number | undefined): void {
  callerDisconnectGraceMs = ms ?? DEFAULT_CALLER_DISCONNECT_GRACE_MS;
}

// ---------------------------------------------------------------------------
// Short-TTL Redis lease store with in-memory fallback (for tests / Redis-off)
// ---------------------------------------------------------------------------

const agentLockKey = (agentId: string) => `codex_rt:agent:${agentId}`;
const callKey = (callId: string) => `codex_rt:call:${callId}`;
const machineCallsKey = (machineId: string) => `codex_rt:machine:${machineId}`;
const userCallsKey = (userId: string) => `codex_rt:user:${userId}`;

const LUA_RELEASE_LOCK_IF_OWNED = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

const LUA_RENEW_CALL = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[2]))
return 1
`;

const LUA_PROMOTE_CALL = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[3]))
return 1
`;

const LUA_CONSUME_CALL = `
local raw = redis.call('GET', KEYS[1])
if not raw then return nil end
redis.call('DEL', KEYS[1])
local rec = cjson.decode(raw)
if rec and rec.agentId then
  local lockKey = 'codex_rt:agent:' .. rec.agentId
  if redis.call('GET', lockKey) == ARGV[1] then
    redis.call('DEL', lockKey)
  end
end
if rec and rec.machineId then
  redis.call('SREM', 'codex_rt:machine:' .. rec.machineId, ARGV[1])
end
if rec and rec.userId then
  redis.call('SREM', 'codex_rt:user:' .. rec.userId, ARGV[1])
end
return raw
`;

interface MemoryEntry<T> {
  value: T;
  expiresAtMs: number;
}

const memAgentLocks = new Map<string, MemoryEntry<string>>();
const memCalls = new Map<string, MemoryEntry<CodexRealtimeCallRecord>>();
const memMachineCalls = new Map<string, Set<string>>();
const memUserCalls = new Map<string, Set<string>>();
const pendingCallerDisconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();

function pruneMemoryEntry<T>(map: Map<string, MemoryEntry<T>>, key: string, nowMs: number): MemoryEntry<T> | null {
  const entry = map.get(key);
  if (!entry) return null;
  if (entry.expiresAtMs <= nowMs) {
    map.delete(key);
    return null;
  }
  return entry;
}

function useRedisStore(): boolean {
  return isRedisAvailable();
}

async function acquireAgentLock(agentId: string, callId: string, ttlSeconds: number): Promise<boolean> {
  if (useRedisStore()) {
    const res = await getRedis().set(agentLockKey(agentId), callId, "EX", ttlSeconds, "NX");
    return res === "OK";
  }
  const nowMs = Date.now();
  if (pruneMemoryEntry(memAgentLocks, agentId, nowMs)) return false;
  memAgentLocks.set(agentId, { value: callId, expiresAtMs: nowMs + ttlSeconds * 1000 });
  return true;
}

async function saveCallRecord(record: CodexRealtimeCallRecord, ttlSeconds: number): Promise<void> {
  if (useRedisStore()) {
    const redis = getRedis();
    const pipeline = redis.pipeline();
    pipeline.set(callKey(record.callId), JSON.stringify(record), "EX", ttlSeconds);
    pipeline.sadd(machineCallsKey(record.machineId), record.callId);
    pipeline.expire(machineCallsKey(record.machineId), CALL_INDEX_TTL_SECONDS);
    pipeline.sadd(userCallsKey(record.userId), record.callId);
    pipeline.expire(userCallsKey(record.userId), CALL_INDEX_TTL_SECONDS);
    await pipeline.exec();
    return;
  }
  const expiresAtMs = Date.now() + ttlSeconds * 1000;
  memCalls.set(record.callId, { value: { ...record }, expiresAtMs });
  let mSet = memMachineCalls.get(record.machineId);
  if (!mSet) {
    mSet = new Set();
    memMachineCalls.set(record.machineId, mSet);
  }
  mSet.add(record.callId);
  let uSet = memUserCalls.get(record.userId);
  if (!uSet) {
    uSet = new Set();
    memUserCalls.set(record.userId, uSet);
  }
  uSet.add(record.callId);
}

async function getCallRecord(callId: string): Promise<CodexRealtimeCallRecord | null> {
  if (useRedisStore()) {
    const raw = await getRedis().get(callKey(callId));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as CodexRealtimeCallRecord;
    } catch {
      return null;
    }
  }
  const entry = pruneMemoryEntry(memCalls, callId, Date.now());
  return entry ? { ...entry.value } : null;
}

async function renewCallLease(record: CodexRealtimeCallRecord, ttlSeconds: number): Promise<boolean> {
  if (useRedisStore()) {
    const renewed = await getRedis().eval(
      LUA_RENEW_CALL,
      2,
      callKey(record.callId),
      agentLockKey(record.agentId),
      record.callId,
      String(ttlSeconds),
    );
    return Number(renewed) === 1;
  }
  const nowMs = Date.now();
  const callEntry = pruneMemoryEntry(memCalls, record.callId, nowMs);
  const lockEntry = pruneMemoryEntry(memAgentLocks, record.agentId, nowMs);
  if (!callEntry || !lockEntry || lockEntry.value !== record.callId) return false;
  const nextExpiry = nowMs + ttlSeconds * 1000;
  callEntry.expiresAtMs = nextExpiry;
  lockEntry.expiresAtMs = nextExpiry;
  return true;
}

/** Atomically promote a provisional call record to `started: true` only if it and its agent lock are still live. */
async function promoteCallRecordIfPresent(record: CodexRealtimeCallRecord, ttlSeconds: number): Promise<boolean> {
  if (useRedisStore()) {
    const promoted = await getRedis().eval(
      LUA_PROMOTE_CALL,
      2,
      callKey(record.callId),
      agentLockKey(record.agentId),
      record.callId,
      JSON.stringify(record),
      String(ttlSeconds),
    );
    return Number(promoted) === 1;
  }
  const nowMs = Date.now();
  const callEntry = pruneMemoryEntry(memCalls, record.callId, nowMs);
  const lockEntry = pruneMemoryEntry(memAgentLocks, record.agentId, nowMs);
  if (!callEntry || !lockEntry || lockEntry.value !== record.callId) return false;
  const nextExpiry = nowMs + ttlSeconds * 1000;
  memCalls.set(record.callId, { value: { ...record }, expiresAtMs: nextExpiry });
  lockEntry.expiresAtMs = nextExpiry;
  return true;
}

async function releaseAgentLockIfOwned(agentId: string, callId: string): Promise<void> {
  if (useRedisStore()) {
    await getRedis().eval(LUA_RELEASE_LOCK_IF_OWNED, 1, agentLockKey(agentId), callId);
    return;
  }
  const entry = memAgentLocks.get(agentId);
  if (entry?.value === callId) memAgentLocks.delete(agentId);
}

async function consumeCallRecord(callId: string): Promise<CodexRealtimeCallRecord | null> {
  if (useRedisStore()) {
    const raw = await getRedis().eval(LUA_CONSUME_CALL, 1, callKey(callId), callId);
    if (typeof raw !== "string") return null;
    try {
      return JSON.parse(raw) as CodexRealtimeCallRecord;
    } catch {
      return null;
    }
  }
  const entry = pruneMemoryEntry(memCalls, callId, Date.now());
  if (!entry) return null;
  memCalls.delete(callId);
  const rec = entry.value;
  await releaseAgentLockIfOwned(rec.agentId, callId);
  const mSet = memMachineCalls.get(rec.machineId);
  if (mSet) {
    mSet.delete(callId);
    if (mSet.size === 0) memMachineCalls.delete(rec.machineId);
  }
  const uSet = memUserCalls.get(rec.userId);
  if (uSet) {
    uSet.delete(callId);
    if (uSet.size === 0) memUserCalls.delete(rec.userId);
  }
  return { ...rec };
}

async function listMachineCallIds(machineId: string): Promise<string[]> {
  if (useRedisStore()) {
    const ids = await getRedis().smembers(machineCallsKey(machineId));
    if (ids.length > 0) await getRedis().del(machineCallsKey(machineId));
    return ids;
  }
  const set = memMachineCalls.get(machineId);
  if (!set) return [];
  const ids = [...set];
  memMachineCalls.delete(machineId);
  return ids;
}

async function listUserCallIds(userId: string): Promise<string[]> {
  if (useRedisStore()) {
    return getRedis().smembers(userCallsKey(userId));
  }
  const set = memUserCalls.get(userId);
  return set ? [...set] : [];
}

/** Test seam: clear in-memory leases, rate-limit counters, and caller-disconnect timers. */
export function resetCodexRealtimeStateForTests(): void {
  memAgentLocks.clear();
  memCalls.clear();
  memMachineCalls.clear();
  memUserCalls.clear();
  memCallRateLimits.clear();
  for (const timer of pendingCallerDisconnectTimers.values()) clearTimeout(timer);
  pendingCallerDisconnectTimers.clear();
  callerDisconnectGraceMs = DEFAULT_CALLER_DISCONNECT_GRACE_MS;
}

// ---------------------------------------------------------------------------
// Per-person / per-agent voice call rate limiter (fail-closed on Redis error)
// ---------------------------------------------------------------------------

const VOICE_CALL_LIMITS = {
  perAgent: { max: 6, windowSeconds: 60 * 60 },
  perPersonDaily: { max: 20, windowSeconds: 24 * 60 * 60 },
} as const;

const VOICE_ICE_SERVERS_LIMITS = {
  perAgent: { max: 12, windowSeconds: 60 * 60 },
  perPersonDaily: { max: 40, windowSeconds: 24 * 60 * 60 },
} as const;

const LUA_COUNT_RATE_LIMIT = `
local n = redis.call("INCR", KEYS[1])
if n == 1 then redis.call("EXPIRE", KEYS[1], ARGV[1]) end
local ttl = redis.call("TTL", KEYS[1])
if ttl < 0 then redis.call("EXPIRE", KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return {n, ttl}`;

const memCallRateLimits = new Map<string, { count: number; resetAtMs: number }>();

async function admitRateLimitBudgets(
  budgets: ReadonlyArray<{ key: string; max: number; windowSeconds: number }>,
  nowMs = Date.now(),
): Promise<{ admitted: true } | { admitted: false; retryAfterSeconds: number }> {
  let retryAfterSeconds = 0;
  for (const budget of budgets) {
    let counted: { count: number; ttlSeconds: number };
    try {
      if (!isRedisAvailable()) {
        let entry = memCallRateLimits.get(budget.key);
        if (!entry || entry.resetAtMs <= nowMs) {
          entry = { count: 0, resetAtMs: nowMs + budget.windowSeconds * 1000 };
          memCallRateLimits.set(budget.key, entry);
        }
        entry.count += 1;
        if (memCallRateLimits.size > 10_000) {
          for (const [k, v] of memCallRateLimits) if (v.resetAtMs <= nowMs) memCallRateLimits.delete(k);
        }
        counted = { count: entry.count, ttlSeconds: (entry.resetAtMs - nowMs) / 1000 };
      } else {
        const result = await getRedis().eval(LUA_COUNT_RATE_LIMIT, 1, budget.key, String(budget.windowSeconds)) as [number, number];
        counted = { count: Number(result[0]), ttlSeconds: Number(result[1]) };
      }
    } catch {
      return { admitted: false, retryAfterSeconds: 60 };
    }
    if (counted.count > budget.max) {
      retryAfterSeconds = Math.max(retryAfterSeconds, Math.max(1, Math.ceil(counted.ttlSeconds)));
    }
  }
  return retryAfterSeconds > 0 ? { admitted: false, retryAfterSeconds } : { admitted: true };
}

async function admitVoiceCall(
  userId: string,
  agentId: string,
  nowMs = Date.now(),
): Promise<{ admitted: true } | { admitted: false; retryAfterSeconds: number }> {
  return admitRateLimitBudgets(
    [
      { key: `slock:agent-voice:call:${userId}:${agentId}`, ...VOICE_CALL_LIMITS.perAgent },
      { key: `slock:agent-voice:call-daily:${userId}`, ...VOICE_CALL_LIMITS.perPersonDaily },
    ],
    nowMs,
  );
}

async function admitVoiceIceServers(
  userId: string,
  agentId: string,
  nowMs = Date.now(),
): Promise<{ admitted: true } | { admitted: false; retryAfterSeconds: number }> {
  return admitRateLimitBudgets(
    [
      { key: `slock:agent-voice:ice:${userId}:${agentId}`, ...VOICE_ICE_SERVERS_LIMITS.perAgent },
      { key: `slock:agent-voice:ice-daily:${userId}`, ...VOICE_ICE_SERVERS_LIMITS.perPersonDaily },
    ],
    nowMs,
  );
}

// ---------------------------------------------------------------------------
// Helpers: authorization, SDP validation, audit logging, caller-only emit
// ---------------------------------------------------------------------------

function isValidSdpOffer(sdp: unknown): sdp is string {
  return typeof sdp === "string"
    && sdp.trim().length > 0
    && sdp.length <= CODEX_REALTIME_SDP_MAX_CHARS
    && sdp.includes("v=0");
}

function normalizeEndReason(reason: string | null | undefined): string {
  const trimmed = typeof reason === "string" ? reason.trim() : "";
  return trimmed.length > 0 ? trimmed.slice(0, 120) : "closed";
}

function emitToCaller(io: SocketServer | null | undefined, userId: string, payload: AgentCodexRealtimeSocketEvent): void {
  if (!io) return;
  io.to(`user:${userId}`).emit(AGENT_CODEX_REALTIME_SOCKET_EVENT, payload);
}

async function recordCallEndedAudit(
  record: CodexRealtimeCallRecord,
  endReason: string,
  source: "api" | "system",
): Promise<void> {
  const endedAtDate = new Date();
  const startedMs = Date.parse(record.startedAt);
  const durationMs = Number.isFinite(startedMs) ? Math.max(0, endedAtDate.getTime() - startedMs) : 0;
  try {
    await recordIntegrationAuditEvent({
      serverId: record.serverId,
      clientId: null,
      eventType: AGENT_CODEX_REALTIME_CALL_ENDED,
      outcome: "success",
      source,
      actor: { type: "human", id: record.userId },
      subject: { type: "agent", id: record.agentId },
      target: { type: "agent", id: record.agentId },
      metadata: {
        callId: record.callId,
        agentId: record.agentId,
        machineId: record.machineId,
        startedAt: record.startedAt,
        endedAt: endedAtDate.toISOString(),
        durationMs,
        endReason: normalizeEndReason(endReason),
      },
    });
  } catch (err) {
    console.warn("[codex-realtime] failed to record call ended audit event", serializeErrorForLog(err));
  }
}

/**
 * Authorize a human caller for Codex Realtime voice calls on an agent.
 * Returns null (mapped to uniform 404) if the feature flag is off, the agent is
 * missing/unfindable/deleted/app-managed/not voice-callable, or the caller is a
 * guest or lacks private-surface inspection rights (server owner/admin or the
 * agent's creator).
 */
async function authorizeCodexRealtimeAgent(serverId: string, userId: string, agentId: string) {
  const flag = await evaluateFeatureFlag({ key: CODEX_REALTIME_VOICE_FEATURE_FLAG_KEY, serverId, userId });
  if (!flag.enabled) return null;
  const agent = await agentService.getAgent(agentId).catch(() => null);
  if (
    !agent
    || agent.serverId !== serverId
    || agent.deletedAt
    || agent.managedByAppInstallId
    || !isAgentFindableBy({ userId }, agent)
    || !agent.voiceCallable
  ) {
    return null;
  }
  const role = await getActorServerRoleInServer(serverId, "user", userId);
  if (!role || role === "guest" || !roleCanInspectAgentPrivateSurfaces(role, userId, agent)) {
    return null;
  }
  const dm = await checkDirectMessageOpen(serverId, userId, { agentId });
  if (!dm.ok) return null;
  return { agent, role };
}

function mapStartOutcomeToRefusal(outcome: CodexRealtimeStartOrchestratorOutcome): AgentCodexRealtimeRefusalCode {
  switch (outcome) {
    case "agent_not_running":
    case "computer_offline":
      return "agent_offline";
    case "unsupported_runtime":
    case "computer_upgrade_required":
      return "unsupported_runtime";
    case "busy":
      return "call_in_progress";
    case "auth_error":
      return "auth_error";
    case "timed_out":
      return "timed_out";
    default:
      return "voice_call_unavailable";
  }
}

// ---------------------------------------------------------------------------
// Public service entry points
// ---------------------------------------------------------------------------

/**
 * Mint short-lived WebRTC ICE/TURN servers for an authorized caller before
 * gathering ICE candidates and calling `startAgentCodexRealtimeCall`.
 * Enforces the same `codex_realtime_voice_v0` + owner/admin/creator gate and
 * uniform `not_found` boundary as call start so unauthorized callers cannot
 * probe agent state or mint TURN credentials.
 */
export async function getAgentCodexRealtimeIceServers(input: {
  serverId: string;
  userId: string;
  agentId: string;
}): Promise<GetAgentCodexRealtimeIceServersResult> {
  const authorized = await authorizeCodexRealtimeAgent(input.serverId, input.userId, input.agentId);
  if (!authorized) return { ok: false, code: "not_found" };
  const { agent } = authorized;

  if (agent.runtime !== "codex") return { ok: false, code: "unsupported_runtime" };
  if (agent.status === "stopped" || !agent.machineId) return { ok: false, code: "agent_offline" };

  const admission = await admitVoiceIceServers(input.userId, agent.id);
  if (!admission.admitted) {
    return { ok: false, code: "rate_limited", retryAfterSeconds: admission.retryAfterSeconds };
  }

  const response = await issueCodexRealtimeIceServers();
  return { ok: true, response };
}

export async function startAgentCodexRealtimeCall(input: {
  orchestrator: CodexRealtimeOrchestratorLike;
  serverId: string;
  userId: string;
  agentId: string;
  sdp: unknown;
}): Promise<StartAgentCodexRealtimeCallResult> {
  const authorized = await authorizeCodexRealtimeAgent(input.serverId, input.userId, input.agentId);
  if (!authorized) return { ok: false, code: "not_found" };
  const { agent, role } = authorized;

  if (!isValidSdpOffer(input.sdp)) return { ok: false, code: "invalid_sdp" };
  if (agent.runtime !== "codex") return { ok: false, code: "unsupported_runtime" };
  if (agent.status === "stopped" || !agent.machineId) return { ok: false, code: "agent_offline" };

  const admission = await admitVoiceCall(input.userId, agent.id);
  if (!admission.admitted) {
    return { ok: false, code: "rate_limited", retryAfterSeconds: admission.retryAfterSeconds };
  }

  const callId = `cr_${randomUUID().replaceAll("-", "")}`;
  const machineId = agent.machineId;
  const acquired = await acquireAgentLock(agent.id, callId, CODEX_REALTIME_LOCK_TTL_SECONDS);
  if (!acquired) return { ok: false, code: "call_in_progress" };

  const provisional: CodexRealtimeCallRecord = {
    callId,
    agentId: agent.id,
    serverId: input.serverId,
    userId: input.userId,
    machineId,
    startedAt: new Date().toISOString(),
    started: false,
  };
  await saveCallRecord(provisional, CODEX_REALTIME_LOCK_TTL_SECONDS);

  const callerUser = await userService.getUser(input.userId).catch(() => null);
  const callerName = callerUser?.name?.trim();
  const caller: AgentCodexRealtimeCaller | undefined = callerName ? { name: callerName, role } : undefined;

  let startResult: CodexRealtimeStartOrchestratorResult;
  try {
    startResult = await input.orchestrator.startAgentCodexRealtime(agent.id, machineId, {
      callId,
      sdp: input.sdp,
      ...(caller ? { caller } : {}),
    });
  } catch (err) {
    await consumeCallRecord(callId).catch(() => undefined);
    throw err;
  }

  if (
    startResult.outcome !== "ready"
    || typeof startResult.sdp !== "string"
    || startResult.sdp.trim().length === 0
    || startResult.sdp.length > CODEX_REALTIME_SDP_MAX_CHARS
  ) {
    if (startResult.outcome === "ready") {
      void input.orchestrator.stopAgentCodexRealtime(agent.id, machineId, callId, "invalid_answer").catch(() => undefined);
    }
    await consumeCallRecord(callId).catch(() => undefined);
    return { ok: false, code: mapStartOutcomeToRefusal(startResult.outcome === "ready" ? "failed" : startResult.outcome) };
  }

  // If the Computer disconnected or closed the call while start:result was returning, fail cleanly.
  const liveRecord = await getCallRecord(callId);
  if (!liveRecord) {
    void input.orchestrator.stopAgentCodexRealtime(agent.id, machineId, callId, "aborted_before_ready").catch(() => undefined);
    await releaseAgentLockIfOwned(agent.id, callId).catch(() => undefined);
    return { ok: false, code: "agent_offline" };
  }

  const startedAt = new Date().toISOString();
  const activeRecord: CodexRealtimeCallRecord = {
    ...liveRecord,
    startedAt,
    started: true,
  };

  // Audit must succeed before handing the WebRTC answer back to the caller.
  try {
    await recordIntegrationAuditEvent({
      serverId: input.serverId,
      clientId: null,
      eventType: AGENT_CODEX_REALTIME_CALL_STARTED,
      outcome: "success",
      source: "api",
      actor: { type: "human", id: input.userId },
      subject: { type: "agent", id: agent.id },
      target: { type: "agent", id: agent.id },
      metadata: {
        callId,
        agentId: agent.id,
        machineId,
        startedAt,
      },
    });
  } catch (err) {
    await consumeCallRecord(callId).catch(() => undefined);
    void input.orchestrator.stopAgentCodexRealtime(agent.id, machineId, callId, "audit_failed").catch(() => undefined);
    throw err;
  }

  const promoted = await promoteCallRecordIfPresent(activeRecord, CODEX_REALTIME_LOCK_TTL_SECONDS);
  if (!promoted) {
    void input.orchestrator.stopAgentCodexRealtime(agent.id, machineId, callId, "aborted_before_ready").catch(() => undefined);
    await releaseAgentLockIfOwned(agent.id, callId).catch(() => undefined);
    await recordCallEndedAudit(activeRecord, "aborted_before_ready", "system");
    return { ok: false, code: "agent_offline" };
  }
  return {
    ok: true,
    started: {
      callId,
      sdp: startResult.sdp,
      realtimeSessionId: startResult.realtimeSessionId ?? null,
    },
  };
}

export async function stopAgentCodexRealtimeCall(
  deps: { orchestrator: Pick<AgentOrchestrator, "stopAgentCodexRealtime"> },
  input: { serverId: string; userId: string; agentId: string; callId: string },
): Promise<boolean> {
  const existing = await getCallRecord(input.callId);
  if (
    !existing
    || existing.serverId !== input.serverId
    || existing.agentId !== input.agentId
    || existing.userId !== input.userId
  ) {
    return false;
  }
  const consumed = await consumeCallRecord(input.callId);
  if (!consumed) return false;
  await deps.orchestrator
    .stopAgentCodexRealtime(consumed.agentId, consumed.machineId, consumed.callId, "caller_hangup")
    .catch(() => false);
  if (consumed.started) {
    await recordCallEndedAudit(consumed, "caller_hangup", "api");
  }
  return true;
}

export async function handleCodexRealtimeDaemonEvent(
  io: SocketServer | null | undefined,
  machineId: string,
  msg: AgentCodexRealtimeEventMessage,
): Promise<void> {
  const record = await getCallRecord(msg.callId);
  if (!record) {
    // Unknown or lease-expired call on the Server: ask the Computer to stop it so it does not keep running untracked.
    if (msg.event.kind !== "closed" && registeredStopSender) {
      await registeredStopSender(msg.agentId, machineId, msg.callId, "unknown_call").catch(() => false);
    }
    return;
  }
  if (record.machineId !== machineId || record.agentId !== msg.agentId) return;

  const event = msg.event;
  if (event.kind === "heartbeat") {
    // Re-verify live flag, membership/role, visibility, and voiceCallable on every heartbeat so
    // turning off `codex_realtime_voice_v0` or revoking caller access ends live calls promptly.
    const authorized = await authorizeCodexRealtimeAgent(record.serverId, record.userId, record.agentId).catch(() => null);
    if (!authorized) {
      const consumed = await consumeCallRecord(msg.callId);
      if (!consumed || consumed.machineId !== machineId || consumed.agentId !== msg.agentId) return;
      if (registeredStopSender) {
        await registeredStopSender(consumed.agentId, consumed.machineId, consumed.callId, "authorization_revoked").catch(() => false);
      }
      if (consumed.started) {
        emitToCaller(io, consumed.userId, {
          agentId: consumed.agentId,
          callId: consumed.callId,
          event: { kind: "closed", reason: "authorization_revoked" },
        });
        await recordCallEndedAudit(consumed, "authorization_revoked", "system");
      }
      return;
    }
    await renewCallLease(record, CODEX_REALTIME_LOCK_TTL_SECONDS);
    return;
  }

  if (event.kind === "closed") {
    const consumed = await consumeCallRecord(msg.callId);
    if (!consumed || consumed.machineId !== machineId || consumed.agentId !== msg.agentId) return;
    if (!consumed.started) return;
    emitToCaller(io, consumed.userId, {
      agentId: consumed.agentId,
      callId: consumed.callId,
      event: { kind: "closed", reason: event.reason ?? null },
    });
    await recordCallEndedAudit(consumed, event.reason ?? "closed", "system");
    return;
  }

  if (event.kind === "transcript_delta") {
    if (!record.started || typeof event.delta !== "string") return;
    emitToCaller(io, record.userId, {
      agentId: record.agentId,
      callId: record.callId,
      event: {
        kind: "transcript_delta",
        role: typeof event.role === "string" ? event.role : "assistant",
        delta: event.delta.slice(0, CODEX_REALTIME_TRANSCRIPT_MAX_CHARS),
      },
    });
    return;
  }

  if (event.kind === "transcript_done") {
    if (!record.started || typeof event.text !== "string") return;
    emitToCaller(io, record.userId, {
      agentId: record.agentId,
      callId: record.callId,
      event: {
        kind: "transcript_done",
        role: typeof event.role === "string" ? event.role : "assistant",
        text: event.text.slice(0, CODEX_REALTIME_TRANSCRIPT_MAX_CHARS),
      },
    });
    return;
  }

  if (event.kind === "error") {
    if (!record.started || typeof event.message !== "string") return;
    emitToCaller(io, record.userId, {
      agentId: record.agentId,
      callId: record.callId,
      event: {
        kind: "error",
        message: event.message.slice(0, CODEX_REALTIME_ERROR_MAX_CHARS),
      },
    });
  }
}

export async function handleCodexRealtimeMachineDisconnected(
  io: SocketServer | null | undefined,
  machineId: string,
): Promise<void> {
  const callIds = await listMachineCallIds(machineId);
  for (const callId of callIds) {
    const existing = await getCallRecord(callId);
    if (!existing || existing.machineId !== machineId) continue;
    const consumed = await consumeCallRecord(callId);
    if (!consumed || consumed.machineId !== machineId) continue;
    if (!consumed.started) continue;
    emitToCaller(io, consumed.userId, {
      agentId: consumed.agentId,
      callId: consumed.callId,
      event: { kind: "closed", reason: "computer_disconnected" },
    });
    await recordCallEndedAudit(consumed, "computer_disconnected", "system");
  }
}

export async function scheduleCodexRealtimeCallerDisconnectCheck(
  io: SocketServer,
  userId: string,
): Promise<void> {
  const activeIds = await listUserCallIds(userId).catch(() => []);
  if (activeIds.length === 0) return;

  const existingTimer = pendingCallerDisconnectTimers.get(userId);
  if (existingTimer) clearTimeout(existingTimer);

  const timer = setTimeout(() => {
    pendingCallerDisconnectTimers.delete(userId);
    void teardownCallsIfCallerDisconnected(io, userId).catch((err) => {
      console.warn("[codex-realtime] caller disconnect cleanup failed", serializeErrorForLog(err));
    });
  }, callerDisconnectGraceMs);
  timer.unref?.();
  pendingCallerDisconnectTimers.set(userId, timer);
}

async function teardownCallsIfCallerDisconnected(io: SocketServer, userId: string): Promise<void> {
  const remainingSockets = await io.in(`user:${userId}`).fetchSockets().catch(() => null);
  if (!remainingSockets || remainingSockets.length > 0) return;

  const callIds = await listUserCallIds(userId).catch(() => []);
  for (const callId of callIds) {
    const existing = await getCallRecord(callId);
    if (!existing || existing.userId !== userId) continue;
    const consumed = await consumeCallRecord(callId);
    if (!consumed || consumed.userId !== userId) continue;
    if (registeredStopSender) {
      await registeredStopSender(consumed.agentId, consumed.machineId, consumed.callId, "caller_disconnected").catch(() => false);
    }
    if (consumed.started) {
      await recordCallEndedAudit(consumed, "caller_disconnected", "system");
    }
  }
}
