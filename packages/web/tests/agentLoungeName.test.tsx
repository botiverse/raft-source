/**
 * Agent Lounge: a Lounge's channel name is a reserved slug fixed at creation
 * (`_lounge-<agent>-<id4>`, it does not follow a rename). The web names the
 * Lounge only after the agent its `loungeAgentId` says, by the agent's current
 * name, and while that agent is not loaded by the bare "Lounge": never from
 * the slug, never as `#<slug>`.
 */
import assert from "node:assert/strict";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { createIntl } from "react-intl";
import type { ArtifactHome } from "@botiverse/raft-shared";

import { assistantContextRef } from "../src/assistant/AssistantContextChip";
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
import { useAgentStore } from "../src/store/agentStore";
import type { Agent } from "../src/store/agentStore";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import QuotedMessageCard from "../src/components/ui/cards/QuotedMessageCard";
import { documentTitleChannelLabel } from "../src/utils/browserDocumentTitle";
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

test("the page title, the assistant context and an Artifact's home never say #<slug>", () => {
  assert.equal(documentTitleChannelLabel(LOUNGE, "Kirby's Lounge"), "Kirby's Lounge");
  assert.equal(documentTitleChannelLabel({ ...LOUNGE, id: "c1", name: "general", loungeAgentId: null }, null), "#general");
  assert.equal(assistantContextRef(LOUNGE, null, true), null, "a Lounge has no reference token");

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
