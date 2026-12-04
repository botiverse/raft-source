import { DEFAULT_SERVER_TASK_SORT } from "../components/task/tasksPage/tasksPageApi";
import {
  NO_PAGE_FILTERS,
  allListLane,
  mineSectionLanes,
  parseServerTaskSort,
  parseTasksPageTab,
  readStoredTasksPageTab,
  recentDoneSince,
} from "../components/task/tasksPage/tasksPageModel";
import { parseTaskViewMode, readStoredTaskViewMode } from "../components/task/tasksViewMode";
import { useAgentStore } from "./agentStore";
import { channelWindowChoice, openChannelWindow } from "./channelWindowOpen";
import { useChannelStore } from "./channelStore";
import { useInboxStore } from "./inboxStore";
import { useMachineStore } from "./machineStore";
import { recallRootConversation } from "./rootConversation";
import { useSavedStore } from "./savedStore";
import { useServerStore } from "./serverStore";
import { useTasksPageStore } from "./tasksPageStore";

/**
 * Render-as-you-fetch for the conversation or non-home core page a server URL
 * opens: as soon as the server is current, ask for the route's primary data
 * through the stores' own actions, instead of waiting for MainLayout and the
 * page component to mount (which also speeds up Raft Desktop, where the HTML
 * `<head>` boot prefetch does not run). On Web, any request the `<head>` boot
 * script already fired is adopted transparently by the API client.
 */
export function preloadServerRoute(pathname: string, search: string, userId: string | null): void {
  const match = /^\/s\/[^/]+(?:\/(?:channel|dm)\/([^/?#]+))?\/?$/.exec(pathname);
  if (match) {
    if (match[1] === undefined) {
      const serverId = useServerStore.getState().current?.id;
      const guess = userId && serverId ? recallRootConversation(userId, serverId) : null;
      if (guess) void useChannelStore.getState().ensureChannel(guess, { reason: "preload" });
      return;
    }
    const conversationId = decodeURIComponent(match[1]);
    void useChannelStore.getState().ensureChannel(conversationId, { reason: "preload" });
    const params = new URLSearchParams(search);
    if (!userId || params.has("thread") || params.has("msg")) return;
    if (channelWindowChoice(conversationId, null).kind !== "latest") return;
    // Kept once loaded for ChatPanel's mount to take (openChannelWindow `preload`).
    void openChannelWindow(conversationId, null, { preload: true });
    return;
  }

  const page = /^\/s\/[^/]+\/(tasks|activity|inbox|threads|saved|computers|members)(?:\/|$)/.exec(pathname);
  if (!page) return;
  const route = page[1];
  if (route === "tasks" && /^\/s\/[^/]+\/tasks\/?$/.test(pathname)) {
    const serverId = useServerStore.getState().current?.id ?? null;
    const params = new URLSearchParams(search);
    const doneSince = recentDoneSince();
    const store = useTasksPageStore.getState();
    void store.loadCounts({ mineDoneSince: doneSince });
    const hasFilters = params.has("channel") || params.has("status") || params.has("creator") || params.has("assignee") || (params.get("q") ?? "").trim() !== "";
    const view = parseTaskViewMode(params.get("view")) ?? readStoredTaskViewMode() ?? "list";
    if (!hasFilters && view !== "board") {
      const tab = parseTasksPageTab(params.get("tab")) ?? readStoredTasksPageTab(serverId, userId) ?? "mine";
      const sort = parseServerTaskSort(params.get("sort")) ?? DEFAULT_SERVER_TASK_SORT;
      const lanes = tab === "all"
        ? [allListLane(NO_PAGE_FILTERS, sort)]
        : [
            ...mineSectionLanes("assigned", NO_PAGE_FILTERS, sort, doneSince),
            ...mineSectionLanes("started", NO_PAGE_FILTERS, sort, doneSince),
          ];
      for (const lane of lanes) void store.loadLanePage(lane);
    }
    return;
  }
  if (route === "activity" || route === "inbox" || route === "threads") {
    const inbox = useInboxStore.getState();
    if (!inbox.loaded && !inbox.loading) void inbox.loadInbox({ reset: true, reason: "initial" });
    return;
  }
  if (route === "saved") {
    const saved = useSavedStore.getState();
    if (!saved.loaded && !saved.loading) void saved.loadSaved();
    return;
  }
  if (route === "computers") {
    void useMachineStore.getState().loadMachines();
    void useAgentStore.getState().loadAgents();
    return;
  }
  if (route === "members") {
    void useAgentStore.getState().loadAgents();
  }
}
