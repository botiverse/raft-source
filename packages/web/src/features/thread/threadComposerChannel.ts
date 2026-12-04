/**
 * The channel id the thread panel's composer listens on. A thread nobody has
 * replied to yet has no conversation of its own, so its composer runs under
 * `pending-thread:<conversationKey>` until the first reply creates one.
 * Anything that targets "this thread's composer" (Quote, mention-insert) must
 * use this same id, or it falls back to the channel composer behind the panel.
 */
export function threadComposerChannelId(threadChannelId: string | null, conversationKey: string | null): string | undefined {
  if (threadChannelId) return threadChannelId;
  return conversationKey ? pendingThreadComposerChannelId(conversationKey) : undefined;
}

export function pendingThreadComposerChannelId(conversationKey: string): string {
  return `pending-thread:${conversationKey}`;
}
