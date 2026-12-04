import "./helpers/domSetup";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { asChannelId, asMessageId } from "@botiverse/raft-shared";
import type { ArtifactBacklinkMessage, ArtifactViewerData } from "@botiverse/raft-shared";

import { __embedTestInternals, __setEmbedModeForTests } from "../src/embed";
import { ArtifactBacklinksList } from "../src/apps/artifacts/ArtifactBacklinksList";
import { namedBacklinkMessages } from "../src/apps/artifacts/artifactBacklinksModel";
import ArtifactOriginLink from "../src/apps/artifacts/ArtifactOriginLink";
import { artifactShareHost, setArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import { ArtifactMessageOpeningContext } from "../src/apps/artifacts/useArtifactBacklinks";
import { syncRightPanelStoresFromSearch } from "../src/components/layout/rightPanelUrlSync";
import { installArtifactShareHost } from "../src/components/message/artifactShareHost";
import { resolveChatPanelQueryFocusMessageId } from "../src/features/channel/chatPanelHelpers";
import { useAgentStore } from "../src/store/agentStore";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import { useServerStore } from "../src/store/serverStore";
import { useThreadStore } from "../src/store/threadStore";
import { TestIntlProvider } from "./helpers/intl";

const originalChannels = useChannelStore.getState();
const originalAgents = useAgentStore.getState();
const originalServer = useServerStore.getState();
const originalThread = useThreadStore.getState();

let shownLocation = "";

function LocationProbe() {
  const location = useLocation();
  shownLocation = `${location.pathname}${location.search}`;
  return null;
}

function channelRow(id: string, name: string, type: Channel["type"], extra: Partial<Channel> = {}): Channel {
  return {
    id,
    name,
    description: null,
    type,
    createdAt: "2026-11-24T00:00:00.000Z",
    ...extra,
  } as Channel;
}

beforeEach(() => {
  shownLocation = "";
  window.history.replaceState(null, "", "/");
  installArtifactShareHost();
  useServerStore.setState({ current: { id: "srv-raft", slug: "raft", name: "Raft" } as never });
  useAgentStore.setState({
    agents: [{ id: "agent-kirby", name: "Kirby", displayName: "Kirby" } as never],
  });
  useChannelStore.setState({
    loading: false,
    channels: [
      channelRow("ch-workspace", "proj-workspace", "channel"),
      channelRow("ch-joint", "shared-ops", "joint"),
      channelRow("ch-joint-unnamed", "", "joint"),
    ],
    dmChannels: [
      channelRow("dm-niko", "dm-niko", "dm", { peerName: "niko", peerDisplayName: "Niko" }),
    ],
    loungeChannels: [
      channelRow("ch-lounge-kirby", "agent-lounge-kirby", "channel", { loungeAgentId: "agent-kirby" } as Partial<Channel>),
    ],
  });
  useThreadStore.setState({ taskModal: null, openParentChannelId: null, openParentMessageId: null, focusedMessageId: null });
});

afterEach(() => {
  cleanup();
  setArtifactShareHost(null);
  __embedTestInternals.reset();
  window.history.replaceState(null, "", "/");
  useChannelStore.setState(originalChannels, true);
  useAgentStore.setState(originalAgents, true);
  useServerStore.setState(originalServer, true);
  useThreadStore.setState(originalThread, true);
});

function BacklinksHarness({ items, onOpenedMessage, onOpenedSheet }: {
  items: readonly ArtifactBacklinkMessage[];
  onOpenedMessage?: () => void;
  onOpenedSheet?: () => void;
}) {
  const nameOf = artifactShareHost().useConversationNames!();
  const discussions = namedBacklinkMessages(items, nameOf);
  return (
    <ArtifactMessageOpeningContext.Provider value={{ replace: false, onOpened: onOpenedMessage }}>
      <ArtifactBacklinksList documents={[]} discussions={discussions} onOpened={onOpenedSheet} />
    </ArtifactMessageOpeningContext.Provider>
  );
}

test("task conversation backlinks display #channel:#N, Lounge:#N, and @peer:#N and open the task dialog focused on the message without parent-channel msg= (#409)", () => {
  const items: ArtifactBacklinkMessage[] = [
    {
      messageId: asMessageId("536b48f4-0000-4000-8000-000000000001"),
      conversationId: asChannelId("ch-workspace"),
      task: { taskId: "task-375", taskNumber: 375, conversationChannelId: asChannelId("ch-task-375") },
      author: { type: "agent", id: "agent-kirby", name: "Kirby", displayName: "Kirby", avatarUrl: null },
      createdAt: "2026-11-24T07:00:00.000Z",
      excerpt: "@Remy #16442 reviewed, needs changes",
    },
    {
      messageId: asMessageId("536b48f4-0000-4000-8000-000000000002"),
      conversationId: asChannelId("dm-niko"),
      task: { taskId: "task-7", taskNumber: 7, conversationChannelId: asChannelId("ch-task-7") },
      author: { type: "user", id: "user-niko", name: "niko", displayName: "Niko", avatarUrl: null },
      createdAt: "2026-11-24T06:00:00.000Z",
      excerpt: "DM task follow-up",
    },
    {
      messageId: asMessageId("536b48f4-0000-4000-8000-000000000003"),
      conversationId: asChannelId("ch-lounge-kirby"),
      task: { taskId: "task-9", taskNumber: 9, conversationChannelId: asChannelId("ch-task-9") },
      author: { type: "agent", id: "agent-kirby", name: "Kirby", displayName: "Kirby", avatarUrl: null },
      createdAt: "2026-11-24T05:00:00.000Z",
      excerpt: "Lounge task review",
    },
    {
      messageId: asMessageId("536b48f4-0000-4000-8000-000000000004"),
      conversationId: asChannelId("ch-joint"),
      task: { taskId: "task-12", taskNumber: 12 },
      author: null,
      createdAt: "2026-11-24T04:00:00.000Z",
      excerpt: "Joint task note",
    },
    {
      messageId: asMessageId("536b48f4-0000-4000-8000-000000000005"),
      conversationId: asChannelId("ch-joint-unnamed"),
      task: { taskId: "task-15", taskNumber: 15 },
      author: null,
      createdAt: "2026-11-24T03:00:00.000Z",
      excerpt: "Unnamed joint task note",
    },
  ];

  let openedCoverClosed = 0;
  let openedSheetClosed = 0;
  const view = render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/s/raft/search?q=share"]}>
        <BacklinksHarness
          items={items}
          onOpenedMessage={() => { openedCoverClosed += 1; }}
          onOpenedSheet={() => { openedSheetClosed += 1; }}
        />
        <LocationProbe />
      </MemoryRouter>
    </TestIntlProvider>,
  );

  const places = view.getAllByTestId("artifact-backlinks-conversation").map((el) => el.textContent);
  assert.deepEqual(places, [
    "#proj-workspace:#375",
    "dm:@niko:#7",
    "lounge:@Kirby:#9",
    "#shared-ops:#12",
    "#15",
  ]);

  const rows = view.getAllByTestId("artifact-backlinks-discussion");
  fireEvent.click(rows[0]!);
  assert.equal(shownLocation, "/s/raft/channel/ch-workspace?task=ch-workspace%3Atask%3Atask-375");
  assert.equal(resolveChatPanelQueryFocusMessageId(new URLSearchParams(shownLocation.split("?")[1])), null);
  assert.equal(openedCoverClosed, 1);
  assert.equal(openedSheetClosed, 1);
  const modal1 = useThreadStore.getState().taskModal;
  assert.equal(modal1?.taskId, "task-375");
  assert.equal(modal1?.parentChannelId, "ch-workspace");
  assert.equal(modal1?.threadChannelId, "ch-task-375");
  assert.equal(modal1?.focusedMessageId, "536b48f4-0000-4000-8000-000000000001");

  // DM task opens over `/dm/<id>?task=...`
  fireEvent.click(rows[1]!);
  assert.equal(shownLocation, "/s/raft/dm/dm-niko?task=dm-niko%3Atask%3Atask-7");
  assert.equal(useThreadStore.getState().taskModal?.taskId, "task-7");
  assert.equal(useThreadStore.getState().taskModal?.focusedMessageId, "536b48f4-0000-4000-8000-000000000002");

  // Joint channel task leaves `threadChannelId` null so TaskConversationDialog resolves this server's local conversation.
  fireEvent.click(rows[3]!);
  assert.equal(shownLocation, "/s/raft/channel/ch-joint?task=ch-joint%3Atask%3Atask-12");
  assert.equal(useThreadStore.getState().taskModal?.taskId, "task-12");
  assert.equal(useThreadStore.getState().taskModal?.threadChannelId, null);
  assert.equal(useThreadStore.getState().taskModal?.focusedMessageId, "536b48f4-0000-4000-8000-000000000004");
});

