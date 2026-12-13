/**
 * `lounge:@<agent>` in a message, drawn: a chip with the Lounge's glyph and
 * title (its agent's current display name), thread / message variants as
 * links like `#channel:<short>`, opening the Lounge itself. An unknown or
 * renamed name is the text written and opens nothing. Activity text
 * (RefText) draws the same. A Lounge the reader knows only from its agent's
 * DM row is found with GET /agents/:id/lounge when followed (never POST, which
 * makes one); only opening it from the agent's profile POSTs.
 */
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { AxiosError } from "axios";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import api from "../src/api/client";
import { useOpenAgentLounge } from "../src/components/agent/agentLounge";
import { setToastManager } from "../src/components/toastBridge";
import { MessageMarkdownBody } from "../src/components/message/MessageMarkdownBody";
import { linkifyRefs } from "../src/components/agent/RefText";
import { useAgentStore } from "../src/store/agentStore";
import type { Agent } from "../src/store/agentStore";
import { useChannelStore } from "../src/store/channelStore";
import { useServerStore } from "../src/store/serverStore";
import { AGENT_LOUNGE_FLAG_KEY, resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } from "../src/store/serverFeatureFlags";
import type { Channel } from "../src/store/channelStore";
import type { RefNavContext } from "../src/utils/refTarget";
import type { ThreadRefIntent } from "../src/utils/threadRefNavigation";
import { TestIntlProvider } from "./helpers/intl";

const KIRBY = { id: "agent-kirby", name: "kirby", displayName: "Kirby", status: "active", createdAt: "2026-11-01T00:00:00.000Z", deletedAt: null } as Agent;
const LOUNGE = { id: "lounge-kirby", name: "_lounge-kirby-ab12", type: "channel", loungeAgentId: KIRBY.id } as Channel;
/** Kirby's DM row naming a Lounge the reader has not joined (no Lounge row in the stores). */
const KIRBY_DM = {
  id: "dm-kirby",
  name: "dm-kirby",
  type: "dm",
  peerType: "agent",
  peerId: KIRBY.id,
  lounge: { channelId: LOUNGE.id, joined: false, unreadCount: 0 },
} as Channel;
const NO_MENTIONS = new Map();
const ignore = () => {};
const originalGet = api.get;
const originalPost = api.post;

const SERVER_ID = "server-home";
const MEMBER = { current: { id: SERVER_ID, slug: "home", name: "Home", role: "member" } } as never;

beforeEach(() => {
  // Lounges are on here (agent_lounge_v0) and the reader is a member.
  useServerStore.setState(MEMBER);
  setServerFeatureFlagForTests(SERVER_ID, AGENT_LOUNGE_FLAG_KEY, true);
  useAgentStore.setState({ agents: [KIRBY] });
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [LOUNGE] });
});

afterEach(() => {
  cleanup();
  api.get = originalGet;
  api.post = originalPost;
  setToastManager(null);
  resetServerFeatureFlagsForTests();
  useServerStore.setState(useServerStore.getInitialState(), true);
  useAgentStore.setState({ agents: [] });
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [] });
});

function renderBody(content: string, calls: string[], channels: Channel[] = [LOUNGE]) {
  return render(
    <TestIntlProvider>
      <MessageMarkdownBody
        content={content}
        channels={channels}
        mentionMap={NO_MENTIONS}
        structuredMentionMap={NO_MENTIONS}
        onNavigateChannel={(channel) => calls.push(`channel:${channel.id}`)}
        onNavigateDm={ignore}
        onNavigateAgent={(id) => calls.push(`agent:${id}`)}
        onNavigateHuman={ignore}
        onNavigateExternal={ignore}
        onOpenThread={(intent: ThreadRefIntent) => {
          calls.push(`thread:${intent.parentChannelType}:${intent.parentChannelId}:${intent.shortId}:${intent.focusedMessageId ?? ""}`);
        }}
        onOpenMessage={(channel, messageId) => {
          calls.push(`message:${channel.id}:${messageId}`);
        }}
        onOpenTask={ignore}
        serverSlug="home"
        refAuthorityServerSlug="home"
        timeFormatOptions={{}}
        readReceiptChannelId=""
        readReceiptMessageSeq={undefined}
        readReceiptEnabled={false}
      />
    </TestIntlProvider>,
  );
}

