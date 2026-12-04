import { useCallback, useEffect, useRef, useState } from "react";
import { useStatusRecheck } from "../../hooks/useStatusRecheck";
import { slackBridgeReadWaitMs, waitSlackBridgeFloor, withSlackBridgeCheckTimeout } from "./slackBridgeReadFloor";

// #587 site 11: the Slack channel menu has no Refresh. People need the list
// read again because they just added the Raft app to a channel in Slack, and
// the next thing they do on coming back is open the menu. So the list is read
// when the menu opens and when the person comes back to the tab, at most once
// a minute per tab (the floor in slackBridgeReadFloor, shared with the health
// notices). Inside the minute the menu shows the list it read last, and one
// read follows when the minute is up if the menu is still open (or the tab
// still visible, for a return), so a quick trip to Slack isn't left stale.
//
// `read` does the read (through readSlackBridge, which starts the floor) and
// applies its answer; it may skip when the page is busy, by resolving `false`
// (a skip leaves `failed` as it is). One read at a time: an open or a return while one is out joins it.
// `reading` is true while a read is out. A read for an opened menu or a Retry
// that fails sets `failed`; one taken on return to the tab fails quietly and
// keeps the list. Retry waits out the minute, like Check again. `failed`
// clears when the menu is no longer in use (`enabled` false).
export function useSlackChannelListRead({ read, enabled }: {
  read: () => Promise<boolean | void>;
  enabled: boolean;
}): {
  reading: boolean;
  menuOpen: boolean;
  failed: boolean;
  retrying: boolean;
  onMenuOpenChange: (open: boolean) => void;
  retry: () => void;
} {
  const [reading, setReading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuOpenRef = useRef(false);
  const readRef = useRef(read);
  useEffect(() => { readRef.current = read; }, [read]);
  const enabledRef = useRef(enabled);
  useEffect(() => { enabledRef.current = enabled; }, [enabled]);
  // A failure belongs to this use of the menu: it goes when the menu does.
  const [wasEnabled, setWasEnabled] = useState(enabled);
  if (wasEnabled !== enabled) {
    setWasEnabled(enabled);
    if (!enabled) setFailed(false);
  }
  const mounted = useRef(true);
  const deferred = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A return to the tab the floor turned away, still owed a read.
  const returnOwed = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (deferred.current) clearTimeout(deferred.current);
      deferred.current = null;
    };
  }, []);
  const inFlight = useRef<Promise<void> | null>(null);
  // Whether anyone waiting on the read out now wants its failure shown.
  const reportFailure = useRef(false);

  const readOnce = useCallback((report: boolean): Promise<void> => {
    reportFailure.current = reportFailure.current || report;
    if (inFlight.current) return inFlight.current;
    if (deferred.current) clearTimeout(deferred.current);
    deferred.current = null;
    returnOwed.current = false;
    setReading(true);
    const current = Promise.resolve()
      .then(() => withSlackBridgeCheckTimeout(readRef.current()))
      .then(
        (result) => { if (mounted.current && result !== false) setFailed(false); },
        () => { if (mounted.current && reportFailure.current) setFailed(true); },
      )
      .finally(() => {
        inFlight.current = null;
        reportFailure.current = false;
        if (mounted.current) setReading(false);
      });
    inFlight.current = current;
    return current;
  }, []);

  // An open or a return the floor turned away: read once when it is up, if
  // the menu is still open (or a return is owed and the tab is visible). The
  // floor can restart meanwhile (another read, or the person's own request):
  // then wait again.
  const deferRead = useCallback((forReturn: boolean) => {
    if (forReturn) returnOwed.current = true;
    if (deferred.current) return;
    const fire = () => {
      deferred.current = null;
      if (!mounted.current || !enabledRef.current) return;
      const wait = slackBridgeReadWaitMs();
      if (wait > 0) {
        deferred.current = setTimeout(fire, wait);
        return;
      }
      if (menuOpenRef.current) void readOnce(true);
      else if (returnOwed.current && document.visibilityState === "visible") void readOnce(false);
      returnOwed.current = false;
    };
    deferred.current = setTimeout(fire, slackBridgeReadWaitMs());
  }, [readOnce]);

  const check = useCallback(async (manual: boolean) => {
    if (manual) await waitSlackBridgeFloor(slackBridgeReadWaitMs());
    else if (slackBridgeReadWaitMs() > 0) {
      deferRead(true);
      return;
    }
    // The person left while Retry waited out the minute.
    if (!mounted.current) return;
    await readOnce(manual);
  }, [deferRead, readOnce]);
  const { checking, recheck } = useStatusRecheck({ check, waiting: enabled, enabled });

  const onMenuOpenChange = useCallback((open: boolean) => {
    menuOpenRef.current = open;
    setMenuOpen(open);
    if (!open || !enabledRef.current) return;
    if (inFlight.current || slackBridgeReadWaitMs() === 0) void readOnce(true);
    else deferRead(false);
  }, [deferRead, readOnce]);

  return { reading, menuOpen, failed, retrying: checking, onMenuOpenChange, retry: recheck };
}