test("ArtifactOriginLink renders task ref and opens the task conversation focused on origin.messageId (#409)", () => {
  const origin: NonNullable<ArtifactViewerData["origin"]> = {
    messageId: asMessageId("536b48f4-0000-4000-8000-000000000099"),
    conversationId: asChannelId("ch-workspace"),
    task: { taskId: "task-375", taskNumber: 375, conversationChannelId: asChannelId("ch-task-375") },
    via: "link",
  };
  let opened = 0;
  const view = render(
    <TestIntlProvider>
      <MemoryRouter initialEntries={["/artifacts/pt_123"]}>
        <ArtifactOriginLink origin={origin} replace onOpened={() => { opened += 1; }} />
        <LocationProbe />
      </MemoryRouter>
    </TestIntlProvider>,
  );

  const link = view.getByTestId("artifact-origin-link");
  assert.equal(link.textContent, "#proj-workspace:#375");
  assert.equal(link.getAttribute("aria-label"), "From a message in #proj-workspace:#375");

  fireEvent.click(link);
  assert.equal(shownLocation, "/s/raft/channel/ch-workspace?task=ch-workspace%3Atask%3Atask-375");
  assert.equal(opened, 1);
  const modal = useThreadStore.getState().taskModal;
  assert.equal(modal?.taskId, "task-375");
  assert.equal(modal?.threadChannelId, "ch-task-375");
  assert.equal(modal?.focusedMessageId, "536b48f4-0000-4000-8000-000000000099");
});

