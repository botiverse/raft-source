/**
 * #triage:#618 step 4: one pending Activity reload. AndyLok's table had
 * 13-34% of full inbox reads within 2 s of the same client's previous one, on
 * every path: a reset that arrived while another was in flight, the trailing
 * reset sent the moment the first answered, several `initial` loads at mount,
 * a double-clicked refresh, and a filtered view's one-row `filter=all` total
 * read sent with every reload. loadInbox (inboxStore) asks this gate first:
 * - `fold` (background resets: realtime fallbacks, visibility, reconnect,
 *   sync, the RisingWave retry): fold into the one trailing reset, which reads
 *   at the earliest INBOX_RESET_MIN_GAP_MS after the last reset of the view
 *   started (after the read in flight answers, if one is); every background
 *   reset asked for meanwhile is that one.
 * - `join`: an `initial` load for the view a reset is reading, or read within
 *   the gap: that read is the initial load; nothing more.
 * - `run`: read now. A foreground reset someone waits on (a refresh, a Done
 *   or read reconcile: `await refreshInbox()`) is not delayed (but a repeated
 *   `manual` one, below); a background one when no read is in flight and
 *   nothing was read for its view within the gap (another view: a filter or
 *   scope change) reads at once.
 * - #triage:#645: a `manual` reset (refreshInbox's default: the reconcile
 *   after each Done, Mark as Unread, a row-menu read; also the background
 *   refreshInbox({ background: true }) calls) within the gap of a `manual`
 *   reset of the same view that read, while a reset of that view is in
 *   flight or was started within the gap, folds too: a run of Dones read the
 *   list once each (53% of desktop `manual` reads within 2 s of the last);
 *   now at most one per gap. The trailing read starts after it was asked, so
 *   its answer has the write it reconciles, and its callers wait for that
 *   answer, unless the read is owed to the show (the page hidden when it is
 *   due) or dropped (cancelInboxBackgroundRefresh: teardown, server switch);
 *   Done and read holds keep the rows meanwhile. It goes out as a background
 *   read (its unread flips say `background_reread`). A queued read toggle,
 *   and Mark all read behind it, wait for it as for any reconcile. A manual
 *   reset after resets of other reasons only still reads at once.
 * A reset that runs takes the place of a trailing one still waiting (inboxStore).
 * A filtered view no longer reads its one-row unfiltered total at all
 * (inboxStore loadInbox): nothing shows `allCount`.
 */
import type { ListFetchReason } from "./listFetchReason";

/** The least time between two resets of one view: the realtime throttle's window (inboxStore requestInboxBackgroundRefresh). */
export const INBOX_RESET_MIN_GAP_MS = 2_500;

type ViewState = { filter: string; channelFilterId: string | null; scope: string | null; sortDirection: string; searchQuery: string };

/** The view a reset reads: what the list's request params depend on. */
export function inboxViewKey(state: ViewState): string {
  return [state.filter, state.channelFilterId ?? "", state.scope ?? "", state.sortDirection, state.searchQuery].join("\u0000");
}

export type InboxResetGate = "run" | "fold" | "join";

export type InboxResetAsk = {
  viewKey: string;
  background: boolean;
  reason: ListFetchReason | undefined;
  /** Any Activity read in flight (a reset or a page). */
  inFlight: boolean;
  /** The view of the reset in flight, or null (none, or a page in flight). */
  inFlightResetView: string | null;
  lastResetView: string | null;
  lastResetStartedAt: number;
  now: number;
};

let gapMs = INBOX_RESET_MIN_GAP_MS;

/** Test seam: tests stepping through successive re-reads in real time (each one "later") set 0; null restores the gap. */
export function setInboxResetGapForTests(ms: number | null): void {
  gapMs = ms ?? INBOX_RESET_MIN_GAP_MS;
}

/** #triage:#645: the last `manual` reset that read (was told `run`): its view and when. */
let lastManualRun: { viewKey: string; at: number } | null = null;

export function gateInboxReset(ask: InboxResetAsk): InboxResetGate {
  const sameAsInFlight = ask.inFlightResetView === ask.viewKey;
  const recent = ask.lastResetView === ask.viewKey && ask.now < ask.lastResetStartedAt + gapMs;
  // A second `initial` (the sidebar's, Activity's and the socket's rooms:joined load at start) is the first one.
  if (ask.reason === "initial" && (sameAsInFlight || (!ask.inFlight && recent))) return "join";
  const manual = ask.reason === "manual";
  const repeat = manual && lastManualRun?.viewKey === ask.viewKey && ask.now < lastManualRun.at + gapMs;
  if (repeat && (sameAsInFlight || recent)) return "fold";
  const gate = !ask.background || !(ask.inFlight || recent) ? "run" : "fold";
  if (manual && gate === "run") lastManualRun = { viewKey: ask.viewKey, at: ask.now };
  return gate;
}

let deferredTimer: ReturnType<typeof setTimeout> | null = null;

/** Run the trailing reset now, or when the gap since the last reset start ends (one timer). */
export function runAfterInboxResetGap(lastResetStartedAt: number, now: number, run: () => void): void {
  const waitMs = lastResetStartedAt + gapMs - now;
  if (waitMs <= 0) {
    cancelDeferredInboxReset();
    run();
    return;
  }
  if (deferredTimer !== null) return;
  deferredTimer = setTimeout(() => {
    deferredTimer = null;
    run();
  }, waitMs);
}

export function cancelDeferredInboxReset(): void {
  if (deferredTimer !== null) clearTimeout(deferredTimer);
  deferredTimer = null;
}

export function resetInboxResetGate(): void {
  cancelDeferredInboxReset();
  lastManualRun = null;
}
