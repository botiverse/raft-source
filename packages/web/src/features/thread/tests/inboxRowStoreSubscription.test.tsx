import assert from "node:assert/strict";
import { Profiler } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import { InboxRow } from "../InboxRow";
import { ObjectInboxRow } from "../ObjectInboxRow";
import { UNREAD_BODY_CLASS } from "../inboxRowShared";
import { useChannelStore } from "../../../store/channelStore";
import type { ApiChannel, Channel } from "../../../store/channelStore";
import { useAgentStore } from "../../../store/agentStore";
import type { InboxItem } from "../../../store/inboxStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";

// #532: a `channel:updated` flood patched one channel at a time, and every
// Activity row (subscribed to the whole channel and agent lists) re-rendered
// and re-parsed its preview. A row now selects only its own conversation and
// its sender: a patch to another channel or agent leaves it alone.

function channel(id: string, over: Partial<Channel> = {}): Channel {
  return { id, serverId: "server-1", name: id, description: null, type: "channel", createdAt: "2026-07-01T00:00:00.000Z", joined: true, ...over };
}

const ITEM: InboxItem = {
  kind: "channel",
  channelId: "ch-mine",
  channelName: "mine",
  channelType: "channel",
  lastMessageId: "m1",
  latestActivitySeq: "1",
  firstUnreadMessageId: null,
  firstMentionMessageId: null,
  lastMessageAt: "2026-07-01T00:00:00.000Z",
  lastMessagePreview: "**hello** from `agent`",
  lastMessageSenderType: "agent",
  lastMessageSenderId: "agent-1",
  lastMessageSenderName: "Helper",
  unreadCount: 0,
  hasMention: false,
};

const noop = () => {};

afterEach(() => {
  cleanup();
});

test("a patch to another channel or agent does not re-render the row; one to its own channel does", () => {
  useChannelStore.setState({
    channels: [channel("ch-mine"), channel("ch-other")],
    dmChannels: [],
    loungeChannels: [],
    channelActivity: {},
  });
  useAgentStore.setState({
    agents: [
      { id: "agent-1", name: "helper", displayName: "Helper", description: null, avatarUrl: null, deletedAt: null } as never,
      { id: "agent-2", name: "other", displayName: "Other", description: null, avatarUrl: null, deletedAt: null } as never,
    ],
  });
  let renders = 0;
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <Profiler id="row" onRender={() => { renders += 1; }}>
          <InboxRow item={ITEM} filter="all" searchQuery="" onOpen={noop} onDone={noop} onContextMenu={noop} onLongPress={noop} />
        </Profiler>
      </TestIntlProvider>
    </MemoryRouter>,
  );
  const afterMount = renders;
  assert.ok(afterMount > 0);

  act(() => {
    useChannelStore.getState().applyChannelPatch({ ...channel("ch-other"), name: "renamed", lastMessageAt: "2026-07-02T00:00:00.000Z" } as ApiChannel);
  });
  assert.notEqual(useChannelStore.getState().channels.find((c) => c.id === "ch-other")?.name, "ch-other", "the other channel was patched");
  act(() => {
    useAgentStore.setState((state) => ({ agents: state.agents.map((agent) => (agent.id === "agent-2" ? { ...agent, displayName: "Renamed" } : agent)) }));
  });
  // A patch that changes nothing (the flood's usual event) to the row's own channel.
  act(() => {
    useChannelStore.getState().applyChannelPatch({ ...channel("ch-mine"), lastMessageAt: null } as ApiChannel);
  });
  assert.equal(renders, afterMount, "no re-render for another channel, another agent, or an unchanged row");

  act(() => {
    useChannelStore.getState().applyChannelPatch({ ...channel("ch-mine"), activityMuted: true, lastMessageAt: null } as ApiChannel);
  });
  assert.ok(renders > afterMount, "its own channel's change re-renders it");
});

