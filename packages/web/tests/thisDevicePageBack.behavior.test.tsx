import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

import { ThisDevicePanel } from "../src/components/machine/localComputer/ThisDevicePanel";
import { ThisDeviceSetupFlow } from "../src/components/machine/localComputer/AddThisDeviceFlow";
import { LISTING_STALL_MS } from "../src/components/machine/localComputer/addThisComputerStore";
import { ENABLE_PROGRESS_START, completeEnableProgress } from "../src/components/machine/localComputer/addThisDeviceChoice";
import type { LocalComputerHost } from "../src/components/machine/localComputer/useLocalComputerHost";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";
import { stubDesktopWidth } from "./helpers/desktopWidth";
import { renderWithIntl } from "./helpers/intl";

// cindyz (Raft Desktop, macOS): This Mac, while it is not one of the server's
// computers, is the standalone /computers/this-device page. No side panel
// hosts it, so on desktop it is a page of its own and needs Back to the
// Computers list there too (Raft DS › Navigation: a full page has only
// Back), not only on a phone. Assertions compare strings / booleans only.

vi.mock("../src/components/machine/localComputer/useLocalComputerHost", () => ({
  useLocalComputerHost: () => ({ ready: true, self: { deviceKind: "mac", machineId: null } }),
}));
vi.mock("../src/components/machine/localComputer/ThisDeviceSections", () => ({
  ThisDeviceSections: () => <div data-testid="this-device-sections" />,
}));

const initialServerState = useServerStore.getState();

const server: Server = {
  id: "server-1",
  name: "Acme",
  avatarUrl: null,
  slug: "acme",
  ownerId: "user-1",
  onboardingAgentId: null,
  hideHumansFromMembers: false,
  plan: "free",
  planDowngradedAt: null,
  role: "owner",
  createdAt: "2026-08-08T00:00:00.000Z",
};

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="location">{`${location.pathname}${location.search}`}</span>;
}

function mountThisDevicePage() {
  useServerStore.setState({ current: server, members: [] });
  return renderWithIntl(
    <MemoryRouter initialEntries={["/s/acme/computers/this-device"]}>
      <Routes>
        <Route path="/s/:slug/computers/this-device" element={<ThisDevicePanel />} />
        <Route path="/s/:slug/computers" element={<span data-testid="computers-page" />} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>,
  );
}

/** Whether the Back is hidden from the md breakpoint on (shown on a phone only). */
function backHiddenOnDesktop(): boolean {
  return screen.getByTestId("machine-mobile-back").className.split(/\s+/).includes("md:hidden");
}

let restoreWidth: (() => void) | null = null;

afterEach(() => {
  cleanup();
  restoreWidth?.();
  restoreWidth = null;
  useServerStore.setState(initialServerState, true);
  vi.useRealTimers();
});

test("desktop: the This Mac page has Back, which goes to the Computers list when opened directly", async () => {
  restoreWidth = stubDesktopWidth();
  mountThisDevicePage();
  assert.equal(screen.getByTestId("machine-panel-header").querySelector("h2")?.textContent, "This Mac");
  assert.equal(backHiddenOnDesktop(), false);
  // No side panel: no ×.
  assert.equal(screen.queryByTestId("machine-panel-close") === null, true);
  fireEvent.click(screen.getByTestId("machine-mobile-back"));
  await waitFor(() => assert.equal(screen.getByTestId("location").textContent, "/s/acme/computers"));
  assert.equal(screen.queryByTestId("computers-page") !== null, true);
});

test("phone: Back on the This Mac page, opened directly, still goes to the Computers list", async () => {
  mountThisDevicePage();
  fireEvent.click(screen.getByTestId("machine-mobile-back"));
  await waitFor(() => assert.equal(screen.getByTestId("location").textContent, "/s/acme/computers"));
});

// --- Add This Mac setup flow (same This device surface; kept in this file, DOM test file ceiling) ---

// #214: Add This Mac's last step, as the person sees it. Attached to the
// server under another Raft account: a notice that says so, with Disconnect
// and add for this account, never "Waiting for <server> to list this Mac…".
// Any other wait to be listed says what to check once it has lasted a while.
// Assertions compare strings / booleans only.

const flags = (patch: Partial<{ awaitingListing: boolean; otherAccountHere: boolean }>) => ({
  notAttachedHere: true, updateAvailable: false, diagnosticsFailed: false, awaitingListing: false, otherAccountHere: false, serviceRunning: true, ...patch,
});

function setupHost(patch: Partial<{ awaitingListing: boolean; otherAccountHere: boolean }>, detach = true): LocalComputerHost {
  return {
    ready: true,
    self: { deviceKind: "mac", machineId: null, state: { kind: "running", flags: flags(patch), controllable: true, problem: false }, servers: [], host: null },
    bridge: { onEnableProgress: () => () => {}, openComputerLogs: async () => {} },
    detach: detach ? async () => {} : null,
    retryRead: async () => {},
  } as unknown as LocalComputerHost;
}

const READY = { phase: "ready" as const, progress: { ...completeEnableProgress(ENABLE_PROGRESS_START), online: { state: "wait" as const } }, error: null };

const OTHER_ACCOUNT = { ...READY, phase: "other-account" as const, progress: ENABLE_PROGRESS_START };

function mountSetup(h: LocalComputerHost, onDisconnect = () => {}, setup: typeof READY | typeof OTHER_ACCOUNT = READY) {
  return renderWithIntl(
    <ThisDeviceSetupFlow
      host={h}
      setup={setup}
      onRun={() => {}}
      onDisconnectOtherAccount={onDisconnect}
      serverName="Acme"
      onFinish={() => {}}
      onCancel={() => {}}
      presentation="inline"
    />,
  );
}

test("attached under another Raft account: says so and offers Disconnect and add, not the endless wait", () => {
  let disconnected = 0;
  mountSetup(setupHost({ otherAccountHere: true }), () => { disconnected += 1; }, OTHER_ACCOUNT);
  assert.equal(screen.queryByTestId("add-this-device-awaiting-listing") === null, true);
  const notice = screen.getByTestId("add-this-device-other-account").textContent ?? "";
  assert.equal(notice.includes("This Mac is connected to Acme under another Raft account"), true);
  fireEvent.click(screen.getByTestId("add-this-device-disconnect-other-account"));
  assert.equal(disconnected, 1);
});

test("without detach on this shell: says so and how, with no button that cannot run", () => {
  mountSetup(setupHost({ otherAccountHere: true }, false), () => {}, OTHER_ACCOUNT);
  const notice = screen.getByTestId("add-this-device-other-account").textContent ?? "";
  assert.equal(notice.includes("remove it from Acme's Computers page"), true);
  assert.equal(screen.queryByTestId("add-this-device-disconnect-other-account") === null, true);
});

test("waiting to be listed: after a while it says what to check", () => {
  vi.useFakeTimers();
  mountSetup(setupHost({ awaitingListing: true, otherAccountHere: false }));
  assert.equal((screen.getByTestId("add-this-device-awaiting-listing").textContent ?? "").includes("Waiting for Acme"), true);
  assert.equal(screen.queryByTestId("add-this-device-listing-stalled") === null, true);
  act(() => { vi.advanceTimersByTime(LISTING_STALL_MS); });
  const hint = screen.getByTestId("add-this-device-listing-stalled").textContent ?? "";
  assert.equal(hint.includes("under another Raft account"), true);
  assert.equal(screen.queryByTestId("add-this-device-stalled-retry") !== null, true);
});
