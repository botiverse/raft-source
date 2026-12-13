import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import api from "../../../api/client";
import { ChannelMembers } from "../ChannelMembers";
import type { Agent } from "../../../store/agentStore";
import { useAgentStore } from "../../../store/agentStore";
import { useAuthStore } from "../../../store/authStore";
import type { Channel } from "../../../store/channelStore";
import { useChannelStore } from "../../../store/channelStore";
import { useChannelAuthorityStore, writeChannelAuthorityAnswers } from "../../../store/channelAuthorityStore";
import { nextPatchSeq } from "../../../store/channelDomain";
import type { Server, ServerMember } from "../../../store/serverStore";
import { useServerStore } from "../../../store/serverStore";
import {
  resetServerFeatureFlagsForTests,
} from "../../../store/serverFeatureFlags";
import { TestIntlProvider } from "../../../../tests/helpers/intl";

Element.prototype.scrollIntoView ??= () => {};

const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

function makeServer(): Server {
  return {
    id: "server-1",
    name: "Design",
    avatarUrl: null,
    slug: "design",
    ownerId: "owner-1",
    onboardingAgentId: null,
    hideHumansFromMembers: false,
    plan: "free",
    planDowngradedAt: null,
    role: "owner",
    createdAt: "2026-07-08T00:00:00.000Z",
  };
}

function makeChannel(): Channel {
  return {
    id: "channel-1",
    serverId: "server-1",
    name: "design",
    description: null,
    type: "channel",
    createdAt: "2026-07-08T00:00:00.000Z",
    joined: true,
    activityMuteSupported: false,
  };
}

// The viewer's authority on channel-1, as the per-viewer read answered it.
beforeEach(() => {
  useChannelAuthorityStore.setState({ byChannel: {} });
  writeChannelAuthorityAnswers([{ id: "channel-1", channelCapabilities: { addChannelMembers: true } }], nextPatchSeq());
});

function makeAgent(overrides: Partial<Agent>): Agent {
  return {
    id: "agent-1",
    serverId: "server-1",
    name: "agent-1",
    displayName: null,
    avatarUrl: null,
    description: null,
    status: "active",
    model: "gpt-5",
    runtime: "codex",
    serverRole: null,
    reasoningEffort: null,
    executionMode: "cloud",
    envVars: null,
    machineId: null,
    creatorType: null,
    creatorId: null,
    creator: null,
    createdAgents: [],
    deletedAt: null,
    createdAt: "2026-07-08T00:00:00.000Z",
    ...overrides,
  };
}

function makeHuman(overrides: Partial<ServerMember>): ServerMember {
  return {
    userId: "human-1",
    serverId: "server-1",
    email: "human@example.test",
    name: "human-1",
    displayName: null,
    description: null,
    avatarUrl: null,
    role: "member",
    joinedAt: "2026-07-08T00:00:00.000Z",
    ...overrides,
  };
}

function seedAddMemberCandidates() {
  const channel = makeChannel();

  api.get = (async (url: string) => {
    if (url === `/channels/${channel.id}/members`) {
      return { data: { agents: [], humans: [] } };
    }
    return { data: {} };
  }) as typeof api.get;

  useServerStore.setState({
    current: makeServer(),
    members: [
      makeHuman({
        userId: "owner-1",
        name: "owner-user",
        displayName: "Owner User",
        role: "owner",
      }),
      makeHuman({
        userId: "human-with-description",
        name: "human-with-description",
        displayName: "Design Partner",
        description: "Reviews visual hierarchy before release.",
      }),
      makeHuman({
        userId: "human-without-description",
        name: "human-without-description",
        displayName: "No Description Human",
        description: "   ",
      }),
    ],
  });
  useAuthStore.setState({ user: { id: "owner-1" } as never });
  useChannelStore.setState({
    channels: [channel],
    dmChannels: [],
    channelActivity: { [channel.id]: null },
  });
  useAgentStore.setState({
    agents: [
      makeAgent({
        id: "agent-with-description",
        name: "agent-with-description",
        displayName: "Runtime Scout",
        description: "Investigates runtime regressions.",
      }),
      makeAgent({
        id: "agent-without-description",
        name: "agent-without-description",
        displayName: "Blank Agent",
        description: "   ",
      }),
    ],
    agentActivities: {},
  });

  return channel;
}

async function openAddMemberView(channelId: string) {
  render(
    createElement(TestIntlProvider, null,
      createElement(ChannelMembers, { channelId, presentation: "page" }),
    ),
  );

  fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
}

/** A candidate's row: raft-ui ChoiceList's item around its label. */
function getCandidateRow(label: string) {
  const labelNode = screen.getByText(label);
  const row = labelNode.closest<HTMLElement>("[data-slot=choice-list-item]");
  assert.ok(row, `${label} should render as a ChoiceList row`);
  return row;
}

