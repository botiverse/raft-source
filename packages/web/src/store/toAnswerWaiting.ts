/**
 * "Waiting on you" outside the To answer filter (#raft-architecture:#65,
 * artin's v13): how many of the cards in Activity's To answer list
 * (store/toAnswerStore, behind `to_answer_list`) wait in each conversation,
 * for the marks on threads, tasks, Activity rows and sidebar channels.
 *
 * Counted in the browser from the list already loaded: each card names its
 * conversation (a thread's or task's with its parent channel and parent
 * message). A row that ended (answered, withdrawn, closed, expired) is out at
 * once, as it is out of the list's count. Nothing listed (the flag off, the
 * list not read, another server's list) counts nothing.
 *
 * The list holds the newest TO_ANSWER_LIST_LIMIT cards: a conversation whose
 * waiting cards are all older than those shows no mark (rare; the header's
 * total, the server's count, stays right).
 */
import type { ToAnswerItem } from "@botiverse/raft-shared";

import type { ToAnswerEnded } from "./toAnswerStore";
import { useToAnswerStore } from "./toAnswerStore";
import { useServerStore } from "./serverStore";

export interface ToAnswerWaitingIndex {
  /** Cards waiting in the conversation itself, by its id (a channel's, a DM's, a thread's, a task's), and a Joint one's by its canonical id too. */
  byConversation: ReadonlyMap<string, number>;
  /** Cards waiting in a thread, by the message it hangs off (a task's conversation carries none). */
  byParentMessage: ReadonlyMap<string, number>;
  /** Cards waiting in a channel and every thread and task in it, by the channel's id. */
  byChannel: ReadonlyMap<string, number>;
}

const EMPTY_INDEX: ToAnswerWaitingIndex = { byConversation: new Map(), byParentMessage: new Map(), byChannel: new Map() };

function add(map: Map<string, number>, key: string | undefined): void {
  if (key) map.set(key, (map.get(key) ?? 0) + 1);
}

/** The counts of the rows still waiting (ended rows left out). */
export function toAnswerWaitingIndex(items: readonly ToAnswerItem[], ended: Readonly<Record<string, ToAnswerEnded>>): ToAnswerWaitingIndex {
  if (items.length === 0) return EMPTY_INDEX;
  const byConversation = new Map<string, number>();
  const byParentMessage = new Map<string, number>();
  const byChannel = new Map<string, number>();
  for (const item of items) {
    if (ended[item.messageId]) continue;
    const { conversation } = item;
    add(byConversation, conversation.id);
    // A Joint conversation's canonical id too: a task names its conversation by it.
    add(byConversation, conversation.canonicalId);
    add(byParentMessage, conversation.parentMessageId);
    add(byChannel, conversation.parent?.id ?? conversation.id);
  }
  return { byConversation, byParentMessage, byChannel };
}

// One index per (items, ended) pair: every mark on screen reads the same one.
let cache: { items: readonly ToAnswerItem[]; ended: Readonly<Record<string, ToAnswerEnded>>; index: ToAnswerWaitingIndex } | null = null;

function currentIndex(items: readonly ToAnswerItem[], ended: Readonly<Record<string, ToAnswerEnded>>): ToAnswerWaitingIndex {
  if (cache?.items !== items || cache.ended !== ended) cache = { items, ended, index: toAnswerWaitingIndex(items, ended) };
  return cache.index;
}

/**
 * A number read from the current server's list; 0 while it holds none.
 * Each mark picks its own number, so a card ending re-renders only the marks whose number changed.
 */
export function useToAnswerWaiting(pick: (index: ToAnswerWaitingIndex) => number): number {
  const currentServerId = useServerStore((s) => s.current?.id ?? null);
  return useToAnswerStore((s) => (
    s.status === "idle" || s.serverId === null || s.serverId !== currentServerId ? 0 : pick(currentIndex(s.items, s.ended))
  ));
}

/** Cards waiting in one conversation (a channel's or DM's own, a thread's, a task's). */
export function useToAnswerWaitingIn(conversationId: string | null | undefined): number {
  return useToAnswerWaiting((index) => (conversationId ? index.byConversation.get(conversationId) ?? 0 : 0));
}

/**
 * Cards waiting in the thread under a message (its replies): by the thread's
 * own conversation when it is known, else by the message it hangs off.
 */
export function useToAnswerWaitingInThreadOf(parentMessageId: string | null | undefined, threadChannelId?: string | null): number {
  return useToAnswerWaiting((index) => {
    if (!parentMessageId) return 0;
    return (threadChannelId ? index.byConversation.get(threadChannelId) : undefined) ?? index.byParentMessage.get(parentMessageId) ?? 0;
  });
}

/** Cards waiting in a channel, its threads and its tasks together (the sidebar's mark). */
export function useToAnswerWaitingInChannel(channelId: string | null | undefined): number {
  return useToAnswerWaiting((index) => (channelId ? index.byChannel.get(channelId) ?? 0 : 0));
}

/**
 * Cards waiting in a task's discussion: its own conversation (task v2), by
 * that conversation's id (in a Joint channel the task carries the canonical
 * one, which the list's item names beside the local face's); a pre-v2 task
 * with none talks in its host message's thread, found by that message.
 */
export function useToAnswerWaitingInTask(task: { messageId: string; conversationChannelId?: string | null }): number {
  const { messageId, conversationChannelId } = task;
  return useToAnswerWaiting((index) => (
    conversationChannelId ? index.byConversation.get(conversationChannelId) ?? 0 : index.byParentMessage.get(messageId) ?? 0
  ));
}
