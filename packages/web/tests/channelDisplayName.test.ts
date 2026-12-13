/**
 * channelDisplayName (#triage:#789): wherever the web shows a channel, an
 * agent's Lounge reads "{Name}'s Lounge" ("{name} 的会客厅") with no `#`,
 * the bare "Lounge" ("会客厅") while its agent can't be found, and never its
 * reserved slug; any other channel is `#name`.
 */
import assert from "node:assert/strict";
import { createIntl } from "react-intl";

import { channelDisplayName, loungeDisplayAgent } from "../src/components/agent/channelDisplayName";
import { mergedMessages } from "../src/i18n/messages";
import type { Agent } from "../src/store/agentStore";
import type { Channel } from "../src/store/channelStore";
import { findLoungeAgentId } from "../src/store/storedChannel";

const KIRBY = { id: "ab12cd34-0000-4000-8000-000000000001", name: "kirby", displayName: "Kirby", status: "active", createdAt: "2026-11-01T00:00:00.000Z" } as Agent;
const SLUG = "_lounge-kirby-ab12";
const LOUNGE: Channel = {
  id: "lounge-kirby",
  serverId: "server-1",
  name: SLUG,
  description: null,
  type: "channel",
  joined: false,
  createdAt: "2026-11-01T00:00:00.000Z",
  loungeAgentId: KIRBY.id,
};
const en = createIntl({ locale: "en", defaultLocale: "en", messages: mergedMessages("en") }).formatMessage;
const zh = createIntl({ locale: "zh-cn", defaultLocale: "en", messages: mergedMessages("zh-cn") }).formatMessage;
const noLoungeKnown = () => null;

test("a Lounge row is named after its agent, with no #; the bare Lounge while the agent is unknown", () => {
  assert.deepEqual(channelDisplayName(LOUNGE, { formatMessage: en, agents: [KIRBY] }), {
    text: "Kirby's Lounge", label: "Kirby's Lounge", isLounge: true, showHash: false,
  });
  assert.equal(channelDisplayName(LOUNGE, { formatMessage: zh, agents: [KIRBY] }).text, "Kirby 的会客厅");
  assert.equal(channelDisplayName(LOUNGE, { formatMessage: en, agents: [] }).label, "Lounge");
  assert.equal(channelDisplayName(LOUNGE, { formatMessage: zh, agents: [] }).label, "会客厅");
});

test("a Lounge the stores know by id is named by that lookup", () => {
  const ref = { id: LOUNGE.id, name: SLUG };
  const named = channelDisplayName(ref, { formatMessage: en, agents: [KIRBY], loungeAgentOf: (id) => (id === LOUNGE.id ? KIRBY.id : null) });
  assert.equal(named.label, "Kirby's Lounge");
  assert.ok(named.isLounge);
});

test("a slug the stores don't know: its agent by the slug's id part, else the bare Lounge; never the slug", () => {
  const ref = { id: "not-held", name: SLUG };
  assert.equal(channelDisplayName(ref, { formatMessage: en, agents: [KIRBY], loungeAgentOf: noLoungeKnown }).label, "Kirby's Lounge");
  // A rename: the slug stays, the title follows the agent's current name.
  assert.equal(channelDisplayName(ref, { formatMessage: en, agents: [{ ...KIRBY, displayName: "Kirbo" }] }).label, "Kirbo's Lounge");
  const unknown = channelDisplayName(ref, { formatMessage: zh, agents: [], loungeAgentOf: noLoungeKnown });
  assert.deepEqual(unknown, { text: "会客厅", label: "会客厅", isLounge: true, showHash: false });
  assert.ok(!unknown.label.includes("_lounge"));
});

test("a pre-slug `<agent>-lounge` name is a Lounge only where the row or the stores say so", () => {
  // Lounges were renamed to their slug; `<agent>-lounge` is a name a person may take now.
  assert.deepEqual(channelDisplayName({ id: "c-people", name: "kirby-lounge" }, { formatMessage: en, agents: [KIRBY], loungeAgentOf: noLoungeKnown }), {
    text: "kirby-lounge", label: "#kirby-lounge", isLounge: false, showHash: true,
  });
  assert.equal(channelDisplayName({ id: "old", name: "kirby-lounge", loungeAgentId: KIRBY.id }, { formatMessage: en, agents: [KIRBY] }).label, "Kirby's Lounge");
});

test("any other channel is #name", () => {
  assert.deepEqual(channelDisplayName({ id: "c1", name: "general" }, { formatMessage: en, agents: [KIRBY], loungeAgentOf: noLoungeKnown }), {
    text: "general", label: "#general", isLounge: false, showHash: true,
  });
});

test("a channel with no `deps.agents`: `#name`, a Lounge by its slug the bare Lounge", () => {
  assert.equal(channelDisplayName({ name: "general" }, { formatMessage: en }).label, "#general");
  assert.equal(channelDisplayName({ name: SLUG }, { formatMessage: zh }).label, "会客厅");
});

