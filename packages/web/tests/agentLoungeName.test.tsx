/**
 * Agent Lounge: a Lounge's channel name is a reserved slug fixed at creation
 * (`_lounge-<agent>-<id4>`, it does not follow a rename). The web names the
 * Lounge only after the agent its `loungeAgentId` says, by the agent's current
 * name, and while that agent is not loaded by the bare "Lounge": never from
 * the slug, never as `#<slug>`.
 */
import assert from "node:assert/strict";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { createIntl } from "react-intl";
import type { ArtifactHome } from "@botiverse/raft-shared";

import { artifactHomeWords, isLoungeHome, useLoungeNamedHome } from "../src/apps/artifacts/artifactHomeWords";
import { artifactShareHost, setArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import { AgentLoungeIcon } from "../src/components/agent/agentLounge";
// Registers core's Artifact host, the seam the Artifacts app reads a Lounge's title and glyph through.
import { installArtifactShareHost } from "../src/components/message/artifactShareHost";
import {
  loungeTitleFromAgents,
  useLoungeAgentName,
  useLoungeTitleForChannel,
  useLoungeTitleLookup,
} from "../src/components/agent/agentLounge";
import { mergedMessages } from "../src/i18n/messages";
import api from "../src/api/client";
import { useChannelDisplayName, useChannelDisplayNameOf } from "../src/components/agent/channelDisplayName";
import { AgentChatTab } from "../src/features/agent/AgentChatTab";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { useAgentStore } from "../src/store/agentStore";
import type { Agent } from "../src/store/agentStore";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import QuotedMessageCard from "../src/components/ui/cards/QuotedMessageCard";
import { documentTitleChannelLabel } from "../src/utils/documentTitleChannelLabel";
import { TestIntlProvider } from "./helpers/intl";

const SLUG = "_lounge-kirby-ab12";
const KIRBY = { id: "agent-kirby", name: "kirby", displayName: "Kirby", status: "active", createdAt: "2026-11-01T00:00:00.000Z" } as Agent;
const LOUNGE: Channel = {
  id: "lounge-kirby",
  serverId: "server-1",
  name: SLUG,
  description: null,
  type: "channel",
  joined: true,
  createdAt: "2026-11-01T00:00:00.000Z",
  loungeAgentId: KIRBY.id,
};
const { formatMessage } = createIntl({ locale: "en", defaultLocale: "en", messages: mergedMessages("en") });

beforeEach(() => {
  // The Artifacts app reads Lounge titles and the glyph through core's share host (ChatPanel installs it in the app).
  installArtifactShareHost();
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [LOUNGE] });
});

afterEach(() => {
  cleanup();
  setArtifactShareHost(null);
  useAgentStore.setState({ agents: [] });
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [] });
});

test("a reserved-slug Lounge is named after its agent's current name", () => {
  useAgentStore.setState({ agents: [KIRBY] });
  const title = renderHook(() => useLoungeTitleForChannel(LOUNGE.id), { wrapper: TestIntlProvider });
  assert.equal(title.result.current, "Kirby's Lounge");
  const name = renderHook(() => useLoungeAgentName(KIRBY.id));
  assert.equal(name.result.current, "Kirby");

  // A rename shows at once: the slug stays, the name follows the agent.
  act(() => useAgentStore.setState({ agents: [{ ...KIRBY, displayName: "Kirbo" }] }));
  assert.equal(title.result.current, "Kirbo's Lounge");
});

test("a Lounge whose agent is not loaded reads as the bare Lounge, never its slug", () => {
  const title = renderHook(() => useLoungeTitleForChannel(LOUNGE.id), { wrapper: TestIntlProvider });
  assert.equal(title.result.current, "Lounge");
  const lookup = renderHook(() => useLoungeTitleLookup(), { wrapper: TestIntlProvider });
  assert.equal(lookup.result.current(LOUNGE.id), "Lounge");
  assert.equal(lookup.result.current("channel-general"), null, "not a Lounge: no Lounge title");
  assert.equal(renderHook(() => useLoungeAgentName(KIRBY.id)).result.current, null);
  assert.equal(loungeTitleFromAgents(formatMessage, KIRBY.id, []), "Lounge");
  assert.equal(loungeTitleFromAgents(formatMessage, KIRBY.id, [KIRBY]), "Kirby's Lounge");
});

