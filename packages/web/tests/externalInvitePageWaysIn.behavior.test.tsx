import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import api from "../src/api/client";
import { setToastManager } from "../src/components/toastBridge";
import { EXTERNAL_INVITE_ROUTE, SERVER_CONNECT_REQUEST_ROUTE } from "../src/components/externalInvite/externalInviteAccept";
import ExternalInvitePage from "../src/pages/ExternalInvitePage";
import ServerConnectRequestPage from "../src/pages/ServerConnectRequestPage";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

// The invite page decides each invitee's ways in (#wg-rbac:#125, design v5;
// the server's fields from #16635): someone outside the Server may join as a
// Guest (just this channel, its earlier messages too); one who can't is told
// so under the title; a member of the Server in the channel reads "You're in
// #launch", with Open #launch beside connecting or creating a server. On a
// public channel connecting makes it private: an owner or admin of the host
// is told so on the step that connects and confirms it (makePrivate: true);
// anyone else is told to ask one first, with no way in to connect. The
// approver of a request whose channel was made public since is told that,
// not "not valid".

const originalGet = api.get;
const originalPost = api.post;
const originalLoadServers = useServerStore.getState().loadServers;

type Call = { url: string; body?: unknown };
type Answer = { status?: number; data?: unknown } | Error;

function httpError(status: number, code?: string, error = "server text") {
  return Object.assign(new Error(String(status)), { response: { status, data: { error, ...(code ? { code } : {}) } } });
}

function stubApi(handlers: { get: (url: string) => Answer; post?: (url: string, body: unknown) => Answer }): { gets: Call[]; posts: Call[] } {
  const gets: Call[] = [];
  const posts: Call[] = [];
  const answer = (value: Answer) => {
    if (value instanceof Error) throw value;
    return { status: value.status ?? 200, data: value.data };
  };
  api.get = (async (url: string) => {
    gets.push({ url });
    return answer(handlers.get(url));
  }) as typeof api.get;
  api.post = (async (url: string, body: unknown) => {
    posts.push({ url, body });
    return answer(handlers.post ? handlers.post(url, body) : httpError(500));
  }) as typeof api.post;
  return { gets, posts };
}

const OMAR = { id: "u-omar", email: "omar@acme.studio", name: "omar", displayName: "Omar", emailVerified: true };
const BETA = { id: "s-beta", name: "Beta", slug: "beta", canConnectDirectly: true, needsApproval: false, approvers: [] };
/** A server Omar is only a member of: connecting it needs one of its owners or admins to approve. */
const GAMMA = { id: "s-gamma", name: "Gamma", slug: "gamma", canConnectDirectly: false, needsApproval: true, approvers: [{ id: "u-gil", name: "Gil" }] };

function isDisabled(element: HTMLElement): boolean {
  return element.getAttribute("aria-disabled") === "true" || element.hasAttribute("data-disabled") || (element as HTMLButtonElement).disabled === true;
}

function invite(overrides: Record<string, unknown> = {}, options: Record<string, unknown> = {}) {
  return {
    channelName: "launch",
    serverName: "Acme",
    inviterName: "Dana",
    expiresAt: "2026-11-20T12:00:00.000Z",
    status: "pending",
    addressedToYou: true,
    alreadyInChannel: false,
    options: { guest: true, newServer: true, connect: { servers: [BETA] }, ...options },
    ...overrides,
  };
}

/** A member of Acme already in #launch (the server's alreadyInChannel / openChannel). */
const IN_CHANNEL = {
  alreadyInChannel: true,
  openChannel: { serverId: "s-acme", channelId: "c-launch", channelName: "launch" },
};

function renderAt(path: string) {
  useAuthStore.setState({ user: OMAR, loading: false, initialized: true } as never);
  useServerStore.setState({
    servers: [
      { id: "s-acme", name: "Acme", slug: "acme", avatarUrl: null, plan: "pro", role: "member" },
      { id: "s-beta", name: "Beta", slug: "beta", avatarUrl: null, plan: "pro", role: "owner" },
    ],
    current: null,
    loadServers: async () => {},
  } as never);
  setToastManager({ add: () => undefined });
  render(
    <TestIntlProvider locale="en">
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path={EXTERNAL_INVITE_ROUTE} element={<ExternalInvitePage pollMs={5} />} />
          <Route path={SERVER_CONNECT_REQUEST_ROUTE} element={<ServerConnectRequestPage />} />
          <Route path="/s/:slug/channel/:channelId" element={<div data-testid="opened-channel" />} />
          <Route path="*" element={<div data-testid="elsewhere" />} />
        </Routes>
      </MemoryRouter>
    </TestIntlProvider>,
  );
}