test("a row's Lounge agent is found by id or by slug from maps built once per list", () => {
  const agents = [KIRBY, { ...KIRBY, id: "ffff0000-0000-4000-8000-000000000002", name: "nova", displayName: "Nova" }];
  assert.equal(loungeDisplayAgent(agents, KIRBY.id, "anything"), KIRBY);
  assert.equal(loungeDisplayAgent(agents, null, SLUG), KIRBY);
  assert.equal(loungeDisplayAgent(agents, null, "general"), null, "not a slug");
  assert.equal(loungeDisplayAgent(agents, "gone", SLUG), null, "an id the list doesn't have");
  // A new list (an agent renamed) is read afresh.
  const renamed = [{ ...KIRBY, displayName: "Kirbo" }];
  assert.equal(loungeDisplayAgent(renamed, null, SLUG)?.displayName, "Kirbo");
});

test("findLoungeAgentId: the Lounge's row, else the agent DM row's summary, else a DM-less Lounge", () => {
  const dm = { ...LOUNGE, id: "dm-kirby", type: "dm", peerType: "agent", peerId: KIRBY.id, loungeAgentId: undefined, lounge: { channelId: "lounge-from-dm" } } as Channel;
  const state = {
    channels: [],
    dmChannels: [dm],
    loungeChannels: [LOUNGE],
    dmlessLounges: [{ agentId: "agent-nova", lounge: { channelId: "lounge-dmless" } }, { agentId: "agent-other", lounge: { channelId: "lounge-from-dm" } }],
  } as Parameters<typeof findLoungeAgentId>[0];
  assert.equal(findLoungeAgentId(state, LOUNGE.id), KIRBY.id);
  assert.equal(findLoungeAgentId(state, "lounge-from-dm"), KIRBY.id, "the DM row's summary wins");
  assert.equal(findLoungeAgentId(state, "lounge-dmless"), "agent-nova");
  assert.equal(findLoungeAgentId(state, "c-general"), null);
  assert.equal(findLoungeAgentId(state, null), null);
  // New lists are read afresh.
  assert.equal(findLoungeAgentId({ ...state, dmlessLounges: [] }, "lounge-dmless"), null);
});

test("the compact trigger line: `@Remy · #general` as before, a Lounge by its title with no #", async () => {
  const { formatCompactTrigger } = await import("../src/components/agent/compactTrigger");
  const trigger = (channelId: string, channelName: string) => ({ channelId, display: { kind: "channel", senderName: "Remy", channelName } }) as unknown as Parameters<typeof formatCompactTrigger>[1];
  const nameChannel = (channel: { id?: string | null; name: string }) => channelDisplayName(channel, { formatMessage: en, agents: [KIRBY] });
  assert.equal(formatCompactTrigger(en, trigger("c1", "general"), nameChannel), "@Remy · #general");
  assert.equal(formatCompactTrigger(en, trigger(LOUNGE.id, SLUG), nameChannel), "@Remy · Kirby's Lounge");
});

test("the server's `loungeAgent` says whose Lounge ahead of the stores' lookup, also one they don't hold", () => {
  const ref = { id: "not-held", name: SLUG, loungeAgent: { id: KIRBY.id, name: "kirby", displayName: "Kirby" } };
  assert.deepEqual(channelDisplayName(ref, { formatMessage: en, loungeAgentOf: noLoungeKnown }), {
    text: "Kirby's Lounge", label: "Kirby's Lounge", isLounge: true, showHash: false,
  });
  assert.equal(channelDisplayName(ref, { formatMessage: zh }).label, "Kirby 的会客厅");
  // Ahead of the stores' lookup (another agent's Lounge there).
  const nova = { ...KIRBY, id: "ffff0000-0000-4000-8000-000000000002", name: "nova", displayName: "Nova" };
  assert.equal(channelDisplayName(ref, { formatMessage: en, agents: [nova], loungeAgentOf: () => nova.id }).label, "Kirby's Lounge");
  // The loaded agent of that id names it: a rename since the payload (rows are not resent on one) follows.
  assert.equal(channelDisplayName(ref, { formatMessage: en, agents: [{ ...KIRBY, displayName: "Nova" }] }).label, "Nova's Lounge");
  assert.equal(channelDisplayName(ref, { formatMessage: en, agents: [] }).label, "Kirby's Lounge", "not loaded: the payload's names");
  // A name that is no slug (a legacy Lounge, or none at all) is a Lounge too when the server says so.
  assert.equal(channelDisplayName({ name: "kirby-lounge", loungeAgent: ref.loungeAgent }, { formatMessage: en }).label, "Kirby's Lounge");
  // `displayName || name`.
  assert.equal(channelDisplayName({ name: SLUG, loungeAgent: { id: KIRBY.id, name: "kirby", displayName: null } }, { formatMessage: en }).label, "kirby's Lounge");
  // Its agent gone (`id` null): the bare Lounge, whatever names came along.
  assert.deepEqual(channelDisplayName({ name: SLUG, loungeAgent: { id: null, name: "kirby", displayName: "Kirby" } }, { formatMessage: zh }), {
    text: "会客厅", label: "会客厅", isLounge: true, showHash: false,
  });
});

