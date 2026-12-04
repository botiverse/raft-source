import "./helpers/domSetup";
import "./helpers/installResizeObserver";

import assert from "node:assert/strict";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { MemoryRouter, Route, Router, Routes, useLocation } from "react-router-dom";
import type { Navigator } from "react-router-dom";
import { vi } from "vitest";

import api from "../src/api/client";
import { ServerRedirect, ServerResolver } from "../src/App";
import { PendingServerLayout } from "../src/components/layout/PendingServerLayout";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import type { Channel } from "../src/store/channelStore";
import { channelsTable, clearLocalTablesForUser, meTable, serversTable } from "../src/store/localTables";
import { useMessageStore } from "../src/store/messageStore";
import { LAST_SERVER_SLUG_STORAGE_KEY } from "../src/store/serverPersistenceRegistry";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

function fakeJwt(sub: string): string {
  const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" })).replace(/=+$/, "");
  const payload = btoa(JSON.stringify({ type: "access", sub, exp: Math.floor(Date.now() / 1000) + 3600 })).replace(/=+$/, "");
  return `${header}.${payload}.sig`;
}

const HOME_SERVER: Server = {
  id: "srv-p0-home",
  name: "Acme Lab",
  avatarUrl: null,
  slug: "acme-lab",
  ownerId: "u-p0-1",
  onboardingAgentId: null,
  hideHumansFromMembers: false,
  plan: "free",
  planDowngradedAt: null,
  role: "owner",
  createdAt: "2026-11-01T00:00:00.000Z",
};

const GENERAL_CHANNEL = {
  id: "ch-p0-general",
  serverId: HOME_SERVER.id,
  name: "general",
  type: "channel",
  joined: true,
  archivedAt: null,
  createdAt: "2026-11-01T00:00:00.000Z",
} as unknown as Channel;

const originalSetCurrent = useServerStore.getState().setCurrent;
const originalMatchMedia = window.matchMedia;

function LocationProbe() {
  const location = useLocation();
  return createElement("output", { "data-testid": "location" }, `${location.pathname}${location.search}`);
}

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: query.includes("min-width: 768px"),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.matchMedia = originalMatchMedia;
  localStorage.clear();
  sessionStorage.clear();
  clearLocalTablesForUser("u-p0-1");
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useServerStore.setState({ ...useServerStore.getInitialState(), setCurrent: originalSetCurrent }, true);
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useMessageStore.setState(useMessageStore.getInitialState(), true);
});

test("PendingServerLayout displays local-only server and channel rows during /auth/me wait with zero writes, zero network calls, and zero auth user", () => {
  const token = fakeJwt("u-p0-1");
  localStorage.setItem("slock_access_token", token);
  localStorage.setItem(LAST_SERVER_SLUG_STORAGE_KEY, HOME_SERVER.slug);
  meTable.hydrate({ userId: "u-p0-1" }, [{ id: "u-p0-1", name: "alice", displayName: "Alice", avatarUrl: null } as never]);
  serversTable.hydrate({ userId: "u-p0-1" }, [HOME_SERVER]);
  channelsTable.hydrate({ userId: "u-p0-1", serverId: HOME_SERVER.id }, [GENERAL_CHANNEL]);

  useAuthStore.setState({ user: null, accessToken: token, initialized: false } as never);
  useServerStore.setState({ current: null, servers: [], loading: true } as never);

  const getSpy = vi.spyOn(api, "get");
  const postSpy = vi.spyOn(api, "post");
  const putSpy = vi.spyOn(api, "put");
  const patchSpy = vi.spyOn(api, "patch");
  const deleteSpy = vi.spyOn(api, "delete");

  render(
    createElement(
      TestIntlProvider,
      null,
      createElement(
        MemoryRouter,
        { initialEntries: ["/"] },
        createElement(PendingServerLayout),
      ),
    ),
  );

  // Local channel rows & server title render display-only (whole shell inert); no Offline notice shown during online boot.
  const shellRoot = document.querySelector("[data-slot='app-shell-root']");
  assert.ok(shellRoot?.hasAttribute("inert"), "entire pending shell root is inert (zero clickable write controls)");
  assert.ok(screen.getByTestId("desktop-workspace-trigger").textContent?.includes("Acme Lab"), "local server title shown in top bar");
  const channelList = screen.getByTestId("offline-sidebar-channels");
  assert.ok(channelList.textContent?.includes("general"), "local channel row shown during /auth/me wait");
  assert.ok(screen.queryByTestId("offline-messages-notice") === null, "online boot keeps loading frame, never Offline notice");
  assert.ok(screen.getByTestId("pending-server-layout") !== null, "pending shell frame mounted");

  // Strict security & privacy boundaries: zero network calls, zero writes, zero auth user / current server mutation.
  assert.equal(getSpy.mock.calls.length, 0);
  assert.equal(postSpy.mock.calls.length, 0);
  assert.equal(putSpy.mock.calls.length, 0);
  assert.equal(patchSpy.mock.calls.length, 0);
  assert.equal(deleteSpy.mock.calls.length, 0);
  assert.equal(useAuthStore.getState().user, null);
  assert.equal(useServerStore.getState().current, null);
});

