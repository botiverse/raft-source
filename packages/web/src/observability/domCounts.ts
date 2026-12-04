/**
 * Page size counts for memory samples (`slock.web.memory`; reusable from a
 * Raft Desktop page sampler): numbers only, never ids, text or selectors.
 *
 * No app imports, so a preload or another entry can take these without the
 * trace transport.
 */

/**
 * One element per chat message row the timeline has mounted (main timeline and
 * thread panel, the thread's root included): the row attribute
 * `VirtualMessageTimeline` and the thread root set, and that message placement
 * (`hooks/useMessagePlacement.ts`) and `timelineTopRow.ts` already query.
 * Inner `data-message-id` elements (the message body) are not counted, so a
 * row counts once.
 */
export const RENDERED_MESSAGE_SELECTOR = "[data-timeline-message-id]";

/** `doc` when given (null included), else the global document when there is one. */
export function resolveDocument(doc?: Document | null): Document | null {
  if (doc !== undefined) return doc;
  return typeof document === "undefined" ? null : document;
}

/** Elements in the document (`getElementsByTagName('*')`); `null` when it cannot be read. */
export function domNodeCount(doc?: Document | null): number | null {
  try {
    const target = resolveDocument(doc);
    if (!target) return null;
    return target.getElementsByTagName("*").length;
  } catch {
    return null;
  }
}

/**
 * Chat message rows mounted in the DOM right now (the timeline is virtualized,
 * so this is what is rendered, not what is loaded); `null` when it cannot be read.
 */
export function countRenderedMessages(doc?: Document | null): number | null {
  try {
    const target = resolveDocument(doc);
    if (!target) return null;
    return target.querySelectorAll(RENDERED_MESSAGE_SELECTOR).length;
  } catch {
    return null;
  }
}
