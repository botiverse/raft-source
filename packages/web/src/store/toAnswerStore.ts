/**
 * Activity's "To answer" list (待回答, #triage:#654; shared toAnswer.ts,
 * docs/contracts/to-answer.md): the open question and request cards waiting on
 * the person in the current server, behind `to_answer_list`.
 *
 * - Read from GET /api/actions/to-answer, which decides every card (its
 *   conversation readable, the card theirs to answer); nothing here decides
 *   who sees what. The app shell (features/thread/useToAnswerListLive, for
 *   the marks outside Activity: store/toAnswerWaiting) and ThreadsInbox ask
 *   for a read, only while the flag is on, so with it off nothing is ever
 *   fetched.
 * - Live: `to-answer:changed` (store/listChangedSocket.ts). `opened` re-reads
 *   (debounced); `ended` marks the row ("Answered by X", "Withdrawn"...), takes
 *   it out of the count at once and removes it TO_ANSWER_ENDED_LINGER_MS
 *   later. A reconnect re-reads (events are not replayed).
 * - A card's deadline sends no event: a timer at the nearest `expiresAt`
 *   ends the rows past it the same way.
 * - Whether "To answer" is the Filter's choice is kept per server with the
 *   other choices (store/activityFilterPreference); this store holds it for
 *   the current server so the inbox store, which knows nothing of it, keeps
 *   All under it.
 */
import { clearClockTimeout, currentTimeMs, setClockTimeout } from "@botiverse/raft-shared";
import type { ToAnswerChangedEvent, ToAnswerItem, ToAnswerListResponse } from "@botiverse/raft-shared";
import { create } from "zustand";

import api from "../api/client";
import { readActivityFilterChoice } from "./activityFilterPreference";
import { useServerStore } from "./serverStore";

/** How long an ended row stays, saying how it ended, before it leaves. */
export const TO_ANSWER_ENDED_LINGER_MS = 2_000;
/** Re-reads asked for within this window are one read. */
export const TO_ANSWER_REFETCH_DEBOUNCE_MS = 500;
/** The longest a timer may wait (setTimeout's limit); a later deadline is looked at again then. */
const MAX_TIMER_MS = 2_147_483_647;

/** How a row stopped waiting: the card's state as the event says it, and who ended it. */
export type ToAnswerEnded = { state: string; byName?: string };

export type ToAnswerStatus = "idle" | "loading" | "loaded" | "failed";

interface ToAnswerState {
  /** The server the list is of; null before the first read. */
  serverId: string | null;
  items: ToAnswerItem[];
  /** Cards still waiting, as the server counts them (beyond the rows listed), less the rows ended since. */
  count: number;
  status: ToAnswerStatus;
  /** Rows that stopped waiting and are about to leave, by carrier message id. */
  ended: Readonly<Record<string, ToAnswerEnded>>;
  /** "To answer" is the Filter's kept choice, for `chosenServerId`. */
  chosen: boolean;
  chosenServerId: string | null;
  /**
   * The row last opened in Activity's detail slot: its card's message and the
   * slot it opened (`<kind>:<id>`). The row looks open (raft-ui's active) while
   * that slot is still the one shown, as an ordinary Activity row does.
   */
  opened: { messageId: string; slot: string } | null;
}

const initial: ToAnswerState = {
  serverId: null,
  items: [],
  count: 0,
  status: "idle",
  ended: {},
  chosen: false,
  chosenServerId: null,
  opened: null,
};

export const useToAnswerStore = create<ToAnswerState>()(() => ({ ...initial }));

let generation = 0;
/**
 * Rows that ended, by the read generation current when they did: a read
 * started before that (its answer may still list the card) must not bring
 * the row back once its linger has removed it. Cleared by a read started after.
 */
const endedAtGeneration = new Map<string, number>();
let refetchTimer: unknown = null;
let expiryTimer: unknown = null;
const lingerTimers = new Map<string, unknown>();

function clearTimers(): void {
  if (refetchTimer !== null) clearClockTimeout(refetchTimer);
  if (expiryTimer !== null) clearClockTimeout(expiryTimer);
  for (const timer of lingerTimers.values()) clearClockTimeout(timer);
  refetchTimer = null;
  expiryTimer = null;
  lingerTimers.clear();
}

/** Forget everything (logout, tests). */
export function resetToAnswerStore(): void {
  generation += 1;
  clearTimers();
  endedAtGeneration.clear();
  useToAnswerStore.setState({ ...initial });
}

/** Whether "To answer" is the kept Filter choice for `serverId` (read from storage once per server). */
export function syncToAnswerChoice(serverId: string | null): boolean {
  const state = useToAnswerStore.getState();
  if (state.chosenServerId === serverId) return state.chosen;
  const chosen = readActivityFilterChoice(serverId) === "toAnswer";
  useToAnswerStore.setState({ chosen, chosenServerId: serverId });
  return chosen;
}

export function setToAnswerChosen(serverId: string | null, chosen: boolean): void {
  useToAnswerStore.setState({ chosen, chosenServerId: serverId });
}

function endedListed(items: readonly ToAnswerItem[], ended: Readonly<Record<string, ToAnswerEnded>>): number {
  return items.filter((item) => ended[item.messageId]).length;
}

/**
 * Marks the row ended, out of the count now, and removes it after the linger:
 * on a `to-answer:changed`, at its deadline, or as this person closed it from
 * its row menu (ToAnswerList). The first end is the one kept.
 */
