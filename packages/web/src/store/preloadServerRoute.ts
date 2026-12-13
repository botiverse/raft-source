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
import { bootFetchPending } from "../boot/bootPrefetch";
import { noteRouteWindowRead } from "../boot/bootTiming";
import { getThreadParentMessageIdFromParam, resolveChatPanelQueryFocusMessageId } from "../features/channel/chatPanelHelpers";
import { channelWindowChoice, channelWindowReadUrl, channelWindowRequest, openChannelWindow } from "./channelWindowOpen";
import { useChannelStore } from "./channelStore";
import { useInboxStore } from "./inboxStore";
import { useMachineStore } from "./machineStore";
import { prefetchMessagePage } from "./messagePagePrefetch";
import { useMessageStore } from "./messageStore";
import { recallRootConversation } from "./rootConversation";
import { useSavedStore } from "./savedStore";
import { useServerStore } from "./serverStore";
import { useTasksPageStore } from "./tasksPageStore";
import { threadFocusRemembered } from "./uiStore";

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
    if (!userId) return;
    if (params.has("thread")) {
      prefetchThreadLinkWindow(conversationId, params);
      return;
    }
    if (params.has("msg")) return;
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

/**
 * A thread link (`thread=C:M`): its main pane is the channel's window
 * (ChatPanel: the latest page, or the remembered position), read here as soon
 * as the server is current instead of after ChatPanel mounts. Not loaded
 * into the store (openChannelWindow): loading a window marks the channel read
 * at once, and whether a maximized thread hides it (canAutoMarkCurrentChannelRead)
 * is known only once MainLayout seeds the thread state. The read is only sent
 * and held (messagePagePrefetch.ts, as a click's); ChatPanel's loader takes it
 * at mount and does everything else there, read marking included.
 *
 * Not sent: for `msg=<parent>` (ChatPanel opens the parent's context, as a
 * message link: left to it); for a thread that resumes maximized over this
 * channel (uiStore threadFocusRemembered: the channel is not shown, the read
 * would be wasted); and when the boot script already sent the same read, which
 * ChatPanel's loader takes through the API client (bootPrefetch.ts, within
 * 10 s of its answer; a hold here would keep it 2 s).
 */
function prefetchThreadLinkWindow(conversationId: string, params: URLSearchParams): void {
  try {
    const store = useMessageStore.getState();
    if (!store.currentUserId) return;
    if (resolveChatPanelQueryFocusMessageId(params) !== null) return;
    const thread = params.get("thread") ?? "";
    const parentMessageId = getThreadParentMessageIdFromParam(thread);
    if (parentMessageId && thread.slice(0, thread.indexOf(":")) === conversationId && threadFocusRemembered(parentMessageId)) return;
    const choice = channelWindowChoice(conversationId, null);
    if (choice.kind === "message") return;
    const request = channelWindowRequest(conversationId, choice);
    const url = channelWindowReadUrl(request);
    if (bootFetchPending(url)) return;
    prefetchMessagePage(request, store.currentUserId, store.channelMessages[conversationId]);
    noteRouteWindowRead(url, choice.kind);
  } catch {
    // ChatPanel reads at mount, as before.
  }
}
