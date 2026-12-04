import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import api from "../../../api/client";
import { ChannelMembers } from "../ChannelMembers";
import { useAgentStore } from "../../../store/agentStore";
import { useAuthStore } from "../../../store/authStore";
import type { Channel } from "../../../store/channelStore";
import { useChannelStore } from "../../../store/channelStore";
import { useChannelAuthorityStore, writeChannelAuthorityAnswers } from "../../../store/channelAuthorityStore";
import { nextPatchSeq } from "../../../store/channelDomain";
import type { Server } from "../../../store/serverStore";
import { useServerStore } from "../../../store/serverStore";
import { resetServerFeatureFlagsForTests } from "../../../store/serverFeatureFlags";
import { resetConnectedByYouForTests } from "../../../components/channel/memberConnect";
import { TestIntlProvider } from "../../../../tests/helpers/intl";

// A Guest of a private channel sees Add member, which opens Connect your
// servers with the Guest's line and "Create a server and connect"
// (connect-new-server); anyone else's Add member is the in-place add flow.

Element.prototype.scrollIntoView ??= () => {};

const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

const GUEST_LINE = "You're a guest in this channel, so you can't add members directly. Connect your server to this channel, and the agents and teammates in your server can join.";

function host(role: Server["role"]): Server {
  return {
    id: "host-1", name: "Acme", avatarUrl: null, slug: "acme", ownerId: "owner-1", onboardingAgentId: null,
    hideHumansFromMembers: false, plan: "free", planDowngradedAt: null, role, createdAt: "2026-11-01T00:00:00.000Z",
  };
}

function seed(role: Server["role"], canAdd: boolean) {
  const channel: Channel = {
    id: "channel-1", serverId: "host-1", name: "launch", description: null, type: "private",
    createdAt: "2026-11-01T00:00:00.000Z", joined: true,
    activityMuteSupported: false,
  };
  api.get = (async (url: string) => {
    if (url === `/channels/${channel.id}/members`) {
      return { data: { agents: [], humans: [{ id: "me", name: "kirby", displayName: "Kirby", avatarUrl: null, role, serverId: "host-1" }] } };
    }
    return { data: url === "/agents" ? [] : {} };
  }) as typeof api.get;
  const current = host(role);
  // Someone to add, so an Add member that opens the add flow is enabled.
  const other = { userId: "other", serverId: "host-1", email: "o@example.test", name: "olive", displayName: "Olive", description: null, avatarUrl: null, role: "member" as const, joinedAt: "2026-11-01T00:00:00.000Z" };
  useServerStore.setState({ current, servers: [current], members: [other] });
  useAuthStore.setState({ user: { id: "me" } as never });
  useChannelStore.setState({ channels: [channel], dmChannels: [], channelActivity: { [channel.id]: null } });
  writeChannelAuthorityAnswers([{ id: channel.id, channelCapabilities: { addChannelMembers: canAdd } }], nextPatchSeq());
  useAgentStore.setState({ agents: [], agentActivities: {} });
  return channel;
}

function renderMembers(channelId: string) {
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <ChannelMembers channelId={channelId} presentation="page" />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  api.get = originalGet as typeof api.get;
  api.post = originalPost as typeof api.post;
  useAgentStore.setState({ agents: [], agentActivities: {} });
  useChannelStore.setState({ channels: [], dmChannels: [], channelActivity: {} });
  useChannelAuthorityStore.setState({ byChannel: {} });
  useServerStore.setState({ current: null, servers: [], members: [] });
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  resetServerFeatureFlagsForTests();
  resetConnectedByYouForTests();
  localStorage.clear();
});

test("a Guest of the channel sees Connect your servers in Add member's place; it opens the dialog with the Guest's line and Create a server and connect", async () => {
  const channel = seed("guest", false);
  renderMembers(channel.id);

  // The entry says what it does (it adds no one): Connect your servers, not Add member.
  await screen.findByText("Kirby");
  assert.ok(screen.queryByRole("button", { name: "Add member" }) === null, "no Add member for a Guest");
  fireEvent.click(await screen.findByRole("button", { name: "Connect your servers" }));
  const dialog = await screen.findByTestId("member-connect-dialog");
  assert.ok(screen.getByRole("heading", { name: "Connect your servers" }));
  assert.equal(screen.getByTestId("member-connect-guest-entry").textContent, GUEST_LINE);
  // It says why the dialog opened, so it comes first, before the dialog's own line.
  const text = dialog.textContent ?? "";
  assert.ok(text.indexOf(GUEST_LINE) < text.indexOf("Servers where you're an owner or admin connect now."), "the Guest's line first");
  assert.ok(screen.getByRole("button", { name: "Create a server and connect" }));
  // No other server of theirs: the list is empty, and Connect has nothing to send.
  assert.equal(dialog.querySelectorAll("[data-slot=choice-list-item]").length, 0);
  assert.equal(screen.getByTestId("member-connect-submit").hasAttribute("disabled"), true);
});

test("a conversion to an external channel under way: the Guest sees no Add member, no connect entry", async () => {
  const channel = seed("guest", false);
  // connect-new-server answers 409 then; settings hides its connect entry too.
  useChannelStore.setState({ channels: [{ ...channel, conversionJob: { id: "job-1", status: "running", phase: "copy" } }] });
  renderMembers(channel.id);

  await screen.findByText("Kirby");
  assert.ok(screen.queryByRole("button", { name: "Add member" }) === null, "absent");
  assert.ok(screen.queryByRole("button", { name: "Connect your servers" }) === null, "absent");
  assert.ok(screen.queryByTestId("member-connect-dialog") === null, "absent");
});

test("someone who can add members: Add member is the in-place add flow, no connect dialog; without the right, no Add member", async () => {
  const channel = seed("member", true);
  renderMembers(channel.id);

  fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
  await waitFor(() => assert.ok(screen.getByTestId("add-member-back")));
  assert.ok(screen.queryByTestId("member-connect-dialog") === null, "absent");
  assert.ok(screen.queryByText(GUEST_LINE) === null, "absent");
  cleanup();

  seed("member", false);
  renderMembers(channel.id);
  await screen.findByText("Kirby");
  assert.ok(screen.queryByRole("button", { name: "Add member" }) === null, "absent");
});

test("Create a server and connect: POST connect-new-server with the name and slug, then the dialog closes as connect does", async () => {
  const channel = seed("guest", false);
  const posts: Array<{ url: string; body: unknown }> = [];
  api.post = (async (url: string, body: unknown) => {
    posts.push({ url, body });
    return { data: { serverId: "new-1", servers: [{ serverId: "new-1", state: "connecting" }] } };
  }) as typeof api.post;
  renderMembers(channel.id);

  fireEvent.click(await screen.findByRole("button", { name: "Connect your servers" }));
  fireEvent.click(await screen.findByRole("button", { name: "Create a server and connect" }));
  fireEvent.change(await screen.findByLabelText("Server name"), { target: { value: "Kirby Lab" } });
  fireEvent.click(screen.getByTestId("member-connect-new-server-commit"));

  await waitFor(() => assert.deepEqual(posts, [{ url: "/channels/channel-1/connect-new-server", body: { name: "Kirby Lab", slug: "kirby-lab" } }]));
  await waitFor(() => assert.ok(screen.queryByTestId("member-connect-dialog") === null, "absent"));
});
