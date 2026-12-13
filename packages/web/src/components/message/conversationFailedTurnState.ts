import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { useIntl } from "react-intl";
import type { IntlShape } from "react-intl";
import {
  AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT,
  AGENT_TURN_FAILED_SOCKET_EVENT,
  FAILED_TURN_NOTICE_FEATURE_FLAG_KEY,
  FAILED_TURN_OUTSIDER_COLLAPSED_CLASS,
  isFailedTurnFailureClass,
  isFailedTurnQuotaResetElapsed,
  isQuotaAutoResumeEligible,
  QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY,
} from "@botiverse/raft-shared";
import type {
  AgentFailedTurnClearedWire,
  AgentFailedTurnNoticeWire,
  AgentStatus,
} from "@botiverse/raft-shared";
import api from "../../api/client";
import { useAgentStore } from "../../store/agentStore";
import { useServerFeatureFlag } from "../../store/serverFeatureFlags";
import { showToast } from "../toastBridge";
import type { WorkerLineAgent } from "./WorkerConversationLine";

/**
 * Failed Turn Notice & Retry (#proj-runtime:#139, design artifact v6):
 * per-conversation active failed turns, read via `GET /api/channels/:id/failed-turns`
 * when a conversation opens or reconnects, and updated live by `agent:turn_failed`
 * and `agent:turn_failed_cleared`. Gated on `failed_turn_notice`: when off, no
 * HTTP requests or socket listeners are created.
 */

export interface HeldFailedTurnNotice {
  notice: AgentFailedTurnNoticeWire;
  /** Local ms when this notice was received (read or push). */
  receivedAtMs: number;
}

type HeldByAgent = Readonly<Record<string, HeldFailedTurnNotice>>;
type HeldByConversation = Readonly<Record<string, HeldByAgent>>;

export interface ConversationFailedTurnStore {
  byConversation: HeldByConversation;
  /** Per conversation and agent: latest local ms of a live push (appear/update/clear). */
  pushedAtMs: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** Turn IDs currently awaiting POST /agents/:agentId/failed-turns/:turnId/retry. */
  retryingTurnIds: Readonly<Record<string, boolean>>;
  /** Manager-only scrubbed rawDetail cache keyed by turnId (never fetched or stored for non-managers). */
  rawDetailByTurnId: Readonly<Record<string, string | null | "loading">>;
  replace: (key: string, notices: readonly AgentFailedTurnNoticeWire[], nowMs: number, requestStartMs: number, autoResumeEnabled?: boolean) => void;
  applyNotice: (notice: AgentFailedTurnNoticeWire, nowMs: number, autoResumeEnabled?: boolean) => void;
  applyCleared: (cleared: AgentFailedTurnClearedWire, nowMs: number) => void;
  pruneExpiredQuota: (key: string, nowMs: number, autoResumeEnabled?: boolean) => void;
  setRetrying: (turnId: string, retrying: boolean) => void;
  setRawDetail: (turnId: string, detail: string | null | "loading") => void;
  forget: (key: string) => void;
  clear: () => void;
}

export function failedTurnConversationKey(channelId: string, parentMessageId: string | null): string {
  return `${channelId}:${parentMessageId ?? ""}`;
}

function shouldAutoExpireQuotaLocally(
  notice: AgentFailedTurnNoticeWire,
  nowMs: number,
  autoResumeEnabled: boolean,
): boolean {
  if (autoResumeEnabled && isQuotaAutoResumeEligible(notice)) return false;
  return isFailedTurnQuotaResetElapsed(notice, nowMs);
}

function isNewerNotice(candidate: AgentFailedTurnNoticeWire, existing: AgentFailedTurnNoticeWire | undefined): boolean {
  if (!existing) return true;
  if (candidate.turnId === existing.turnId) return true;
  const candMs = Date.parse(candidate.createdAt);
  const existMs = Date.parse(existing.createdAt);
  if (Number.isFinite(candMs) && Number.isFinite(existMs)) return candMs >= existMs;
  return true;
}