async function click(element: Element) {
  await act(async () => {
    fireEvent.click(element);
  });
}

function heading(): string {
  return screen.getByRole("heading", { level: 1 }).textContent ?? "";
}

afterEach(() => {
  cleanup();
  api.get = originalGet;
  api.post = originalPost;
  setToastManager(null);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useServerStore.setState({ servers: [], current: null, loadServers: originalLoadServers } as never);
});

test("a: someone outside the Server joins as a guest to just this channel, its earlier messages too, or connects or creates a server", async () => {
  stubApi({ get: (url) => (url === "/external-invites/tok-1" ? { data: invite() } : httpError(404)) });
  renderAt("/external-invite/tok-1");
  await screen.findByTestId("external-invite-options-page");
  assert.equal(heading(), "Join #launch");
  assert.equal(screen.getByTestId("external-invite-option-guest").textContent, "Join as a guestJoin just this channel yourself, including its earlier messages.");
  assert.ok(screen.getByTestId("external-invite-option-connect"));
  assert.ok(screen.getByTestId("external-invite-option-new-server"));
  assert.ok(screen.queryByTestId("external-invite-open-channel") === null);
});

test("b: one who can't join as a guest (a guest of another channel) is told so under the title, then connect or create a server", async () => {
  stubApi({ get: (url) => (url === "/external-invites/tok-1" ? { data: invite({}, { guest: false }) } : httpError(404)) });
  renderAt("/external-invite/tok-1");
  await screen.findByTestId("external-invite-options-page");
  assert.equal(heading(), "Join #launch");
  assert.ok(screen.getByText("Dana invited you from Acme. You can't join as a guest, so join with a server instead."));
  assert.ok(screen.queryByTestId("external-invite-option-guest") === null);
  assert.ok(screen.getByTestId("external-invite-option-connect"));
  assert.ok(screen.getByTestId("external-invite-option-new-server"));
});

