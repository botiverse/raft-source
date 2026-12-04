import "./helpers/domSetup";

// #triage:#587 site 10: Settings › Slack bridge › Health. While a notice that
// waits on something outside the page shows, the panel reads again when the
// person comes back to the tab, at most once a minute per tab (Slack's shared
// bot quota), never on a timer. Only "Slack channel access was removed" keeps
// a button, Check again, and it waits out the same minute. The attachment
// source and outbound notices lose theirs (the server retries by itself).
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, test, vi } from "vitest";
import SlackBridgeSetupWizard from "../src/components/settings/SlackBridgeSetupWizard";
import type {
  SlackBridgeProvisioningProvider,
  SlackBridgeProvisioningView,
  SlackBridgeSetupSnapshot,
} from "../src/components/settings/slackBridgeProvisioning";
import { resetSlackBridgeReadFloorForTests, SLACK_BRIDGE_READ_FLOOR_MS } from "../src/components/settings/slackBridgeReadFloor";
import { renderWithIntl } from "./helpers/intl";

type RawHealth = NonNullable<SlackBridgeSetupSnapshot["rawHealth"]>;

const healthyRaw: RawHealth = {
  install: { state: "active", epochs: { grant: "g1", connection: "1", scope: "s1", credential: "c1" } },
  credential: { state: "active" },
  bindings: [{ id: "binding-1", state: "active" }],
  audiences: [{ bindingId: "binding-1", status: "matched" }],
  lastVerifiedAt: "2026-11-23T09:00:00.000Z",
  failingSurface: null,
};

function snapshot({ member = true, rawHealth = healthyRaw }: { member?: boolean; rawHealth?: RawHealth } = {}): SlackBridgeProvisioningView {
  return {
    kind: "ready",
    snapshot: {
      stage: "health",
      workspaceName: "Acme",
      raftChannels: [{ id: "raft-1", name: "design" }],
      slackChannels: [{ id: "slack-1", name: "design", isMember: member }],
      channelPairs: [{ raftChannelId: "raft-1", slackChannelId: "slack-1" }],
      preflight: null,
      rawHealth,
    },
  };
}

const accessRemoved = () => snapshot({
  member: false,
  rawHealth: { ...healthyRaw, audiences: [{ bindingId: "binding-1", status: "mismatch" }], failingSurface: "audience" },
});
const healthy = () => snapshot();
const attachmentWaiting = () => snapshot({
  rawHealth: { ...healthyRaw, attachmentSourceIssues: [{ raftChannelId: "raft-1", reason: "unavailable" }] },
});
const deliveryWaiting = () => snapshot({
  rawHealth: {
    ...healthyRaw,
    outboundDeliveries: [{ raftChannelId: "raft-1", bindingId: "binding-1", bindingEpoch: 1, deliveryId: "d1", providerAttempts: 1, state: "retry_wait" } as NonNullable<RawHealth["outboundDeliveries"]>[number]],
  },
});