export const useConversationFailedTurnStore = create<ConversationFailedTurnStore>((set) => ({
  byConversation: {},
  pushedAtMs: {},
  retryingTurnIds: {},
  rawDetailByTurnId: {},
  replace: (key, notices, nowMs, requestStartMs, autoResumeEnabled = false) => set((store) => {
    const previous = store.byConversation[key] ?? {};
    const pushed = store.pushedAtMs[key] ?? {};
    const newer = (agentId: string) => (pushed[agentId] ?? -Infinity) >= requestStartMs;
    const next: Record<string, HeldFailedTurnNotice> = {};
    for (const notice of notices) {
      if (newer(notice.agentId)) continue;
      if (shouldAutoExpireQuotaLocally(notice, nowMs, autoResumeEnabled)) continue;
      if (isNewerNotice(notice, next[notice.agentId]?.notice)) {
        next[notice.agentId] = { notice, receivedAtMs: nowMs };
      }
    }
    for (const [agentId, held] of Object.entries(previous)) {
      if (newer(agentId) && !shouldAutoExpireQuotaLocally(held.notice, nowMs, autoResumeEnabled)) next[agentId] = held;
    }
    return { byConversation: { ...store.byConversation, [key]: next } };
  }),
  applyNotice: (notice, nowMs, autoResumeEnabled = false) => set((store) => {
    if (shouldAutoExpireQuotaLocally(notice, nowMs, autoResumeEnabled)) return store;
    const key = failedTurnConversationKey(notice.channelId, notice.parentMessageId);
    const previous = store.byConversation[key] ?? {};
    const existing = previous[notice.agentId]?.notice;
    if (!isNewerNotice(notice, existing)) return store;
    return {
      byConversation: {
        ...store.byConversation,
        [key]: { ...previous, [notice.agentId]: { notice, receivedAtMs: nowMs } },
      },
      pushedAtMs: {
        ...store.pushedAtMs,
        [key]: { ...store.pushedAtMs[key], [notice.agentId]: nowMs },
      },
    };
  }),
  applyCleared: (cleared, nowMs) => set((store) => {
    const key = failedTurnConversationKey(cleared.channelId, cleared.parentMessageId);
    const previous = store.byConversation[key];
    const existing = previous?.[cleared.agentId];
    const nextPushed = {
      ...store.pushedAtMs,
      [key]: { ...store.pushedAtMs[key], [cleared.agentId]: nowMs },
    };
    if (!existing || existing.notice.turnId !== cleared.turnId) {
      return { pushedAtMs: nextPushed };
    }
    const next = { ...previous };
    delete next[cleared.agentId];
    const nextRetrying = store.retryingTurnIds[cleared.turnId]
      ? (() => {
        const copy = { ...store.retryingTurnIds };
        delete copy[cleared.turnId];
        return copy;
      })()
      : store.retryingTurnIds;
    return {
      byConversation: { ...store.byConversation, [key]: next },
      pushedAtMs: nextPushed,
      retryingTurnIds: nextRetrying,
    };
  }),
  pruneExpiredQuota: (key, nowMs, autoResumeEnabled = false) => set((store) => {
    const previous = store.byConversation[key];
    if (!previous) return store;
    let changed = false;
    const next: Record<string, HeldFailedTurnNotice> = {};
    for (const [agentId, held] of Object.entries(previous)) {
      if (shouldAutoExpireQuotaLocally(held.notice, nowMs, autoResumeEnabled)) {
        changed = true;
      } else {
        next[agentId] = held;
      }
    }
    if (!changed) return store;
    return { byConversation: { ...store.byConversation, [key]: next } };
  }),
  setRetrying: (turnId, retrying) => set((store) => {
    const next = { ...store.retryingTurnIds };
    if (retrying) next[turnId] = true;
    else delete next[turnId];
    return { retryingTurnIds: next };
  }),
  setRawDetail: (turnId, detail) => set((store) => ({
    rawDetailByTurnId: { ...store.rawDetailByTurnId, [turnId]: detail },
  })),
  forget: (key) => set((store) => {
    const byConversation = { ...store.byConversation };
    const pushedAtMs = { ...store.pushedAtMs };
    delete byConversation[key];
    delete pushedAtMs[key];
    return { byConversation, pushedAtMs };
  }),
  clear: () => set({
    byConversation: {},
    pushedAtMs: {},
    retryingTurnIds: {},
    rawDetailByTurnId: {},
  }),
}));

const mountedLines = new Map<string, number>();
const EMPTY: HeldByAgent = {};
const QUOTA_TICK_MS = 60_000;

