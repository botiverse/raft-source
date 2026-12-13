import type { AgentStateReadLogCursor, AgentStateReadLogEntry } from "@botiverse/raft-shared";
import { useCallback, useEffect, useState } from "react";
import { listStateReads } from "./stateHistoryApi";
import { appendStateReads, stateHistoryLoadFailure } from "./stateHistoryAccess";

/** Reads per page of the log. */
export const STATE_READS_PAGE = 20;

export type StateReadLogState =
  | { kind: "loading" }
  | { kind: "ready"; reads: AgentStateReadLogEntry[]; next: AgentStateReadLogCursor | null; loadingMore: boolean; moreFailed: boolean }
  | { kind: "failed" }
  | { kind: "forbidden" };

/** The read log, newest first, a page at a time (`more` reads the next). */
export function useStateReadLog(serverId: string, agentId?: string) {
  const [state, setState] = useState<StateReadLogState>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    let live = true;
    listStateReads(serverId, { agentId, limit: STATE_READS_PAGE }).then(
      (page) => { if (live) setState({ kind: "ready", reads: page.reads, next: page.nextBefore, loadingMore: false, moreFailed: false }); },
      (error: unknown) => { if (live) setState({ kind: stateHistoryLoadFailure(error) }); },
    );
    return () => { live = false; };
  }, [agentId, reloadKey, serverId]);
  const reload = useCallback(() => setReloadKey((key) => key + 1), []);
  const next = state.kind === "ready" ? state.next : null;
  const more = useCallback(() => {
    if (!next) return;
    setState((now) => (now.kind === "ready" ? { ...now, loadingMore: true, moreFailed: false } : now));
    listStateReads(serverId, { agentId, before: next, limit: STATE_READS_PAGE }).then(
      (page) => setState((now) => (now.kind === "ready"
        ? { kind: "ready", reads: appendStateReads(now.reads, page.reads), next: page.nextBefore, loadingMore: false, moreFailed: false }
        : now)),
      () => setState((now) => (now.kind === "ready" ? { ...now, loadingMore: false, moreFailed: true } : now)),
    );
  }, [agentId, next, serverId]);
  return { state, reload, more };
}
