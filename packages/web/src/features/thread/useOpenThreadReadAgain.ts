import { useCallback, useEffect, useRef } from "react";
import type { RefObject } from "react";
import { isAutoReadHeld } from "../../store/autoReadHold";
import { canAutoMarkDocumentRead, queueThreadLiveReplyReadSync } from "../../store/messageStore";
import { hasOpenThreadPanel, hasReadyOpenThreadPanel, registerOpenThreadPanel } from "../../store/openThreadReadSaved";
import { forgetSkippedSeenRead, hasSkippedSeenRead } from "../../store/seenReadCatchUp";
import { useThreadStore } from "../../store/threadStore";
import { isThreadUnreadLocally } from "../../store/threadUnreadLocal";
import { useOwnerDocument } from "../../utils/ownerDocument";

export interface OpenThreadReadAgain {
  /** Persists the read of replies that landed in view; one the explicit-activity gate refused waits for the next activity. */
  persistLiveRead: (seq: number) => void;
  /** A reply arrived while the reader was scrolled up. */
  noteUnseenLiveReply: () => void;
  /** The timeline reached (or left) the bottom: reaching it reads the thread when nothing newer is loaded. */
  readAtBottom: (atBottom: boolean) => void;
}

/**
 * Reading the open thread after its open (#triage:#157): "if I can see it,
 * it's read". Tracks `ownerDocument` (#377) so an object window's thread
 * panel only marks read when its own window is focused/visible.
 */
export function useOpenThreadReadAgain({
  threadChannelId,
  parentMessageId,
  isNearBottomRef,
  hasNewerRef,
}: {
  threadChannelId: string | null;
  parentMessageId: string | null;
  isNearBottomRef: RefObject<boolean>;
  hasNewerRef: RefObject<boolean>;
}): OpenThreadReadAgain {
  const ownerDocument = useOwnerDocument();
  const hasUnread = useThreadStore((state) => isThreadUnreadLocally(state, parentMessageId, threadChannelId));
  const hasUnreadRef = useRef(hasUnread);
  hasUnreadRef.current = hasUnread;
  const unseenLiveReplyRef = useRef(false);

  /** Reads the thread if it is seen and not held; false when it can't be read now. */
  const readNow = useCallback(() => {
    if (!threadChannelId) return false;
    if (isAutoReadHeld(threadChannelId) || !canAutoMarkDocumentRead(ownerDocument, "thread")) return false;
    unseenLiveReplyRef.current = false;
    useThreadStore.getState().clearThreadUnread(threadChannelId);
    return true;
  }, [ownerDocument, threadChannelId]);

  // #244: the Activity row counts a live reply here as read only while this read will be saved.
  // Only drop pending catch-up once the last panel showing this thread closes.
  useEffect(() => {
    unseenLiveReplyRef.current = false;
    if (!threadChannelId) return;
    const unregister = registerOpenThreadPanel(
      threadChannelId,
      () => !!isNearBottomRef.current && !hasNewerRef.current,
      ownerDocument,
    );
    return () => {
      unregister();
      if (!hasOpenThreadPanel(threadChannelId)) {
        forgetSkippedSeenRead(threadChannelId);
      }
    };
  }, [threadChannelId, isNearBottomRef, hasNewerRef, ownerDocument]);

  const persistLiveRead = useCallback((seq: number) => {
    if (!threadChannelId) return;
    queueThreadLiveReplyReadSync(threadChannelId, seq, () => {
      if (!hasOpenThreadPanel(threadChannelId)) return true;
      if (isAutoReadHeld(threadChannelId) || !hasReadyOpenThreadPanel(threadChannelId)) return false;
      unseenLiveReplyRef.current = false;
      useThreadStore.getState().clearThreadUnread(threadChannelId);
      return true;
    }, ownerDocument);
  }, [ownerDocument, threadChannelId]);
  const noteUnseenLiveReply = useCallback(() => { unseenLiveReplyRef.current = true; }, []);
  const readAtBottom = useCallback((atBottom: boolean) => {
    if (!atBottom || hasNewerRef.current) return;
    if (hasUnreadRef.current || unseenLiveReplyRef.current || hasSkippedSeenRead(threadChannelId)) readNow();
  }, [readNow, hasNewerRef, threadChannelId]);
  return { persistLiveRead, noteUnseenLiveReply, readAtBottom };
}