test("c: a member of the Server in the channel reads You're in #launch, connects or creates a server, and Open #launch opens it", async () => {
  stubApi({ get: (url) => (url === "/external-invites/tok-1" ? { data: invite(IN_CHANNEL, { guest: false }) } : httpError(404)) });
  renderAt("/external-invite/tok-1");
  await screen.findByTestId("external-invite-options-page");
  assert.equal(heading(), "You're in #launch");
  assert.ok(screen.getByText("To bring your teammates and agents too, connect a server."));
  assert.ok(screen.queryByText(/can't join as a guest/) === null, "they're in: no guest line");
  assert.ok(screen.queryByTestId("external-invite-option-guest") === null);
  assert.ok(screen.getByTestId("external-invite-option-connect"));
  assert.ok(screen.getByTestId("external-invite-option-new-server"));
  const open = screen.getByTestId("external-invite-open-channel");
  assert.equal(open.textContent, "Open #launch");
  assert.equal(open.getAttribute("data-slot"), "text-link", "beside the ways in, the quiet link");
  await click(open);
  await screen.findByTestId("opened-channel");
});

test("public channel, an owner or admin: the connect step says it becomes private, and Connect confirms it (makePrivate)", async () => {
  const { posts } = stubApi({
    get: (url) => (url === "/external-invites/tok-1" ? { data: invite({ ...IN_CHANNEL, publicChannel: { canMakePrivate: true } }, { guest: false }) } : httpError(404)),
    post: (url) => (url === "/external-invites/tok-1/connect" ? { status: 202, data: {} } : httpError(500)),
  });
  renderAt("/external-invite/tok-1");
  await click(await screen.findByTestId("external-invite-option-connect"));
  assert.equal(screen.getByTestId("external-invite-becomes-private").textContent, "#launch will become private once connected.");
  await click(screen.getByRole("checkbox", { name: /Beta/ }));
  await click(screen.getByTestId("external-invite-connect-commit"));
  await waitFor(() => assert.equal(posts.length, 1));
  assert.deepEqual(posts[0], { url: "/external-invites/tok-1/connect", body: { serverId: "s-beta", makePrivate: true } });
});

test("public channel, an owner or admin creating a server: the step says it becomes private, and Create confirms it", async () => {
  const { posts } = stubApi({
    get: (url) => (url === "/external-invites/tok-1" ? { data: invite({ ...IN_CHANNEL, publicChannel: { canMakePrivate: true } }, { guest: false }) } : httpError(404)),
    post: (url) => (url === "/external-invites/tok-1/connect-new-server" ? { status: 200, data: { state: "connecting", serverId: "s-new" } } : httpError(500)),
  });
  renderAt("/external-invite/tok-1");
  await click(await screen.findByTestId("external-invite-option-new-server"));
  assert.equal(screen.getByTestId("external-invite-becomes-private").textContent, "#launch will become private once connected.");
  fireEvent.change(document.getElementById("external-invite-new-server-name")!, { target: { value: "Omar Labs" } });
  await click(screen.getByTestId("external-invite-new-server-commit"));
  await waitFor(() => assert.equal(posts.length, 1));
  assert.equal(posts[0]?.url, "/external-invites/tok-1/connect-new-server");
  assert.equal((posts[0]?.body as { makePrivate?: unknown }).makePrivate, true);
});

test("public channel, anyone else: told to ask an owner or admin to make it private first, with no way in to connect", async () => {
  stubApi({ get: (url) => (url === "/external-invites/tok-1" ? { data: invite({ ...IN_CHANNEL, publicChannel: { canMakePrivate: false } }, { guest: false }) } : httpError(404)) });
  renderAt("/external-invite/tok-1");
  await screen.findByTestId("external-invite-options-page");
  assert.equal(heading(), "You're in #launch");
  assert.equal(screen.getByTestId("external-invite-public-refused").textContent, "#launch is public. Ask an owner or admin to make it private first.");
  assert.ok(screen.queryByTestId("external-invite-options") === null, "no connect or create rows");
  assert.ok(screen.queryByTestId("external-invite-becomes-private") === null);
  // The page's one action: a button, not the quiet link it is beside the ways in.
  assert.equal(screen.getByTestId("external-invite-open-channel").textContent, "Open #launch");
  assert.equal(screen.getByTestId("external-invite-open-channel").getAttribute("data-slot"), "button");
});

test("public channel, an owner or admin: a server that would need approval is listed but can't be chosen, and says why", async () => {
  stubApi({
    get: (url) => (url === "/external-invites/tok-1" ? { data: invite({ ...IN_CHANNEL, publicChannel: { canMakePrivate: true } }, { guest: false, connect: { servers: [BETA, GAMMA] } }) } : httpError(404)),
  });
  renderAt("/external-invite/tok-1");
  await click(await screen.findByTestId("external-invite-option-connect"));
  assert.ok(!isDisabled(screen.getByRole("checkbox", { name: /Beta/ })));
  assert.ok(isDisabled(screen.getByRole("checkbox", { name: /Gamma/ })), "the server takes no request for approval on a public channel");
  assert.equal(screen.getByTestId("external-invite-connect-public-approval").textContent, "You'd need approval from Gamma, and #launch is public.");
});

test("a private channel: a server that needs approval can still be chosen", async () => {
  stubApi({ get: (url) => (url === "/external-invites/tok-1" ? { data: invite({}, { connect: { servers: [BETA, GAMMA] } }) } : httpError(404)) });
  renderAt("/external-invite/tok-1");
  await click(await screen.findByTestId("external-invite-option-connect"));
  assert.ok(!isDisabled(screen.getByRole("checkbox", { name: /Gamma/ })));
  assert.ok(screen.queryByTestId("external-invite-connect-public-approval") === null);
});

test("a channel made public after the page opened, an owner or admin: Connect is refused 409, the page says so, reads the invite again, and Connect again confirms it", async () => {
  let reads = 0;
  const { posts } = stubApi({
    get: (url) => {
      if (url !== "/external-invites/tok-1") return httpError(404);
      reads += 1;
      return { data: reads === 1 ? invite(IN_CHANNEL, { guest: false }) : invite({ ...IN_CHANNEL, publicChannel: { canMakePrivate: true } }, { guest: false }) };
    },
    post: (url, body) => (url === "/external-invites/tok-1/connect"
      ? (body as { makePrivate?: boolean }).makePrivate === true ? { status: 202, data: {} } : httpError(409, "channel_public_confirm_required", "#launch is public: connecting a server makes it private. Confirm to make it private and connect.")
      : httpError(500)),
  });
  renderAt("/external-invite/tok-1");
  await click(await screen.findByTestId("external-invite-option-connect"));
  assert.ok(screen.queryByTestId("external-invite-becomes-private") === null, "private when the page read it");
  await click(screen.getByRole("checkbox", { name: /Beta/ }));
  await click(screen.getByTestId("external-invite-connect-commit"));
  assert.equal((await screen.findByTestId("external-invite-error")).textContent, "#launch is public: connecting a server makes it private. Confirm to make it private and connect.");
  await waitFor(() => assert.equal(reads, 2));
  // The invite as read again: the step now says what Connect does to it.
  assert.equal((await screen.findByTestId("external-invite-becomes-private")).textContent, "#launch will become private once connected.");
  assert.deepEqual(posts[0], { url: "/external-invites/tok-1/connect", body: { serverId: "s-beta" } });
  await click(screen.getByTestId("external-invite-connect-commit"));
  await waitFor(() => assert.equal(posts.length, 2));
  assert.deepEqual(posts[1], { url: "/external-invites/tok-1/connect", body: { serverId: "s-beta", makePrivate: true } });
});

test("the old shape (the code as error, no sentence): Connect refused 409 says the generic line and still reads the invite again", async () => {
  let reads = 0;
  stubApi({
    get: (url) => {
      if (url !== "/external-invites/tok-1") return httpError(404);
      reads += 1;
      return { data: reads === 1 ? invite(IN_CHANNEL, { guest: false }) : invite({ ...IN_CHANNEL, publicChannel: { canMakePrivate: true } }, { guest: false }) };
    },
    post: (url) => (url === "/external-invites/tok-1/connect" ? httpError(409, undefined, "channel_public_confirm_required") : httpError(500)),
  });
  renderAt("/external-invite/tok-1");
  await click(await screen.findByTestId("external-invite-option-connect"));
  await click(screen.getByRole("checkbox", { name: /Beta/ }));
  await click(screen.getByTestId("external-invite-connect-commit"));
  assert.equal((await screen.findByTestId("external-invite-error")).textContent, "Something went wrong. Try again.");
  await waitFor(() => assert.equal(reads, 2));
  assert.equal((await screen.findByTestId("external-invite-becomes-private")).textContent, "#launch will become private once connected.");
});

test("a channel made public after the page opened: Connect is refused 403, the banner says to ask, and the page reads the invite again", async () => {
  let reads = 0;
  stubApi({
    get: (url) => {
      if (url !== "/external-invites/tok-1") return httpError(404);
      reads += 1;
      return { data: reads === 1 ? invite(IN_CHANNEL, { guest: false }) : invite({ ...IN_CHANNEL, publicChannel: { canMakePrivate: false } }, { guest: false }) };
    },
    post: (url) => (url === "/external-invites/tok-1/connect" ? httpError(403, "channel_public_admin_required", "#launch is public. Ask an owner or admin of Acme to make it private first.") : httpError(500)),
  });
  renderAt("/external-invite/tok-1");
  await click(await screen.findByTestId("external-invite-option-connect"));
  await click(screen.getByRole("checkbox", { name: /Beta/ }));
  await click(screen.getByTestId("external-invite-connect-commit"));
  assert.equal((await screen.findByTestId("external-invite-error")).textContent, "#launch is public. Ask an owner or admin of Acme to make it private first.");
  await waitFor(() => assert.equal(reads, 2));
  // The invite as read again is the one the page goes by: back on the ways in, it's the refused page.
  await click(screen.getByRole("button", { name: "Back" }));
  assert.ok(await screen.findByTestId("external-invite-public-refused"));
  assert.ok(screen.queryByTestId("external-invite-option-connect") === null, "no way in to connect any more");
  assert.equal(screen.getByTestId("external-invite-open-channel").getAttribute("data-slot"), "button");
});

test("approver: approving a request whose channel was made public says so (not \"not valid\"), and Decline stays", async () => {
  stubApi({
    get: (url) => (url === "/server-connect-requests/r-1"
      ? { data: { id: "r-1", status: "pending", channelName: "launch", hostServerName: "Acme", targetServer: { id: "s-beta", name: "Beta" }, requester: { id: "u-dana", name: "Dana" }, expiresAt: "2026-11-20T12:00:00.000Z", canApprove: true } }
      : httpError(404)),
    post: (url) => (url === "/server-connect-requests/r-1/approve" ? httpError(403, "channel_public_admin_required", "#launch is public now. Ask an owner or admin of Acme to make it private first, then approve.") : httpError(500)),
  });
  renderAt("/server-connect-requests/r-1");
  await click(await screen.findByTestId("connect-request-approve"));
  assert.equal(
    (await screen.findByTestId("connect-request-error")).textContent,
    "#launch is public now. Ask an owner or admin of Acme to make it private first, then approve.",
  );
  assert.ok(screen.queryByTestId("connect-request-invalid") === null);
  assert.ok(screen.getByTestId("connect-request-decline"));
});
