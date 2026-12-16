import { useMemo } from "react";
import type { ReactNode } from "react";
import { Bell, Paperclip, Search, Settings, SquareCheckBig } from "lucide-react";
import { PanelAction, PanelActions, PanelHeader, PanelHeaderContent, PanelHeading, PanelTitle } from "@botiverse/raft-ui";
import { WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";
import type { ChannelAnnouncementForPerson } from "@botiverse/raft-shared";

import { ensureArtifactTabModule } from "../src/apps/artifacts";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource } from "../src/apps/artifacts/fakeArtifactSource";
import { ChannelAnnouncementStrip } from "../src/components/channel/ChannelAnnouncementStrip";
import { ChannelConversionStatus } from "../src/components/channel/ChannelConversionStrip";
import { ThreadsInbox } from "../src/features/thread/ThreadsInbox";
import { useAuthStore } from "../src/store/authStore";
import { useInboxStore } from "../src/store/inboxStore";
import type { ChannelConversionController } from "../src/components/channel/useChannelConversionController";
import { setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import { useServerStore } from "../src/store/serverStore";
import { ShellPane } from "../src/workspace/shell/ShellPane";
import { TabHost } from "../src/workspace/shell/TabHost";
import { useWorkspaceTabsStore } from "../src/workspace/shell/tabsStore";
import type { ShellTab } from "../src/workspace/shell/tabsStore";
import { asTabId } from "../src/workspace/tabId";
import type { TabId } from "../src/workspace/tabId";
import type { TabKey } from "../src/workspace/tabModule";
import type { PaneObjectRef } from "../src/workspace/openObject";
import activityResultsFixture from "../../visual-testing/shared/activityResultsFixture.json";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// Panes side by side on a desktop, each column its real head rows (#triage:#779): a conversation's header with its
// announcement strip, the workspace shell's pane (ShellPane + TabHost: raft-ui's TabBar, then the Artifact tab's
// version row "v1 ⌄"), and a conversation with a conversion under way. Every column is `data-pane-sample`; the spec
// (packages/visual-testing/tests/paneRowSeams.spec.ts) measures each column's seams as laid out and asserts the nth
// seams of all columns line up, so a pane added here is checked with no new assertion.
// The conversations' header is a stand-in (raft-ui PanelHeader, as ChatPanel's AppPanelHeader); the strips and the
// pane are the real components.
// `.split`: zh-CN, 1440px, light. `.split.dark`: the same, dark.
// `.activity`: Activity's list beside a conversation with its announcement, as desktop Activity shows a channel
// beside its list (col 2, #triage:#781): the real ThreadsInbox (its head, then its filter row: Filter and Mark all
// read) over a settled inbox. `.activity.short`: the same in a window under 600px tall, where every head is the
// short head (raft-ui AppShell's `--shell-header-height`, mimicked on the case's root).

export const PANE_SEAMS_CASE_IDS = [
  "components.workspace.pane-seams.split",
  "components.workspace.pane-seams.split.dark",
  "components.workspace.pane-seams.activity",
  "components.workspace.pane-seams.activity.short",
] as const;
type PaneSeamsCaseId = (typeof PANE_SEAMS_CASE_IDS)[number];

export function isPaneSeamsCase(caseId: string): caseId is PaneSeamsCaseId {
  return (PANE_SEAMS_CASE_IDS as readonly string[]).includes(caseId);
}

const SERVER_ID = "visual-pane-seams-server";
const CHANNEL_ID = "fake-channel-daemon-size";
const ANCHOR = `channel:${CHANNEL_ID}`;
const ARTIFACT_TAB = asTabId("visual-pane-seams-artifact");
const PANE_ID = "visual-pane-seams-pane";
const DAY = 24 * 60 * 60 * 1000;

const ANNOUNCEMENT: ChannelAnnouncementForPerson = {
  artifactId: "pt_fake-launch-plan",
  title: "什么是 Deck — 产品说明",
  updatedAt: new Date(Date.now() - 9 * DAY).toISOString(),
  updatedBy: { type: "user", id: "u_visual", name: "Niko" },
  note: null,
  seen: true,
  excerpt: "Deck 是团队共享的一页纸：目标、进度和下一步。",
} as ChannelAnnouncementForPerson;

const noop = () => {};
const NO_TABS: readonly TabId[] = [];

const CONVERSION = {
  job: { id: "visual-job", status: "running", phase: "move_parent_messages", progress: {}, error: null, canCancel: true } as NonNullable<ChannelConversionController["job"]>,
  admissionPending: false,
  connectionWarning: false,
  observationSettled: false,
  error: undefined,
  retryBusy: false,
  cancelBusy: false,
  retry: noop,
  cancel: async () => {},
  checkStatus: undefined,
};

function prime() {
  useServerStore.setState({ current: { id: SERVER_ID, name: "Raft", avatarUrl: null, slug: "raft", ownerId: "u_owner", plan: "pro", role: "member" } } as never);
  setServerFeatureFlagForTests(SERVER_ID, WORKSPACE_ARTIFACTS_FEATURE_FLAG_KEY, true);
  setArtifactSourceForTests(fakeArtifactSource);
  ensureArtifactTabModule();
  const ref: PaneObjectRef = { kind: "artifact", artifactId: "pt_fake-launch-plan" };
  const tab: ShellTab = { tabId: ARTIFACT_TAB, kind: "artifact", key: "artifact:pt_fake-launch-plan" as TabKey, anchor: ANCHOR, ref, openSeq: 1, lastSeenAt: null };
  useWorkspaceTabsStore.setState({
    scope: { userId: "u_visual", serverId: SERVER_ID },
    anchor: ANCHOR,
    anchors: { [ANCHOR]: { panes: [{ id: PANE_ID, side: true, tabIds: [ARTIFACT_TAB], front: ARTIFACT_TAB }], focusedPane: PANE_ID, closed: [] } },
    tabs: { [ARTIFACT_TAB]: tab },
    mounted: { [ANCHOR]: true },
    published: {},
    seen: [],
  });
}

function primeActivity() {
  const owner = fixtureData.humans.owner;
  useServerStore.setState({
    current: { id: fixtureData.server.id, name: fixtureData.server.name, avatarUrl: null, slug: fixtureData.server.slug, ownerId: owner.id, plan: "pro", role: "owner" },
    members: [],
  } as never);
  useAuthStore.setState({ user: { id: owner.id, name: owner.name, displayName: owner.displayName, email: owner.email } } as never);
  // Settled (`loaded`), so ThreadsInbox reads nothing on mount; unread rows, so Mark all read is in the row.
  useInboxStore.setState({
    items: activityResultsFixture.items as never,
    filter: "all",
    scope: null,
    loading: false,
    loaded: true,
    loadingMore: false,
    hasMore: false,
    totalCount: activityResultsFixture.totalCount,
    totalUnreadCount: activityResultsFixture.totalUnreadCount,
  } as never);
}

/** A conversation's header, as ChatPanel's (raft-ui PanelHeader): its name and the header's icons. */
function ConversationHead({ name }: { name: string }) {
  return (
    <PanelHeader>
      <PanelHeaderContent>
        <PanelHeading><PanelTitle>#{name}</PanelTitle></PanelHeading>
      </PanelHeaderContent>
      <PanelActions>
        {[Search, SquareCheckBig, Paperclip, Bell, Settings].map((Icon, index) => (
          <PanelAction key={index} aria-label={`action ${index}`}><Icon /></PanelAction>
        ))}
      </PanelActions>
    </PanelHeader>
  );
}

function Column({ name, width, children }: { name: string; width: number | null; children: ReactNode }) {
  return (
    <section
      data-pane-sample={name}
      className="flex min-h-0 min-w-0 flex-col border-e border-line-seam bg-layer-canvas"
      style={width === null ? { flex: "1 1 0" } : { width, flex: "none" }}
    >
      {children}
    </section>
  );
}

function Lines() {
  return (
    <div className="flex min-h-0 flex-1 flex-col justify-end gap-3 px-5 pb-4 text-callout text-foreground">
      <p className="m-0">Mira: 周四发 beta。</p>
      <p className="m-0">Wug: 发布说明写好了。</p>
    </div>
  );
}

/** Raft-ui AppShell's head height: the shell's, and the short head (`short-head:`: a window under 600px tall, or a phone's screen under 700px). */
const SHELL_HEAD = "[--shell-header-height:var(--header-height)] short-head:[--shell-header-height:var(--header-height-short)]";

function ActivitySeamsCase({ caseId }: { caseId: PaneSeamsCaseId }) {
  useMemo(() => primeActivity(), []);
  return (
    <main className="min-h-dvh bg-layer-canvas font-display text-foreground">
      <div data-visual-case={caseId} className={`flex h-dvh min-h-0 ${SHELL_HEAD}`}>
        <Column name="activity · filter row" width={440}>
          <ThreadsInbox />
        </Column>
        <Column name="conversation · announcement" width={null}>
          <ConversationHead name="proj-mobile" />
          <ChannelAnnouncementStrip channelId={CHANNEL_ID} announcement={ANNOUNCEMENT} />
          <Lines />
        </Column>
      </div>
    </main>
  );
}

export function PaneSeamsCase({ caseId }: { caseId: PaneSeamsCaseId }) {
  return caseId.startsWith("components.workspace.pane-seams.activity") ? <ActivitySeamsCase caseId={caseId} /> : <SplitSeamsCase caseId={caseId} />;
}

function SplitSeamsCase({ caseId }: { caseId: PaneSeamsCaseId }) {
  useMemo(() => prime(), []);
  const pane = useWorkspaceTabsStore((s) => s.anchors[ANCHOR]?.panes[0]);
  return (
    <main className="min-h-dvh bg-layer-canvas font-display text-foreground">
      <div data-visual-case={caseId} className="flex h-dvh min-h-0">
        <Column name="conversation · announcement" width={520}>
          <ConversationHead name="产品" />
          <ChannelAnnouncementStrip channelId={CHANNEL_ID} announcement={ANNOUNCEMENT} />
          <Lines />
        </Column>
        <Column name="workspace pane · artifact" width={null}>
          {pane ? <ShellPane anchor={ANCHOR} pane={pane} focused maximized={false} squeezed={NO_TABS} /> : null}
        </Column>
        <Column name="conversation · conversion" width={360}>
          <ConversationHead name="launch-week" />
          <ChannelConversionStatus channelName="launch-week" conversion={CONVERSION} />
          <Lines />
        </Column>
      </div>
      <TabHost tabId={ARTIFACT_TAB} />
    </main>
  );
}
