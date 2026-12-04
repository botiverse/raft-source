import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import api from "../src/api/client";
import AddExternalMemberDialog from "../src/components/channel/AddExternalMemberDialog";
import type { Channel } from "../src/store/channelStore";
import { useChannelStore } from "../src/store/channelStore";
import type { Server } from "../src/store/serverStore";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

// The dialog is a deferred chunk: loaded once here, so the swap renders without waiting on the import.
await import("../src/components/channel/ConnectYourServersDialog");

// Invite People Outside's footer link (#wg-rbac:#125): Connect your servers
// opens that dialog over the invite dialog (Back returns to the emails as
// typed, focus on the link), listing only the servers the
// viewer can connect now (they own or administer it, it isn't in the
// channel), with the host admin's line. No such server: no link. On a
// public channel the host's owner or admin connects too: the servers are
// theirs to choose (as the host's own list has them), the dialog says the
// channel becomes private with it, and Connect goes through the host's own
// connect with makePrivate. A member who invites is told to ask an owner or
// admin, nothing to choose (#wg-rbac:#127).

Element.prototype.scrollIntoView ??= () => {};
const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

function server(id: string, name: string, role: Server["role"]): Server {
  return {
    id, name, avatarUrl: null, slug: name.toLowerCase(), ownerId: "owner-1", onboardingAgentId: null,
    hideHumansFromMembers: false, plan: "pro", planDowngradedAt: null, role, createdAt: "2026-11-01T00:00:00.000Z",
  };
}

function seed(type: "private" | "channel", mine: Server[], viewerRole: Server["role"] = "owner") {
  const channel: Channel = {
    id: "channel-1", serverId: "host-1", name: "launch", description: null, type,
    createdAt: "2026-11-01T00:00:00.000Z", joined: true, activityMuteSupported: false,
  };
  api.get = (async (url: string) => {
    if (url === "/channels/external-connect-servers") {
      // The host's own list: the viewer's servers they own or administer, as the server answers it.
      return { data: { servers: mine.filter((s) => s.role === "owner" || s.role === "admin").map((s) => ({ id: s.id, name: s.name, canConnectDirectly: true, needsApproval: false, approvers: [] })) } };
    }
    return { data: { invites: [], slotsLeft: 28, servers: [] } };
  }) as typeof api.get;
  const host = server("host-1", "Acme", viewerRole);
  useServerStore.setState({ current: host, servers: [host, ...mine] });
  useChannelStore.setState({ channels: [channel], dmChannels: [], channelActivity: {} });
}

