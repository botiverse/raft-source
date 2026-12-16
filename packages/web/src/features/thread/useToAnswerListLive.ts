import { useEffect } from "react";
import { loadToAnswer, resetToAnswerStore, useToAnswerStore } from "../../store/toAnswerStore";

/**
 * Keeps the person's To answer list (store/toAnswerStore) read for the
 * current server, wherever they are: the marks
 * outside Activity (#raft-architecture:#65: the head's count, threads,
 * tasks; store/toAnswerWaiting) count from it. Live after the
 * first read (`to-answer:changed`, reconnects). With no server the list goes
 * with its timers and nothing is read, so no mark shows.
 */
export function useToAnswerListLive(serverId: string | null | undefined): void {
  useEffect(() => {
    if (serverId) void loadToAnswer(serverId);
    else if (useToAnswerStore.getState().status !== "idle") resetToAnswerStore();
  }, [serverId]);
}
