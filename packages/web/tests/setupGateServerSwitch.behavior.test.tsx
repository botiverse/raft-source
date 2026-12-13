import assert from "node:assert/strict";
import "./helpers/domSetup";
import "./helpers/installResizeObserver";
import { act } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BrowserRouter, Route, Routes, useLocation } from "react-router-dom";
import api from "../src/api/client";
import { ServerResolver, ServerSelectionPage } from "../src/App";
import { HostIntegration } from "../src/host/hostCommands";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { AppThemeProvider } from "../src/theme/AppThemeProvider";
import { TestIntlProvider } from "./helpers/intl";

// Setup's "Switch server" (SetupSessionFooter) leaves the server: it clears the
// current one and goes to /servers. The real ServerResolver and MainLayout,
// with the real setup gate, from the "Connect a computer" step of a new server.
// The old URL's render (the router renders /servers in a transition) used to
// make the server being left current again, so the picker took it for this
// page's own: on Raft Desktop's window page (one page per server) the pick was
// handed to another page and this one went back to the setup step it had left.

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

// The picker: one button per server, handing it to the page's onSelect.
vi.mock("../src/pages/landingPages", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/pages/landingPages")>();
  const { useServerStore: store } = await import("../src/store/serverStore");
  function Picker({ onSelect }: { onSelect: (server: Server) => void }) {
    const servers = store((s) => s.servers);
    return <div>{servers.map((s) => <button key={s.id} type="button" onClick={() => onSelect(s)}>{`pick ${s.slug}`}</button>)}</div>;
  }
  const load = Object.assign(async () => ({ default: Picker }), { preload: async () => ({ default: Picker }) });
  return { ...actual, loadServerSelector: load };
});

const MID_SETUP = {
  surface: "computer_runtime",
  phase: "in_progress",
  currentStep: "computer_runtime",
  blocksChat: true,
  allowedExits: ["return_to_server"],
  sideEffectState: { transitions: "enabled", completion: "disabled" },
  gateReason: "runtime_checking",
  computerStatus: "offline",
  runtimeStatus: "unknown",
  postSetup: { surveyPending: false, upgradePending: false, handoffPending: false },
};
const COMPLETE = { ...MID_SETUP, surface: "complete", phase: "complete", currentStep: null, blocksChat: false, gateReason: "setup_complete" };

const fresh = { id: "s-fresh", slug: "fresh", name: "Fresh", role: "owner" } as Server;
const done = { id: "s-done", slug: "done", name: "Done", role: "owner" } as Server;
const originalGet = api.get.bind(api);

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

type Bridge = { activated: string[]; reported: Array<string | null> };

function installWindowPage(): Bridge {
  const bridge: Bridge = { activated: [], reported: [] };
  (window as unknown as { raftDesktop?: unknown }).raftDesktop = {
    isDesktop: true,
    serverViews: {
      // The window's own page: it switches in place while it has no server.
      serverId: null,
      reportRootServer: (id: string | null) => bridge.reported.push(id),
      activate: async (id: string) => {
        bridge.activated.push(id);
        return true;
      },
      signedOut: () => {},
      onNavigate: () => () => {},
    },
  };
  return bridge;
}

function openSetupStep() {
  api.get = (async (url: string) => {
    if (url === `/servers/${fresh.id}/setup-projection`) return { data: MID_SETUP };
    if (url === `/servers/${done.id}/setup-projection`) return { data: COMPLETE };
    return new Promise(() => {});
  }) as typeof api.get;
  useAuthStore.setState({ user: { id: "u1", name: "Nova", email: "nova@example.com", emailVerified: true } as never, initialized: true, loading: false } as never);
  window.history.replaceState(null, "", `/s/${fresh.slug}`);
  useServerStore.setState({
    servers: [fresh, done],
    current: fresh,
    loading: false,
    loadMembers: async () => {},
    loadSidebarOrder: async () => {},
    loadSettings: async () => null,
  } as never);
  render(
    <BrowserRouter>
      <TestIntlProvider>
        <AppThemeProvider>
          <HostIntegration />
          <Where />
          <Routes>
            <Route path="/servers" element={<ServerSelectionPage />} />
            <Route path="/s/:serverSlug/*" element={<ServerResolver />} />
          </Routes>
        </AppThemeProvider>
      </TestIntlProvider>
    </BrowserRouter>,
  );
}

async function switchServerToDone() {
  fireEvent.click(await screen.findByTestId("setup-switch-server", undefined, { timeout: 5000 }));
  const pick = await screen.findByText(`pick ${done.slug}`);
  assert.equal(screen.getByTestId("where").textContent, "/servers");
  assert.equal(useServerStore.getState().current, null, "the server being left stays left");
  fireEvent.click(pick);
  await waitFor(() => assert.equal(screen.getByTestId("where").textContent, `/s/${done.slug}`));
  assert.equal(useServerStore.getState().current?.id, done.id);
  // The new server's gate has read its (finished) setup: no step over it.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
  assert.ok(screen.queryByTestId("setup-switch-server") === null, "no setup step over the finished server");
}

afterEach(() => {
  cleanup();
  delete (window as unknown as { raftDesktop?: unknown }).raftDesktop;
  api.get = originalGet;
  useServerStore.setState(useServerStore.getInitialState(), true);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

test("Switch server from the setup step, then a finished server: that server shows", async () => {
  openSetupStep();
  await switchServerToDone();
});

test("on Raft Desktop's window page, the pick switches that page in place instead of going back to the setup step", async () => {
  const bridge = installWindowPage();
  openSetupStep();
  await switchServerToDone();
  assert.deepEqual(bridge.activated, [], "not handed to another server's page");
  assert.equal(bridge.reported.at(-1), done.id, "the window's page says it shows the picked server");
  assert.ok(!bridge.reported.slice(bridge.reported.indexOf(null)).includes(fresh.id), "the server left is not taken back");
});