/** Validates a wire failed-turn notice payload (HTTP item or socket push). */
export function failedTurnNoticeOf(data: unknown): AgentFailedTurnNoticeWire | null {
  if (!data || typeof data !== "object") return null;
  const v = data as Record<string, unknown>;
  if (
    typeof v.turnId !== "string"
    || typeof v.agentId !== "string"
    || typeof v.serverId !== "string"
    || typeof v.channelId !== "string"
    || typeof v.createdAt !== "string"
  ) return null;
  const validClass = v.failureClass === FAILED_TURN_OUTSIDER_COLLAPSED_CLASS || isFailedTurnFailureClass(v.failureClass);
  if (!validClass) return null;
  if (typeof v.partialOutput !== "boolean" || typeof v.canRetry !== "boolean" || typeof v.canManage !== "boolean") return null;
  const parentMessageId = typeof v.parentMessageId === "string" ? v.parentMessageId : null;
  const resetsAt = typeof v.resetsAt === "string" ? v.resetsAt : null;
  const managerDisplayName = typeof v.managerDisplayName === "string" ? v.managerDisplayName : null;
  const providerName = typeof v.providerName === "string" ? v.providerName : null;
  const runtimeName = typeof v.runtimeName === "string" ? v.runtimeName : null;
  const authKind = v.authKind === "machine_sign_in" || v.authKind === "api_key" ? v.authKind : null;
  return {
    turnId: v.turnId,
    agentId: v.agentId,
    serverId: v.serverId,
    channelId: v.channelId,
    parentMessageId,
    failureClass: v.failureClass as AgentFailedTurnNoticeWire["failureClass"],
    resetsAt,
    partialOutput: v.partialOutput,
    canRetry: v.canRetry,
    canManage: v.canManage,
    managerDisplayName,
    providerName,
    runtimeName,
    ...(authKind ? { authKind } : {}),
    createdAt: v.createdAt,
  };
}

/** Validates a wire `agent:turn_failed_cleared` socket payload. */
export function failedTurnClearedOf(data: unknown): AgentFailedTurnClearedWire | null {
  if (!data || typeof data !== "object") return null;
  const v = data as Record<string, unknown>;
  if (
    typeof v.agentId !== "string"
    || typeof v.turnId !== "string"
    || typeof v.channelId !== "string"
    || typeof v.reason !== "string"
  ) return null;
  return {
    agentId: v.agentId,
    turnId: v.turnId,
    channelId: v.channelId,
    parentMessageId: typeof v.parentMessageId === "string" ? v.parentMessageId : null,
    reason: v.reason as AgentFailedTurnClearedWire["reason"],
  };
}

/** Reads active failed turns for `(channelId, parentMessageId)` from the server and replaces the store entry. */
export async function refreshConversationFailedTurns(
  channelId: string,
  parentMessageId: string | null,
  isLive: () => boolean = () => true,
  autoResumeEnabled = false,
): Promise<void> {
  const key = failedTurnConversationKey(channelId, parentMessageId);
  const requestStartMs = Date.now();
  const params = parentMessageId ? { parentMessageId } : undefined;
  try {
    const { data } = await api.get<{ failedTurns?: unknown[] }>(`/channels/${channelId}/failed-turns`, { params });
    if (!isLive()) return;
    const notices = (data?.failedTurns ?? [])
      .map(failedTurnNoticeOf)
      .filter((item): item is AgentFailedTurnNoticeWire => item !== null);
    useConversationFailedTurnStore.getState().replace(key, notices, Date.now(), requestStartMs, autoResumeEnabled);
    for (const notice of notices) {
      if (notice.canManage) void fetchFailedTurnRawDetail(notice.agentId, notice.turnId);
    }
  } catch {
    // Fail quiet: 404 is flag off or unreadable conversation; never invent a notice.
    if (isLive()) useConversationFailedTurnStore.getState().replace(key, [], Date.now(), requestStartMs, autoResumeEnabled);
  }
}

/**
 * Active failed-turn notices for one conversation (`channelId`, `parentMessageId`),
 * read on mount & socket reconnect and kept live via socket pushes.
 * When `failed_turn_notice` is off, performs zero reads and registers zero listeners.
 */
