import { useCallback, useEffect, useRef } from "react";
import { prefetchConversationOnIntent } from "../../../navigation/conversationPrefetch";

/** How long the mouse rests on a row before its read goes out: long enough to skip rows the pointer only crosses. */
export const ROW_INTENT_DWELL_MS = 120;

/**
 * Pointer handlers for a sidebar conversation row: after the mouse rests on
 * it for ROW_INTENT_DWELL_MS, the conversation's first read is sent
 * (prefetchConversationOnIntent). Mouse only: touch and pen have no hover
 * before the tap. `conversationId` null (no conversation yet) does nothing.
 */
export function useRowIntentPrefetch(kind: "channel" | "dm", conversationId: string | null) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancel = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
  }, []);
  const onPointerEnter = useCallback((event: React.PointerEvent) => {
    if (event.pointerType !== "mouse" || !conversationId) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = undefined;
      prefetchConversationOnIntent(kind, conversationId, window.location.pathname);
    }, ROW_INTENT_DWELL_MS);
  }, [conversationId, kind]);
  useEffect(() => cancel, [cancel]);
  return { onPointerEnter, onPointerLeave: cancel };
}