function renderDialog(type: "private" | "channel") {
  const onClose = vi.fn();
  render(
    <MemoryRouter>
      <TestIntlProvider>
        <AddExternalMemberDialog channelId="channel-1" channelType={type} serverName="Acme" inviteEntry="add_members_row" onClose={onClose} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  return { onClose };
}

afterEach(() => {
  cleanup();
  api.get = originalGet as typeof api.get;
  api.post = originalPost as typeof api.post;
  useChannelStore.setState({ channels: [], dmChannels: [], channelActivity: {} });
  useServerStore.setState({ current: null, servers: [] });
});

test("the link opens Connect your servers over the invite dialog, listing only the servers the viewer can connect", async () => {
  seed("private", [server("s-beta", "Beta", "owner"), server("s-gamma", "Gamma", "admin"), server("s-delta", "Delta", "member")]);
  renderDialog("private");
  assert.ok(screen.getByTestId("add-external-member-dialog"));
  await act(async () => {
    fireEvent.click(screen.getByTestId("external-invite-connect-servers"));
  });
  const dialog = await screen.findByTestId("member-connect-dialog");
  assert.equal(screen.getAllByRole("checkbox").length, 2, "Beta and Gamma; Delta (a member there) is not listed");
  assert.match(dialog.textContent ?? "", /Beta/);
  assert.match(dialog.textContent ?? "", /Gamma/);
  assert.doesNotMatch(dialog.textContent ?? "", /Delta/);
  assert.match(dialog.textContent ?? "", /Servers you own or administer connect now, with no invite\./);
  assert.doesNotMatch(dialog.textContent ?? "", /the host, isn't asked/);
});

test("no server the viewer can connect: no link", () => {
  seed("private", [server("s-delta", "Delta", "member")]);
  renderDialog("private");
  assert.ok(screen.getByTestId("external-invite-emails"));
  assert.ok(screen.queryByTestId("external-invite-connect-servers") === null);
});

test("a public channel: the link opens the dialog, the owner's servers can be chosen, it says the channel becomes private, and Connect makes it private", async () => {
  seed("channel", [server("s-beta", "Beta", "owner"), server("s-delta", "Delta", "member")]);
  const posts: Array<{ url: string; body: unknown }> = [];
  api.post = (async (url: string, body: unknown) => {
    posts.push({ url, body });
    return { data: { servers: [{ serverId: "s-beta", state: "connecting" }] } };
  }) as typeof api.post;
  const { onClose } = renderDialog("channel");
  assert.ok(screen.getByTestId("external-invite-private-warning"), "the first invite makes it private, as before");
  await act(async () => {
    fireEvent.click(screen.getByTestId("external-invite-connect-servers"));
  });
  const dialog = await screen.findByTestId("member-connect-dialog");
  assert.equal(screen.getByTestId("member-connect-becomes-private").textContent, "#launch will become private once connected.", "under the title, before anything is chosen");
  assert.doesNotMatch(dialog.textContent ?? "", /connect now, with no invite/);
  const boxes = screen.getAllByRole("checkbox");
  assert.equal(boxes.length, 1, "Beta only; Delta (a member there) is not listed");
  await act(async () => {
    fireEvent.click(boxes[0]);
  });
  await act(async () => {
    fireEvent.click(screen.getByTestId("member-connect-submit"));
  });
  await waitFor(() => assert.deepEqual(posts.filter((post) => post.url.includes("connect")), [
    { url: "/channels/channel-1/external-connect-servers", body: { serverIds: ["s-beta"], makePrivate: true } },
  ]));
  await waitFor(() => assert.equal(onClose.mock.calls.length, 1, "connected: the flow ends"));
});

test("a public channel: a server refused at the host's plan limit says the server's sentence for it", async () => {
  seed("channel", [server("s-beta", "Beta", "owner")]);
  api.post = (async () => ({
    data: { servers: [{ serverId: "s-beta", state: "refused", status: 409, error: "This server can't share another channel with people outside it on its plan.", code: "free_external_limit", limitSide: "host" }] },
  })) as typeof api.post;
  const { onClose } = renderDialog("channel");
  await act(async () => {
    fireEvent.click(screen.getByTestId("external-invite-connect-servers"));
  });
  await screen.findByTestId("member-connect-dialog");
  await act(async () => {
    fireEvent.click(screen.getAllByRole("checkbox")[0]);
  });
  await act(async () => {
    fireEvent.click(screen.getByTestId("member-connect-submit"));
  });
  const banner = await screen.findByTestId("member-connect-error");
  assert.equal(banner.textContent, "Beta: This server can't share another channel with people outside it on its plan.");
  assert.equal(onClose.mock.calls.length, 0, "the dialog stays open");
});

test("a public channel, owner: the list is the host's own (a server it doesn't offer isn't listed), with its limit", async () => {
  seed("channel", [server("s-beta", "Beta", "owner"), server("s-gamma", "Gamma", "admin")]);
  api.get = (async (url: string) => (url === "/channels/external-connect-servers"
    ? { data: { servers: [{ id: "s-gamma", name: "Gamma", canConnectDirectly: true, needsApproval: false, approvers: [], atLimit: true, canUpgrade: false, owners: [] }] } }
    : { data: { invites: [], slotsLeft: 28 } })) as typeof api.get;
  renderDialog("channel");
  await act(async () => {
    fireEvent.click(screen.getByTestId("external-invite-connect-servers"));
  });
  const dialog = await screen.findByTestId("member-connect-dialog");
  await waitFor(() => assert.equal(screen.getAllByRole("checkbox").length, 1, "Gamma only: the host's list leaves Beta out"));
  assert.doesNotMatch(dialog.textContent ?? "", /Beta/);
  assert.ok(screen.getByTestId("member-connect-ask-owner"), "Gamma is at its limit: an admin asks an owner");
});

test("a public channel, a member who invites (no federateChannels): told to ask an owner or admin, nothing to choose", async () => {
  seed("channel", [server("s-beta", "Beta", "owner")], "member");
  const posts: string[] = [];
  api.post = (async (url: string) => {
    posts.push(url);
    return { data: {} };
  }) as typeof api.post;
  renderDialog("channel");
  await act(async () => {
    fireEvent.click(screen.getByTestId("external-invite-connect-servers"));
  });
  await screen.findByTestId("member-connect-dialog");
  assert.equal(screen.getByTestId("member-connect-public-refused").textContent, "#launch is public. Ask an owner or admin to make it private first.");
  assert.ok(screen.queryByTestId("member-connect-becomes-private") === null);
  const boxes = screen.getAllByRole("checkbox");
  assert.equal(boxes.length, 1);
  assert.ok(boxes.every((box) => box.getAttribute("aria-disabled") === "true" || (box as HTMLInputElement).disabled), "none can be chosen");
  assert.ok((screen.getByTestId("member-connect-submit") as HTMLButtonElement).disabled);
  assert.deepEqual(posts.filter((url) => url.includes("connect")), []);
});

test("a public channel and no server the viewer could connect (a member there, a guest, a community server): no link", () => {
  seed("channel", [server("s-delta", "Delta", "member"), server("s-eps", "Eps", "guest"), { ...server("s-comm", "Community", "admin"), slug: "community" }]);
  renderDialog("channel");
  assert.ok(screen.getByTestId("external-invite-emails"));
  assert.ok(screen.queryByTestId("external-invite-connect-servers") === null);
});

test("a private channel: Connect goes through the member's connect, and nothing says it becomes private", async () => {
  seed("private", [server("s-beta", "Beta", "owner")]);
  const posts: string[] = [];
  api.post = (async (url: string) => {
    posts.push(url);
    return { data: { servers: [{ serverId: "s-beta", state: "connected" }] } };
  }) as typeof api.post;
  renderDialog("private");
  await act(async () => {
    fireEvent.click(screen.getByTestId("external-invite-connect-servers"));
  });
  await screen.findByTestId("member-connect-dialog");
  await act(async () => {
    fireEvent.click(screen.getAllByRole("checkbox")[0]);
  });
  assert.ok(screen.queryByTestId("member-connect-becomes-private") === null);
  await act(async () => {
    fireEvent.click(screen.getByTestId("member-connect-submit"));
  });
  await waitFor(() => assert.deepEqual(posts.filter((url) => url.includes("connect")), ["/channels/channel-1/connect-my-servers"]));
});

test("Back from Connect your servers returns to the invite dialog with the emails as typed, focus on the link", async () => {
  seed("private", [server("s-beta", "Beta", "owner")]);
  const { onClose } = renderDialog("private");
  fireEvent.change(screen.getByTestId("external-invite-emails"), { target: { value: "lena@contoso.com\nsam@acme.com" } });
  const link = screen.getByTestId("external-invite-connect-servers");
  link.focus();
  await act(async () => {
    fireEvent.click(link);
  });
  await screen.findByTestId("member-connect-dialog");
  const back = screen.getByTestId("member-connect-dismiss");
  assert.equal(back.textContent, "Back");
  await act(async () => {
    fireEvent.click(back);
  });
  await waitFor(() => assert.ok(screen.queryByTestId("member-connect-dialog") === null));
  assert.equal((screen.getByTestId("external-invite-emails") as HTMLTextAreaElement).value, "lena@contoso.com\nsam@acme.com");
  assert.equal(onClose.mock.calls.length, 0, "the invite flow goes on");
  await waitFor(() => assert.equal(document.activeElement?.getAttribute("data-testid"), "external-invite-connect-servers"));
});
