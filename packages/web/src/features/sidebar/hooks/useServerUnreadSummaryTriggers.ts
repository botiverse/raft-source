import { useEffect } from "react";
import { socketDownForMs } from "../../../api/socketDowntime";
import { SERVER_NOTIFICATION_PREFS_UPDATED_EVENT } from "../../../store/events/notificationPrefsEvents";
import { shouldRereadWithSocketDown } from "../../../utils/browserRecoveryPolicy";
import { startVisiblePoll } from "../../../utils/visiblePoll";

export const UNREAD_SUMMARY_POLL_MS = 120_000;
export const UNREAD_SUMMARY_FOCUS_MIN_INTERVAL_MS = 30_000;

/**
 * The cross-server unread summary's background triggers (the Sidebar's): a
 * 2-minute interval paused while hidden or staged behind another Desktop
 * server view, focus/visibility/foreground return refreshes throttled by
 * UNREAD_SUMMARY_FOCUS_MIN_INTERVAL_MS, and immediate refresh on a
 * notification-prefs change.
 */
export function useServerUnreadSummaryTriggers(userId: string | null | undefined, serversCount: number, loadServerUnreadSummary: () => unknown): void {
  useEffect(() => {
    if (!userId || serversCount === 0) return;

    // No mount fetch here: App owns the single boot entry for the summary;
    // this effect keeps only the interval + focus/visibility/prefs triggers.
    // The 2-minute catch-all sweep below bounds OTHER servers' badge staleness
    // (socket cannot tell us those; #8359) — live edges eager-refresh (#8294).
    // Socket down (a deploy's reconnect, possibly refused while the server is
    // busy recovering other sessions): these background triggers skip (and
    // return false so they do not burn the focus cooldown), and the first one
    // after the reconnect reads the summary, unless the socket has been down
    // too long (browserRecoveryPolicy.ts SOCKET_DOWN_REREAD_AFTER_MS).
    const loadIfSocketUp = () => {
      if (!shouldRereadWithSocketDown(socketDownForMs())) return false;
      loadServerUnreadSummary();
      return true;
    };
    const stopPoll = startVisiblePoll(loadIfSocketUp, {
      intervalMs: UNREAD_SUMMARY_POLL_MS,
      refreshOnFocus: true,
      minFocusIntervalMs: UNREAD_SUMMARY_FOCUS_MIN_INTERVAL_MS,
      foregroundOnly: true,
    });
    const handleNotificationPrefsUpdated = () => {
      loadServerUnreadSummary();
    };

    window.addEventListener(SERVER_NOTIFICATION_PREFS_UPDATED_EVENT, handleNotificationPrefsUpdated);
    return () => {
      stopPoll();
      window.removeEventListener(SERVER_NOTIFICATION_PREFS_UPDATED_EVENT, handleNotificationPrefsUpdated);
    };
    // Depend on the server count, not the servers array identity: a store update
    // that merely re-hydrates the array used to tear this effect down and re-run
    // it, re-triggering the summary fetch (the extra "wave" per refresh).
  }, [userId, serversCount, loadServerUnreadSummary]);
}
