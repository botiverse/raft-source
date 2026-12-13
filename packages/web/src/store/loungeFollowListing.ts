/**
 * Agent Lounge v0: a Lounge is listed in the sidebar for a person who follows
 * a thread there, and the server says so (`listed`) only when the DM list is
 * read. This module is the one place that keeps the client's `listed` up with
 * the follows it learns of in between:
 *
 * - a follow or an unfollow made here, whoever made it (a message's menu, a
 *   thread's head, a task's dialog, the tasks page, Activity, a thread in its
 *   own window): each is recorded in the thread store's overrides, and that
 *   record is what is watched, so no caller has to remember;
 * - a message of the person's own, which follows its thread on the server
 *   (noteOwnMessage, from the send);
 * - a thread in the followed-thread list, the ones the server followed for
 *   them included, once the server has answered that list;
 * - a thread whose follow state changed anywhere, another device too
 *   (noteThreadFollowFrame, from the server's frame).
 *
 * Where it can place a follow, `listed` turns true at once
 * (markLoungesListed). Where the DM list's answer could say more (an
 * unfollow in a Lounge, a thread whose channel is not known here, a Lounge
 * this client holds no summary of), it asks for that list again, whose
 * answer is the server's word (hydrateDmChannels): only for a person who has
 * Lounges, on a server that says `listed` (requestDmList).
 */
import { createCoalescedRefresh } from "../utils/coalescedRefresh";
import { emitStateTransitionTrace } from "../utils/stateTransitionTrace";
import { isLoungeChannel, markLoungesListed, nextPatchSeq } from "./channelDomain";
import { useChannelStore } from "./channelStore";
import { useInboxStore } from "./inboxStore";
import { useMessageStore } from "./messageStore";
import { useRwFreshnessStore } from "./rwFreshness";
import { AGENT_LOUNGE_FLAG_KEY, readServerFeatureFlag } from "./serverFeatureFlags";
import { registerServerReset } from "./serverResetRegistry";
import { useServerStore } from "./serverStore";
import { shownTaskConversationParent, shownTaskConversations } from "./shownTaskConversations";
import { findLoungeAgentId, findStoredChannel } from "./storedChannel";
import { useTaskStore } from "./taskStore";
import { useThreadStore } from "./threadStore";

/** A thread or a task's conversation this person follows: by its parent message, by its own channel, or both. */
export interface FollowedConversation {
  parentMessageId?: string | null;
  threadChannelId?: string | null;
  /** The channel it hangs off, when the caller knows it. */
  parentChannelId?: string | null;
}

type ChannelLists = ReturnType<typeof useChannelStore.getState>;
type ThreadLists = ReturnType<typeof useThreadStore.getState>;

/** How long requests for the DM list wait for each other: a burst of follows is one read. */
export const DM_LIST_READ_DELAY_MS = 1500;

/**
 * The conversations the DM list was already read again for, on this server:
 * once each. One still unplaced after that read is no Lounge the server lists
 * (a channel this person cannot see), and asking again would only loop. A
 * read that fails answered nothing: each conversation it was for may be
 * asked for once more (`retried`).
 */
const askedFor = new Set<string>();
const retried = new Set<string>();
/** The conversations the read now scheduled is for. */
const waiting = new Set<string>();
/**
 * The read now scheduled is (also) for an event that names no conversation
 * to remember: an unfollow, a frame, a follow the stores cannot place. If it
 * fails it is asked once more; that second read is for no new event, so its
 * failure asks nothing.
 */
let waitingForEvent = false;
/** Bumped when the server changes: a read still out then is another server's. */
let generation = 0;
/** A task's own conversation → its task's channel, where the stores once knew the task (this server). */
const taskChannels = new Map<string, string>();