test("the Lounge, a thread and a message in it are chips titled after the agent, and open there", async () => {
  const calls: string[] = [];
  renderBody("see lounge:@KIRBY, lounge:@kirby:1a2b3c4d, lounge:@kirby msg=0123abcd and lounge:@kirby:1a2b3c4d msg=0123abcd", calls);
  const room = screen.getByRole("link", { name: "Kirby's Lounge" });
  assert.ok(room.querySelector("svg"), "the Lounge glyph");
  assert.ok(!document.body.textContent?.includes("_lounge-"), "never the reserved slug");
  const thread = screen.getByRole("link", { name: "Kirby's Lounge:1a2b3c4d" });
  const message = screen.getByRole("link", { name: "Kirby's Lounge msg=0123abcd" });
  const threadMessage = screen.getByRole("link", { name: "Kirby's Lounge:1a2b3c4d msg=0123abcd" });
  for (const link of [room, thread, message, threadMessage]) {
    await act(async () => {
      fireEvent.click(link);
    });
  }
  assert.deepEqual(calls, [
    `channel:${LOUNGE.id}`,
    `thread:lounge:${LOUNGE.id}:1a2b3c4d:`,
    `message:${LOUNGE.id}:0123abcd`,
    `thread:lounge:${LOUNGE.id}:1a2b3c4d:0123abcd`,
  ]);
});

test("a rename: the title follows the agent, and the old name is the text written", () => {
  const calls: string[] = [];
  act(() => useAgentStore.setState({ agents: [{ ...KIRBY, name: "kirbo", displayName: "Kirbo" }] }));
  renderBody("old lounge:@kirby, new lounge:@kirbo", calls);
  assert.ok(screen.getByRole("link", { name: "Kirbo's Lounge" }));
  assert.equal(screen.queryAllByRole("link").length, 1, "the old name names nothing");
  assert.ok(document.body.textContent?.includes("old lounge:@kirby,"), "reads as written");
});

test("an unknown agent is plain text: no link, no mention", () => {
  const calls: string[] = [];
  renderBody("ask lounge:@nobody:#7 or lounge:@nobody", calls);
  assert.equal(screen.queryAllByRole("link").length, 0);
  assert.ok(document.body.textContent?.includes("ask lounge:@nobody:#7 or lounge:@nobody"));
});

test("Activity text draws a resolved Lounge ref as its title, an unknown one as written", () => {
  const ctx = {
    serverSlug: "home",
    getAuthority: () => ({ serverSlug: "home", serverEpoch: 1 }),
    channels: [],
    summaries: {},
    followedThreads: [],
    loadThreadContext: async () => ({}),
    toChannel: ignore,
    toDm: ignore,
    toMessage: ignore,
    toDmMessage: ignore,
    openThread: ignore,
    lounges: { agents: [KIRBY], channels: [LOUNGE] },
  } satisfies RefNavContext;
  render(<TestIntlProvider><p>{linkifyRefs("in lounge:@kirby:1a2b3c4d and lounge:@nobody", ctx)}</p></TestIntlProvider>);
  assert.ok(screen.getByRole("link", { name: "Kirby's Lounge:1a2b3c4d" }));
  assert.equal(screen.queryAllByRole("link").length, 1);
  assert.ok(document.body.textContent?.includes("and lounge:@nobody"));
});

/** api.get / api.post recorded; GET answers `onGet`, POST answers Kirby's Lounge. */
function stubLoungeApi(onGet: () => Promise<unknown>) {
  const requests: string[] = [];
  api.get = (async (url: string) => {
    requests.push(`GET ${url}`);
    return onGet();
  }) as typeof api.get;
  api.post = (async (url: string) => {
    requests.push(`POST ${url}`);
    return { data: { channel: LOUNGE, joined: true, canPost: true } };
  }) as typeof api.post;
  return requests;
}

function captureToasts(): string[] {
  const titles: string[] = [];
  setToastManager({ add: (toast) => { titles.push(toast.title); } });
  return titles;
}

test("following a ref to a Lounge known only from the agent's DM row finds it with GET, then opens it", async () => {
  useChannelStore.setState({ channels: [], dmChannels: [KIRBY_DM], loungeChannels: [] });
  const requests = stubLoungeApi(async () => ({ data: { channel: LOUNGE, joined: false, canPost: true } }));
  const calls: string[] = [];
  renderBody("see lounge:@kirby", calls, [KIRBY_DM]);
  await act(async () => {
    fireEvent.click(screen.getByRole("link", { name: "Kirby's Lounge" }));
  });
  assert.deepEqual(requests, [`GET /agents/${KIRBY.id}/lounge`]);
  assert.deepEqual(calls, [`channel:${LOUNGE.id}`]);
  assert.deepEqual(useChannelStore.getState().loungeChannels.map((c) => c.id), [LOUNGE.id], "the answer is kept");
});

