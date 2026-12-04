/**
 * #244: will a live reply in the open thread be read for good? The panel shows
 * it read ("if I can see it, it's read", visibleConversations), but the read
 * is saved only while the window is in use (canAutoMarkLiveAppendReadForDocument,
 * as queueThreadLiveReplyReadSync) and a panel showing the thread is at its
 * bottom with nothing newer loaded (useOpenThreadReadAgain's persistLiveRead).
 * Each panel showing a thread (the side panel, the task modal, or an object
 * window's panel with its own `ownerDocument`) reports where it is here; the
 * read is saved when any of them is at its bottom and focused/active.
 */
import { canAutoMarkDocumentRead, canAutoMarkLiveAppendReadForDocument } from "./messageStore";

interface RegisteredThreadPanel {
  atBottom: () => boolean;
  ownerDocument?: Document;
}

const panels = new Map<string, Set<RegisteredThreadPanel>>();

/** A panel showing the thread: `atBottom` says whether it is at its bottom with nothing newer loaded. Returns its unregister. */
export function registerOpenThreadPanel(
  threadChannelId: string,
  atBottom: () => boolean,
  ownerDocument?: Document,
): () => void {
  // A wrapper of its own, so the same callback registered twice is two panels.
  const panel: RegisteredThreadPanel = { atBottom: () => atBottom(), ownerDocument };
  const shown = panels.get(threadChannelId) ?? new Set<RegisteredThreadPanel>();
  shown.add(panel);
  panels.set(threadChannelId, shown);
  return () => {
    shown.delete(panel);
    if (shown.size === 0 && panels.get(threadChannelId) === shown) panels.delete(threadChannelId);
  };
}

export function hasOpenThreadPanel(threadChannelId: string): boolean {
  return (panels.get(threadChannelId)?.size ?? 0) > 0;
}

export function hasReadyOpenThreadPanel(threadChannelId: string): boolean {
  const shown = panels.get(threadChannelId);
  if (!shown) return false;
  for (const panel of shown) {
    if (panel.atBottom() && canAutoMarkDocumentRead(panel.ownerDocument, "thread")) {
      return true;
    }
  }
  return false;
}

export function isOpenThreadReadSaved(threadChannelId: string): boolean {
  const shown = panels.get(threadChannelId);
  if (!shown) return false;
  for (const panel of shown) {
    if (panel.atBottom() && canAutoMarkLiveAppendReadForDocument(panel.ownerDocument, "thread")) {
      return true;
    }
  }
  return false;
}

/**
 * Companion object-window thread channels currently visible, focused, and at bottom (#377).
 * Main-window `openThreadChannelId` and `taskModal` remain governed by `threadUnreadLocal`.
 */
export function focusedCompanionThreadChannelIds(): string[] {
  const mainDoc = typeof document === "undefined" ? undefined : document;
  const focused: string[] = [];
  for (const [threadChannelId, shown] of panels) {
    for (const panel of shown) {
      if (
        panel.ownerDocument
        && panel.ownerDocument !== mainDoc
        && panel.atBottom()
        && canAutoMarkDocumentRead(panel.ownerDocument, "thread")
      ) {
        focused.push(threadChannelId);
        break;
      }
    }
  }
  return focused;
}
