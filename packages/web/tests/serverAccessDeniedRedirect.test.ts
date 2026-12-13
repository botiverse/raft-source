import "./helpers/domSetup";
import "./helpers/installResizeObserver";

import assert from "node:assert/strict";
import { createElement, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeAll, onTestFinished, vi } from "vitest";

import api from "../src/api/client";
import { OtherServerMessageLinkGate } from "../src/components/deeplinks/otherServerMessageLink";
import { requestServerSelection, ServerAccessDeniedPage, ServerRedirect, ServerResolver } from "../src/App";
import { loadServerSelector } from "../src/pages/landingPages";
import { en as enMessages } from "../src/i18n/messages/en";
import { useMachineStore } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { stubDesktopWidth } from "./helpers/desktopWidth";
import { TestIntlProvider } from "./helpers/intl";

const homeServer: Server = {
  id: "server-home",
  name: "Home",
  avatarUrl: null,
  slug: "home",
  ownerId: "owner-1",
  onboardingAgentId: null,
  hideHumansFromMembers: false,
  plan: "free",
  planDowngradedAt: null,
  role: "owner",
  createdAt: "2026-07-07T00:00:00.000Z",
};
const otherServer: Server = { ...homeServer, id: "server-other", name: "Other", slug: "other", role: "member" };
const originalSetCurrent = useServerStore.getState().setCurrent;

function LocationProbe() {
  const location = useLocation();
  return createElement("output", { "data-testid": "location" }, `${location.pathname}${location.search}`);
}

function seedServers() {
  useMachineStore.setState({ machines: [] } as never);
  useServerStore.setState({
    current: homeServer,
    servers: [homeServer],
    members: [],
    loading: false,
    setCurrent: originalSetCurrent,
  } as never);
}

function renderAt(path: string, node: ReturnType<typeof createElement>) {
  return render(createElement(
    TestIntlProvider,
    null,
    createElement(
      MemoryRouter,
      { initialEntries: [path] },
      node,
      createElement(LocationProbe),
    ),
  ));
}

/** The no-access page at /s/missing, with the real root resolver at "/" so a
 *  navigation to the picker renders it. */
function renderNotFoundRoutes() {
  return renderAt("/s/missing", createElement(
    Routes,
    null,
    createElement(Route, { path: "/s/:serverSlug", element: createElement(ServerAccessDeniedPage) }),
    createElement(Route, { path: "/", element: createElement(ServerRedirect) }),
  ));
}

beforeAll(async () => {
  await loadServerSelector();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  useMachineStore.setState(useMachineStore.getInitialState(), true);
  useServerStore.setState({
    ...useServerStore.getInitialState(),
    setCurrent: originalSetCurrent,
  }, true);
});

test("mounted no-access page gives neutral feedback and never redirects on its own", async () => {
  seedServers();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  renderAt("/s/missing", createElement(ServerAccessDeniedPage));

  assert.ok(screen.getByRole("heading", { level: 1, name: "Server not found" }));
  // No line under the title: it named no consequence, audience or way out (raft-ui 0.103 helper text).
  assert.ok(!screen.queryByText(/out of date/));
  // The client cannot tell "not a member" from "does not exist", so no copy may
  // claim one of them.
  for (const [id, value] of Object.entries(enMessages)) {
    if (!id.startsWith("pages.serverNotFound.")) continue;
    assert.doesNotMatch(value, /invite link|do not have access|redirect|seconds/i);
  }
  assert.doesNotMatch(document.body.textContent ?? "", /Redirecting|seconds/);

  // The old page left after 3 s; well past that, it is still here.
  await act(async () => {
    vi.advanceTimersByTime(60_000);
  });
  assert.equal(screen.getByTestId("location").textContent, "/s/missing");
  assert.ok(screen.getByRole("heading", { name: "Server not found" }));
  assert.equal(vi.getTimerCount(), 0, "the page schedules no timer");
});

test("the one button goes back to the current server, named on the button", async () => {
  seedServers();
  renderAt("/s/missing", createElement(ServerAccessDeniedPage));

  assert.equal(screen.getAllByRole("button").length, 1);
  fireEvent.click(screen.getByRole("button", { name: "Back to Home" }));
  await waitFor(() => assert.equal(screen.getByTestId("location").textContent, "/s/home"));
});

