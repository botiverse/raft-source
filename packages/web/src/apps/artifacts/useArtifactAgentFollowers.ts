import { useCallback, useEffect, useMemo, useState } from "react";
import type { ArtifactAgentFollower, ArtifactId } from "@botiverse/raft-shared";

import { watchObject } from "../../objects/objectWatch";
import { artifactSource } from "./artifactSource";

export interface ArtifactAgentFollowersState {
  agents: ArtifactAgentFollower[];
  canManage: boolean;
  loaded: boolean;
  loading: boolean;
  error: boolean;
  reload: () => void;
  remove: (agentId: string) => Promise<string | null>;
  restore: (agentId: string, undoToken: string) => Promise<boolean>;
}

/**
 * Loads the live list of agents following an Artifact and keeps it current via
 * `watchObject("artifact", id)` on `followers`, `comments`, `version`, and `resync`.
 * Disabled for outsiders on another server's public Artifact or sources without the route.
 */
export function useArtifactAgentFollowers(artifactId: ArtifactId, enabled: boolean): ArtifactAgentFollowersState {
  const [state, setState] = useState<{
    key: string | null;
    agents: ArtifactAgentFollower[];
    canManage: boolean;
    loaded: boolean;
    loading: boolean;
    error: boolean;
  }>({
    key: null,
    agents: [],
    canManage: false,
    loaded: false,
    loading: false,
    error: false,
  });
  const [refreshTick, setRefreshTick] = useState(0);
  const canFetch = enabled && typeof artifactSource().getAgentFollowers === "function";

  useEffect(() => {
    const read = artifactSource().getAgentFollowers;
    if (!canFetch || !read) return;
    let live = true;
    let seq = 0;
    const run = () => {
      const token = ++seq;
      void read(artifactId).then(
        (answer) => {
          if (!live || seq !== token) return;
          setState({
            key: artifactId,
            agents: answer.agents,
            canManage: answer.canManage,
            loaded: true,
            loading: false,
            error: false,
          });
        },
        () => {
          if (!live || seq !== token) return;
          setState((prev) => ({
            key: artifactId,
            agents: prev.key === artifactId ? prev.agents : [],
            canManage: prev.key === artifactId ? prev.canManage : false,
            loaded: prev.key === artifactId ? prev.loaded : false,
            loading: false,
            error: true,
          }));
        },
      );
    };
    run();
    const unwatch = watchObject("artifact", artifactId, (signal) => {
      if (
        signal === "resync"
        || signal === "followers"
        || signal === "comments"
        || signal === "version"
      ) {
        run();
      }
    });
    return () => {
      live = false;
      unwatch();
    };
  }, [artifactId, canFetch, refreshTick]);

  const reload = useCallback(() => {
    setState((prev) => ({
      key: artifactId,
      agents: prev.key === artifactId ? prev.agents : [],
      canManage: prev.key === artifactId ? prev.canManage : false,
      loaded: prev.key === artifactId ? prev.loaded : false,
      loading: true,
      error: false,
    }));
    setRefreshTick((tick) => tick + 1);
  }, [artifactId]);

  const remove = useCallback(async (agentId: string): Promise<string | null> => {
    const removeFn = artifactSource().removeAgentFollower;
    if (!removeFn) return null;
    const res = await removeFn(artifactId, agentId);
    if (res.removed) {
      setState((prev) => (
        prev.key === artifactId
          ? { ...prev, agents: prev.agents.filter((agent) => agent.id !== agentId) }
          : prev
      ));
      return res.undoToken;
    }
    return null;
  }, [artifactId]);

  const restore = useCallback(async (agentId: string, undoToken: string): Promise<boolean> => {
    const restoreFn = artifactSource().restoreAgentFollower;
    if (!restoreFn) return false;
    const res = await restoreFn(artifactId, agentId, undoToken);
    if (res.restored) {
      setRefreshTick((tick) => tick + 1);
      return true;
    }
    return false;
  }, [artifactId]);

  const matchesCurrent = canFetch && state.key === artifactId;
  return useMemo<ArtifactAgentFollowersState>(() => ({
    agents: matchesCurrent ? state.agents : [],
    canManage: matchesCurrent ? state.canManage : false,
    loaded: matchesCurrent ? state.loaded : false,
    loading: canFetch && (!matchesCurrent || state.loading),
    error: matchesCurrent ? state.error : false,
    reload,
    remove,
    restore,
  }), [canFetch, matchesCurrent, state.agents, state.canManage, state.loaded, state.loading, state.error, reload, remove, restore]);
}
