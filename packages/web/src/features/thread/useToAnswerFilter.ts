import { useCallback, useEffect } from "react";
import type { ToAnswerItem } from "@botiverse/raft-shared";
import { readActivityFilterChoice, shownActivityFilter } from "../../store/activityFilterPreference";
import type { ActivityFilterChoice } from "../../store/activityFilterPreference";
import { loadToAnswer, resetToAnswerStore, setToAnswerChosen, syncToAnswerChoice, useToAnswerStore } from "../../store/toAnswerStore";
import type { ToAnswerEnded, ToAnswerStatus } from "../../store/toAnswerStore";

const NO_ITEMS: readonly ToAnswerItem[] = [];

export interface ToAnswerFilter {
  /** The Filter's choice as shown: the inbox store's, or To answer over it. */
  activeFilter: ActivityFilterChoice;
  showing: boolean;
  /** Cards waiting (the server's count, less the rows ended since). */
  count: number;
  /** Notes a Filter choice (kept with the others by the caller). */
  choose: (choice: ActivityFilterChoice) => void;
  list: { items: readonly ToAnswerItem[]; ended: Readonly<Record<string, ToAnswerEnded>>; status: ToAnswerStatus; onRetry: () => void };
}

/**
 * Activity's "To answer" (#triage:#654, store/toAnswerStore): the cards
 * waiting on the person, a Filter choice. Its list is its own; the inbox
 * store keeps All under it. Read once there is a server (its count shows in
 * the Filter menu), live after that; with no server the list is dropped with
 * its timers and nothing is read.
 */
export function useToAnswerFilter(serverId: string | null, inboxChoice: ActivityFilterChoice): ToAnswerFilter {
  const chosen = useToAnswerStore((s) => s.chosenServerId === serverId ? s.chosen : readActivityFilterChoice(serverId) === "toAnswer");
  const ofServer = useToAnswerStore((s) => s.serverId === serverId);
  const items = useToAnswerStore((s) => s.items);
  const ended = useToAnswerStore((s) => s.ended);
  const count = useToAnswerStore((s) => s.count);
  const status = useToAnswerStore((s) => s.status);
  useEffect(() => {
    syncToAnswerChoice(serverId);
  }, [serverId]);
  useEffect(() => {
    if (serverId) void loadToAnswer(serverId);
    else if (useToAnswerStore.getState().status !== "idle") resetToAnswerStore();
  }, [serverId]);
  const choose = useCallback((choice: ActivityFilterChoice) => setToAnswerChosen(serverId, choice === "toAnswer"), [serverId]);
  const onRetry = useCallback(() => {
    if (serverId) void loadToAnswer(serverId);
  }, [serverId]);
  const activeFilter = shownActivityFilter(inboxChoice, chosen);
  return {
    activeFilter,
    showing: activeFilter === "toAnswer",
    count: ofServer ? count : 0,
    choose,
    list: { items: ofServer ? items : NO_ITEMS, ended, status: ofServer ? status : "idle", onRetry },
  };
}