test("no `loungeAgent` (any other channel, an older server): as before", () => {
  const general = { id: "c1", name: "general" };
  for (const loungeAgent of [undefined, null]) {
    assert.deepEqual(channelDisplayName({ ...general, loungeAgent }, { formatMessage: en, agents: [KIRBY], loungeAgentOf: noLoungeKnown }), {
      text: "general", label: "#general", isLounge: false, showHash: true,
    });
    assert.equal(channelDisplayName({ ...LOUNGE, loungeAgent }, { formatMessage: en, agents: [KIRBY] }).label, "Kirby's Lounge");
  }
});

test("a channel with no name in bad runtime data is named nothing, never a throw", () => {
  const nameless = { id: "c1" } as unknown as { id: string; name: string };
  assert.deepEqual(channelDisplayName(nameless, { formatMessage: en, agents: [KIRBY], loungeAgentOf: noLoungeKnown }), {
    text: "", label: "#", isLounge: false, showHash: true,
  });
  assert.equal(channelDisplayName({ ...nameless, loungeAgentId: KIRBY.id }, { formatMessage: en, agents: [KIRBY] }).label, "Kirby's Lounge");
  assert.equal(channelDisplayName({ ...nameless, loungeAgentId: "gone" }, { formatMessage: en, agents: [KIRBY] }).label, "Lounge");
});

test("an Activity row's channel label reads the row's `loungeAgent` (channel rows by channelId, thread rows by their parent)", async () => {
  const { itemFilterChannelLabel } = await import("../src/components/thread/inboxChannelFilter");
  const loungeAgent = { id: KIRBY.id, name: "kirby", displayName: "Kirby" };
  type Row = Parameters<typeof itemFilterChannelLabel>[0];
  const channelRow = (extra: object) => ({ kind: "channel", channelId: "not-held", channelName: SLUG, channelType: "channel", ...extra }) as unknown as Row;
  const threadRow = (extra: object) => ({ kind: "thread", parentChannelId: "not-held", parentChannelName: SLUG, parentChannelType: "channel", ...extra }) as unknown as Row;
  assert.equal(itemFilterChannelLabel(channelRow({ loungeAgent }), [], [], en), "Kirby's Lounge");
  assert.equal(itemFilterChannelLabel(threadRow({ loungeAgent }), [], [], zh), "Kirby 的会客厅");
  assert.equal(itemFilterChannelLabel(channelRow({}), [], [], en), "Lounge", "an older server: its slug, never shown");
  assert.equal(itemFilterChannelLabel(channelRow({ channelName: "general", channelId: "c1" }), [], [], en), "#general");
});

test("the `{channel}` messages say `#general` with its # and a Lounge with none, in every locale", async () => {
  const { DISPLAY_LOCALES } = await import("@botiverse/raft-shared");
  const { createIntl: intlFor } = await import("react-intl");
  // A few of the messages a caller passes channelDisplayName's label: the `#` is the label's, never the catalog's.
  const MESSAGES = [
    ["message.chatPanel.joinChannel", {}],
    ["message.threadPanel.channelContext", {}],
    ["agent.now.trigger.inChannel", { sender: "@Remy" }],
    ["actionCard.blocked.notMember", {}],
    ["message.sos.confirmWarning", {}],
  ] as const;
  for (const locale of DISPLAY_LOCALES) {
    const { formatMessage } = intlFor({ locale, defaultLocale: "en", messages: mergedMessages(locale), onError: () => {} });
    const general = channelDisplayName({ id: "c1", name: "general" }, { formatMessage, loungeAgentOf: noLoungeKnown }).label;
    const lounge = channelDisplayName(LOUNGE, { formatMessage, agents: [KIRBY] }).label;
    for (const [id, values] of MESSAGES) {
      const forGeneral = formatMessage({ id }, { ...values, channel: general });
      const forLounge = formatMessage({ id }, { ...values, channel: lounge });
      assert.ok(forGeneral.includes("#general") && !forGeneral.includes("##"), `${locale} ${id}: ${forGeneral}`);
      assert.ok(forLounge.includes(lounge) && !/[#＃]/.test(forLounge), `${locale} ${id}: ${forLounge}`);
      assert.ok(!forLounge.includes("_lounge"), `${locale} ${id}: ${forLounge}`);
    }
  }
});
