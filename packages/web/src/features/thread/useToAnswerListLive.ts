import { useEffect } from "react";
import { TO_ANSWER_LIST_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import { useServerFeatureFlag } from "../../store/serverFeatureFlags";
import { loadToAnswer, resetToAnswerStore, useToAnswerStore } from "../../store/toAnswerStore";

/**
 * Keeps the person's To answer list (store/toAnswerStore) read for the
 * current server while `to_answer_list` is on, wherever they are: the marks
 * outside Activity (#raft-architecture:#65: the head's count, threads, tasks,
 * sidebar channels; store/toAnswerWaiting) count from it. Live after the
 * first read (`to-answer:changed`, reconnects). Off, or turned off: the list
 * goes with its timers and nothing is read, so no mark shows.
 */
export function useToAnswerListLive(serverId: string | null | undefined): void {
  const on = useServerFeatureFlag(TO_ANSWER_LIST_FEATURE_FLAG_KEY).enabled;
  useEffect(() => {
    if (on && serverId) void loadToAnswer(serverId);
    else if (useToAnswerStore.getState().status !== "idle") resetToAnswerStore();
  }, [serverId, on]);
}