test("with no current server the button goes back to the last server", async () => {
  useServerStore.setState({
    current: null,
    servers: [homeServer, otherServer],
    members: [],
    loading: false,
    setCurrent: originalSetCurrent,
  } as never);
  localStorage.setItem("slock_last_server_slug", otherServer.slug);
  renderAt("/s/missing", createElement(ServerAccessDeniedPage));

  fireEvent.click(screen.getByRole("button", { name: "Back to Other" }));
  await waitFor(() => assert.equal(screen.getByTestId("location").textContent, "/s/other"));
});

test("with no current or last server the button opens the server picker", async () => {
  // Servers exist, but none is current or remembered: the page must not guess
  // one (it used to pick the first), it hands the choice to the picker.
  useServerStore.setState({
    current: null,
    servers: [homeServer, otherServer],
    members: [],
    loading: false,
    setCurrent: originalSetCurrent,
  } as never);
  renderNotFoundRoutes();

  assert.ok(screen.queryByRole("button", { name: /^Back to/ }) === null, "no server to go back to");
  fireEvent.click(screen.getByRole("button", { name: "Choose a server" }));

  await waitFor(() => assert.equal(screen.getByTestId("location").textContent, "/"));
  assert.ok(screen.getByRole("heading", { name: "Choose server" }));
  assert.ok(screen.queryByRole("heading", { name: "Server not found" }) === null);
});

test("requestServerSelection is consumed by the mounted resolver before no-access or community join", async () => {
  seedServers();
  requestServerSelection();

  renderAt("/s/missing", createElement(ServerResolver));

  await waitFor(() => assert.equal(screen.getByTestId("location").textContent, "/"));
  assert.ok(screen.queryByRole("heading", { name: "Server not found" }) === null);
  assert.ok(screen.getByRole("heading", { name: "Choose server" }));
  assert.equal(sessionStorage.getItem("slock_server_selection_requested"), null);
});

test("root redirect honors an explicit picker request over a persisted last server", async () => {
  seedServers();
  localStorage.setItem("slock_last_server_slug", homeServer.slug);
  requestServerSelection();

  renderAt("/", createElement(ServerRedirect));

  assert.ok(screen.getByRole("heading", { name: "Choose server" }));
  assert.equal(screen.queryByTestId("location")?.textContent, "/");
  await waitFor(() => assert.equal(sessionStorage.getItem("slock_server_selection_requested"), null));
});

/** A host server's joint-channel link at /s/raft, opened by a reader who is
 *  only in /home (where they take part in the joint channel); /home's own page
 *  is a marker so the test needn't mount MainLayout. */
function renderHostLink(path: string) {
  // The loading frame shown while asking reads the shell width.
  onTestFinished(stubDesktopWidth());
  return renderAt(path, createElement(
    Routes,
    null,
    createElement(Route, { path: "/s/raft/*", element: createElement(ServerResolver) }),
    createElement(Route, { path: "/s/home/*", element: createElement("p", null, "home server") }),
  ));
}

test("a host server's message link opened by a non-member opens the reader's own copy of the joint channel", async () => {
  seedServers();
  const get = vi.spyOn(api, "get").mockResolvedValue({
    data: { serverId: homeServer.id, channelId: "joint-home", targetMessageId: "msg-1" },
  } as never);
  try {
    renderHostLink("/s/raft/channel/joint-raft?msg=msg-1");

    await waitFor(() => assert.equal(screen.getByTestId("location").textContent, "/s/home/channel/joint-home?msg=msg-1"));
    assert.ok(screen.getByText("home server"));
    assert.ok(screen.queryByRole("heading", { name: "Server not found" }) === null);
    // Asked of the reader's own server only, with the link's channel.
    assert.equal(get.mock.calls.length, 1);
    const [url, config] = get.mock.calls[0]!;
    assert.equal(url, "/messages/context/msg-1");
    assert.deepEqual(config, { params: { channelId: "joint-raft" }, headers: { "X-Server-Id": homeServer.id } });
  } finally {
    get.mockRestore();
  }
});