const dmListRead = createCoalescedRefresh({
  run: () => {
    const ids = [...waiting];
    waiting.clear();
    const forEvent = waitingForEvent;
    waitingForEvent = false;
    const asked = generation;
    const before = useChannelStore.getState().dmListAnswer;
    void useChannelStore.getState().loadDMChannels().then(() => {
      if (asked !== generation || useChannelStore.getState().dmListAnswer !== before) return;
      // No answer was applied: the read failed.
      for (const id of ids) {
        if (retried.has(id)) continue;
        retried.add(id);
        askedFor.delete(id);
      }
      if (forEvent && listingCouldChange()) dmListRead.request();
    });
  },
  delayMs: DM_LIST_READ_DELAY_MS,
  isVisible: () => true,
});

function startOver(): void {
  generation += 1;
  askedFor.clear();
  retried.clear();
  waiting.clear();
  waitingForEvent = false;
  taskChannels.clear();
  dmListRead.cancel();
}

registerServerReset(startOver);

/** Test seam: forget what was asked for and drop a scheduled DM list read. */
export const __resetLoungeFollowListingForTests = startOver;

/** This person has Lounges at all: the server's flag is on and they are not a Guest. */
function hasLounges(): boolean {
  const server = useServerStore.getState().current;
  return !!server && server.role !== "guest" && readServerFeatureFlag(server.id, AGENT_LOUNGE_FLAG_KEY);
}

/**
 * Whether a DM list answer could change which Lounges are listed: this
 * person has Lounges at all (the server's flag is on and they are not a
 * Guest), and the server says `listed` (its last DM list answer named the
 * Lounges of agents with no DM, or a summary or a Lounge row carries the
 * field). Otherwise the read would cost a request and tell nothing.
 */
function listingCouldChange(): boolean {
  if (!hasLounges()) return false;
  const lists = useChannelStore.getState();
  return lists.dmListAnswer?.namesLounges === true
    || lists.dmChannels.some((dm) => typeof dm.lounge?.listed === "boolean")
    || lists.loungeChannels.some((row) => typeof row.listed === "boolean")
    || lists.dmlessLounges.some((entry) => typeof entry.lounge.listed === "boolean");
}

/**
 * Asks for the DM list again, soon, where its answer could matter
 * (listingCouldChange). `forIds`: the conversations it is asked for, each
 * once on this server; none: an event that may change the listing each time
 * it happens (a follow, an unfollow). Either way a read that fails is asked
 * once more: for those conversations when they next come up, for an event
 * by itself.
 */
function requestDmList(forIds?: readonly string[]): void {
  if (!listingCouldChange()) return;
  if (forIds) {
    const fresh = forIds.filter((id) => !askedFor.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) {
      askedFor.add(id);
      waiting.add(id);
    }
  } else {
    waitingForEvent = true;
  }
  dmListRead.request();
}

/** Whether `channelId` is a Lounge the stores know: its own row, or a summary of it from the DM list. */
function isKnownLounge(state: ChannelLists, channelId: string): boolean {
  return findLoungeAgentId(state, channelId) !== null;
}

/**
 * Whether the stores can say where `channelId` is listed: it is a channel or
 * a DM (nothing to list), or a Lounge with a summary from the DM list or a
 * row that carries the server's `listed`. Not so: a conversation unknown
 * here, or a Lounge row opened by its id alone.
 */
function isPlaced(state: ChannelLists, channelId: string): boolean {
  const row = findStoredChannel(state, channelId);
  if (row && !isLoungeChannel(row)) return true;
  if (state.dmChannels.some((dm) => dm.lounge?.channelId === channelId)) return true;
  if (state.dmlessLounges.some((entry) => entry.lounge.channelId === channelId)) return true;
  return typeof row?.listed === "boolean";
}

/**
 * The conversation a thread counts in for a Lounge's listing, given the
 * channel it hangs off. A thread inside a task's own conversation hangs off
 * that conversation, which is in no channel list; the server counts it for
 * the Lounge the task is in, so it counts in the task's channel here too,
 * where the stores know the task (its followed row, the open task dialog or
 * a task tab, the task itself). Anything else, a task they do not know included, is its
 * own. A conversation the lists know is not looked up, nor one the server
 * was already asked about: this runs for every parent on every list change.
 */
