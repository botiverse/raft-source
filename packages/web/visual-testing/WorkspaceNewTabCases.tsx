import { useMemo } from "react";
import { Globe, Sheet } from "lucide-react";
import { TaskStatusIcon } from "@botiverse/raft-ui";
import { WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import type { RailPlaceApp } from "@botiverse/raft-shared";

import api from "../src/api/client";
import { ensureArtifactTabModule } from "../src/apps/artifacts";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource } from "../src/apps/artifacts/fakeArtifactSource";
import { useChannelStore } from "../src/store/channelStore";
import { useRailPlacesStore } from "../src/store/railPlacesStore";
import { setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import { NewTabContent } from "../src/workspace/newTab/NewTabPage";
import { registerNewTabModule } from "../src/workspace/newTab/newTabModule";
import { registerPanelTabModule } from "../src/workspace/panelTab/panelTabModule";
import { useWorkspaceTabsStore } from "../src/workspace/shell/tabsStore";
import type { SeenObject, ShellTab } from "../src/workspace/shell/tabsStore";
import { asTabId } from "../src/workspace/tabId";
import { registerTabModule, tabKeyOf } from "../src/workspace/tabModule";
import type { TabKey, TabState } from "../src/workspace/tabModule";
import type { PaneObjectRef } from "../src/workspace/openObject";

// The workspace tabs' New tab page (#proj-workspace:#490; workspace/newTab/NewTabPage.tsx), the real page over primed
// stores: the shell's (the New tab, an Artifact open beside it, Recently seen), the channel (proj-daemon-size, whose
// Artifacts the fake source holds), the server's Apps, and a stubbed `api.get` for the panels' counts. The page lays
// out by its own width (container queries), so each case is the page in a box the size of a pane:
// - pane: a side column's pane (640px), English: This channel (three latest documents, one already open, then Tasks
//   and Files with their counts), Recently seen (a closed task, a file from another channel, a web page), Apps;
// - maximized: the pane maximized in a 1440px window: the content keeps to 720px, centred;
// - narrow: a 420px pane in Chinese: rows drop their place, the legend its ⌥↩;
// - dark: the pane in Chinese, dark;
// - typing: "ta" typed: the results grouped by kind (documents; tasks, one found on the server; files of the channel;
//   members found on the server; Apps; panels), the first highlighted;
// - first-use: a channel with nothing yet and nothing seen: the field, the channel's panels (no counts) and the Apps.
// React only, no parity gate.

export const WORKSPACE_NEW_TAB_CASE_IDS = [
  "components.workspace.new-tab.pane",
  "components.workspace.new-tab.maximized",
  "components.workspace.new-tab.narrow",
  "components.workspace.new-tab.dark",
  "components.workspace.new-tab.typing",
  "components.workspace.new-tab.first-use",
] as const;
export type WorkspaceNewTabCaseId = (typeof WORKSPACE_NEW_TAB_CASE_IDS)[number];

export function isWorkspaceNewTabCase(caseId: string): caseId is WorkspaceNewTabCaseId {
  return (WORKSPACE_NEW_TAB_CASE_IDS as readonly string[]).includes(caseId);
}

const SERVER_ID = "visual-new-tab-server";
const CHANNEL_ID = "fake-channel-daemon-size";
const EMPTY_CHANNEL_ID = "visual-new-tab-empty-channel";
const NEW_TAB = asTabId("visual-new-tab");
const OPEN_TAB = asTabId("visual-open-artifact");
const MINUTE = 60_000;

const APPS: RailPlaceApp[] = [
  { clientId: "visual-roadmap", name: "Roadmap", iconUrl: null, monochromeIconUrl: null, homepageUrl: "https://roadmap.example.com/" },
  { clientId: "visual-whiteboard", name: "Whiteboard", iconUrl: null, monochromeIconUrl: null, homepageUrl: "https://whiteboard.example.com/" },
  { clientId: "visual-metrics", name: "Metrics", iconUrl: null, monochromeIconUrl: null, homepageUrl: "https://metrics.example.com/" },
  { clientId: "visual-standup", name: "Standup", iconUrl: null, monochromeIconUrl: null, homepageUrl: "https://standup.example.com/" },
];

const FILES = Array.from({ length: 34 }, (_, index) => ({
  id: `visual-file-${index}`,
  messageId: `visual-message-${index}`,
  channelId: CHANNEL_ID,
  filename: index === 0 ? "status-table.html" : index === 1 ? "tasks-by-team.md" : `notes-${index}.txt`,
  mimeType: index === 0 ? "text/html" : index === 1 ? "text/markdown" : "text/plain",
  sizeBytes: 2_048,
  createdAt: new Date(Date.now() - (index + 1) * 60 * MINUTE).toISOString(),
  uploader: { type: "user", id: "u_niko", name: "niko", displayName: "Niko" },
  source: { type: "channel", channelId: CHANNEL_ID, parentMessageId: null, parentMessageShortId: null },
}));

const TASK = {
  id: "visual-task-14",
  channelId: CHANNEL_ID,
  channelName: "proj-daemon-size",
  channelType: "channel",
  taskNumber: 14,
  title: "Tag the 1.0.48 release",
  status: "in_progress",
  createdAt: new Date(Date.now() - 2 * 60 * MINUTE).toISOString(),
  updatedAt: new Date(Date.now() - 40 * MINUTE).toISOString(),
};

const PEOPLE = [
  { kind: "human", id: "u_tanya", name: "tanya", displayName: "Tanya", avatarUrl: null, role: "member", guest: false, dmChannelId: null, canPost: false, requiredAction: "create_dm" },
  { kind: "agent", id: "a_tatum", name: "tatum", displayName: "Tatum", avatarUrl: null, role: null, guest: false, dmChannelId: null, canPost: false, requiredAction: "create_dm" },
];

const noop = () => {};
/** The page registers no Escape of its own; the shell's register would hand back the unregister. */
const registerEscape = () => noop;

function keyOf(ref: PaneObjectRef): TabKey {
  return (tabKeyOf(ref) ?? `${ref.kind}:visual`) as TabKey;
}

function seenObjects(anchor: string): SeenObject[] {
  const now = Date.now();
  const task: PaneObjectRef = { kind: "task", taskId: "visual-task-12", channelId: CHANNEL_ID };
  const file: PaneObjectRef = { kind: "file", fileId: "visual-file", file: { filename: "signups-week-48.csv", mimeType: "text/csv", sizeBytes: 4_096 } };
  const page: PaneObjectRef = { kind: "page", url: "https://docs.example.com/guide" };
  return [
    { key: "task:visual-task-12" as TabKey, ref: task, anchor, at: now - 5 * MINUTE, label: { source: "object", icon: <TaskStatusIcon status="in-progress" />, title: "Fix tab colours in dark mode", prefix: "#proj-daemon-size:#12" } },
    { key: "file:visual-file" as TabKey, ref: file, anchor: "channel:visual-research", at: now - 3 * 60 * MINUTE, label: { source: "object", icon: <Sheet />, title: "signups-week-48.csv" } },
    { key: "page:url:https://docs.example.com/guide" as TabKey, ref: page, anchor, at: now - 26 * 60 * MINUTE, label: { source: "site", icon: <Globe />, title: "docs.example.com", pageTitle: "Getting started" } },
  ];
}

function prime(caseId: WorkspaceNewTabCaseId) {
  const firstUse = caseId === "components.workspace.new-tab.first-use";
  const channelId = firstUse ? EMPTY_CHANNEL_ID : CHANNEL_ID;
  const anchor = `channel:${channelId}`;
  useServerStore.setState({ current: { id: SERVER_ID, name: "Raft", avatarUrl: null, slug: "raft", ownerId: "u_owner", plan: "pro", role: "member" } } as never);
  setServerFeatureFlagForTests(SERVER_ID, WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, true);
  setArtifactSourceForTests(fakeArtifactSource);
  ensureArtifactTabModule();
  registerPanelTabModule();
  registerNewTabModule();
  // The kinds Recently seen shows here, as tabs (their real modules render nothing of this page; only that they open
  // as a tab counts).
  const stand = { useLabel: () => ({ source: "object" as const, icon: null, title: "" }), useAvailability: () => ({ state: "ready" as const }), Content: () => null };
  registerTabModule("task", { key: (ref) => ref.taskId, ...stand });
  registerTabModule("file", { key: (ref) => ref.fileId, ...stand });
  registerTabModule("page", { key: (ref) => (ref.url ? `url:${ref.url}` : `app:${ref.app?.clientId ?? ""}`), ...stand });
  useChannelStore.setState({
    channels: [
      { id: CHANNEL_ID, name: "proj-daemon-size", type: "channel" },
      { id: EMPTY_CHANNEL_ID, name: "launch-week", type: "channel" },
      { id: "visual-research", name: "research", type: "channel" },
    ],
  } as never);
  useRailPlacesStore.setState({ snapshot: { serverId: SERVER_ID, places: [], placeableApps: firstUse ? APPS.slice(0, 2) : APPS, placesVersion: 1, mobile: null, loadedAt: Date.now() } } as never);
  // The panels' counts: 8 unfinished tasks; 34 files.
  // Typing searches: a task and two members found on the server (the documents are the channel's own).
  api.get = (async (url: string) => {
    if (url.startsWith("/tasks/server/counts")) return { data: { counts: firstUse ? {} : { backlog: 1, todo: 4, in_progress: 3, done: 9, closed: 0 } } };
    if (url.startsWith("/channels/")) return { data: { files: firstUse ? [] : FILES, nextCursor: null } };
    if (url.startsWith("/tasks/server?")) return { data: { tasks: [TASK], next_cursor: null } };
    if (url === "/search") return { data: { groups: [{ app: "people", items: PEOPLE, nextCursor: null, total: PEOPLE.length }] } };
    return { data: {} };
  }) as typeof api.get;
  // An Artifact of the channel is open beside the New tab: its row says Already open.
  const openRef: PaneObjectRef = { kind: "artifact", artifactId: "pt_fake-bundle-report" };
  const newTab: ShellTab = { tabId: NEW_TAB, kind: "newTab", key: keyOf({ kind: "newTab", id: "visual" }), anchor, ref: { kind: "newTab", id: "visual" }, openSeq: 1, lastSeenAt: null };
  const open: ShellTab = { tabId: OPEN_TAB, kind: "artifact", key: keyOf(openRef), anchor, ref: openRef, openSeq: 1, lastSeenAt: null };
  useWorkspaceTabsStore.setState({
    scope: { userId: "u_visual", serverId: SERVER_ID },
    anchor,
    anchors: { [anchor]: { panes: [{ id: "visual-pane", side: true, tabIds: firstUse ? [NEW_TAB] : [OPEN_TAB, NEW_TAB], front: NEW_TAB }], focusedPane: "visual-pane", closed: [] } },
    tabs: firstUse ? { [NEW_TAB]: newTab } : { [NEW_TAB]: newTab, [OPEN_TAB]: open },
    mounted: { [anchor]: true },
    published: {},
    seen: firstUse ? [] : seenObjects(anchor),
  });
}

/** The pane's size: a side column's pane, a 420px one, or the whole 1440px window's (maximized). */
function sizeOf(caseId: WorkspaceNewTabCaseId): { width: number; height: number } {
  if (caseId === "components.workspace.new-tab.maximized") return { width: 1440, height: 860 };
  if (caseId === "components.workspace.new-tab.narrow") return { width: 420, height: 860 };
  return { width: 640, height: 860 };
}

export function WorkspaceNewTabCase({ caseId }: { caseId: WorkspaceNewTabCaseId }) {
  useMemo(() => prime(caseId), [caseId]);
  const maximized = caseId === "components.workspace.new-tab.maximized";
  const tab = useMemo<TabState<"newTab">>(() => ({ tabId: NEW_TAB, ref: { kind: "newTab", id: "visual" }, openSeq: 1, beside: false, front: true, visible: true, paneFocused: true, maximized, layout: "wide" }), [maximized]);
  const size = sizeOf(caseId);
  return (
    <main className="min-h-dvh bg-layer-canvas p-0 font-display text-foreground">
      <div data-visual-case={caseId} className="relative flex flex-col border-l border-line-seam bg-layer-canvas" style={size}>
        <NewTabContent tab={tab} registerEscape={registerEscape} forwardEscape={noop} focusPane={noop} closeTab={noop} />
      </div>
    </main>
  );
}
