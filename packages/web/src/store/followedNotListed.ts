/**
 * #proj-deploy:#102: a reply into a thread the followed-thread list does not
 * hold used to reload the whole list (`realtime_fallback`, trigger
 * `followed_not_listed`), coalesced per 1.5 s. That was 99% of the list's
 * DB time in the 12-14 reconnect storm (1,551 s, 837 traces). Most of those
 * reloads could not change the list:
 *
 * - The list holds only followed threads with unread replies (`unreadOnly=1`,
 *   threadStore's fetchFollowedThreads, served since #9999). A reply that is
 *   not unread for this person (their own, or one in a thread shown read
 *   here: liveReplyUnread) cannot add a thread to it.
 * - `thread:updated` goes to every member of the parent channel, followers
 *   or not (server messageService.ts emitPlainThreadUpdated). For a thread
 *   this client knows is not followed, the reply follows the person only for
 *   the causes inboxUnfollowedThreadReply.ts lists (a mention, a system
 *   line, a joint parent, the parent's author, a 1:1 DM, ...).
 *
 * So, per reply into a thread not in the list (followedNotListed):
 *
 * - not unread for this person: nothing.
 * - known not followed and no cause that could follow them: nothing.
 * - known followed (a follow here, a served `followed: true`), a mention, a
 *   system line, a joint parent, no reply in the frame: the coalesced list
 *   reload, as before.
 * - otherwise (follow state unknown here, the parent not loaded, a parent
 *   authored here, a 1:1 DM): that one thread's summary is asked for
 *   (`GET /channels/:parent/threads?parentMessageIds=`, batched per parent
 *   channel in the same window). Its `followed` is read on the primary after
 *   the reply's own follows were written (they come before the emit), so
 *   `followed: false` means the reply did not follow the person: nothing to
 *   reload, and the summary keeps `followed: false`. Anything else (followed,
 *   a server without `followed`, a failed read) reloads the list.
 *
 * A thread answered `followed: false` after another person's reply has ruled
 * out the parent-author and 1:1-DM follows (either would have followed the
 * person on that reply, and neither undoes an explicit unfollow), so later
 * replies there are judged here with no read.
 *
 * A served `followed: false` is kept by threadStore (keepKnownFollowed) until
 * a summary says otherwise, so it is forgotten here wherever the server may
 * have followed the person since (noteReplyFollows, noteThreadFollowChanged):
 * their own reply (`replied` follows them, so it is set `true`), a reply that
 * mentions them or a system line (they may be followed: cleared, the next
 * reply asks), and a thread follow change from any device
 * (`notification_prefs:updated`, type thread, scopeId = the thread channel).
 *
 * The reads are bounded: the window is jittered (1.5–4 s) so reconnected
 * clients do not ask in step, at most 2 channel reads run at once, a thread
 * pending or in flight is not asked again, a channel's ids go in chunks of
 * 500 (the route's THREAD_SUMMARY_PARENT_IDS_MAX), and a window with more than
 * 5 channels reloads the list once instead. The reads carry trigger
 * `followed_not_listed_ask`.
 */
import api from "../api/client";
import { knownThreadFollow, threadReplyMayListUnfollowed } from "./inboxUnfollowedThreadReply";
import type { UnfollowedListingCause } from "./inboxUnfollowedThreadReply";
import { listFetchReasonHeaders } from "./listFetchReason";
import { useMessageStore } from "./messageStore";
import type { Message } from "./messageStore";
import { registerServerReset } from "./serverResetRegistry";
import { useServerStore } from "./serverStore";
import { forgetRememberedFollowedThread, rememberFollowedThread } from "./rememberedFollowedThreads";
import { useThreadStore } from "./threadStore";
import type { ThreadSummary } from "./threadStore";
import { liveReplyUnread } from "./visibleConversations";

/** The facts of a reply into a thread the followed list does not hold. */
export type FollowedMiss = {
  parentMessageId: string;
  threadChannelId: string;
  latestReply?: Message | null;
};

export type FollowedMissDecision = "not_unread" | "not_followed" | "reload" | "ask";

/** Coalesced list reload (`request`), plus `requestNow` once the ask window has already elapsed. */
export type FollowedListReload = (() => void) | { request: () => void; requestNow: () => void };

