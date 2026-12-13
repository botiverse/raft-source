import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import api from "../../src/api/client";
import { TasksPage } from "../../src/components/task/tasksPage/TasksPage";
import { TasksPageShownContext } from "../../src/components/task/tasksPage/tasksPageShown";
import { preloadInitialLocaleMessages } from "../../src/i18n/preloadLocaleMessages";
import { useAgentStore } from "../../src/store/agentStore";
import { useAuthStore } from "../../src/store/authStore";
import { useChannelStore } from "../../src/store/channelStore";
import { useServerStore } from "../../src/store/serverStore";
import type { Task } from "../../src/store/taskStore";
import { VisualTestingRoot } from "../VisualTestingRoot";
import "../../src/index.css";

// The Tasks page with its filters set: the real page on fake data, no server, for local screenshots.
//   ?mode=light|dark&lang=en|zh-CN plus the page's own filter params, which it reads from this URL:
//   channel=ch-design&channel=ch-ops&status=todo&status=in_progress&creator=user:me&creator=user:kirby
//   &assignee=unassigned&assignee=agent:atlas
// <html data-case-ready> is set once the list has loaded.
const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") === "dark" ? "dark" : "light";

const now = "2026-11-28T12:00:00.000Z";
const task = (num: number, title: string, status: Task["status"], channelId: string, channelName: string): Task => ({
  id: `t-${num}`, messageId: `msg-${num}`, channelId, channelName, channelType: "channel", taskNumber: num, title,
  description: null, status, createdByType: "user", createdById: "kirby", createdByName: "kirby", claimedByType: "agent",
  claimedById: "atlas", claimedByName: "atlas", claimedAt: now, completedAt: null, createdAt: now, updatedAt: now,
  lastActivityAt: now, activityAt: now, revision: 1, isLegacy: false, source: "tasks", sourceMessageId: null,
  sourceRecorded: false, conversationReplyCount: 2,
});
const TASKS = [
  task(41, "Ship the TagFilter on the Tasks toolbar", "in_progress", "ch-design", "design"),
  task(38, "Fold tags before labels in FitToolbar", "todo", "ch-ops", "ops"),
  task(35, "Check the 375px phone toolbar", "todo", "ch-design", "design"),
];
const counts = { counts: { backlog: 0, todo: 2, in_progress: 1, done: 0, closed: 0 }, relations: { assigned_to_me: 1, created_by_me: 2, from_my_message: 0 } };
api.get = (async (url: string) => {
  if (url.startsWith("/tasks/server/counts")) return { data: counts };
  if (url.startsWith("/tasks/server")) return { data: { tasks: TASKS, next_cursor: null } };
  return { data: {} };
}) as unknown as typeof api.get;

useAuthStore.setState({ user: { id: "me", name: "artea", displayName: "Artea" } } as never);
useServerStore.setState({
  current: { id: "srv-1", slug: "acme", name: "Acme", role: "owner" },
  members: [
    { userId: "me", name: "artea", displayName: "Artea", avatarUrl: null },
    { userId: "kirby", name: "kirby", displayName: "Kirby", avatarUrl: null },
    { userId: "tenny", name: "tenny", displayName: "Tenny", avatarUrl: null },
  ],
} as never);
useAgentStore.setState({ agents: [
  { id: "atlas", name: "atlas", displayName: "Atlas", avatarUrl: null },
  { id: "scout", name: "scout", displayName: "Scout", avatarUrl: null },
] } as never);
useChannelStore.setState({
  channels: [
    { id: "ch-design", name: "design", type: "channel", joined: true },
    { id: "ch-ops", name: "ops", type: "channel", joined: true },
    { id: "ch-general", name: "general", type: "channel", joined: true },
  ],
  dmChannels: [{ id: "dm-kirby", name: "dm-kirby", type: "dm", peerType: "user", peerId: "kirby", peerName: "kirby", peerDisplayName: "Kirby" }],
} as never);

const render = () => ReactDOM.createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <VisualTestingRoot mode={mode}>
      <div className="flex h-screen min-h-0 flex-col bg-layer-canvas">
        <TasksPageShownContext.Provider value>
          <TasksPage />
        </TasksPageShownContext.Provider>
      </div>
    </VisualTestingRoot>
  </StrictMode>,
);

function settle() {
  if (!document.querySelector('[data-testid="tasks-page-toolbar"]') || !document.querySelector('[data-testid^="tasks-page-list"]')) return void requestAnimationFrame(settle);
  void document.fonts.ready.then(() => setTimeout(() => document.documentElement.setAttribute("data-case-ready", ""), 500));
}
const start = () => {
  render();
  requestAnimationFrame(settle);
};
const ready = preloadInitialLocaleMessages();
if (ready) void ready.then(start);
else start();