export function useConversationFailedTurns(
  channelId: string | null | undefined,
  parentMessageId: string | null,
): { notices: readonly HeldFailedTurnNotice[]; nowMs: number } {
  const flagOn = useServerFeatureFlag(FAILED_TURN_NOTICE_FEATURE_FLAG_KEY).enabled;
  const autoResumeFlagOn = useServerFeatureFlag(QUOTA_RESET_AUTO_RESUME_FEATURE_FLAG_KEY).enabled;
  const enabled = flagOn && Boolean(channelId);
  const key = channelId ? failedTurnConversationKey(channelId, parentMessageId) : null;
  const held = useConversationFailedTurnStore((store) => (enabled && key ? store.byConversation[key] ?? EMPTY : EMPTY));
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!enabled || !key || !channelId) return;
    let live = true;
    mountedLines.set(key, (mountedLines.get(key) ?? 0) + 1);
    const read = () => {
      void refreshConversationFailedTurns(channelId, parentMessageId, () => live, autoResumeFlagOn);
    };
    read();
    const onFailed = (data: unknown) => {
      const notice = failedTurnNoticeOf(data);
      if (!notice || failedTurnConversationKey(notice.channelId, notice.parentMessageId) !== key) return;
      useConversationFailedTurnStore.getState().applyNotice(notice, Date.now(), autoResumeFlagOn);
      if (notice.canManage) void fetchFailedTurnRawDetail(notice.agentId, notice.turnId);
    };
    const onCleared = (data: unknown) => {
      const cleared = failedTurnClearedOf(data);
      if (!cleared || failedTurnConversationKey(cleared.channelId, cleared.parentMessageId) !== key) return;
      useConversationFailedTurnStore.getState().applyCleared(cleared, Date.now());
    };
    let stopListening: (() => void) | null = null;
    void import("../../api/socket").then(({ getSocket }) => {
      if (!live) return;
      const socket = getSocket();
      socket.on(AGENT_TURN_FAILED_SOCKET_EVENT, onFailed);
      socket.on(AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT, onCleared);
      socket.on("connect", read);
      stopListening = () => {
        socket.off(AGENT_TURN_FAILED_SOCKET_EVENT, onFailed);
        socket.off(AGENT_TURN_FAILED_CLEARED_SOCKET_EVENT, onCleared);
        socket.off("connect", read);
      };
    });
    return () => {
      live = false;
      stopListening?.();
      const left = (mountedLines.get(key) ?? 1) - 1;
      if (left > 0) {
        mountedLines.set(key, left);
      } else {
        mountedLines.delete(key);
        useConversationFailedTurnStore.getState().forget(key);
      }
    };
  }, [autoResumeFlagOn, channelId, enabled, key, parentMessageId]);

  const notices = useMemo(
    () => Object.values(held)
      .filter((item) => !shouldAutoExpireQuotaLocally(item.notice, nowMs, autoResumeFlagOn))
      .sort((a, b) => Date.parse(a.notice.createdAt) - Date.parse(b.notice.createdAt) || a.notice.agentId.localeCompare(b.notice.agentId)),
    [autoResumeFlagOn, held, nowMs],
  );

  // Schedule countdown updates and immediate auto-clear (when auto-resume is off or ineligible) when the earliest future `quota_exhausted` reset passes.
  const earliestFutureResetMs = useMemo(() => {
    let earliest = Infinity;
    for (const item of notices) {
      if (item.notice.failureClass !== "quota_exhausted" || !item.notice.resetsAt) continue;
      const ms = Date.parse(item.notice.resetsAt);
      if (Number.isFinite(ms) && ms > nowMs) earliest = Math.min(earliest, ms);
    }
    return Number.isFinite(earliest) ? earliest : null;
  }, [notices, nowMs]);

  useEffect(() => {
    if (!enabled || !channelId || !key || earliestFutureResetMs === null) return;
    const delayMs = Math.max(50, Math.min(QUOTA_TICK_MS, earliestFutureResetMs - Date.now() + 50));
    const timer = setTimeout(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= earliestFutureResetMs) {
        useConversationFailedTurnStore.getState().pruneExpiredQuota(key, now, autoResumeFlagOn);
        void refreshConversationFailedTurns(channelId, parentMessageId, undefined, autoResumeFlagOn);
      }
    }, delayMs);
    return () => clearTimeout(timer);
  }, [autoResumeFlagOn, channelId, earliestFutureResetMs, enabled, key, nowMs, parentMessageId]);

  const latestMs = notices.reduce((latest, item) => Math.max(latest, item.receivedAtMs), nowMs);
  return { notices, nowMs: latestMs };
}

/** Store-only check for `AgentTypingListEnd` so the timeline reserves room when failed turns show. */
export function useHasConversationFailedTurns(
  channelId: string | null | undefined,
  parentMessageId: string | null,
): boolean {
  const flagOn = useServerFeatureFlag(FAILED_TURN_NOTICE_FEATURE_FLAG_KEY, { prefetch: false }).enabled;
  const key = channelId ? failedTurnConversationKey(channelId, parentMessageId) : null;
  return useConversationFailedTurnStore((store) => (
    flagOn && key !== null && Object.keys(store.byConversation[key] ?? EMPTY).length > 0
  ));
}