function provider(load: () => Promise<SlackBridgeProvisioningView>): SlackBridgeProvisioningProvider & { load: ReturnType<typeof vi.fn> } {
  const unused = () => Promise.reject(new Error("unused"));
  return {
    load: vi.fn(load),
    connect: unused,
    beginOAuth: unused,
    saveChannelPairs: unused,
    runPreflight: unused,
    enable: unused,
  };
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

function comeBack() {
  fireEvent(document, new window.Event("visibilitychange"));
}

const checkAgain = () => screen.queryByRole("button", { name: "Check again" });

test("access removed: Check again in the notice, no 'refresh and recheck' copy, no 'return to Raft' step", async () => {
  const p = provider(() => Promise.resolve(accessRemoved()));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  assert.ok(screen.getByText("Slack channel access was removed"));
  assert.ok(checkAgain());
  assert.ok(screen.queryByText(/refresh and recheck/i) === null);
  fireEvent.click(screen.getByRole("button", { name: "How to invite the app" }));
  assert.equal(screen.getAllByRole("listitem").filter((item) => /Return to Raft/.test(item.textContent ?? "")).length, 0);
});

test("coming back within a minute of the last read reads nothing; after it, one silent read clears the notice", async () => {
  const p = provider(() => Promise.resolve(accessRemoved()));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  assert.equal(p.load.mock.calls.length, 1);
  await tick(30_000);
  comeBack();
  await tick();
  assert.equal(p.load.mock.calls.length, 1);
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  p.load.mockImplementation(() => Promise.resolve(healthy()));
  comeBack();
  window.dispatchEvent(new window.Event("focus"));
  await tick();
  assert.equal(p.load.mock.calls.length, 2);
  assert.ok(screen.queryByText("Slack channel access was removed") === null);
  assert.ok(checkAgain() === null);
});

test("no timer: an hour with the tab open and no return reads nothing more", async () => {
  const p = provider(() => Promise.resolve(accessRemoved()));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  await tick(60 * 60_000);
  assert.equal(p.load.mock.calls.length, 1);
});

test("a healthy bridge is not read on return", async () => {
  const p = provider(() => Promise.resolve(healthy()));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  await tick(2 * SLACK_BRIDGE_READ_FLOOR_MS);
  comeBack();
  await tick();
  assert.equal(p.load.mock.calls.length, 1);
});

test("attachment source and outbound notices have no Refresh button but are read on return", async () => {
  for (const view of [attachmentWaiting, deliveryWaiting]) {
    resetSlackBridgeReadFloorForTests();
    const p = provider(() => Promise.resolve(view()));
    const { unmount } = renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
    await tick();
    const notice = screen.getByTestId(view === attachmentWaiting ? "slack-attachment-source-issue" : "slack-delivery-recovery");
    assert.equal(notice.querySelectorAll("button").length, 0);
    assert.ok(checkAgain() === null);
    await tick(SLACK_BRIDGE_READ_FLOOR_MS);
    comeBack();
    await tick();
    assert.equal(p.load.mock.calls.length, 2);
    unmount();
  }
});

test("Check again within the minute spins and sends only when the minute is up", async () => {
  const p = provider(() => Promise.resolve(accessRemoved()));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  await tick(20_000);
  fireEvent.click(checkAgain()!);
  await tick();
  assert.equal(p.load.mock.calls.length, 1);
  assert.equal(screen.getByTestId("slack-bridge-membership-recheck").getAttribute("aria-disabled"), "true");
  await tick(39_000);
  assert.equal(p.load.mock.calls.length, 1);
  p.load.mockImplementation(() => Promise.resolve(healthy()));
  await tick(1_000);
  assert.equal(p.load.mock.calls.length, 2);
  assert.ok(screen.queryByText("Slack channel access was removed") === null);
});

test("Check again after the minute sends at once; a press while it runs sends nothing more", async () => {
  let answer: (view: SlackBridgeProvisioningView) => void = () => {};
  const p = provider(() => Promise.resolve(accessRemoved()));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  p.load.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  fireEvent.click(checkAgain()!);
  await tick();
  assert.equal(p.load.mock.calls.length, 2);
  fireEvent.click(screen.getByTestId("slack-bridge-membership-recheck"));
  comeBack();
  await tick();
  assert.equal(p.load.mock.calls.length, 2);
  answer(accessRemoved());
  await tick();
  assert.equal(p.load.mock.calls.length, 2);
  assert.ok(checkAgain());
});

test("a failed automatic read keeps the notice and says nothing; a failed press says so", async () => {
  const p = provider(() => Promise.resolve(accessRemoved()));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  p.load.mockImplementation(() => Promise.reject(new Error("rate limited")));
  comeBack();
  await tick();
  assert.equal(p.load.mock.calls.length, 2);
  assert.ok(screen.getByText("Slack channel access was removed"));
  assert.ok(screen.queryByText(/The Slack bridge operation failed/) === null);
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  fireEvent.click(checkAgain()!);
  await tick();
  assert.equal(p.load.mock.calls.length, 3);
  assert.ok(screen.getByText(/The Slack bridge operation failed/));
});

test("when access is back, focus on Check again moves to the health status", async () => {
  const p = provider(() => Promise.resolve(accessRemoved()));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  const button = checkAgain()!;
  act(() => { button.focus(); });
  p.load.mockImplementation(() => Promise.resolve(healthy()));
  fireEvent.click(button);
  await tick();
  assert.ok(checkAgain() === null);
  assert.ok(document.activeElement === screen.getByTestId("slack-bridge-health-status"), "focus on the health status");
});

test("leaving the page while Check again waits out the minute sends nothing", async () => {
  const p = provider(() => Promise.resolve(accessRemoved()));
  const { unmount } = renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  fireEvent.click(checkAgain()!);
  await tick();
  unmount();
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  assert.equal(p.load.mock.calls.length, 1);
});

const deliveryAndAccess = () => {
  const view = accessRemoved();
  view.snapshot.rawHealth = { ...view.snapshot.rawHealth!, outboundDeliveries: deliveryWaiting().snapshot.rawHealth!.outboundDeliveries };
  return view;
};

test("a request the person starts while Check again waits out the minute wins; the check sends nothing", async () => {
  let answerRetry: (view: SlackBridgeProvisioningView) => void = () => {};
  const p = provider(() => Promise.resolve(deliveryAndAccess()));
  p.retryDelivery = vi.fn(() => new Promise<SlackBridgeProvisioningView>((resolve) => { answerRetry = resolve; }));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  fireEvent.click(checkAgain()!);
  await tick(10_000);
  fireEvent.click(screen.getByRole("button", { name: "Retry stalled message" }));
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  assert.equal(p.load.mock.calls.length, 1);
  answerRetry(healthy());
  await tick();
  assert.ok(screen.queryByText("Slack channel access was removed") === null);
  assert.equal(p.load.mock.calls.length, 1);
});

test("the person's own requests start the minute too", async () => {
  const p = provider(() => Promise.resolve(deliveryAndAccess()));
  p.retryDelivery = vi.fn(() => Promise.resolve(deliveryAndAccess()));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  fireEvent.click(screen.getByRole("button", { name: "Retry stalled message" }));
  await tick(5_000);
  comeBack();
  await tick();
  assert.equal(p.load.mock.calls.length, 1);
});

test("a look the page takes by itself leaves an error on show", async () => {
  const p = provider(() => Promise.resolve(deliveryAndAccess()));
  p.retryDelivery = vi.fn(() => Promise.reject(new Error("offline")));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  fireEvent.click(screen.getByRole("button", { name: "Retry stalled message" }));
  await tick();
  assert.ok(screen.getByText(/The Slack bridge operation failed/));
  await tick(SLACK_BRIDGE_READ_FLOOR_MS);
  comeBack();
  await tick();
  assert.equal(p.load.mock.calls.length, 2);
  assert.ok(screen.getByText(/The Slack bridge operation failed/));
});
