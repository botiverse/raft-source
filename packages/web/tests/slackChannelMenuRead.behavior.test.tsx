import "./helpers/domSetup";

// #triage:#587 site 11: the Slack channel menu (setup wizard's channel step,
// and channel details › Connect to Slack) has no Refresh. The list is read
// when the menu opens and when the person comes back to the tab, at most once
// a minute per tab (shared with the health notices). Inside the minute the
// menu shows the list read last. While a read is out the menu says "Reading
// Slack channels…" at its top; a failure says so with Retry, over the last list.
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, test, vi } from "vitest";
import SlackBridgeSetupWizard from "../src/components/settings/SlackBridgeSetupWizard";
import { ChannelSlackBridgeField } from "../src/components/channel/ChannelSlackBridgeField";
import type { SlackBridgeEditor } from "../src/components/channel/ChannelSlackBridgeField";
import type {
  SlackBridgeProvisioningProvider,
  SlackBridgeProvisioningView,
  SlackBridgeSetupSnapshot,
} from "../src/components/settings/slackBridgeProvisioning";
import { noteSlackBridgeRead, resetSlackBridgeReadFloorForTests, SLACK_BRIDGE_READ_FLOOR_MS } from "../src/components/settings/slackBridgeReadFloor";
import { renderWithIntl, TestIntlProvider } from "./helpers/intl";

type SlackChannel = SlackBridgeSetupSnapshot["slackChannels"][number];

const general: SlackChannel = { id: "slack-1", name: "general", isMember: true };
const designOut: SlackChannel = { id: "slack-2", name: "design", isMember: false };
const designIn: SlackChannel = { id: "slack-2", name: "design", isMember: true };

function channelsStep(slackChannels: SlackChannel[]): SlackBridgeProvisioningView {
  return {
    kind: "ready",
    snapshot: {
      stage: "channels",
      workspaceName: "Acme",
      raftChannels: [{ id: "raft-1", name: "general" }, { id: "raft-2", name: "design" }],
      slackChannels,
      channelPairs: [],
      preflight: null,
      rawHealth: null,
    },
  };
}