/** The row's description lines, in order. */
function descriptionLines(row: HTMLElement) {
  return [...row.querySelectorAll<HTMLElement>("[data-slot=choice-list-meta]")];
}

afterEach(() => {
  cleanup();
  api.get = originalGet as typeof api.get;
  api.post = originalPost as typeof api.post;
  useAgentStore.setState({ agents: [], agentActivities: {} });
  useChannelStore.setState({ channels: [], dmChannels: [], channelActivity: {} });
  useServerStore.setState({ current: null, members: [] });
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  resetServerFeatureFlagsForTests();
  localStorage.clear();
});

test("channel add-member candidates: a checkbox row with the avatar, the name and the description as its own line", async () => {
  const channel = seedAddMemberCandidates();
  await openAddMemberView(channel.id);

  await waitFor(() => {
    assert.ok(screen.getByText("Runtime Scout"));
  });

  // Each candidate is a checkbox named by its row's name alone; the
  // description is its own line, read as the checkbox's description.
  for (const [name, description] of [
    ["Runtime Scout", "Investigates runtime regressions."],
    ["Design Partner", "Reviews visual hierarchy before release."],
  ] as const) {
    const row = getCandidateRow(name);
    assert.ok(row.querySelector("[data-slot=choice-list-media]"), `${name} has its avatar`);
    const lines = descriptionLines(row);
    assert.deepEqual(lines.map((line) => line.textContent), [description]);
    assert.match(lines[0]!.className, /truncate/);
    const box = screen.getByRole("checkbox", { name });
    const describedBy = document.getElementById(box.getAttribute("aria-describedby") ?? "");
    assert.equal(describedBy?.textContent, description);
  }

  // A candidate with no description draws no empty line.
  for (const name of ["Blank Agent", "No Description Human"]) {
    const row = getCandidateRow(name);
    assert.deepEqual(descriptionLines(row), []);
    assert.equal(screen.getByRole("checkbox", { name }).hasAttribute("aria-describedby"), false);
  }
});

