/**
 * The channel details' way to Connect your servers (#wg-rbac:#36). A private
 * channel has no other server yet: no Connected servers section (listing only
 * this one, it read as if others were connected), but Channel settings ›
 * Connect your servers · Not connected · Connect, opening the dialog. A channel with
 * another server connected keeps the section and its ⋯.
 * Absence is asserted as `assert.ok(x === null)`, never with a DOM node
 * inside node:assert.
 */
import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import api from "../../../api/client";
import { EditChannelDialog } from "../EditChannelDialog";
import { useChannelStore } from "../../../store/channelStore";
import { useChannelAuthorityStore, writeChannelAuthorityAnswers } from "../../../store/channelAuthorityStore";
import { nextPatchSeq } from "../../../store/channelDomain";
import { useServerStore } from "../../../store/serverStore";
import { useAuthStore } from "../../../store/authStore";
import { resetServerFeatureFlagsForTests } from "../../../store/serverFeatureFlags";
import { resetConnectedByYouForTests } from "../../../components/channel/memberConnect";

Element.prototype.scrollIntoView ??= () => {};

const originalGet = api.get;
const CHANNEL_ID = "channel-launch";
const HOST = { id: "host-1", slug: "raft", name: "Raft", role: "owner", plan: "pro" };
const MINE = { id: "mine-1", slug: "kirby-lab", name: "Kirby Lab", role: "owner", plan: "pro" };
const PEER = { serverId: "peer-1", serverName: "Peer", serverSlug: "peer", role: "participant", status: "active" };

afterEach(() => {
  cleanup();
  api.get = originalGet;
  useServerStore.setState(useServerStore.getInitialState(), true);
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useChannelAuthorityStore.setState({ byChannel: {} });
  useAuthStore.setState({ user: null } as never);
  resetServerFeatureFlagsForTests();
  resetConnectedByYouForTests();
});

function seed(
  channel: Record<string, unknown>,
  servers: Array<Record<string, unknown>> = [HOST, MINE],
  channelCapabilities: Record<string, boolean> = { editChannelMetadata: true, changeChannelVisibility: true },
) {
  api.get = (async () => ({ data: {} })) as typeof api.get;
  useAuthStore.setState({ user: { id: "u1", name: "U" }, initialized: true } as never);
  useServerStore.setState({ servers, current: HOST, members: [], loading: false } as never);
  useChannelStore.setState({
    channels: [{
      id: CHANNEL_ID, serverId: HOST.id, name: "launch", description: "", type: "private",
      archivedAt: null, jointServers: [], joined: true, hasExternalRelation: false,
      ...channel,
    }],
  } as never);
  writeChannelAuthorityAnswers([{ id: CHANNEL_ID, channelCapabilities }], nextPatchSeq());
}

function renderDetails() {
  return render(
    <TestIntlProvider locale="en">
      <MemoryRouter>
        <EditChannelDialog channelId={CHANNEL_ID} initialName="launch" initialDescription="" onLeaveChannel={async () => {}} onClose={() => {}} />
      </MemoryRouter>
    </TestIntlProvider>,
  );
}


test("a private channel with only this server: no Connected servers section; Channel settings › Connect your servers opens Connect your servers", async () => {
  seed({});
  renderDetails();
  assert.ok(screen.queryByTestId("channel-settings-joint-section") === null, "no Connected servers section");
  assert.ok(screen.queryByText("Connected servers") === null, "no Connected servers heading");

  const row = screen.getByTestId("channel-settings-other-servers");
  assert.ok(screen.getByTestId("channel-settings-manage-group").contains(row), "the row is in Channel settings");
  assert.match(row.textContent ?? "", /Connect your servers/);
  assert.match(row.textContent ?? "", /Not connected/);
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  const dialog = await screen.findByTestId("member-connect-dialog");
  assert.ok(screen.getByRole("heading", { name: "Connect your servers" }));
  assert.match(dialog.textContent ?? "", /Kirby Lab/);
});

test("a private channel where the viewer has no server to connect: neither the section nor the row", () => {
  seed({}, [HOST]);
  renderDetails();
  assert.ok(screen.getByTestId("channel-settings-manage-group"), "the settings rendered");
  assert.ok(screen.queryByTestId("channel-settings-joint-section") === null, "no section");
  assert.ok(screen.queryByTestId("channel-settings-other-servers") === null, "no row");
});

test("another server connected: the Connected servers section with both servers and its ⋯; no Connect your servers row", () => {
  seed({
    type: "joint",
    jointRole: "host",
    jointServers: [{ serverId: HOST.id, serverName: HOST.name, serverSlug: HOST.slug, role: "host", status: "active", isCurrentServer: true }, PEER],
  }, undefined, { editChannelMetadata: true, federateChannels: true });
  renderDetails();
  const section = screen.getByTestId("channel-settings-joint-section");
  assert.match(section.textContent ?? "", /Connected servers/);
  assert.equal(screen.getAllByTestId("channel-settings-joint-server-row").length, 2);
  assert.ok(screen.getByTestId("channel-settings-joint-servers-menu"), "the ⋯ stays");
  assert.ok(screen.queryByTestId("channel-settings-other-servers") === null, "no second entry");
});