/** Lazy manager-only fetch for scrubbed `rawDetail` tooltip text. */
export async function fetchFailedTurnRawDetail(agentId: string, turnId: string): Promise<void> {
  const store = useConversationFailedTurnStore.getState();
  if (turnId in store.rawDetailByTurnId) return;
  store.setRawDetail(turnId, "loading");
  try {
    const { data } = await api.get<{ rawDetail?: string | null }>(`/agents/${agentId}/failed-turns/${turnId}/detail`);
    useConversationFailedTurnStore.getState().setRawDetail(
      turnId,
      typeof data?.rawDetail === "string" && data.rawDetail.trim() ? data.rawDetail.trim() : null,
    );
  } catch {
    useConversationFailedTurnStore.getState().setRawDetail(turnId, null);
  }
}

/**
 * Triggers manual Retry (`POST /api/agents/:agentId/failed-turns/:turnId/retry`),
 * updates button state (`Retrying…`), clears the notice on 200, and displays Kirby's
 * offline / rate-limit toasts on 503 / 429 while keeping the notice visible.
 */
export async function retryConversationFailedTurn(input: {
  notice: AgentFailedTurnNoticeWire;
  agentName: string;
  formatMessage: IntlShape["formatMessage"];
}): Promise<void> {
  const { notice, agentName, formatMessage } = input;
  const store = useConversationFailedTurnStore.getState();
  if (store.retryingTurnIds[notice.turnId]) return;
  store.setRetrying(notice.turnId, true);
  try {
    await api.post(`/agents/${notice.agentId}/failed-turns/${notice.turnId}/retry`, {
      channelId: notice.channelId,
      parentMessageId: notice.parentMessageId,
    });
    useConversationFailedTurnStore.getState().applyCleared(
      {
        agentId: notice.agentId,
        turnId: notice.turnId,
        channelId: notice.channelId,
        parentMessageId: notice.parentMessageId,
        reason: "retrying",
      },
      Date.now(),
    );
  } catch (err: unknown) {
    const axiosErr = err as { response?: { status?: number; data?: { code?: string } } };
    const status = axiosErr?.response?.status;
    const code = axiosErr?.response?.data?.code;
    if (status === 503 && code === "computer_offline") {
      showToast({
        title: formatMessage({ id: "message.failedTurn.toast.computerOffline" }, { agent: agentName }),
        type: "error",
      });
    } else if (status === 429 || code === "retry_rate_limited") {
      showToast({
        title: formatMessage({ id: "message.failedTurn.toast.rateLimited" }, { agent: agentName }),
        type: "error",
      });
    } else if (status === 409 || status === 403 || code === "computer_upgrade_required") {
      // Blocker or permissions changed since the notice was rendered: refresh authoritative server projection.
      void refreshConversationFailedTurns(notice.channelId, notice.parentMessageId);
    }
  } finally {
    useConversationFailedTurnStore.getState().setRetrying(notice.turnId, false);
  }
}

export interface ResolvedFailedTurnRow {
  notice: AgentFailedTurnNoticeWire;
  agentId: string;
  agentName: string;
  agentAvatarUrl: string | null;
  agentStatus: AgentStatus | undefined;
  machineId: string | null;
  runtimeId: string | null;
}

/**
 * Resolves agent names, avatars, and existing runtime status (never forces orange on failed turn).
 */
export function useResolvedFailedTurnRows(
  notices: readonly HeldFailedTurnNotice[],
  agentById?: ReadonlyMap<string, WorkerLineAgent>,
): ResolvedFailedTurnRow[] {
  const { formatMessage } = useIntl();
  const agents = useAgentStore((state) => state.agents);
  return useMemo(() => {
    if (notices.length === 0) return [];
    const fallback = formatMessage({ id: "activity.live.agentFallback" });
    return notices.map(({ notice }) => {
      const storeAgent = agents.find((item) => item.id === notice.agentId);
      const memberAgent = agentById?.get(notice.agentId);
      const agentName = storeAgent?.displayName || storeAgent?.name || memberAgent?.displayName || memberAgent?.name || fallback;
      const agentAvatarUrl = storeAgent?.avatarUrl ?? memberAgent?.avatarUrl ?? null;
      return {
        notice,
        agentId: notice.agentId,
        agentName,
        agentAvatarUrl,
        agentStatus: storeAgent?.status,
        machineId: storeAgent?.machineId ?? null,
        runtimeId: storeAgent?.runtime ?? null,
      };
    });
  }, [agentById, agents, formatMessage, notices]);
}