test("channel members panel submits a mixed selection in one batch request", async () => {
  const channel = seedAddMemberCandidates();
  const posts: Array<{ url: string; body: unknown }> = [];
  api.post = (async (url: string, body: unknown) => {
    if (url === `/channels/${channel.id}/members/batch`) posts.push({ url, body });
    return {
      data: {
        ok: true,
        added: {
          userIds: ["human-with-description"],
          agentIds: ["agent-with-description"],
        },
        alreadyMembers: { userIds: [], agentIds: [] },
      },
    };
  }) as typeof api.post;

  await openAddMemberView(channel.id);
  await screen.findByText("Runtime Scout");
  fireEvent.click(screen.getByRole("checkbox", { name: "Runtime Scout" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Design Partner" }));
  const confirm = screen.getByTestId("add-member-confirm");
  await waitFor(() => {
    assert.equal(confirm.textContent, "Add selected (2)");
    assert.equal(confirm.hasAttribute("disabled"), false);
  });
  fireEvent.click(confirm);

  await waitFor(() => assert.equal(posts.length, 1));
  assert.deepEqual(posts, [{
    url: `/channels/${channel.id}/members/batch`,
    body: {
      userIds: ["human-with-description"],
      agentIds: ["agent-with-description"],
    },
  }]);
});

test("channel participants distinguish Slack projections from Raft members", async () => {
  const channel = makeChannel();
  api.get = (async (url: string) => {
    if (url === `/channels/${channel.id}/members`) {
      return {
        data: {
          agents: [],
          humans: [],
          externalMembers: [{
            id: "projection-1",
            provider: "slack",
            displayName: "Taylor from Slack",
            handles: ["taylor"],
            actorKind: "human",
            avatarUrl: null,
          }],
        },
      };
    }
    return { data: {} };
  }) as typeof api.get;
  useServerStore.setState({ current: makeServer(), members: [] });
  useAuthStore.setState({ user: { id: "owner-1" } as never });
  useChannelStore.setState({
    channels: [{
      ...channel,
      bridge: {
        provider: "slack",
        providerConversationId: "C_DESIGN",
        state: "active",
      },
    }],
    dmChannels: [],
    channelActivity: { [channel.id]: null },
  });
  useAgentStore.setState({ agents: [], agentActivities: {} });

  render(
    createElement(TestIntlProvider, null,
      createElement(ChannelMembers, { channelId: channel.id, presentation: "page" }),
    ),
  );

  await screen.findByText("Taylor from Slack");
  assert.ok(screen.getByText("Slack participants"));
  assert.ok(screen.getByText("Slack"));
  assert.ok(screen.getByText("@taylor"));
});

test("a Feishu channel's participants are named Feishu, in the member list and the members strip; mixed or unknown is neutral (#74)", async () => {
  const channel = makeChannel();
  const feishuMember = {
    id: "projection-2",
    provider: "feishu" as const,
    displayName: "李雷",
    handles: [],
    actorKind: "human" as const,
    avatarUrl: null,
    workspaceName: null,
  };
  api.get = (async (url: string) => (url === `/channels/${channel.id}/members`
    ? { data: { agents: [], humans: [], externalMembers: [feishuMember] } }
    : { data: {} })) as typeof api.get;
  useServerStore.setState({ current: makeServer(), members: [] });
  useAuthStore.setState({ user: { id: "owner-1" } as never });
  useChannelStore.setState({
    channels: [{ ...channel, bridge: { provider: "feishu", providerConversationId: "oc_design", state: "active" } }],
    dmChannels: [],
    channelActivity: { [channel.id]: null },
  });
  useAgentStore.setState({ agents: [], agentActivities: {} });
  render(createElement(TestIntlProvider, null, createElement(ChannelMembers, { channelId: channel.id, presentation: "page" })));
  await screen.findByText("李雷");
  assert.ok(screen.getByText("Feishu participants"));
  assert.ok(screen.queryByText("Slack participants") === null, "no Slack wording in a Feishu channel");
  cleanup();

  const { MembersStrip } = await import("../../../components/channel/MembersStrip");
  const strip = (externalMembers: Array<typeof feishuMember | (Omit<typeof feishuMember, "provider"> & { provider: "slack" })>) => {
    cleanup();
    render(createElement(TestIntlProvider, null, createElement(MembersStrip, {
      channelAgents: [], channelHumans: [], channelExternalMembers: externalMembers, loading: false, onOpen: () => {},
    })));
  };
  strip([feishuMember]);
  assert.ok(screen.getByText("0 humans · 0 agents · 1 Feishu"));
  assert.ok(screen.getByRole("img", { name: "李雷 (Feishu)" }));
  strip([{ ...feishuMember, id: "projection-3", provider: "slack", displayName: "Taylor" }]);
  assert.ok(screen.getByText("0 humans · 0 agents · 1 Slack"), "Slack unchanged");
  assert.ok(screen.getByRole("img", { name: "Taylor (Slack)" }));
  strip([feishuMember, { ...feishuMember, id: "projection-3", provider: "slack", displayName: "Taylor" }]);
  assert.ok(screen.getByText("0 humans · 0 agents · 2 external"));
  assert.ok(screen.getByRole("img", { name: "李雷 (Feishu)" }), "each member still by its own chat app");
});

test("channel add-member: a member who can't create agents sees no Create agent row at all (#wg-rbac:#76)", async () => {
  const channel = seedAddMemberCandidates();
  useServerStore.setState({ current: { ...makeServer(), role: "member" } });
  await openAddMemberView(channel.id);
  await waitFor(() => {
    assert.ok(screen.getByText("Runtime Scout"));
  });

  assert.ok(screen.queryByTestId("add-member-create-agent-entry") === null, "no Create agent entry");
  assert.ok(screen.queryByTestId("add-member-create-agent-entry-disabled") === null, "no Create agent entry");
  assert.ok(screen.queryByText("Create agent") === null, "no Create agent entry");
  assert.ok(screen.queryByText(/creating Agents on this server/) === null, "no Create agent entry");
  // With nothing to offer the list draws no footer, so no empty band under it.
  assert.ok(document.querySelector("[data-slot=choice-list-footer]") === null, "no footer");
});

test("channel add-member: an owner still sees the Create agent row", async () => {
  const channel = seedAddMemberCandidates();
  await openAddMemberView(channel.id);
  await waitFor(() => {
    assert.ok(screen.getByTestId("add-member-create-agent-entry"));
  });
  assert.ok(document.querySelector("[data-slot=choice-list-footer]"));
});

test("channel add-member: a Guest is offered only in its bound channel, and still listed as a member (#15347)", async () => {
  const channel = seedAddMemberCandidates();
  const guest = makeHuman({ userId: "guest-elsewhere", name: "guest-elsewhere", displayName: "Visiting Guest", role: "guest", guestChannel: { id: "channel-other", name: "other" } });
  const boundGuest = makeHuman({ userId: "guest-bound", name: "guest-bound", displayName: "Bound Guest", role: "guest", guestChannel: { id: channel.id, name: channel.name } });
  const memberGuest = makeHuman({ userId: "guest-member", name: "guest-member", displayName: "Seated Guest", role: "guest", guestChannel: { id: "channel-other", name: "other" } });
  api.get = (async (url: string) => {
    if (url === `/channels/${channel.id}/members`) {
      return { data: { agents: [], humans: [{ id: memberGuest.userId, name: memberGuest.name, displayName: memberGuest.displayName, avatarUrl: null, description: null, role: "member", serverRole: "guest" }] } };
    }
    return { data: {} };
  }) as typeof api.get;
  useServerStore.setState({ members: [...useServerStore.getState().members, guest, boundGuest, memberGuest] });

  render(
    createElement(TestIntlProvider, null,
      createElement(ChannelMembers, { channelId: channel.id, presentation: "page" }),
    ),
  );
  // Already in the channel: the Guest is still in the member list.
  await screen.findByText("Seated Guest");
  fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
  await screen.findByRole("checkbox", { name: "Design Partner" });

  assert.ok(screen.getByRole("checkbox", { name: "Design Partner" }), "a member is still offered");
  assert.ok(screen.getByRole("checkbox", { name: "Bound Guest" }), "a Guest is offered in its own channel");
  assert.ok(screen.queryByRole("checkbox", { name: "Visiting Guest" }) === null, "a Guest bound elsewhere is not offered");
  assert.ok(screen.queryByRole("checkbox", { name: "Seated Guest" }) === null, "a member is not offered again");
});

// cindyz, #triage:#619: the row opens a dialog to choose how the agent is
// made, not a menu; each way is a row that opens its create dialog at once
// ("每个选择直接是入口"), with no radio and no Next.
async function openCreateAgentChooser() {
  const channel = seedAddMemberCandidates();
  // A Router: the create dialogs navigate.
  render(
    createElement(MemoryRouter, null,
      createElement(TestIntlProvider, null,
        createElement(ChannelMembers, { channelId: channel.id, presentation: "page" }),
      ),
    ),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
  fireEvent.click(await screen.findByTestId("add-member-create-agent-entry"));
  return screen.findByRole("dialog", { name: "Add agent" });
}

test("channel add-member: the Create agent row opens a dialog whose ways are buttons, with no Next", async () => {
  const chooser = await openCreateAgentChooser();
  const hosted = within(chooser).getByRole("button", { name: /^Create agent/ });
  const external = within(chooser).getByRole("button", { name: /^Connect external agent/ });
  assert.ok(hosted.textContent?.includes("Runs on your computer or cloud"));
  assert.ok(external.textContent?.includes("Runs elsewhere, connects to Raft"));
  assert.ok(screen.queryByTestId("add-member-create-agent-menu") === null, "no menu");
  assert.ok(within(chooser).queryAllByRole("radio").length === 0, "no radio");
  assert.ok(within(chooser).queryByRole("button", { name: "Next" }) === null, "no Next");
});

test("channel add-member: clicking Create agent in the chooser opens the Create agent dialog", async () => {
  const chooser = await openCreateAgentChooser();
  fireEvent.click(within(chooser).getByRole("button", { name: /^Create agent/ }));
  await screen.findByRole("dialog", { name: "Create agent" }, { timeout: 5000 });
  assert.ok(screen.queryByRole("dialog", { name: "Add agent" }) === null, "the chooser closed");
  assert.ok(screen.queryByRole("dialog", { name: "Connect an external agent" }) === null, "not open");
});

test("channel add-member: clicking Connect an external agent in the chooser opens the external agent dialog", async () => {
  const chooser = await openCreateAgentChooser();
  fireEvent.click(within(chooser).getByRole("button", { name: /^Connect external agent/ }));
  await screen.findByRole("dialog", { name: "Connect an external agent" }, { timeout: 5000 });
  assert.ok(screen.queryByRole("dialog", { name: "Add agent" }) === null, "the chooser closed");
  assert.ok(screen.queryByRole("dialog", { name: "Create agent" }) === null, "not open");
});

// Kirby, #triage:#619 (dialog.md › Accessibility): the chooser is gone when a
// create dialog closes, so focus goes back to the row that opened it all.
for (const [way, title] of [[/^Create agent/, "Create agent"], [/^Connect external agent/, "Connect an external agent"]] as const) {
  test(`channel add-member: closing the ${title} dialog opened from the chooser puts focus back on the Add agent row`, async () => {
    const chooser = await openCreateAgentChooser();
    fireEvent.click(within(chooser).getByRole("button", { name: way }));
    const dialog = await screen.findByRole("dialog", { name: title }, { timeout: 5000 });
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" })[0]!);
    const entry = screen.getByTestId("add-member-create-agent-entry");
    await waitFor(() => assert.ok(document.activeElement === entry, `focus is on ${document.activeElement?.outerHTML.slice(0, 120)}`));
  });
}
