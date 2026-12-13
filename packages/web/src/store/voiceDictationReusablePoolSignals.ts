/**
 * Tiny zero-dependency lifecycle signal leaf for the lazy dictation v3 reusable
 * token pool (`#wg-live:#62`, `#wg-live:#64`).
 *
 * Kept completely free of dictation SDK and store imports so cold-boot modules
 * (`authStore.ts`, `authCrossTabSync.ts`, `api/client.ts`, `serverStore.ts`,
 * and `voiceDictationDictionaryStore.ts`) can immediately evict cached 1-hour
 * reusable tokens and close warm WebSockets on logout, account switch, server
 * removal, or personal-dictionary edits without pulling any dictation SDK code
 * into the startup bundle (0 KB cold boot).
 */

export const VOICE_DICTATION_REUSABLE_POOL_BROADCAST_CHANNEL = "raft:voice-dictation-reusable-pool";

export interface VoiceDictationReusablePoolLifecycleListener {
  onInvalidateUser: (userId: string | null, reason: string) => void;
  onInvalidateServer: (serverId: string, reason: string) => void;
  onClearAll: (reason: string) => void;
}

interface CrossTabDictionaryChangedPayload {
  readonly type: "dictionary_changed";
  readonly userId: string | null;
  readonly reason: string;
}

interface BroadcastChannelLike {
  postMessage: (message: unknown) => void;
  close: () => void;
  onmessage: ((event: { data: unknown }) => void) | null;
  unref?: () => void;
}

const lifecycleListeners = new Set<VoiceDictationReusablePoolLifecycleListener>();
let receiverChannel: BroadcastChannelLike | null = null;

function openBroadcastChannel(): BroadcastChannelLike | null {
  if (typeof BroadcastChannel !== "function") return null;
  try {
    const channel = new BroadcastChannel(VOICE_DICTATION_REUSABLE_POOL_BROADCAST_CHANNEL) as unknown as BroadcastChannelLike;
    channel.unref?.();
    return channel;
  } catch {
    return null;
  }
}

function isCrossTabDictionaryChangedPayload(raw: unknown): raw is CrossTabDictionaryChangedPayload {
  if (!raw || typeof raw !== "object") return false;
  const msg = raw as Record<string, unknown>;
  if (msg.type !== "dictionary_changed") return false;
  if (msg.userId !== null && typeof msg.userId !== "string") return false;
  return typeof msg.reason === "string" && msg.reason.length > 0;
}

function ensureReceiverChannel(): void {
  if (receiverChannel || lifecycleListeners.size === 0) return;
  const channel = openBroadcastChannel();
  if (!channel) return;
  channel.onmessage = (event) => {
    if (!isCrossTabDictionaryChangedPayload(event.data)) return;
    const normalizedUserId = typeof event.data.userId === "string" && event.data.userId.length > 0
      ? event.data.userId
      : null;
    for (const listener of lifecycleListeners) {
      try {
        listener.onInvalidateUser(normalizedUserId, "cross_tab_dictionary_updated");
      } catch {
        // Cross-tab invalidation must never throw.
      }
    }
  };
  receiverChannel = channel;
}

function closeReceiverChannelIfUnused(): void {
  if (lifecycleListeners.size > 0 || !receiverChannel) return;
  const channel = receiverChannel;
  receiverChannel = null;
  try {
    channel.onmessage = null;
    channel.close();
  } catch {
    // Best-effort close.
  }
}

function broadcastDictionaryChanged(userId: string | null, reason: string): void {
  // Never includes dictionary term text — only userId and static reason code.
  const payload: CrossTabDictionaryChangedPayload = {
    type: "dictionary_changed",
    userId,
    reason,
  };
  if (receiverChannel) {
    try {
      // BroadcastChannel never echoes back to the same instance, only to other tabs/windows.
      receiverChannel.postMessage(payload);
    } catch {
      // Best-effort cross-tab broadcast.
    }
    return;
  }
  const sender = openBroadcastChannel();
  if (!sender) return;
  try {
    sender.postMessage(payload);
  } catch {
    // Best-effort cross-tab broadcast.
  } finally {
    try {
      sender.close();
    } catch {
      // Best-effort close.
    }
  }
}

/** Register the lazily-loaded dictation reusable pool to receive lifecycle invalidation signals. */
export function registerVoiceDictationReusablePoolLifecycleListener(
  listener: VoiceDictationReusablePoolLifecycleListener,
): () => void {
  lifecycleListeners.add(listener);
  ensureReceiverChannel();
  return () => {
    lifecycleListeners.delete(listener);
    closeReceiverChannelIfUnused();
  };
}

/**
 * Invalidate all cached reusable dictation tokens & warm streams for `userId`
 * (or all scopes when `userId` is omitted) after any personal-dictionary edit,
 * deletion, clear, or enabled-toggle change, because personal dictionary terms
 * are baked into the 1-hour token's `hot` claim at mint time. Also broadcasts
 * to other same-origin tabs/windows via `BroadcastChannel` (userId only).
 */
export function notifyVoiceDictationDictionaryChanged(
  userId?: string | null,
  reason = "dictionary_updated",
): void {
  const normalizedUserId = typeof userId === "string" && userId.length > 0 ? userId : null;
  for (const listener of lifecycleListeners) {
    try {
      listener.onInvalidateUser(normalizedUserId, reason);
    } catch {
      // Cache invalidation listeners must never break dictionary updates.
    }
  }
  broadcastDictionaryChanged(normalizedUserId, reason);
}

/** Invalidate cached reusable dictation token & warm stream for a removed/left server. */
export function notifyVoiceDictationServerRemoved(
  serverId: string,
  reason = "server_removed",
): void {
  if (!serverId) return;
  for (const listener of lifecycleListeners) {
    try {
      listener.onInvalidateServer(serverId, reason);
    } catch {
      // Cache invalidation listeners must never break server teardown.
    }
  }
}

/** Wipe all cached reusable dictation tokens, cooldowns, and warm streams on logout / session clear. */
export function notifyVoiceDictationSessionCleared(reason = "logout"): void {
  for (const listener of lifecycleListeners) {
    try {
      listener.onClearAll(reason);
    } catch {
      // Cache invalidation listeners must never interrupt logout or 401 redirect.
    }
  }
}