test("ServerRedirect sets confirmed server synchronously before navigating, skipping PendingServerLayout #2", async () => {
  localStorage.setItem(LAST_SERVER_SLUG_STORAGE_KEY, HOME_SERVER.slug);
  localStorage.setItem(`slock:place:v1:${HOME_SERVER.slug}`, JSON.stringify({
    tab: "chat",
    places: { chat: `/s/${HOME_SERVER.slug}/channel/${GENERAL_CHANNEL.id}` },
  }));

  useAuthStore.setState({
    user: { id: "u-p0-1", name: "alice", displayName: "Alice", email: "a@example.com", emailVerified: true },
    initialized: true,
  } as never);
  const setCurrentSpy = vi.fn((server: Server) => {
    useServerStore.setState({ current: server });
  });
  useServerStore.setState({
    current: null,
    servers: [HOME_SERVER],
    loading: false,
    setCurrent: setCurrentSpy,
  } as never);
  vi.spyOn(api, "get").mockResolvedValue({ data: { messages: [] } } as never);

  let currentOnRouteEntry: string | null = null;
  function ProbeServerTarget() {
    currentOnRouteEntry = useServerStore.getState().current?.id ?? null;
    return createElement("div", { "data-testid": "server-route-landed" }, currentOnRouteEntry ?? "none");
  }

  render(
    createElement(
      TestIntlProvider,
      null,
      createElement(
        MemoryRouter,
        { initialEntries: ["/"] },
        createElement(
          Routes,
          null,
          createElement(Route, { path: "/s/:serverSlug/*", element: createElement(ProbeServerTarget) }),
          createElement(Route, { path: "*", element: createElement(ServerRedirect) }),
        ),
        createElement(LocationProbe),
      ),
    ),
  );

  await waitFor(() => {
    assert.equal(screen.getByTestId("location").textContent, `/s/${HOME_SERVER.slug}/channel/${GENERAL_CHANNEL.id}`);
  });
  assert.equal(setCurrentSpy.mock.calls.length, 1, "setCurrent called once after servers confirmed");
  assert.equal(currentOnRouteEntry, HOME_SERVER.id, "server is ALREADY current on first ServerResolver render — zero PendingServerLayout #2");
});

test("ServerRedirect and ServerResolver never call setCurrent while servers are still loading", () => {
  localStorage.setItem(LAST_SERVER_SLUG_STORAGE_KEY, HOME_SERVER.slug);
  const setCurrentSpy = vi.fn();
  useServerStore.setState({
    current: null,
    servers: [],
    loading: true,
    setCurrent: setCurrentSpy,
  } as never);

  act(() => {
    render(
      createElement(
        TestIntlProvider,
        null,
        createElement(
          MemoryRouter,
          { initialEntries: ["/"] },
          createElement(ServerRedirect),
        ),
      ),
    );
  });

  assert.equal(setCurrentSpy.mock.calls.length, 0);
  assert.ok(screen.getByTestId("pending-server-layout") !== null);

  cleanup();
  act(() => {
    render(
      createElement(
        TestIntlProvider,
        null,
        createElement(
          MemoryRouter,
          { initialEntries: [`/s/${HOME_SERVER.slug}/channel/${GENERAL_CHANNEL.id}`] },
          createElement(Routes, null, createElement(Route, { path: "/s/:serverSlug/*", element: createElement(ServerResolver) })),
        ),
      ),
    );
  });
  assert.equal(setCurrentSpy.mock.calls.length, 0);
});

