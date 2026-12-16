/**
 * Message threads seen on `followedThreads` during this server session
 * (`threadChannelId <-> parentMessageId`). Because `followedThreads` is
 * unread-only (`?unreadOnly=1`), a followed thread drops off the list once
 * marked read or Done; remembering it here keeps `isThreadFollowed` and
 * `knownThreadFollow` true until a local unfollow, a served `followed: false`,
 * or `forgetRememberedFollowedThread` (`notification_prefs:updated`) says otherwise.
 */
import { isTaskConversationRow } from "../utils/taskConversation";
import { useRwFreshnessStore } from "./rwFreshness";
import { registerServerReset } from "./serverResetRegistry";
import type { FollowedThread } from "./threadStore";

const LISTED_FOLLOWED_CAP = 4_000;
const listedFollowedByChannel = new Map<string, string>();
const listedFollowedByParent = new Map<string, string>();

export function rememberFollowedThread(parentMessageId: string, threadChannelId: string): void {
  if (!parentMessageId || !threadChannelId) return;
  const oldThread = listedFollowedByParent.get(parentMessageId);
  if (oldThread && oldThread !== threadChannelId) listedFollowedByChannel.delete(oldThread);
  const oldParent = listedFollowedByChannel.get(threadChannelId);
  if (oldParent && oldParent !== parentMessageId) listedFollowedByParent.delete(oldParent);
  listedFollowedByChannel.delete(threadChannelId);
  listedFollowedByParent.delete(parentMessageId);
  listedFollowedByChannel.set(threadChannelId, parentMessageId);
  listedFollowedByParent.set(parentMessageId, threadChannelId);
  while (listedFollowedByChannel.size > LISTED_FOLLOWED_CAP) {
    const [evictChannel, evictParent] = listedFollowedByChannel.entries().next().value!;
    listedFollowedByChannel.delete(evictChannel);
    if (listedFollowedByParent.get(evictParent) === evictChannel) listedFollowedByParent.delete(evictParent);
  }
}

export function forgetRememberedFollowedThread(threadChannelId?: string | null): void {
  if (!threadChannelId) {
    listedFollowedByChannel.clear();
    listedFollowedByParent.clear();
    return;
  }
  const parentMessageId = listedFollowedByChannel.get(threadChannelId);
  listedFollowedByChannel.delete(threadChannelId);
  if (parentMessageId && listedFollowedByParent.get(parentMessageId) === threadChannelId) {
    listedFollowedByParent.delete(parentMessageId);
  }
}

export function rememberedFollowedParent(threadChannelId: string): string | undefined {
  return listedFollowedByChannel.get(threadChannelId);
}

export function isRememberedFollowedThread(parentMessageId: string, threadChannelId?: string | null): boolean {
  return listedFollowedByParent.has(parentMessageId)
    || (typeof threadChannelId === "string" && threadChannelId.length > 0 && listedFollowedByChannel.has(threadChannelId));
}

type FollowSyncSlice = {
  followedThreads: readonly FollowedThread[];
  followOverrides: Readonly<Record<string, boolean>>;
  summaries: Readonly<Record<string, unknown>>;
};

export function syncRememberedFollowedThreads(state: FollowSyncSlice, previous: FollowSyncSlice): void {
  if (
    state.followOverrides !== previous.followOverrides
    && Object.keys(state.followOverrides).length === 0
    && state.summaries !== previous.summaries
    && Object.keys(state.summaries).length === 0
  ) {
    forgetRememberedFollowedThread();
  }
  if (state.followedThreads !== previous.followedThreads && state.followedThreads.length > 0) {
    const rwFollowed = useRwFreshnessStore.getState().surfaces.followed;
    const unconfirmedSeed = rwFollowed.freshness === "stale" && !rwFollowed.confirmed && !rwFollowed.answered;
    if (!unconfirmedSeed) {
      for (const thread of state.followedThreads) {
        if (isTaskConversationRow(thread)) continue;
        if (state.followOverrides[thread.parentMessageId] === false) continue;
        rememberFollowedThread(thread.parentMessageId, thread.threadChannelId);
      }
    }
  }
}

registerServerReset(() => forgetRememberedFollowedThread());