test("404 agent_lounge_not_found: the ref opens nothing, says so, and never POSTs", async () => {
  useChannelStore.setState({ channels: [], dmChannels: [KIRBY_DM], loungeChannels: [] });
  const requests = stubLoungeApi(async () => {
    throw new AxiosError("Not found", "ERR_BAD_REQUEST", undefined, undefined, {
      status: 404, statusText: "Not Found", headers: {}, config: {} as never,
      data: { code: "agent_lounge_not_found", error: "This agent has no lounge yet" },
    });
  });
  const toasts = captureToasts();
  const calls: string[] = [];
  renderBody("see lounge:@kirby", calls, [KIRBY_DM]);
  await act(async () => {
    fireEvent.click(screen.getByRole("link", { name: "Kirby's Lounge" }));
  });
  assert.deepEqual(requests, [`GET /agents/${KIRBY.id}/lounge`], "no POST");
  assert.deepEqual(calls, [], "goes nowhere");
  assert.deepEqual(toasts, ["This Lounge isn't available."]);
  assert.equal(useChannelStore.getState().loungeChannels.length, 0, "nothing was made or kept");
});

const NOT_FOUND = () => new AxiosError("Not found", "ERR_BAD_REQUEST", undefined, undefined, {
  status: 404, statusText: "Not Found", headers: {}, config: {} as never,
  data: { code: "agent_lounge_not_found", error: "This agent has no lounge yet" },
});

test("an agent the reader never DMed, whose Lounge they never joined: still a Lounge ref, found with GET, then opened", async () => {
  // Kirby is in the agents store; no DM row, no Lounge row.
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [] });
  const requests = stubLoungeApi(async () => ({ data: { channel: LOUNGE, joined: false, canPost: true } }));
  const calls: string[] = [];
  renderBody("see lounge:@kirby", calls, []);
  const room = screen.getByRole("link", { name: "Kirby's Lounge" });
  assert.ok(room.querySelector("svg"), "the Lounge glyph");
  await act(async () => {
    fireEvent.click(room);
  });
  assert.deepEqual(requests, [`GET /agents/${KIRBY.id}/lounge`], "found, never made");
  assert.deepEqual(calls, [`channel:${LOUNGE.id}`]);
  assert.deepEqual(useChannelStore.getState().loungeChannels.map((c) => c.id), [LOUNGE.id], "the answer is kept");
});

test("an agent the reader never DMed, with no Lounge (404): says it isn't available, opens nothing, never POSTs", async () => {
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [] });
  const requests = stubLoungeApi(async () => { throw NOT_FOUND(); });
  const toasts = captureToasts();
  const calls: string[] = [];
  renderBody("see lounge:@kirby", calls, []);
  await act(async () => {
    fireEvent.click(screen.getByRole("link", { name: "Kirby's Lounge" }));
  });
  assert.deepEqual(requests, [`GET /agents/${KIRBY.id}/lounge`], "no POST");
  assert.deepEqual(calls, []);
  assert.deepEqual(toasts, ["This Lounge isn't available."]);
  assert.equal(useChannelStore.getState().loungeChannels.length, 0);
});

test("a Guest reads every Lounge ref as the text written, even to a Lounge the stores hold", () => {
  useServerStore.setState({ current: { id: SERVER_ID, slug: "home", name: "Home", role: "guest" } } as never);
  const calls: string[] = [];
  renderBody("see lounge:@kirby and lounge:@kirby:1a2b3c4d", calls);
  assert.equal(screen.queryAllByRole("link").length, 0);
  assert.ok(document.body.textContent?.includes("see lounge:@kirby and lounge:@kirby:1a2b3c4d"));
});

test("with Lounges off on the server, a Lounge ref is the text written", () => {
  setServerFeatureFlagForTests(SERVER_ID, AGENT_LOUNGE_FLAG_KEY, false);
  renderBody("see lounge:@kirby", []);
  assert.equal(screen.queryAllByRole("link").length, 0);
  assert.ok(document.body.textContent?.includes("see lounge:@kirby"));
});