// artin 2026-12-01: a thread row's "#channel ·" is raft-ui's InboxItemLocation,
// in hint; an unread row's message turns dark, the place stays hint.
function threadItem(over: Partial<Extract<InboxItem, { kind: "thread" }>> = {}): InboxItem {
  return {
    kind: "thread",
    threadChannelId: "th-1",
    parentMessageId: "pm-1",
    parentChannelId: "ch-mine",
    parentChannelName: "launch",
    parentChannelType: "channel",
    parentMessagePreview: "the plan",
    parentMessageSenderType: "user",
    parentMessageSenderId: "user-1",
    latestActivityPreview: "a reply",
    latestActivitySenderType: "user",
    latestActivitySenderId: "user-1",
    latestActivitySenderName: "Ann",
    latestActivityMessageId: "m2",
    latestActivitySeq: "2",
    firstUnreadMessageId: "m2",
    firstMentionMessageId: null,
    replyCount: 1,
    lastActivityAt: "2026-07-01T00:00:00.000Z",
    lastReplyAt: "2026-07-01T00:00:00.000Z",
    unreadCount: 1,
    hasMention: false,
    taskNumber: null,
    taskStatus: null,
    taskClaimedByName: null,
    ...over,
  };
}

function renderRow(item: InboxItem) {
  return render(
    <MemoryRouter>
      <TestIntlProvider>
        <InboxRow item={item} filter="all" searchQuery="" onOpen={noop} onDone={noop} onContextMenu={noop} onLongPress={noop} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

test("an unread thread row names its channel in raft-ui's location slot, which takes no unread colour", () => {
  useChannelStore.setState({ channels: [channel("ch-mine", { name: "launch" })], dmChannels: [], loungeChannels: [], channelActivity: {} });
  useAgentStore.setState({ agents: [] });
  const view = renderRow(threadItem());
  assert.ok(view.container.querySelector("[data-unread='true']"), "the row is drawn unread");
  const location = view.getByTestId("conversation-card-subtitle");
  assert.equal(location.getAttribute("data-slot"), "inbox-item-location");
  assert.match(location.textContent ?? "", /launch ·/);
  assert.ok(!location.classList.contains("sr-only"));
  // The unread colour is the body's (UNREAD_BODY_CLASS); the location's colour
  // is the part's own (raft-ui's recipe), and web adds no colour to it.
  assert.ok(view.getByTestId("conversation-card-body").contains(location));
  assert.ok(!location.classList.contains(UNREAD_BODY_CLASS) && !location.classList.contains("text-foreground"), location.className);
});

test("a DM thread row keeps the channel for screen readers only", () => {
  useChannelStore.setState({
    channels: [],
    dmChannels: [{ id: "dm-ann", serverId: "server-1", name: "dm-ann", description: null, type: "dm", createdAt: "2026-07-01T00:00:00.000Z", joined: true, peerType: "user", peerId: "user-1" } as Channel],
    loungeChannels: [],
    channelActivity: {},
  });
  useAgentStore.setState({ agents: [] });
  const view = renderRow(threadItem({ parentChannelId: "dm-ann", parentChannelName: "dm-ann", parentChannelType: "dm" }));
  const subtitle = view.getByTestId("conversation-card-subtitle");
  assert.ok(subtitle.classList.contains("sr-only"));
  assert.equal(subtitle.getAttribute("data-slot"), null);
});

test("delete for me (#proj-chat:#65): a hidden root, a hidden latest reply and a hidden latest message read as the muted line, never blank or by their sender", () => {
  useChannelStore.setState({ channels: [channel("ch-mine", { name: "launch" })], dmChannels: [], loungeChannels: [], channelActivity: {} });
  useAgentStore.setState({ agents: [] });
  // A thread whose root I hid: the server keeps the row with an empty root preview.
  const root = renderRow(threadItem({ hiddenForMe: true, parentMessagePreview: "" }));
  assert.equal(root.getByTestId("conversation-card-primary").textContent, "You deleted this message (only for you)");
  assert.ok(root.getByTestId("conversation-card-body").textContent?.includes("a reply"), "its replies' preview stays");
  cleanup();
  // A followed thread whose latest reply I hid: its words and sender cleared, its time kept.
  const reply = renderRow(threadItem({ latestActivityPreview: "", latestActivitySenderId: "", latestActivitySenderName: null }));
  const replyBody = reply.getByTestId("conversation-card-body").textContent ?? "";
  assert.ok(replyBody.includes("You deleted this message (only for you)"), replyBody);
  assert.ok(!replyBody.includes("Ann"));
  cleanup();
  // An Activity row whose latest message I hid with nothing visible before it: `latestHiddenForMe` (#18123 c1b0ea8f).
  const latest = renderRow({ ...ITEM, latestHiddenForMe: true, lastMessagePreview: "", lastMessageSenderType: "user", lastMessageSenderId: "", lastMessageSenderName: null });
  const latestBody = latest.getByTestId("conversation-card-body").textContent ?? "";
  assert.ok(latestBody.includes("You deleted this message (only for you)"), latestBody);
  assert.ok(!latestBody.includes("Helper"));
  cleanup();
  // The same in a thread's Activity row; a newer message then moves it on (the flag stays until the next read).
  const thread = renderRow(threadItem({ latestHiddenForMe: true, latestActivityPreview: "", latestActivitySenderId: "", latestActivitySenderName: null }));
  assert.ok(thread.getByTestId("conversation-card-body").textContent?.includes("You deleted this message (only for you)"));
  cleanup();
  const moved = renderRow(threadItem({ latestHiddenForMe: true }));
  assert.ok(!moved.getByTestId("conversation-card-body").textContent?.includes("You deleted this message"));
});

test("a Lounge the stores don't hold reads by the row's `loungeAgent` (the loaded agent of its id first), never its slug", () => {
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [], dmlessLounges: [], channelActivity: {} });
  useAgentStore.setState({ agents: [] });
  const loungeAgent = { id: "agent-kirby", name: "kirby", displayName: "Kirby" };
  const lounge = { channelId: "lounge-x", channelName: "_lounge-kirby-ab12" };
  const row = renderRow({ ...ITEM, ...lounge, loungeAgent });
  assert.match(row.container.textContent ?? "", /Kirby's Lounge/);
  assert.doesNotMatch(row.container.textContent ?? "", /_lounge/);
  cleanup();
  const thread = renderRow(threadItem({ parentChannelId: "lounge-x", parentChannelName: "_lounge-kirby-ab12", loungeAgent }));
  assert.match(thread.container.textContent ?? "", /Kirby's Lounge/);
  assert.doesNotMatch(thread.container.textContent ?? "", /_lounge/);
  cleanup();
  // Renamed since the row was sent (rows are not resent on a rename): the loaded agent's name.
  useAgentStore.setState({ agents: [{ id: "agent-kirby", name: "kirby", displayName: "Nova", description: null, avatarUrl: null, deletedAt: null } as never] });
  const renamed = renderRow({ ...ITEM, ...lounge, loungeAgent });
  assert.match(renamed.container.textContent ?? "", /Nova's Lounge/);
  cleanup();

  useAgentStore.setState({ agents: [] });
  const objectItem = {
    kind: "object",
    objectKind: "artifact",
    objectId: "art-1",
    summary: null,
    home: { kind: "channel", label: "_lounge-kirby-ab12", channelId: "lounge-x", loungeAgent },
    latestEvent: { eventKind: "created", reason: "following", actor: { type: "user", id: "user-alice", name: "Alice" }, at: "2026-11-22T12:04:00.000Z" },
    preview: null,
    target: null,
    unreadCount: 0,
    hasMention: false,
    isFollowing: true,
    lastActivityAt: "2026-11-22T12:04:00.000Z",
    doneFrontierSeq: "1",
  } as unknown as Extract<InboxItem, { kind: "object" }>;
  const object = render(
    <MemoryRouter>
      <TestIntlProvider>
        <ObjectInboxRow item={objectItem} filter="all" onOpen={noop} onDone={noop} onContextMenu={noop} onLongPress={noop} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  assert.match(object.container.textContent ?? "", /Kirby's Lounge/);
  assert.doesNotMatch(object.container.textContent ?? "", /_lounge/);
});