type ResolvedReload = { request: () => void; requestNow: () => void };

const resolveReload = (reload: FollowedListReload): ResolvedReload =>
  typeof reload === "function" ? { request: reload, requestNow: reload } : reload;

/** Causes a served `followed` read after the reply answers (their follows are written before the emit). */
const ASKABLE: ReadonlySet<UnfollowedListingCause> = new Set(["follow_unknown", "parent_unknown", "authored", "dm_participant"]);
/** Causes ruled out once a thread was answered not followed after another person's reply. */
const RULED_OUT_BY_ANSWER: ReadonlySet<UnfollowedListingCause> = new Set(["parent_unknown", "authored", "dm_participant"]);
const PLAIN_PARENT_TYPES: ReadonlySet<string> = new Set(["channel", "private", "dm"]);

/** The batching window: a random delay in [MIN, MAX), so clients reconnected together do not ask together. */
export const FOLLOWED_SUMMARY_ASK_DELAY_MS = 1_500;
export const FOLLOWED_SUMMARY_ASK_DELAY_MAX_MS = 4_000;
/** Channel summary reads in flight at once. */
export const FOLLOWED_SUMMARY_ASK_CONCURRENCY = 2;
/** More channels than this in one window: one list reload instead of a read per channel. */
export const FOLLOWED_SUMMARY_ASK_CHANNELS_MAX = 5;
/** The route's THREAD_SUMMARY_PARENT_IDS_MAX (server routes/channels.ts). */
export const FOLLOWED_SUMMARY_ASK_IDS_MAX = 500;
const ANSWERED_CAP = 2_000;

type SummaryRead = { channelId: string; threads: Map<string, string>; reloadOnce: () => void };

/** Threads answered `followed: false` after another person's reply (thread channel id). */
const answeredNotFollowed = new Set<string>();
/** Parent channel -> parent message -> its thread channel, waiting for the batched summary read. */
let pending = new Map<string, Map<string, string>>();
let pendingReload: ResolvedReload | null = null;
/** Parent messages pending or in flight: a thread is asked about once at a time. */
const asking = new Set<string>();
let queue: SummaryRead[] = [];
/** The summary's `followed` when the thread was queued: a late answer must not overwrite a value that changed since. */
const followedWhenQueued = new Map<string, boolean | undefined>();
let running = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
let generation = 0;

registerServerReset(() => resetFollowedNotListedForTests());

export function followedMissDecision(miss: FollowedMiss): FollowedMissDecision {
  const reply = miss.latestReply;
  if (!reply) return "reload";
  if (liveReplyUnread(miss.threadChannelId, reply) !== "unread") return "not_unread";
  const follow = knownThreadFollow(useThreadStore.getState(), miss.parentMessageId, miss.threadChannelId);
  if (follow === "followed") return "reload";
  const messages = useMessageStore.getState();
  const parentChannelId = reply.conversationContext?.parentChannelId;
  const parent = parentChannelId
    ? messages.channelMessages[parentChannelId]?.find((message) => message.id === miss.parentMessageId)
    : undefined;
  // Filter "unread": the Activity All overlay is not a follow and has no say over this list.
  const cause = threadReplyMayListUnfollowed({ viewerId: messages.currentUserId, reply, follow, parent, filter: "unread", listComplete: true });
  if (cause === null) return "not_followed";
  if (
    RULED_OUT_BY_ANSWER.has(cause)
    && (follow === "unfollowed_here" || (follow !== "unknown" && answeredNotFollowed.has(miss.threadChannelId)))
  ) return "not_followed";
  if (ASKABLE.has(cause) && parentChannelId) return "ask";
  return "reload";
}

/**
 * A reply into a thread the followed list does not hold: reload the list
 * (`reload`, socketBridge's coalesced followed-thread reload) only when the
 * reply could add the thread to it; see the file comment.
 */
export function followedNotListed(miss: FollowedMiss, reload: FollowedListReload): FollowedMissDecision {
  const decision = followedMissDecision(miss);
  noteReplyFollows(miss);
  const resolved = resolveReload(reload);
  if (decision === "reload") resolved.request();
  else if (decision === "ask") askSummary(miss.latestReply!.conversationContext!.parentChannelId!, miss, resolved);
  return decision;
}