function listingChannel(lists: ChannelLists, channelId: string): string {
  if (findStoredChannel(lists, channelId) || isKnownLounge(lists, channelId)) return channelId;
  const known = taskChannels.get(channelId);
  if (known) return known;
  if (askedFor.has(channelId)) return channelId;
  const threads = useThreadStore.getState();
  const taskChannel = threads.followedThreads.find((thread) => thread.conversationKind === "task" && thread.threadChannelId === channelId)?.parentChannelId
    ?? (threads.taskModal?.taskId && threads.taskModal.threadChannelId === channelId ? threads.taskModal.parentChannelId : null)
    ?? shownTaskConversationParent(channelId)
    ?? allTasks().find((task) => task.conversationChannelId === channelId)?.channelId;
  if (!taskChannel) return channelId;
  taskChannels.set(channelId, taskChannel);
  return taskChannel;
}

function allTasks() {
  const tasks = useTaskStore.getState();
  return [...tasks.serverTasks, ...tasks.tasks, ...Object.values(tasks.tasksByChannelId).flat()];
}

/**
 * Where a thread hangs, for what a reply in it does to its follower's unread
 * (socketBridge). The server sends a reply's summary (`thread:updated`) to
 * the room of the channel the thread hangs off, and a person is in that room
 * by membership. A Lounge has no people among its members, so nobody is in
 * its room unless they have it open: there the reply's own `message:new`,
 * which every follower of the thread gets, is what counts.
 *
 * - `lounge`: a Lounge the stores know (its own row, or a summary of it).
 * - `unplaced`: a public channel in none of this person's lists, for a person
 *   who has Lounges: it may be a Lounge they were pulled into (mentioned in a
 *   thread there) and hold nothing of yet, or one only the DM list names and
 *   that list is still on its way. The channel list has a row for every
 *   public channel of the server, joined or not, so a channel the person has
 *   merely not joined is never this; while that list itself is loading, any
 *   public channel is.
 * - `other`: anything else (a channel, a DM, a task's conversation).
 */
export type ThreadParentPlace = "lounge" | "unplaced" | "other";

export function threadParentPlace(parentChannelId: string | null | undefined, parentChannelType?: string | null): ThreadParentPlace {
  if (!parentChannelId) return "other";
  const lists = useChannelStore.getState();
  if (isKnownLounge(lists, parentChannelId)) return "lounge";
  if (parentChannelType !== "channel" || !hasLounges()) return "other";
  return findStoredChannel(lists, parentChannelId) ? "other" : "unplaced";
}

/**
 * This person follows a thread in each of these conversations. `followedNow`:
 * the follow was just made (a DM list answer asked before it does not undo
 * it); else it is one the followed-thread list shows.
 */
function noteFollowedIn(parentIds: readonly string[], followedNow: boolean): void {
  if (parentIds.length === 0) return;
  const before = useChannelStore.getState();
  const channelIds = [...new Set(parentIds.map((id) => listingChannel(before, id)))];
  const after = markLoungesListed(before, channelIds, followedNow ? nextPatchSeq() : undefined);
  if (after !== before) {
    useChannelStore.setState(after);
    const listed = after.dmChannels !== before.dmChannels || after.loungeChannels !== before.loungeChannels || after.dmlessLounges !== before.dmlessLounges;
    if (listed) emitStateTransitionTrace({ domain: "channel", event: "lounge:listed", entityId: "lounge-list", touched: 1, outcomeDetail: "applied" });
  }
  // The lists are still on their way: what they bring is looked at when they land (the channel store's watch below).
  if (after.loading || after.dmsLoading) return;
  // What is left unplaced: a conversation unknown here (a Lounge the client has no trace of; a task it does not know).
  const unplaced = channelIds.filter((id) => !isPlaced(after, id));
  if (unplaced.length > 0) requestDmList(unplaced);
}

/** The Lounges among these conversations are listed: a thread was just followed in each. */
export function noteLoungeThreadsFollowed(channelIds: readonly string[]): void {
  noteFollowedIn(channelIds, true);
}

