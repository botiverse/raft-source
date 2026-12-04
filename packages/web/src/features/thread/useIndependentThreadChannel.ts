import { useCallback, useEffect, useState } from "react";
import { useThreadStore } from "../../store/threadStore";
import type { ThreadLookupError } from "../../store/threadChannelLookup";

/**
 * Local thread resolution for an independent surface (such as an object-window
 * thread or local side thread inside a channel object window) that passes an
 * explicit `threadIdentity` without owning `threadStore`'s global `openThread*` slot.
 */
export function useIndependentThreadChannel({
  enabled,
  parentChannelId,
  parentMessageId,
  knownThreadChannelId,
}: {
  enabled: boolean;
  parentChannelId: string | null;
  parentMessageId: string | null;
  knownThreadChannelId: string | null;
}): {
  resolvedThreadChannelId: string | null;
  resolving: boolean;
  resolveError: ThreadLookupError | null;
  retryResolve: () => void;
} {
  const [settled, setSettled] = useState<{
    key: string;
    threadChannelId: string | null;
    error: ThreadLookupError | null;
  } | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  const activeKey = enabled && parentChannelId && parentMessageId && !knownThreadChannelId
    ? `${parentChannelId}:${parentMessageId}:${retryToken}`
    : null;

  useEffect(() => {
    if (!activeKey || !parentChannelId || !parentMessageId) return;
    let cancelled = false;
    void useThreadStore
      .getState()
      .resolveThreadChannelForParent(parentChannelId, parentMessageId)
      .then((result) => {
        if (cancelled) return;
        setSettled({
          key: activeKey,
          threadChannelId: result.threadChannelId,
          error: result.error,
        });
      });
    return () => {
      cancelled = true;
    };
  }, [activeKey, parentChannelId, parentMessageId]);

  const retryResolve = useCallback(() => {
    setRetryToken((token) => token + 1);
  }, []);

  const matched = activeKey !== null && settled?.key === activeKey ? settled : null;
  const effectiveId = knownThreadChannelId ?? matched?.threadChannelId ?? null;

  return {
    resolvedThreadChannelId: effectiveId,
    resolving: activeKey !== null && matched === null,
    resolveError: activeKey !== null && matched !== null ? matched.error : null,
    retryResolve,
  };
}
