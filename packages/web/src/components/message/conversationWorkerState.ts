import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { CONVERSATION_WORKER_STATES, CONVERSATION_WORKER_STATE_SOCKET_EVENT, WORKER_V1_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import type { ConversationWorkerState, ConversationWorkerStateResponse } from "@botiverse/raft-shared";
import api from "../../api/client";
import { useServerFeatureFlag } from "../../store/serverFeatureFlags";

/**
 * Worker v1, step 4 (docs/contracts/worker-events.md, "the conversation's
 * line"): who handles this conversation through a Worker now, one entry per
 * agent. Read with `GET /api/conversations/worker-state` when the line opens
 * and on a socket reconnect; then kept by `conversation:worker:state`, pushed
 * to the channel room only when a state changes. The page counts the time
 * itself. Only with the web's `workerV1` flag on: off, nothing is read or
 * listened to.
 */

/** A Worker's ended record's `system_subtype` (docs/contracts/worker-events.md, the ended record). */
export const WORKER_ENDED_RECORD_SUBTYPE = "worker.ended";

/** The conversation a line is for: a thread (its channel and root message) or a task conversation (its conversation channel and task). */
export type WorkerConversationTarget =
  | { channelId: string; parentMessageId: string; taskId?: undefined }
  | { channelId: string; taskId: string; parentMessageId?: undefined };

/** One agent's state as this tab holds it. */
export interface HeldConversationWorkerState {
  state: ConversationWorkerState;
  /** When this tab first saw the agent in this `state` kind (stalled: the 10 minutes were already past then). */
  stateSeenAtMs: number;
  /** When this tab first saw its current `doing`/`tool` (the push names no time for it). */
  doingSeenAtMs: number;
  /** When this tab took it (a read or a push): the line's times are at least as of then. */
  receivedAtMs: number;
}

type Held = Readonly<Record<string, Readonly<Record<string, HeldConversationWorkerState>>>>;

interface ConversationWorkerStore {
  byConversation: Held;
  /** Per conversation and agent: when this tab last took a push for it (`none` too). */
  pushedAtMs: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /**
   * A read's answer: replaces the conversation's states, except for an agent
   * pushed after the read was sent (`requestStartMs`): the push is newer.
   */
  replace: (key: string, states: readonly ConversationWorkerState[], nowMs: number, requestStartMs: number) => void;
  /** One agent's push. */
  apply: (key: string, state: ConversationWorkerState, nowMs: number) => void;
  /** No line shows this conversation any more: nothing of it is kept (a reopened one waits for its own read). */
  forget: (key: string) => void;
}

export function workerConversationKey(target: WorkerConversationTarget): string {
  return `${target.channelId}:${target.parentMessageId ?? ""}:${target.taskId ?? ""}`;
}

function keyOfState(state: ConversationWorkerState): string {
  return `${state.channelId}:${state.taskId ? "" : (state.parentMessageId ?? "")}:${state.taskId ?? ""}`;
}

function hold(previous: HeldConversationWorkerState | undefined, state: ConversationWorkerState, nowMs: number): HeldConversationWorkerState {
  const sameKind = previous?.state.state === state.state;
  const sameDoing = previous !== undefined && previous.state.doing === state.doing && previous.state.tool === state.tool;
  return {
    state,
    stateSeenAtMs: sameKind ? previous!.stateSeenAtMs : nowMs,
    doingSeenAtMs: sameDoing ? previous!.doingSeenAtMs : nowMs,
    receivedAtMs: nowMs,
  };
}

export const useConversationWorkerStore = create<ConversationWorkerStore>((set) => ({
  byConversation: {},
  pushedAtMs: {},
  replace: (key, states, nowMs, requestStartMs) => set((store) => {
    const previous = store.byConversation[key] ?? {};
    const pushed = store.pushedAtMs[key] ?? {};
    const newer = (agentId: string) => (pushed[agentId] ?? -Infinity) >= requestStartMs;
    const next: Record<string, HeldConversationWorkerState> = {};
    for (const state of states) {
      if (state.state === "none" || newer(state.agentId)) continue;
      next[state.agentId] = hold(previous[state.agentId], state, nowMs);
    }
    for (const [agentId, held] of Object.entries(previous)) {
      if (newer(agentId)) next[agentId] = held;
    }
    return { byConversation: { ...store.byConversation, [key]: next } };
  }),
  apply: (key, state, nowMs) => set((store) => {
    const previous = store.byConversation[key] ?? {};
    const next = { ...previous };
    if (state.state === "none") delete next[state.agentId];
    else next[state.agentId] = hold(previous[state.agentId], state, nowMs);
    return {
      byConversation: { ...store.byConversation, [key]: next },
      pushedAtMs: { ...store.pushedAtMs, [key]: { ...store.pushedAtMs[key], [state.agentId]: nowMs } },
    };
  }),
  forget: (key) => set((store) => {
    const byConversation = { ...store.byConversation };
    const pushedAtMs = { ...store.pushedAtMs };
    delete byConversation[key];
    delete pushedAtMs[key];
    return { byConversation, pushedAtMs };
  }),
}));

/** How many mounted lines show each conversation: the last one to go forgets it. */
const mountedLines = new Map<string, number>();

const STATE_KINDS = new Set<string>(CONVERSATION_WORKER_STATES);
const optionalString = (value: unknown) => value === undefined || typeof value === "string";

/** The push's payload, or null for anything that is not one. */
export function conversationWorkerStateOf(data: unknown): ConversationWorkerState | null {
  if (!data || typeof data !== "object") return null;
  const value = data as Record<string, unknown>;
  if (typeof value.channelId !== "string" || typeof value.agentId !== "string" || typeof value.sinceAt !== "string") return null;
  if (typeof value.state !== "string" || !STATE_KINDS.has(value.state)) return null;
  if (![value.parentMessageId, value.taskId, value.worker, value.waitingSinceAt, value.waitingFrom, value.quietSinceAt, value.doing, value.tool].every(optionalString)) return null;
  return value as unknown as ConversationWorkerState;
}

const EMPTY: Readonly<Record<string, HeldConversationWorkerState>> = {};

/** How often the line's times move on. */
const LINE_TICK_MS = 15_000;

/**
 * The agents whose Worker handles (or whose hand-back waits in) this
 * conversation, read and kept live while mounted; empty with the flag off or
 * no conversation. `nowMs` moves every few seconds, for the times.
 */
export function useConversationWorkerStates(target: WorkerConversationTarget | null | undefined): { states: readonly HeldConversationWorkerState[]; nowMs: number } {
  const flagOn = useServerFeatureFlag(WORKER_V1_FEATURE_FLAG_KEY).enabled;
  const enabled = flagOn && Boolean(target);
  const channelId = target?.channelId ?? null;
  const parentMessageId = target?.parentMessageId ?? null;
  const taskId = target?.taskId ?? null;
  const key = target ? workerConversationKey(target) : null;
  const held = useConversationWorkerStore((store) => (enabled && key ? store.byConversation[key] ?? EMPTY : EMPTY));
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!enabled || !key || !channelId) return;
    let live = true;
    mountedLines.set(key, (mountedLines.get(key) ?? 0) + 1);
    const read = () => {
      const requestStartMs = Date.now();
      const params: Record<string, string> = { channelId };
      if (taskId) params.taskId = taskId;
      else if (parentMessageId) params.parentMessageId = parentMessageId;
      api.get<ConversationWorkerStateResponse>("/conversations/worker-state", { params })
        .then(({ data }) => {
          if (!live) return;
          const states = (data?.states ?? []).map(conversationWorkerStateOf).filter((state): state is ConversationWorkerState => state !== null);
          useConversationWorkerStore.getState().replace(key, states, Date.now(), requestStartMs);
        })
        // A failed read shows nothing (the line is never a guess); 404 is flag off or a conversation not readable.
        .catch(() => { if (live) useConversationWorkerStore.getState().replace(key, [], Date.now(), requestStartMs); });
    };
    read();
    const onState = (data: unknown) => {
      const state = conversationWorkerStateOf(data);
      if (!state || keyOfState(state) !== key) return;
      useConversationWorkerStore.getState().apply(key, state, Date.now());
    };
    // The socket module is loaded when a line first listens, not when the typing line's module loads: it brings
    // the auth store (localStorage) with it, which the typing line's plain store tests do not have.
    let stopListening: (() => void) | null = null;
    void import("../../api/socket").then(({ getSocket }) => {
      if (!live) return;
      const socket = getSocket();
      socket.on(CONVERSATION_WORKER_STATE_SOCKET_EVENT, onState);
      socket.on("connect", read);
      stopListening = () => {
        socket.off(CONVERSATION_WORKER_STATE_SOCKET_EVENT, onState);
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
        useConversationWorkerStore.getState().forget(key);
      }
    };
  }, [channelId, enabled, key, parentMessageId, taskId]);

  const shown = enabled && Object.keys(held).length > 0;
  useEffect(() => {
    if (!shown) return;
    const tick = setInterval(() => setNowMs(Date.now()), LINE_TICK_MS);
    return () => clearInterval(tick);
  }, [shown]);

  const states = useMemo(() => Object.values(held).sort((a, b) => a.state.agentId.localeCompare(b.state.agentId)), [held]);
  // A new state (a read, a push) is shown with the time as of its arrival, not as of the last tick.
  const latestMs = states.reduce((latest, each) => Math.max(latest, each.receivedAtMs), nowMs);
  return { states, nowMs: latestMs };
}

/** Whether any agent has a line in this conversation (for the list's extra end). Reads the store only. */
export function useConversationWorkerLineAgentIds(target: WorkerConversationTarget | null | undefined): string {
  const flagOn = useServerFeatureFlag(WORKER_V1_FEATURE_FLAG_KEY, { prefetch: false }).enabled;
  const key = target ? workerConversationKey(target) : null;
  return useConversationWorkerStore((store) => (flagOn && key ? Object.keys(store.byConversation[key] ?? EMPTY).sort().join(",") : ""));
}