test("hostOpen=message asks the mobile App with task= alongside msg= and leaves the Artifact page mounted (#409)", () => {
  const restore = __setEmbedModeForTests(__embedTestInternals.parseEmbedMode("?embed=raft-settings-v1&shell=host&hostOpen=message"));
  try {
    const origin: NonNullable<ArtifactViewerData["origin"]> = {
      messageId: asMessageId("536b48f4-0000-4000-8000-000000000088"),
      conversationId: asChannelId("dm-niko"),
      task: { taskId: "task-7", taskNumber: 7, conversationChannelId: asChannelId("ch-task-7") },
      via: "share",
    };
    let opened = 0;
    const view = render(
      <TestIntlProvider>
        <MemoryRouter initialEntries={["/artifacts/pt_123"]}>
          <ArtifactOriginLink origin={origin} onOpened={() => { opened += 1; }} />
          <LocationProbe />
        </MemoryRouter>
      </TestIntlProvider>,
    );

    const link = view.getByTestId("artifact-origin-link");
    assert.equal(link.textContent, "dm:@niko:#7");
    assert.equal(link.getAttribute("aria-label"), "From a message in dm:@niko:#7");
    fireEvent.click(link);

    assert.equal(shownLocation, "/artifacts/pt_123", "router stays on the Artifact page while native host opens the message");
    assert.equal(opened, 1);
    assert.equal(
      decodeURIComponent(window.location.hash.slice("#host=open&to=".length)),
      "/s/raft/dm/dm-niko?msg=536b48f4-0000-4000-8000-000000000088&task=dm-niko%3Atask%3Atask-7",
    );
    view.unmount();

    const ruView = render(
      <TestIntlProvider locale="ru">
        <MemoryRouter initialEntries={["/artifacts/pt_123"]}>
          <ArtifactOriginLink origin={origin} />
        </MemoryRouter>
      </TestIntlProvider>,
    );
    assert.equal(
      ruView.getByTestId("artifact-origin-link").getAttribute("aria-label"),
      "Из сообщения в dm:@niko:#7",
    );
    ruView.unmount();
  } finally {
    restore();
  }
});

test("syncRightPanelStoresFromSearch hydrates focusedMessageId for ?task=<ch>:task:<taskId>&msg=<msgId> (#409)", () => {
  syncRightPanelStoresFromSearch("?task=ch-workspace:task:task-375&msg=msg-in-task-1");
  assert.equal(useThreadStore.getState().taskModal?.taskId, "task-375");
  assert.equal(useThreadStore.getState().taskModal?.focusedMessageId, "msg-in-task-1");

  syncRightPanelStoresFromSearch("?task=ch-workspace:task:task-375&msg=msg-in-task-2");
  assert.equal(useThreadStore.getState().taskModal?.focusedMessageId, "msg-in-task-2");
});