test("opening the Lounge from the agent's profile still POSTs (it makes one the first time)", async () => {
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [] });
  const requests = stubLoungeApi(async () => { throw new Error("opening never GETs the Lounge"); });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MemoryRouter initialEntries={["/home"]}><TestIntlProvider>{children}</TestIntlProvider></MemoryRouter>
  );
  const { result } = renderHook(() => useOpenAgentLounge(), { wrapper });
  await act(async () => {
    await result.current(KIRBY.id);
  });
  assert.deepEqual(requests, [`POST /agents/${KIRBY.id}/lounge`]);
  assert.deepEqual(useChannelStore.getState().loungeChannels.map((c) => c.id), [LOUNGE.id]);
});

// --- #triage:#799: a joint channel's thread ref written on another server opens
// in the reader's own copy of the joint channel (never a handoff to a server
// the reader may not be a member of); one naming no joint channel of theirs, or
// written on their own server, is unchanged.
/** The reader's (/nut-a) copy of a joint channel /raft hosts as "Anton-X-Raft". */
const JOINT_COPY = {
  id: "joint-nut-a",
  name: "anton-x-raft-local",
  type: "joint",
  jointServers: [
    { serverId: "server-raft", serverName: "Raft", serverSlug: "raft", role: "host", status: "active", channelName: "Anton-X-Raft" },
    { serverId: "server-nut-a", serverName: "NUT.A", serverSlug: "nut-a", role: "participant", status: "active", isCurrentServer: true, channelName: "anton-x-raft-local" },
  ],
} as Channel;
/** A channel of the reader's own that happens to share the host's name. */
const SAME_NAME_LOCAL = { id: "local-anton", name: "Anton-X-Raft", type: "channel" } as Channel;

function renderJointBody(content: string, intents: ThreadRefIntent[], authority: string, channels: Channel[]) {
  return render(
    <TestIntlProvider>
      <MessageMarkdownBody
        content={content}
        channels={channels}
        mentionMap={NO_MENTIONS}
        structuredMentionMap={NO_MENTIONS}
        onNavigateChannel={ignore}
        onNavigateDm={ignore}
        onNavigateAgent={ignore}
        onNavigateHuman={ignore}
        onNavigateExternal={ignore}
        onOpenThread={(intent: ThreadRefIntent) => {
          intents.push(intent);
        }}
        onOpenMessage={ignore}
        onOpenTask={ignore}
        serverSlug="nut-a"
        refAuthorityServerSlug={authority}
        timeFormatOptions={{}}
        readReceiptChannelId=""
        readReceiptMessageSeq={undefined}
        readReceiptEnabled={false}
      />
    </TestIntlProvider>,
  );
}

async function clickThreadRef(shortId: string) {
  const link = screen.getAllByRole("link").find((candidate) => candidate.textContent?.includes(shortId));
  assert.ok(link, `a link for ${shortId}`);
  await act(async () => {
    fireEvent.click(link);
  });
}

test("a host author's thread ref opens in the reader's own copy of the joint channel", async () => {
  const intents: ThreadRefIntent[] = [];
  renderJointBody("see #Anton-X-Raft:d8ffd69f", intents, "raft", [JOINT_COPY]);
  await clickThreadRef("d8ffd69f");
  assert.equal(intents.length, 1);
  assert.equal(intents[0]!.serverSlug, "nut-a");
  assert.equal(intents[0]!.parentChannelName, JOINT_COPY.name);
  assert.equal(intents[0]!.parentChannelId, JOINT_COPY.id);
  assert.equal(intents[0]!.shortId, "d8ffd69f");
});

test("a host author's thread ref naming no joint channel of the reader's stays on the author's server, never a same-named local channel", async () => {
  const intents: ThreadRefIntent[] = [];
  renderJointBody("see #Anton-X-Raft:d8ffd69f", intents, "raft", [SAME_NAME_LOCAL]);
  await clickThreadRef("d8ffd69f");
  assert.equal(intents.length, 1);
  assert.equal(intents[0]!.serverSlug, "raft");
  assert.equal(intents[0]!.parentChannelName, "Anton-X-Raft");
  assert.equal(intents[0]!.parentChannelId, null);
});

test("a same-server thread ref is unchanged: the reader's channel by its own name", async () => {
  const intents: ThreadRefIntent[] = [];
  renderJointBody("see #anton-x-raft-local:d8ffd69f", intents, "nut-a", [JOINT_COPY]);
  await clickThreadRef("d8ffd69f");
  assert.equal(intents.length, 1);
  assert.equal(intents[0]!.serverSlug, "nut-a");
  assert.equal(intents[0]!.parentChannelName, "anton-x-raft-local");
  assert.equal(intents[0]!.parentChannelId, JOINT_COPY.id);
});