test("PendingServerLayout keeps offline mode isolated and never leaks local tables when signed out", () => {
  meTable.hydrate({ userId: "u-p0-1" }, [{ id: "u-p0-1", name: "alice", displayName: "Alice", avatarUrl: null } as never]);
  serversTable.hydrate({ userId: "u-p0-1" }, [HOME_SERVER]);
  channelsTable.hydrate({ userId: "u-p0-1", serverId: HOME_SERVER.id }, [GENERAL_CHANNEL]);
  localStorage.setItem(LAST_SERVER_SLUG_STORAGE_KEY, HOME_SERVER.slug);
  // Signed out / expired session cleared: no access token in storage.
  localStorage.removeItem("slock_access_token");

  render(
    createElement(
      TestIntlProvider,
      null,
      createElement(
        MemoryRouter,
        { initialEntries: ["/"] },
        createElement(PendingServerLayout),
      ),
    ),
  );
  assert.ok(!screen.getByTestId("desktop-workspace-trigger").textContent?.includes("Acme Lab"), "no local server leaked without stored session");
  assert.ok(screen.queryByTestId("offline-sidebar-channels") === null, "no local channels leaked without stored session");

  cleanup();
  const offlineServer: Server = { ...HOME_SERVER, id: "srv-offline", name: "Offline Box", slug: "offline-box" };
  const offlineChannel = { ...GENERAL_CHANNEL, id: "ch-offline", serverId: offlineServer.id, name: "offline-ch" } as unknown as Channel;
  render(
    createElement(
      TestIntlProvider,
      null,
      createElement(
        MemoryRouter,
        { initialEntries: ["/"] },
        createElement(PendingServerLayout, { offline: { server: offlineServer, channels: [offlineChannel] } }),
      ),
    ),
  );
  assert.ok(screen.getByTestId("desktop-workspace-trigger").textContent?.includes("Offline Box"), "offline server shown cleanly");
  assert.ok(screen.getByTestId("offline-sidebar-channels").textContent?.includes("offline-ch"), "offline channels preserved");
  assert.ok(screen.getByTestId("offline-messages-notice") !== null, "offline notice preserved");
});

test("PendingServerLayout names the server a switch made current at the click while the router still renders the old URL", () => {
  // navigation/serverSwitch.ts makes the destination current right after the
  // history entry is pushed; ServerResolver's render of the old URL then holds
  // the pending frame until the router renders the new one. Its top bar must
  // name the destination, not flash a skeleton (that moved the workspace strip:
  // desktop render smoke, "avatars moved when switching").
  const beta: Server = { ...HOME_SERVER, id: "srv-p0-beta", name: "Beta Works", slug: "beta-works" };
  useServerStore.setState({ servers: [HOME_SERVER, beta], current: beta, loading: false } as never);
  const shell = (live: string) => createElement(
    TestIntlProvider,
    null,
    createElement(
      Router,
      { location: "/s/acme-lab/channel/general", navigator: { location: { pathname: live } } as unknown as Navigator },
      createElement(PendingServerLayout),
    ),
  );

  render(shell("/s/beta-works/channel/general"));
  assert.ok(screen.getByTestId("desktop-workspace-trigger").textContent?.includes("Beta Works"), "the destination named while its URL is still to render");

  cleanup();
  render(shell("/s/acme-lab/channel/general"));
  assert.ok(!screen.getByTestId("desktop-workspace-trigger").textContent?.includes("Beta Works"), "a current server neither URL opens stays a skeleton");
});