/**
 * The channel a followed conversation hangs off, as far as the stores can
 * say: the followed-thread list, the open thread or task dialog, its
 * Activity row, the loaded messages (the parent message in its channel, by
 * the thread's summary when only its channel is known; a reply naming its
 * parent channel), or the task whose conversation it is. Null: they cannot.
 * `threads`: the thread store as it was, for a thread it has since dropped.
 */
export function followedConversationParent(follow: FollowedConversation, threads: ThreadLists = useThreadStore.getState()): string | null {
  if (follow.parentChannelId) return follow.parentChannelId;
  // A thread known by one of its two ids: the other, where a summary names both.
  const summaryOf = (threadId: string) => Object.entries(threads.summaries).find(([, summary]) => summary.threadChannelId === threadId)?.[0];
  const parentMessageId = follow.parentMessageId || (follow.threadChannelId ? summaryOf(follow.threadChannelId) : null) || null;
  const threadChannelId = follow.threadChannelId || (parentMessageId ? threads.summaries[parentMessageId]?.threadChannelId : null) || null;
  const is = (candidate: { parentMessageId?: string | null; threadChannelId?: string | null }) => (
    (!!parentMessageId && candidate.parentMessageId === parentMessageId) || (!!threadChannelId && candidate.threadChannelId === threadChannelId)
  );
  const listed = threads.followedThreads.find(is);
  if (listed) return listed.parentChannelId;
  if (threads.openParentChannelId && is({ parentMessageId: threads.openParentMessageId, threadChannelId: threads.openThreadChannelId })) return threads.openParentChannelId;
  if (threads.taskModal?.parentChannelId && is(threads.taskModal)) return threads.taskModal.parentChannelId;
  const shownTask = shownTaskConversations().find((shown) => shown.parentChannelId && is({ threadChannelId: shown.threadChannelId }));
  if (shownTask?.parentChannelId) return shownTask.parentChannelId;
  const activityRow = useInboxStore.getState().items.find((item) => item.kind === "thread" && is(item));
  if (activityRow?.kind === "thread") return activityRow.parentChannelId;
  const { channelMessages } = useMessageStore.getState();
  if (parentMessageId) {
    for (const [channelId, messages] of Object.entries(channelMessages)) {
      // The thread's own replies are not where its parent message is.
      if (channelId !== threadChannelId && messages.some((message) => message.id === parentMessageId)) return channelId;
    }
  }
  if (threadChannelId) {
    const named = channelMessages[threadChannelId]?.find((message) => message.conversationContext?.parentChannelId);
    if (named?.conversationContext?.parentChannelId) return named.conversationContext.parentChannelId;
    const task = allTasks().find((candidate) => candidate.conversationChannelId === threadChannelId);
    if (task) return task.channelId;
  }
  return null;
}

/**
 * This person just followed a thread or a task's conversation. Its channel,
 * if that is a Lounge, is listed at once; when the stores cannot say which
 * channel it is in, the DM list says (requestDmList: where it could).
 */
export function noteThreadFollowed(follow: FollowedConversation): void {
  const parent = followedConversationParent(follow);
  if (parent) noteLoungeThreadsFollowed([parent]);
  else requestDmList();
}

/**
 * This person just unfollowed a thread or a task's conversation. Nothing
 * here knows whether it was the last one they followed in its Lounge: for a
 * thread placed in a Lounge the DM list is read again, and its answer takes
 * the Lounge off the list if it was. `threads`: the thread store as it was
 * before the unfollow, which drops the thread from its list.
 */
function noteThreadUnfollowed(follow: FollowedConversation, threads: ThreadLists): void {
  const parent = followedConversationParent(follow, threads);
  const lists = useChannelStore.getState();
  if (parent && isKnownLounge(lists, listingChannel(lists, parent))) requestDmList();
}

/**
 * A message this person sent was stored. Whoever posts follows the thread: a
 * reply's, a task conversation's, or the one a message of their own starts
 * in a Lounge. A thread the stores cannot place asks for the DM list once.
 */