test("the page title and an Artifact's home never say #<slug>", () => {
  assert.equal(documentTitleChannelLabel(LOUNGE, "Kirby's Lounge", formatMessage), "Kirby's Lounge");
  assert.equal(documentTitleChannelLabel({ ...LOUNGE, id: "c1", name: "general", loungeAgentId: null }, null, formatMessage), "#general");

  useAgentStore.setState({ agents: [KIRBY] });
  const home: ArtifactHome = { kind: "conversation", conversation: { id: LOUNGE.id, name: SLUG, type: "channel" } };
  const named = renderHook(() => useLoungeNamedHome(home), { wrapper: TestIntlProvider });
  const server = { named: "yes" as const, server: "Northwind" };
  assert.equal(artifactHomeWords(formatMessage, named.result.current, server), "Kirby's Lounge");
  assert.ok(isLoungeHome(named.result.current), "marked a Lounge, for its glyph");
  assert.ok(artifactShareHost().LoungeIcon === AgentLoungeIcon, "the host draws core's Lounge glyph");
  const general: ArtifactHome = { kind: "conversation", conversation: { id: "c2", name: "general", type: "channel" } };
  const plain = renderHook(() => useLoungeNamedHome(general), { wrapper: TestIntlProvider });
  assert.equal(artifactHomeWords(formatMessage, plain.result.current, server), "#general");
  assert.ok(!isLoungeHome(plain.result.current));

  // The home's `loungeAgent` (the server's word) names a Lounge the stores don't hold, by a name they don't know.
  const unheld: ArtifactHome = { kind: "conversation", conversation: { id: "not-held", name: "_lounge-nova-ff00", type: "channel", loungeAgent: { id: "agent-nova", name: "nova", displayName: "Nova" } } };
  const fromServer = renderHook(() => useLoungeNamedHome(unheld), { wrapper: TestIntlProvider });
  assert.equal(artifactHomeWords(formatMessage, fromServer.result.current, server), "Nova's Lounge");
  assert.ok(isLoungeHome(fromServer.result.current));
});

test("a Lounge known only by its agent's DM row (lounge.channelId) is still named after the agent", () => {
  const dm: Channel = {
    id: "dm-kirby",
    serverId: "server-1",
    name: "dm-kirby",
    description: null,
    type: "dm",
    createdAt: "2026-11-01T00:00:00.000Z",
    peerType: "agent",
    peerId: KIRBY.id,
    lounge: { channelId: LOUNGE.id, joined: false, unreadCount: 0 },
  };
  useChannelStore.setState({ channels: [], dmChannels: [dm], loungeChannels: [] });
  useAgentStore.setState({ agents: [KIRBY] });
  const title = renderHook(() => useLoungeTitleForChannel(LOUNGE.id), { wrapper: TestIntlProvider });
  assert.equal(title.result.current, "Kirby's Lounge");
  const lookup = renderHook(() => useLoungeTitleLookup(), { wrapper: TestIntlProvider });
  assert.equal(lookup.result.current(LOUNGE.id), "Kirby's Lounge");
});

test("a quote from a Lounge shows its title with no # and no @", () => {
  const author = { name: "Kirby", kind: "agent" as const };
  render(<QuotedMessageCard channelName="Kirby's Lounge" channelKind="lounge" timestamp="Nov 1 · 10:00" author={author} content="hi" />, { wrapper: TestIntlProvider });
  const lounge = screen.getByText("Kirby's Lounge");
  assert.equal(lounge.textContent, "Kirby's Lounge", "no @ in front");
  assert.ok(lounge.querySelector("svg") === null, "no # glyph");
  cleanup();
  render(<QuotedMessageCard channelName="general" timestamp="Nov 1 · 10:00" author={author} content="hi" />, { wrapper: TestIntlProvider });
  assert.ok(screen.getByText("general").querySelector("svg"), "a channel keeps its #");
});

// A slug names its agent by the id's first characters: this Kirby's id starts with the slug's `ab12`.
const KIRBY_AB = { ...KIRBY, id: "ab12cd34-0000-4000-8000-000000000001" } as Agent;
const AB_LOUNGE: Channel = { ...LOUNGE, id: "lounge-kirby-ab", loungeAgentId: KIRBY_AB.id };

function ZhIntl({ children }: { children: ReactNode }) {
  return <TestIntlProvider locale="zh-cn">{children}</TestIntlProvider>;
}