export function endToAnswerRow(messageId: string, how: ToAnswerEnded): void {
  const state = useToAnswerStore.getState();
  if (state.ended[messageId] || !state.items.some((item) => item.messageId === messageId)) return;
  const ended = { ...state.ended, [messageId]: how };
  endedAtGeneration.set(messageId, generation);
  useToAnswerStore.setState({ ended, count: Math.max(0, state.count - 1) });
  lingerTimers.set(messageId, setClockTimeout(() => {
    lingerTimers.delete(messageId);
    const now = useToAnswerStore.getState();
    const { [messageId]: _gone, ...rest } = now.ended;
    useToAnswerStore.setState({ items: now.items.filter((item) => item.messageId !== messageId), ended: rest });
  }, TO_ANSWER_ENDED_LINGER_MS));
}

/** Ends the rows past their deadline, then waits for the next one. Not a question's: its expiry is soft (#triage:#763), it still waits. */
function scheduleExpiry(): void {
  if (expiryTimer !== null) clearClockTimeout(expiryTimer);
  expiryTimer = null;
  const { items, ended } = useToAnswerStore.getState();
  const now = currentTimeMs();
  let next = Number.POSITIVE_INFINITY;
  for (const item of items) {
    if (ended[item.messageId] || !item.expiresAt || item.kind !== "request") continue;
    const at = Date.parse(item.expiresAt);
    if (!Number.isFinite(at)) continue;
    if (at <= now) endToAnswerRow(item.messageId, { state: "expired" });
    else next = Math.min(next, at);
  }
  if (Number.isFinite(next)) expiryTimer = setClockTimeout(scheduleExpiry, Math.min(next - now, MAX_TIMER_MS));
}

/** Reads the list of `serverId` now. A read for another server, or overtaken by a newer one, is dropped. */
export async function loadToAnswer(serverId: string): Promise<void> {
  const request = ++generation;
  const state = useToAnswerStore.getState();
  if (state.serverId !== serverId) {
    clearTimers();
    endedAtGeneration.clear();
    useToAnswerStore.setState({ serverId, items: [], count: 0, ended: {}, status: "loading" });
  } else if (state.status !== "loaded") {
    useToAnswerStore.setState({ status: "loading" });
  }
  try {
    const { data } = await api.get<ToAnswerListResponse>("/actions/to-answer", { headers: { "X-Server-Id": serverId } });
    if (request !== generation || useToAnswerStore.getState().serverId !== serverId) return;
    const { ended } = useToAnswerStore.getState();
    // A read started before a row ended may still list it: keep it out (its linger may have removed it already).
    // A read started after it settles the matter.
    const stale = new Set<string>();
    for (const [id, at] of endedAtGeneration) {
      if (request <= at) stale.add(id);
      else endedAtGeneration.delete(id);
    }
    const items = data.items.filter((row) => !stale.has(row.messageId) || ended[row.messageId]);
    const dropped = data.items.length - items.length;
    // A row still marked ended stays shown, saying so, until its linger ends; it no longer counts.
    useToAnswerStore.setState({ items, count: Math.max(0, data.count - dropped - endedListed(items, ended)), status: "loaded" });
    scheduleExpiry();
  } catch {
    if (request !== generation || useToAnswerStore.getState().serverId !== serverId) return;
    // The rows already shown stay; a first read that failed says so.
    useToAnswerStore.setState((current) => ({ status: current.status === "loaded" ? "loaded" : "failed" }));
  }
}

/** Re-reads the list if one was read for `serverId`, after a short wait that folds a burst into one read. */
export function requestToAnswerRefetch(serverId: string | null): void {
  const state = useToAnswerStore.getState();
  // Only the list of the server on screen: one left behind is read again when Activity there asks.
  if (!serverId || state.serverId !== serverId || state.status === "idle" || useServerStore.getState().current?.id !== serverId) return;
  if (refetchTimer !== null) clearClockTimeout(refetchTimer);
  refetchTimer = setClockTimeout(() => {
    refetchTimer = null;
    void loadToAnswer(serverId);
  }, TO_ANSWER_REFETCH_DEBOUNCE_MS);
}

/** Applies one `to-answer:changed` (shared toAnswer.ts) to the list it is about. */
export function applyToAnswerChanged(event: ToAnswerChangedEvent): void {
  const state = useToAnswerStore.getState();
  if (state.status === "idle" || event.serverId !== state.serverId) return;
  if (event.change === "opened") {
    requestToAnswerRefetch(event.serverId);
    return;
  }
  endToAnswerRow(event.messageId, { state: event.state, ...(event.byName ? { byName: event.byName } : {}) });
}

/** The event as it arrives off the socket: only a well-formed one is applied. */
export function parseToAnswerChanged(data: unknown): ToAnswerChangedEvent | null {
  if (typeof data !== "object" || data === null) return null;
  const event = data as Record<string, unknown>;
  if (typeof event.serverId !== "string" || typeof event.messageId !== "string") return null;
  if (event.change === "opened") return { serverId: event.serverId, messageId: event.messageId, change: "opened" };
  if (event.change !== "ended" || typeof event.state !== "string") return null;
  return {
    serverId: event.serverId,
    messageId: event.messageId,
    change: "ended",
    state: event.state,
    ...(typeof event.byUserId === "string" ? { byUserId: event.byUserId } : {}),
    ...(typeof event.byName === "string" ? { byName: event.byName } : {}),
  };
}

// Signed out (no current server): the person's list goes with them.
useServerStore.subscribe((state, previous) => {
  if (previous.current && !state.current) resetToAnswerStore();
});
