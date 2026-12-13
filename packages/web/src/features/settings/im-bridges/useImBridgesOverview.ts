import { useCallback, useEffect, useRef, useState } from "react";
import type { ImBridgesOverviewResponse } from "@botiverse/raft-shared";
import type { ImBridgesClient } from "./imBridgesApi";

export type ImBridgesOverviewState =
  | { kind: "loading" }
  | { kind: "ready"; overview: ImBridgesOverviewResponse }
  | { kind: "failed" };

/**
 * `GET /api/im-bridges` for the page (and the connection page): read on open and after every change. A refresh keeps
 * what is shown until its answer comes; only the newest read's answer is shown. A failed refresh keeps the last good
 * one but is never taken for a fresh one: `reload` answers false, and `stale` stays on until a read succeeds, so the
 * page can say so and hold its actions (peng 18656 #3).
 */
export function useImBridgesOverview(client: ImBridgesClient) {
  const [state, setState] = useState<ImBridgesOverviewState>({ kind: "loading" });
  const [refreshing, setRefreshing] = useState(false);
  const [stale, setStale] = useState(false);
  const started = useRef(0);

  const read = useCallback(async (): Promise<boolean> => {
    started.current += 1;
    const mine = started.current;
    setRefreshing(true);
    try {
      const overview = await client.overview();
      if (started.current === mine) {
        setState({ kind: "ready", overview });
        setStale(false);
      }
      return true;
    } catch {
      if (started.current === mine) {
        setState((shown) => (shown.kind === "ready" ? shown : { kind: "failed" }));
        setStale(true);
      }
      return false;
    } finally {
      if (started.current === mine) setRefreshing(false);
    }
  }, [client]);

  // Read once on open. Its pages are drawn afresh for each server (keyed by the server), so another server's overview
  // is never shown for this one.
  useEffect(() => {
    void read();
  }, [read]);

  return { state, refreshing, stale, reload: read };
}
