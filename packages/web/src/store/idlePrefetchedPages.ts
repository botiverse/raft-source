/**
 * Pages the idle prefetch of unread conversations kept
 * (navigation/idleUnreadPrefetch.ts), until their conversation is opened.
 *
 * A kept page is a conversation's latest page in its bucket, marked as
 * fetched history, so opening the conversation is a re-visit: loadMessages
 * shows it as its cached page and always sends its own refresh read, whose
 * answer replaces it. That is its only use: a link to a message in it
 * (loadMessageContext, conversationPrefetch's windowReads) reads as for a
 * first visit, since a cache hit there reads nothing.
 *
 * Live updates reach a bucket that is not on screen only while the socket is
 * connected: `message:updated` (edits, reactions, deletions) is not replayed
 * after a reconnect (server services/messageChangeLog.ts), and sync:resume
 * brings back only new messages. So a page not opened within
 * IDLE_PREFETCH_TTL_MS is dropped: its rows leave the bucket (live rows newer
 * than it stay), it is no longer fetched history, and opening it reads as a
 * first visit. The thread summaries and hidden history that came with it are
 * applied at the open, not at the prefetch (no unread or paywall state
 * changes before then).
 */
import { noteViewSwitchPrefetch, conversationView } from "../observability/viewSwitchSpan";
import { recordHiddenHistory } from "./hiddenHistoryStore";
import type { hydrateBundledThreadSummaries } from "./messageStore";
import type { ReceiverPrivateIngressContext } from "./receiverPrivateIngress";
import { registerServerReset } from "./serverResetRegistry";

/** A kept page not opened by then is dropped (live edits and deletions missed while offline are not replayed). */
export const IDLE_PREFETCH_TTL_MS = 3 * 60_000;

/** The page answer's thread summaries and hidden history, as loadMessages applies them. */
export type IdlePrefetchedPageExtras = Parameters<typeof hydrateBundledThreadSummaries>[0] & Parameters<typeof recordHiddenHistory>[1];

export interface IdlePrefetchedPage {
  storedAt: number;
  /** The page's newest seq: rows above it reached the bucket live and stay when it is dropped. */
  pageMaxSeq: number;
  /** The rest of the page's answer, applied when the conversation opens (loadMessages does it for its own read). */
  extras: IdlePrefetchedPageExtras;
  ingressContext: ReceiverPrivateIngressContext;
}

type Dropper = (channelId: string, page: IdlePrefetchedPage) => void;

const pages = new Map<string, IdlePrefetchedPage>();
type SetTimer = (callback: () => void, ms: number) => () => void;
const defaultSetTimer: SetTimer = (callback, ms) => {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
};

let clock: () => number = () => Date.now();
let setTimer: SetTimer = defaultSetTimer;
let dropper: Dropper | null = null;
let cancelSweep: (() => void) | null = null;

/** The removal of a kept page's rows from the message store (idlePrefetchedPageApply.ts, set at its load). */
export function setIdlePrefetchedPageDropper(next: Dropper): void {
  dropper = next;
}

function stale(page: IdlePrefetchedPage): boolean {
  return clock() - page.storedAt >= IDLE_PREFETCH_TTL_MS;
}

function drop(channelId: string, page: IdlePrefetchedPage): void {
  pages.delete(channelId);
  try {
    dropper?.(channelId, page);
  } catch {
    // The page stays as a visited one's would.
  }
}

function scheduleSweep(): void {
  if (cancelSweep !== null || pages.size === 0) return;
  const oldest = Math.min(...[...pages.values()].map((page) => page.storedAt));
  const wait = Math.max(0, oldest + IDLE_PREFETCH_TTL_MS - clock());
  cancelSweep = setTimer(() => {
    cancelSweep = null;
    sweepIdlePrefetchedPages();
  }, wait);
}

/** The prefetch kept this conversation's page. */
export function rememberIdlePrefetchedPage(channelId: string, page: Omit<IdlePrefetchedPage, "storedAt">): void {
  pages.set(channelId, { ...page, storedAt: clock() });
  scheduleSweep();
}

/** Drop every kept page past its time to live. */
export function sweepIdlePrefetchedPages(): void {
  for (const [channelId, page] of [...pages]) {
    if (stale(page)) drop(channelId, page);
  }
  scheduleSweep();
}

/**
 * Whether the store holds a kept page for this conversation, stale or not,
 * without dropping it (safe inside a store update). The unread recount treats
 * such a list as not this conversation's window (messageStore
 * applyAcceptedReadStateProjection): it reaches back past the read position,
 * and the client's count and mention rules are narrower than the server's.
 */
export function holdsIdlePrefetchedPage(channelId: string): boolean {
  return pages.has(channelId);
}

/** Whether this conversation's fetched page is a kept one, not opened yet (a stale one is dropped first). */
export function isIdlePrefetchedPage(channelId: string): boolean {
  const page = pages.get(channelId);
  if (!page) return false;
  if (!stale(page)) return true;
  drop(channelId, page);
  return false;
}

/**
 * The conversation is opening: its kept page, when it has a fresh one (a
 * stale one is dropped first, so the open reads as a first visit). Taken
 * once; the page is an ordinary visited one's from now on.
 */
export function takeIdlePrefetchedPage(channelId: string): IdlePrefetchedPage | null {
  const page = pages.get(channelId);
  if (!page) return null;
  if (stale(page)) {
    drop(channelId, page);
    return null;
  }
  pages.delete(channelId);
  return page;
}

/**
 * The open shows a kept page as its cached page (loadMessages): the page's
 * thread summaries and hidden history apply now, as with a read of its own,
 * and `web.view.switch` says the page came from the prefetch, with its age.
 */
export function openIdlePrefetchedPage(
  channelId: string,
  page: IdlePrefetchedPage,
  hydrateThreadSummaries: (extras: IdlePrefetchedPageExtras, ingressContext: ReceiverPrivateIngressContext) => void,
): void {
  hydrateThreadSummaries(page.extras, page.ingressContext);
  recordHiddenHistory(channelId, page.extras);
  noteViewSwitchPrefetch(conversationView(channelId), clock() - page.storedAt);
}

registerServerReset(() => {
  pages.clear();
});

/** Test seam: a fixed clock and manual timers; forgets every kept page. */
export function __resetIdlePrefetchedPagesForTest(nextClock?: () => number, nextSetTimer?: SetTimer): void {
  pages.clear();
  cancelSweep?.();
  cancelSweep = null;
  clock = nextClock ?? (() => Date.now());
  setTimer = nextSetTimer ?? defaultSetTimer;
}
