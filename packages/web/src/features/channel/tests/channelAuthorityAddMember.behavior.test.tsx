import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import api from "../../../api/client";
import { ChannelMembers } from "../ChannelMembers";
import { useAgentStore } from "../../../store/agentStore";
import { useAuthStore } from "../../../store/authStore";
import type { Channel } from "../../../store/channelStore";
import { useChannelStore } from "../../../store/channelStore";
import { useChannelAuthorityStore } from "../../../store/channelAuthorityStore";
import { resetChannelAuthorityReads } from "../../../store/channelAuthorityFetch";
import type { Server } from "../../../store/serverStore";
import { useServerStore } from "../../../store/serverStore";
import { resetServerFeatureFlagsForTests } from "../../../store/serverFeatureFlags";
import { resetConnectedByYouForTests } from "../../../components/channel/memberConnect";
import { TestIntlProvider } from "../../../../tests/helpers/intl";

// The owner of a connected server got no Add member in a joint channel
// (#wg-rbac:#132): the row they held had no authority. Authority now comes
// only from the per-viewer read, and while it loads the entry stays hidden
// (no spinner, no disabled button); it shows once the server says yes.

Element.prototype.scrollIntoView ??= () => {};

const originalGet = api.get.bind(api);
const W = "srv-w";

const server: Server = {
  id: W, name: "Kirby Lab", avatarUrl: null, slug: "kirby-lab", ownerId: "me", onboardingAgentId: null,
  hideHumansFromMembers: false, plan: "pro", planDowngradedAt: null, role: "owner", createdAt: "2026-11-01T00:00:00.000Z",
};
// The participant copy, as a bare `channel:updated` row has it: no authority.
const joint: Channel = {
  id: "joint-w", serverId: W, name: "launch", description: null, type: "joint", jointRole: "participant",
  createdAt: "2026-11-01T00:00:00.000Z", joined: true, activityMuteSupported: false,
};

afterEach(() => {
  cleanup();
  api.get = originalGet as typeof api.get;
  useAgentStore.setState({ agents: [], agentActivities: {} });
  useChannelStore.setState({ channels: [], dmChannels: [], channelActivity: {} });
  useChannelAuthorityStore.setState({ byChannel: {} });
  resetChannelAuthorityReads();
  useServerStore.setState({ current: null, servers: [], members: [] });
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  resetServerFeatureFlagsForTests();
  resetConnectedByYouForTests();
  localStorage.clear();
});

test("Add member stays hidden while the viewer's authority loads, and shows once GET /channels/:id says yes", async () => {
  let answerDetail: ((data: unknown) => void) | undefined;
  const detailReads: string[] = [];
  api.get = (async (url: string) => {
    if (url === `/channels/${joint.id}`) {
      detailReads.push(url);
      return { data: await new Promise((resolve) => { answerDetail = resolve; }) };
    }
    if (url === `/channels/${joint.id}/members`) {
      return { data: { agents: [], humans: [{ id: "me", name: "kirby", displayName: "Kirby", avatarUrl: null, role: "owner", serverId: W }] } };
    }
    return { data: url === "/agents" ? [] : {} };
  }) as typeof api.get;
  const other = { userId: "other", serverId: W, email: "o@example.test", name: "olive", displayName: "Olive", description: null, avatarUrl: null, role: "member" as const, joinedAt: "2026-11-01T00:00:00.000Z" };
  useServerStore.setState({ current: server, servers: [server], members: [other] });
  useAuthStore.setState({ user: { id: "me" } as never });
  useChannelStore.setState({ channels: [joint], dmChannels: [], channelActivity: { [joint.id]: null } });
  useAgentStore.setState({ agents: [], agentActivities: {} });

  render(
    <MemoryRouter>
      <TestIntlProvider>
        <ChannelMembers channelId={joint.id} presentation="page" />
      </TestIntlProvider>
    </MemoryRouter>,
  );

  await screen.findByText("Kirby");
  // Loading: hidden, and the viewer's own-server owner role does not stand in for the server's answer.
  assert.ok(screen.queryByRole("button", { name: "Add member" }) === null, "hidden while loading");
  assert.deepEqual(detailReads, [`/channels/${joint.id}`], "the authority is read once");
  assert.ok(answerDetail, "the read is in flight");

  answerDetail({
    ...joint,
    channelRole: null,
    channelAdminBasis: null,
    channelCapabilities: { addChannelMembers: true },
    channelAuthorityRevision: null,
  });
  await screen.findByRole("button", { name: "Add member" });
  assert.deepEqual(detailReads, [`/channels/${joint.id}`], "no second read once known");
});