export function noteOwnMessage(message: { channelId: string; conversationContext?: { parentChannelId?: string } | null }): void {
  const sentIn = findStoredChannel(useChannelStore.getState(), message.channelId);
  if (sentIn && sentIn.type !== "thread") {
    noteLoungeThreadsFollowed([message.channelId]);
    return;
  }
  const parent = followedConversationParent({ threadChannelId: message.channelId, parentChannelId: message.conversationContext?.parentChannelId });
  if (parent) noteLoungeThreadsFollowed([parent]);
  else requestDmList([message.channelId]);
}

/**
 * The server's frame for a thread's notification level, which is its follow
 * state for this person: a Follow or an Unfollow, here or on another device
 * (`notification_prefs:updated`, type `thread`: `scopeId` is the thread's
 * channel). A frame of another server (the person's room spans every server
 * they have open) says nothing of this one's lists. In a channel or a DM a
 * follow lists nothing. In a Lounge, or a thread the stores cannot place,
 * the DM list is read again where it could matter: its answer lists the
 * Lounge, or takes it off the list when that was the last thread followed.
 */
export function noteThreadFollowFrame(payload: unknown): void {
  const frame = payload as { serverId?: unknown; scopeId?: unknown } | null;
  if (typeof frame?.scopeId !== "string" || frame.scopeId.length === 0) return;
  if (frame.serverId !== useServerStore.getState().current?.id) return;
  const lists = useChannelStore.getState();
  const parent = followedConversationParent({ threadChannelId: frame.scopeId });
  // A thread inside a task's conversation counts in the task's channel.
  const row = parent ? findStoredChannel(lists, listingChannel(lists, parent)) : undefined;
  if (row && !isLoungeChannel(row)) return;
  requestDmList();
}

/**
 * The Lounges the followed-thread list has a thread in are listed (a task's
 * conversation there counts, as for the server's `listed`). Not before the
 * server has answered that list: until then it is empty or the copy saved on
 * the last visit, which may still show a thread unfollowed since, and would
 * list again a Lounge the DM list just took off.
 */
function noteFollowedList(): void {
  if (!useRwFreshnessStore.getState().surfaces.followed.answered) return;
  noteFollowedIn([...new Set(useThreadStore.getState().followedThreads.map((thread) => thread.parentChannelId))], false);
}

/** The keys `now` holds as `value` that `before` did not. */
function turned(value: boolean, now: Readonly<Record<string, boolean>>, before: Readonly<Record<string, boolean>>): string[] {
  return now === before ? [] : Object.keys(now).filter((key) => now[key] === value && before[key] !== value);
}

// The thread store's record of a follow or an unfollow made here is the
// follow itself, for every caller: a thread by its parent message, a task's
// conversation by its channel. Its followed-thread list also carries the
// threads the server followed for this person.
useThreadStore.subscribe((state, previous) => {
  for (const parentMessageId of turned(true, state.followOverrides, previous.followOverrides)) noteThreadFollowed({ parentMessageId });
  for (const threadChannelId of turned(true, state.taskFollowOverrides, previous.taskFollowOverrides)) noteThreadFollowed({ threadChannelId });
  for (const parentMessageId of turned(false, state.followOverrides, previous.followOverrides)) noteThreadUnfollowed({ parentMessageId }, previous);
  for (const threadChannelId of turned(false, state.taskFollowOverrides, previous.taskFollowOverrides)) noteThreadUnfollowed({ threadChannelId }, previous);
  if (state.followedThreads !== previous.followedThreads) noteFollowedList();
});

// The followed list is looked at from its first answer on.
useRwFreshnessStore.subscribe((state, previous) => {
  if (state.surfaces.followed.answered && !previous.surfaces.followed.answered) noteFollowedList();
});

// A DM list answer may have been worked out before a thread the list now
// shows was followed, and the lists may land after the followed threads did:
// whenever they change, the followed list is looked at again.
useChannelStore.subscribe((state, previous) => {
  if (
    state.dmChannels !== previous.dmChannels || state.dmlessLounges !== previous.dmlessLounges || state.loungeChannels !== previous.loungeChannels
    || state.channels !== previous.channels || state.loading !== previous.loading || state.dmsLoading !== previous.dmsLoading
  ) noteFollowedList();
});