/**
 * A reply that may have followed this person (their own, one that mentions
 * them, a system line): a served `followed: false` for the thread is out of
 * date. Their own reply into a plain thread follows them (`replied`,
 * reactivating an unfollow); the others may, so the next reply asks.
 */
function noteReplyFollows(miss: FollowedMiss): void {
  const reply = miss.latestReply;
  const viewerId = useMessageStore.getState().currentUserId;
  if (!reply || !viewerId) return;
  const own = reply.senderType === "user" && reply.senderId === viewerId;
  const mentioned = (reply.mentions ?? []).some((mention) => mention.type === "user" && mention.id === viewerId);
  const system = reply.messageType === "system" || reply.senderId === "system";
  if (!own && !mentioned && !system) return;
  answeredNotFollowed.delete(miss.threadChannelId);
  const context = reply.conversationContext;
  const followed = own && context?.channelType === "thread" && PLAIN_PARENT_TYPES.has(context.parentChannelType ?? "") ? true : undefined;
  // A served `true` stays: a mention or a system line unfollows no one.
  if (followed === undefined && useThreadStore.getState().summaries[miss.parentMessageId]?.followed === true) return;
  setServedFollowed([miss.parentMessageId], followed);
}

/**
 * A thread's follow changed on some device (`notification_prefs:updated`,
 * type thread; scopeId is the thread channel): what is known of its follow
 * here is out of date. With no thread named, every answer is forgotten.
 */
export function noteThreadFollowChanged(payload?: unknown): void {
  const frame = payload as { serverId?: unknown; scopeId?: unknown } | null | undefined;
  const threadChannelId = typeof frame?.scopeId === "string" && frame.scopeId.length > 0 ? frame.scopeId : null;
  if (!threadChannelId) {
    answeredNotFollowed.clear();
    forgetRememberedFollowedThread();
    return;
  }
  if (frame?.serverId !== undefined && frame.serverId !== useServerStore.getState().current?.id) return;
  answeredNotFollowed.delete(threadChannelId);
  forgetRememberedFollowedThread(threadChannelId);
  const summaries = useThreadStore.getState().summaries;
  const parents = Object.keys(summaries).filter((parentMessageId) => summaries[parentMessageId]?.threadChannelId === threadChannelId);
  setServedFollowed(parents, undefined);
}

/** Set the summaries' served `followed` (undefined: not known); a summary not held stays unheld. */
function setServedFollowed(parentMessageIds: readonly string[], followed: boolean | undefined): void {
  if (parentMessageIds.length === 0) return;
  useThreadStore.setState((state) => {
    let summaries: Record<string, ThreadSummary> | null = null;
    for (const parentMessageId of parentMessageIds) {
      const current = state.summaries[parentMessageId];
      if (!current || current.followed === followed) continue;
      const next: ThreadSummary = { ...current };
      if (followed === undefined) delete next.followed;
      else next.followed = followed;
      summaries ??= { ...state.summaries };
      summaries[parentMessageId] = next;
    }
    return summaries ? { summaries } : state;
  });
}

function pageVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

function askDelayMs(): number {
  return FOLLOWED_SUMMARY_ASK_DELAY_MS + Math.floor(Math.random() * (FOLLOWED_SUMMARY_ASK_DELAY_MAX_MS - FOLLOWED_SUMMARY_ASK_DELAY_MS));
}

function askSummary(parentChannelId: string, miss: FollowedMiss, reload: ResolvedReload): void {
  // A hidden page reads nothing: the list reload waits for it to be visible, as before.
  if (!pageVisible()) {
    reload.request();
    return;
  }
  // Pending or in flight: that answer covers this reply too (it is read after the reply's follows).
  if (asking.has(miss.parentMessageId)) return;
  asking.add(miss.parentMessageId);
  followedWhenQueued.set(miss.parentMessageId, useThreadStore.getState().summaries[miss.parentMessageId]?.followed);
  let parents = pending.get(parentChannelId);
  if (!parents) pending.set(parentChannelId, (parents = new Map()));
  parents.set(miss.parentMessageId, miss.threadChannelId);
  pendingReload = reload;
  if (timer !== null) return;
  timer = setTimeout(flushPending, askDelayMs());
}

