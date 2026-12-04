import type { ComputerHandoverState } from "@botiverse/raft-shared";
import { useCallback, useEffect, useState } from "react";

import api from "../../api/client";

/**
 * Hand over a Computer (#599 PR B): the Computer page's read of its pending
 * handover and what the viewer may do (GET …/machines/:machineId/handover),
 * with designate and cancel. Null until read, and when the read fails or the
 * machine is not a live Computer: the page then offers nothing.
 */
export function useComputerHandover(serverId: string | null, machineId: string, enabled: boolean) {
  const path = enabled && serverId ? `/servers/${serverId}/machines/${machineId}/handover` : null;
  const [answer, setAnswer] = useState<{ path: string; state: ComputerHandoverState | null } | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    api.get<ComputerHandoverState>(path)
      .then(({ data }) => { if (!cancelled) setAnswer({ path, state: data }); })
      .catch(() => { if (!cancelled) setAnswer({ path, state: null }); });
    return () => { cancelled = true; };
  }, [path, revision]);

  const reload = useCallback(() => setRevision((value) => value + 1), []);

  /** Rejects (and reads the state again) when the server refuses. */
  const designate = useCallback(async (toUserId: string) => {
    if (!path) return;
    try {
      const { data } = await api.post<ComputerHandoverState>(path, { toUserId });
      setAnswer({ path, state: data });
    } catch (err) {
      reload();
      throw err;
    }
  }, [path, reload]);

  /** Cancels the pending handover, or declines it as its designee. Rejects (and reads again) when refused. */
  const cancel = useCallback(async () => {
    if (!path) return;
    try {
      const { data } = await api.delete<ComputerHandoverState>(path);
      setAnswer({ path, state: data });
    } catch (err) {
      reload();
      throw err;
    }
  }, [path, reload]);

  const state = path && answer?.path === path ? answer.state : null;
  return { state, designate, cancel };
}

export type ComputerHandover = ReturnType<typeof useComputerHandover>;
