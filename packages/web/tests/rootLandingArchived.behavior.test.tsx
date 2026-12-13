import assert from "node:assert/strict";
import "./helpers/installResizeObserver";
import { cleanup, render, waitFor } from "@testing-library/react";
import { BrowserRouter } from "react-router-dom";
import { __testInternals } from "../src/components/layout/MainLayout";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

// No realtime connection in a unit test: MainLayout's bridge gets an inert socket.
vi.mock("../src/api/socket", () => {
  const inert: object = new Proxy({}, {
    get: (_target, prop) => {
      if (prop === "connected" || prop === "active") return false;
      if (prop === "then" || typeof prop === "symbol") return undefined;
      if (prop === "id") return undefined;
      if (prop === "io") return inert;
      return () => inert;
    },
  });
  return {
    getSocket: () => inert,
    connectSocket() {},
    disconnectSocket() {},
    resetSocket() {},
    reconnectSocket() {},
    ensureSocketConnected() {},
    isSocketConnected: () => false,
    onSocketCreated: () => () => {},
    updateSocketAuthFromStorage() {},
  };
});

// Task #643: on a new device (nothing remembered for the root) a desktop opens
// /s/<slug> and DefaultRoute redirects to the first channel of the list, which
// is read with archived channels included. An existing member's oldest channel
// is often their onboarding channel, archived once onboarding is over.

const BASE = "/s/acme";
const DefaultRoute = __testInternals.DefaultRoute;
const originalMatchMedia = window.matchMedia;

afterEach(() => {
  cleanup();
  window.matchMedia = originalMatchMedia;
  useServerStore.setState(useServerStore.getInitialState(), true);
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

function desktopRootLanding(channels: Array<{ id: string; name: string; archivedAt: string | null }>) {
  window.matchMedia = ((query: string) => ({
    matches: true, media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  useServerStore.setState({ current: { id: "s1", slug: "acme", name: "Acme", role: "member" } } as never);
  useChannelStore.setState({
    channels: channels.map((channel) => ({ ...channel, serverId: "s1", type: "private", joined: true })),
    loading: false,
  } as never);
  window.history.replaceState(null, "", BASE);
  render(<TestIntlProvider><BrowserRouter><DefaultRoute /></BrowserRouter></TestIntlProvider>);
}

test("an existing member's archived onboarding channel is skipped: the root lands on the next channel", async () => {
  desktopRootLanding([
    { id: "onboarding", name: "onboarding-artea", archivedAt: "2026-10-20T08:00:00.000Z" },
    { id: "general", name: "general", archivedAt: null },
  ]);
  await waitFor(() => assert.equal(window.location.pathname, `${BASE}/channel/general`));
});

test("a new member's active onboarding channel still opens", async () => {
  desktopRootLanding([
    { id: "onboarding", name: "onboarding-newbie", archivedAt: null },
    { id: "general", name: "general", archivedAt: null },
  ]);
  await waitFor(() => assert.equal(window.location.pathname, `${BASE}/channel/onboarding`));
});

function phoneLanding(path: string) {
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  useServerStore.setState({ current: { id: "s1", slug: "acme", name: "Acme", role: "member" } } as never);
  useChannelStore.setState({
    channels: [{ id: "general", name: "general", archivedAt: null, serverId: "s1", type: "private", joined: true }],
    loading: false,
  } as never);
  window.history.replaceState(null, "", path);
  render(<TestIntlProvider><BrowserRouter><DefaultRoute /></BrowserRouter></TestIntlProvider>);
}

test("a phone keeps the server's root on its channel list, but a removed page's old link (/assistant) falls back to the default channel", async () => {
  phoneLanding(BASE);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(window.location.pathname, BASE, "the root stays: the channel list is the page");
  cleanup();
  phoneLanding(`${BASE}/assistant`);
  await waitFor(() => assert.equal(window.location.pathname, `${BASE}/channel/general`));
});