function provider(load: () => Promise<SlackBridgeProvisioningView>): SlackBridgeProvisioningProvider & { load: ReturnType<typeof vi.fn> } {
  const unused = () => Promise.reject(new Error("unused"));
  return { load: vi.fn(load), connect: unused, beginOAuth: unused, saveChannelPairs: unused, runPreflight: unused, enable: unused };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-11-23T10:00:00Z") });
  resetSlackBridgeReadFloorForTests();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function tick(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

const slackInput = () => screen.getByRole("combobox", { name: "Slack channel" });

async function openSlackMenu() {
  const input = slackInput();
  input.focus();
  fireEvent.keyDown(input, { key: "ArrowDown" });
  await tick();
}

async function closeMenu() {
  fireEvent.keyDown(slackInput(), { key: "Escape" });
  await tick();
}

const failure = () => screen.queryByTestId("slack-channels-read-failed");

test("wizard: no Refresh, and the help no longer says to come back and click it", async () => {
  const p = provider(() => Promise.resolve(channelsStep([general])));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  assert.ok(screen.queryByRole("button", { name: "Refresh" }) === null);
  assert.ok(screen.getByTestId("slack-bridge-channel-membership-hint").textContent?.includes("Then return here") === false);
});

test("wizard: opening the menu inside the minute reads nothing; after it, one read with the menu saying so", async () => {
  let answer: (view: SlackBridgeProvisioningView) => void = () => {};
  const p = provider(() => Promise.resolve(channelsStep([general, designOut])));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  await openSlackMenu();
  assert.equal(p.load.mock.calls.length, 1);
  await closeMenu();
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  p.load.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  await openSlackMenu();
  assert.equal(p.load.mock.calls.length, 2);
  assert.ok(screen.getByText(/Reading Slack channels…/));
  answer(channelsStep([general, designIn]));
  await tick();
  assert.ok(screen.queryByText(/Reading Slack channels…/) === null);
  assert.ok(screen.getByRole("option", { name: "#design" }));
});

test("wizard: the menu's read keeps the pairs being chosen", async () => {
  const p = provider(() => Promise.resolve(channelsStep([general])));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  await tick();
  const pairCount = () => document.querySelectorAll('ul[aria-label="Selected channel pairs"] > li').length;
  assert.equal(pairCount(), 1);
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  p.load.mockImplementation(() => Promise.resolve(channelsStep([general, designIn])));
  await openSlackMenu();
  assert.equal(p.load.mock.calls.length, 2);
  assert.equal(pairCount(), 1);
});

test("wizard: a quick return reads once when the minute is up, never on a timer after that", async () => {
  const p = provider(() => Promise.resolve(channelsStep([general])));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  fireEvent(document, new window.Event("visibilitychange"));
  await tick();
  assert.equal(p.load.mock.calls.length, 1);
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  assert.equal(p.load.mock.calls.length, 2);
  await tick(60 * 60_000);
  assert.equal(p.load.mock.calls.length, 2);
  fireEvent(document, new window.Event("visibilitychange"));
  await tick();
  assert.equal(p.load.mock.calls.length, 3);
});

test("wizard: a menu opened inside the minute and still open reads when the minute is up", async () => {
  const p = provider(() => Promise.resolve(channelsStep([general, designOut])));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  await tick(20_000);
  await openSlackMenu();
  assert.equal(p.load.mock.calls.length, 1);
  p.load.mockImplementation(() => Promise.resolve(channelsStep([general, designIn])));
  await tick(40_000);
  assert.equal(p.load.mock.calls.length, 2);
  assert.ok(screen.getByRole("option", { name: "#design" }));
});

test("wizard: a deferred read waits again if the minute restarted meanwhile", async () => {
  const p = provider(() => Promise.resolve(channelsStep([general])));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  await tick(40_000);
  await openSlackMenu();
  await tick(10_000);
  // Another Slack call in this tab (a health check, the person's request).
  noteSlackBridgeRead();
  await tick(10_000);
  assert.equal(p.load.mock.calls.length, 1);
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  assert.equal(p.load.mock.calls.length, 2);
});

test("wizard: a menu opened and closed inside the minute, then a return, still reads when the minute is up", async () => {
  const p = provider(() => Promise.resolve(channelsStep([general])));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  await tick(10_000);
  await openSlackMenu();
  await closeMenu();
  await tick(20_000);
  fireEvent(document, new window.Event("visibilitychange"));
  await tick(30_000);
  assert.equal(p.load.mock.calls.length, 2);
});

test("wizard: no read while the person's save is out", async () => {
  const p = provider(() => Promise.resolve(channelsStep([general])));
  p.saveChannelPairs = vi.fn(() => new Promise<SlackBridgeProvisioningView>(() => {}));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.click(screen.getByRole("button", { name: "Save mappings and enable" }));
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  fireEvent(document, new window.Event("visibilitychange"));
  await tick();
  assert.equal(p.load.mock.calls.length, 1);
});

test("wizard: a failed read for an opened menu shows Retry over the last list; Retry waits out the minute", async () => {
  const p = provider(() => Promise.resolve(channelsStep([general])));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  p.load.mockImplementation(() => Promise.reject(new Error("rate limited")));
  await openSlackMenu();
  assert.ok(failure());
  assert.ok(screen.getByRole("option", { name: "#general" }));
  await closeMenu();
  p.load.mockImplementation(() => Promise.resolve(channelsStep([general, designIn])));
  fireEvent.click(within(failure()!).getByRole("button", { name: "Retry" }));
  await tick(30_000);
  assert.equal(p.load.mock.calls.length, 2);
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  assert.equal(p.load.mock.calls.length, 3);
  assert.ok(failure() === null);
});

test("wizard: the failure is polite, the field points at it, and focus returns to the field when Retry works", async () => {
  const p = provider(() => Promise.resolve(channelsStep([general])));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  p.load.mockImplementation(() => Promise.reject(new Error("rate limited")));
  await openSlackMenu();
  await closeMenu();
  const banner = failure()!;
  assert.equal(banner.getAttribute("role"), "status");
  assert.equal(slackInput().getAttribute("aria-describedby"), banner.id);
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  p.load.mockImplementation(() => Promise.resolve(channelsStep([general])));
  const retry = within(banner).getByRole("button", { name: "Retry" });
  act(() => { retry.focus(); });
  fireEvent.click(retry);
  await tick();
  assert.ok(failure() === null);
  assert.ok(document.activeElement === slackInput(), "focus back on the Slack channel field");
});

test("wizard: a failed read on return to the tab says nothing", async () => {
  const p = provider(() => Promise.resolve(channelsStep([general])));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  p.load.mockImplementation(() => Promise.reject(new Error("rate limited")));
  fireEvent(document, new window.Event("visibilitychange"));
  await tick();
  assert.equal(p.load.mock.calls.length, 2);
  assert.ok(failure() === null);
});

function editor(refresh: () => Promise<void>, slackChannels: SlackChannel[] = [general]): SlackBridgeEditor {
  return {
    snapshot: { ...channelsStep(slackChannels).snapshot, stage: "health" },
    selectedSlackChannelId: "",
    setSelectedSlackChannelId: () => {},
    available: true,
    apply: () => Promise.resolve(),
    refresh,
    currentPair: null,
  };
}

test("channel details: no Refresh; opening the menu reads (once a minute), a failure shows Retry", async () => {
  // The editor's refresh reads through readSlackBridge, which starts the floor.
  const refresh = vi.fn(() => { noteSlackBridgeRead(); return Promise.resolve(); });
  const { rerender } = renderWithIntl(<ChannelSlackBridgeField editor={editor(refresh)} bare />);
  assert.ok(screen.queryByRole("button", { name: "Refresh" }) === null);
  await openSlackMenu();
  assert.equal(refresh.mock.calls.length, 1);
  await closeMenu();
  await openSlackMenu();
  assert.equal(refresh.mock.calls.length, 1);
  await closeMenu();
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  const failing = vi.fn(() => { noteSlackBridgeRead(); return Promise.reject(new Error("offline")); });
  rerender(<TestIntlProvider><ChannelSlackBridgeField editor={editor(failing)} bare /></TestIntlProvider>);
  await openSlackMenu();
  assert.equal(failing.mock.calls.length, 1);
  assert.ok(failure());
  await closeMenu();
  // The field turned off (the dialog submitting) and back: the old failure is gone.
  rerender(<TestIntlProvider><ChannelSlackBridgeField editor={editor(failing)} bare disabled /></TestIntlProvider>);
  await tick();
  rerender(<TestIntlProvider><ChannelSlackBridgeField editor={editor(failing)} bare /></TestIntlProvider>);
  await tick();
  assert.ok(failure() === null);
});