test("useChannelDisplayName(Of) read the stores: a held Lounge, a slug only, a rename", () => {
  useAgentStore.setState({ agents: [KIRBY_AB] });
  useChannelStore.setState({ channels: [], dmChannels: [], loungeChannels: [AB_LOUNGE] });
  const lookup = renderHook(() => useChannelDisplayName(), { wrapper: ZhIntl });
  assert.equal(lookup.result.current({ id: AB_LOUNGE.id, name: SLUG }).label, "Kirby 的会客厅");
  assert.equal(lookup.result.current({ id: "c1", name: "general" }).label, "#general");

  const held = renderHook(() => useChannelDisplayNameOf({ id: AB_LOUNGE.id, name: "" }), { wrapper: ZhIntl });
  assert.equal(held.result.current?.label, "Kirby 的会客厅", "known by id, with no name");
  const one = renderHook(() => useChannelDisplayNameOf({ id: "thread-in-lounge", name: SLUG }), { wrapper: ZhIntl });
  assert.equal(one.result.current?.label, "Kirby 的会客厅");
  act(() => useAgentStore.setState({ agents: [{ ...KIRBY_AB, displayName: "Kirbo" }] }));
  assert.equal(one.result.current?.label, "Kirbo 的会客厅");
  act(() => useAgentStore.setState({ agents: [] }));
  assert.equal(one.result.current?.label, "会客厅");

  const none = renderHook(() => useChannelDisplayNameOf(null), { wrapper: ZhIntl });
  assert.equal(none.result.current, null);

  // A payload's `loungeAgent` names it ahead of the stores (a Lounge they don't hold, or hold under another agent).
  const fromServer = renderHook(() => useChannelDisplayNameOf({ id: "not-held", name: SLUG, loungeAgent: { id: "agent-nova", name: "nova", displayName: "Nova" } }), { wrapper: ZhIntl });
  assert.equal(fromServer.result.current?.label, "Nova 的会客厅");
  const gone = renderHook(() => useChannelDisplayNameOf({ id: AB_LOUNGE.id, name: SLUG, loungeAgent: { id: null, name: null, displayName: null } }), { wrapper: ZhIntl });
  assert.equal(gone.result.current?.label, "会客厅", "its agent gone: the bare Lounge");
});

function renderAgentChatTab(lounge: object = {}) {
  const channels = [
    { id: AB_LOUNGE.id, name: SLUG, type: "channel", description: null, loungeAgentId: KIRBY_AB.id, activityMuted: false, ...lounge },
    { id: "chan-general", name: "general", type: "channel", description: null, loungeAgentId: null, activityMuted: false },
  ];
  vi.spyOn(api, "get").mockImplementation(async (url: string) => ({ data: url.endsWith("/channels") ? channels : [] }) as never);
  useServerStore.setState({ current: { id: "server-1", slug: "acme", name: "Acme", plan: "pro", role: "member", ownerId: "u-0" } as Server });
  return render(
    <MemoryRouter initialEntries={["/s/acme/agents/kirby"]}>
      <ZhIntl>
        <AgentChatTab agentId={KIRBY_AB.id} />
      </ZhIntl>
    </MemoryRouter>,
  );
}

async function agentChatTabLoungeRow(): Promise<HTMLElement> {
  return waitFor(() => {
    const row = document.querySelector<HTMLElement>(`[data-channel-id="${AB_LOUNGE.id}"]`);
    assert.ok(row, "the Lounge row is listed");
    return row;
  });
}

test("an agent's profile lists its Lounge by the agent's name, with the sofa and no slug", async () => {
  try {
    useAgentStore.setState({ agents: [KIRBY_AB] });
    renderAgentChatTab();
    const lounge = await agentChatTabLoungeRow();
    assert.match(lounge.textContent ?? "", /Kirby 的会客厅/);
    assert.doesNotMatch(lounge.textContent ?? "", /_lounge|#/);
    assert.ok(lounge.querySelector('[aria-label="会客厅"]'), "drawn with the Lounge's mark");
    assert.match(document.querySelector('[data-channel-id="chan-general"]')?.textContent ?? "", /general/);
    assert.ok(screen.queryByText(/_lounge-kirby-ab12/) === null, "the slug is nowhere");
  } finally {
    vi.restoreAllMocks();
    useServerStore.setState(useServerStore.getInitialState(), true);
  }
});

test("an agent's profile, the agent not loaded: the bare Lounge, still not the slug", async () => {
  try {
    renderAgentChatTab();
    const lounge = await agentChatTabLoungeRow();
    assert.match(lounge.textContent ?? "", /会客厅/);
    assert.doesNotMatch(lounge.textContent ?? "", /_lounge/);
  } finally {
    vi.restoreAllMocks();
    useServerStore.setState(useServerStore.getInitialState(), true);
  }
});

test("an agent's profile, the agent not loaded: named by the row's `loungeAgent` the server sent", async () => {
  try {
    renderAgentChatTab({ loungeAgent: { id: KIRBY_AB.id, name: "kirby", displayName: "Kirby" } });
    const lounge = await agentChatTabLoungeRow();
    assert.match(lounge.textContent ?? "", /Kirby 的会客厅/);
    assert.doesNotMatch(lounge.textContent ?? "", /_lounge|#/);
  } finally {
    vi.restoreAllMocks();
    useServerStore.setState(useServerStore.getInitialState(), true);
  }
});