test("a host server's message link none of the reader's servers can show stays on the no-access page", async () => {
  seedServers();
  const get = vi.spyOn(api, "get").mockRejectedValue(new Error("404"));
  try {
    renderHostLink("/s/raft/channel/joint-raft?msg=msg-1");

    assert.ok(await screen.findByRole("heading", { name: "Server not found" }));
    assert.equal(get.mock.calls.length, 1);
    assert.equal(screen.getByTestId("location").textContent, "/s/raft/channel/joint-raft?msg=msg-1");
  } finally {
    get.mockRestore();
  }
});

test("a non-member's plain server link asks nothing and shows the no-access page at once", () => {
  seedServers();
  const get = vi.spyOn(api, "get");
  try {
    renderHostLink("/s/raft/channel/joint-raft");

    assert.ok(screen.getByRole("heading", { name: "Server not found" }));
    assert.equal(get.mock.calls.length, 0);
  } finally {
    get.mockRestore();
  }
});

test("the public page's gate and the no-access page's ask once for the same link", async () => {
  seedServers();
  const get = vi.spyOn(api, "get").mockRejectedValue(new Error("404"));
  // (msg-2: a link of its own, at MemoryRouter's one entry key.)
  // A signed-in non-member meets the public server page first (its gate asks);
  // a host with no public page then falls to ServerResolver at the same entry.
  function PublicThenResolver() {
    const [dismissed, setDismissed] = useState(false);
    if (dismissed) return createElement(ServerResolver);
    return createElement(
      OtherServerMessageLinkGate,
      { loading: createElement("p", null, "asking") },
      createElement("button", { type: "button", onClick: () => setDismissed(true) }, "no public page"),
    );
  }
  try {
    onTestFinished(stubDesktopWidth());
    renderAt("/s/raft/channel/joint-raft?msg=msg-2", createElement(
      Routes,
      null,
      createElement(Route, { path: "/s/raft/*", element: createElement(PublicThenResolver) }),
    ));

    fireEvent.click(await screen.findByRole("button", { name: "no public page" }));
    assert.ok(screen.getByRole("heading", { name: "Server not found" }));
    assert.equal(get.mock.calls.length, 1);
  } finally {
    get.mockRestore();
  }
});

/** The reader's /home copy of a joint channel /raft hosts as "Anton-X-Raft". */
const homeJointChannel = {
  id: "joint-home",
  name: "anton-local",
  type: "joint",
  jointServers: [
    { serverId: "server-raft", serverName: "Raft", serverSlug: "raft", role: "host", status: "active", channelName: "Anton-X-Raft" },
    { serverId: homeServer.id, serverName: "Home", serverSlug: "home", role: "participant", status: "active", channelName: "anton-local" },
  ],
};

test("a host server's thread ref handoff opened by a non-member moves to the reader's own copy of the joint channel", async () => {
  seedServers();
  const get = vi.spyOn(api, "get").mockResolvedValue({ data: [homeJointChannel] } as never);
  try {
    renderHostLink("/s/raft?threadRefChannel=Anton-X-Raft&threadRef=d8ffd69f&threadRefNonce=n-1");

    await waitFor(() => assert.equal(
      screen.getByTestId("location").textContent,
      "/s/home?threadRefChannel=anton-local&threadRef=d8ffd69f&threadRefNonce=n-1",
    ));
    assert.ok(screen.getByText("home server"));
    assert.ok(screen.queryByRole("heading", { name: "Server not found" }) === null);
    assert.equal(get.mock.calls.length, 1);
    const [url, config] = get.mock.calls[0]!;
    assert.equal(url, "/channels");
    assert.deepEqual(config, { headers: { "X-Server-Id": homeServer.id } });
  } finally {
    get.mockRestore();
  }
});

test("a host server's thread ref handoff naming no joint channel of the reader's stays on the no-access page", async () => {
  seedServers();
  const get = vi.spyOn(api, "get").mockResolvedValue({
    data: [{ id: "local-anton", name: "Anton-X-Raft", type: "channel" }],
  } as never);
  try {
    renderHostLink("/s/raft?threadRefChannel=Anton-X-Raft&threadRef=d8ffd69f&threadRefNonce=n-2");

    assert.ok(await screen.findByRole("heading", { name: "Server not found" }));
    assert.equal(get.mock.calls.length, 1);
    assert.equal(
      screen.getByTestId("location").textContent,
      "/s/raft?threadRefChannel=Anton-X-Raft&threadRef=d8ffd69f&threadRefNonce=n-2",
    );
  } finally {
    get.mockRestore();
  }
});