function flushPending(): void {
  timer = null;
  const batch = pending;
  const reload = pendingReload;
  pending = new Map();
  pendingReload = null;
  if (!reload) return;
  if (batch.size > FOLLOWED_SUMMARY_ASK_CHANNELS_MAX) {
    // A burst over many channels (a reconnect): one list reload costs less than a read per channel.
    for (const threads of batch.values()) for (const parentMessageId of threads.keys()) {
      asking.delete(parentMessageId);
      followedWhenQueued.delete(parentMessageId);
    }
    reload.requestNow();
    return;
  }
  let reloaded = false;
  const reloadOnce = () => {
    if (reloaded) return;
    reloaded = true;
    reload.requestNow();
  };
  for (const [channelId, threads] of batch) {
    const entries = [...threads];
    for (let start = 0; start < entries.length; start += FOLLOWED_SUMMARY_ASK_IDS_MAX) {
      queue.push({ channelId, threads: new Map(entries.slice(start, start + FOLLOWED_SUMMARY_ASK_IDS_MAX)), reloadOnce });
    }
  }
  pump();
}

function pump(): void {
  while (running < FOLLOWED_SUMMARY_ASK_CONCURRENCY && queue.length > 0) {
    const read = queue.shift()!;
    const at = generation;
    running += 1;
    void readSummaries(read).finally(() => {
      if (at !== generation) return;
      running -= 1;
      for (const parentMessageId of read.threads.keys()) asking.delete(parentMessageId);
      pump();
    });
  }
}

async function readSummaries({ channelId, threads, reloadOnce }: SummaryRead): Promise<void> {
  const at = generation;
  const serverId = useServerStore.getState().current?.id;
  const queuedFollowed = new Map<string, boolean | undefined>();
  for (const parentMessageId of threads.keys()) {
    queuedFollowed.set(parentMessageId, followedWhenQueued.get(parentMessageId));
    followedWhenQueued.delete(parentMessageId);
  }
  let answer: Record<string, ThreadSummary | undefined>;
  try {
    const { data } = await api.get(`/channels/${channelId}/threads`, {
      params: { parentMessageIds: [...threads.keys()].join(",") },
      headers: listFetchReasonHeaders("realtime_fallback", { trigger: "followed_not_listed_ask", coalesced: threads.size }),
    });
    answer = (data ?? {}) as Record<string, ThreadSummary | undefined>;
  } catch {
    if (at === generation) reloadOnce();
    return;
  }
  if (at !== generation || useServerStore.getState().current?.id !== serverId) return;
  let reloadList = false;
  const notFollowed: string[] = [];
  const confirmedFollowed: string[] = [];
  for (const [parentMessageId, threadChannelId] of threads) {
    const served = answer[parentMessageId];
    // Changed since it was queued (own reply followed, a prefs frame cleared it): the answer is older than that.
    if (useThreadStore.getState().summaries[parentMessageId]?.followed !== queuedFollowed.get(parentMessageId)) continue;
    if (served?.followed === false) {
      notFollowed.push(parentMessageId);
      rememberAnswered(threadChannelId);
      forgetRememberedFollowedThread(threadChannelId);
    } else {
      if (served?.followed === true) {
        confirmedFollowed.push(parentMessageId);
        rememberFollowedThread(parentMessageId, threadChannelId);
      }
      reloadList = true;
    }
  }
  if (notFollowed.length > 0) setServedFollowed(notFollowed, false);
  if (confirmedFollowed.length > 0) setServedFollowed(confirmedFollowed, true);
  if (reloadList) reloadOnce();
}

function rememberAnswered(threadChannelId: string): void {
  answeredNotFollowed.delete(threadChannelId);
  answeredNotFollowed.add(threadChannelId);
  while (answeredNotFollowed.size > ANSWERED_CAP) answeredNotFollowed.delete(answeredNotFollowed.values().next().value!);
}

/** Test seam (and server switch): drop pending reads, answers in flight and remembered answers. */
export function resetFollowedNotListedForTests(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  pending = new Map();
  pendingReload = null;
  asking.clear();
  followedWhenQueued.clear();
  queue = [];
  running = 0;
  generation += 1;
  answeredNotFollowed.clear();
}
