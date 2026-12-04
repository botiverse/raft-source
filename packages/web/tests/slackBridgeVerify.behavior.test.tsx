import "./helpers/domSetup";

// #triage:#587 site 12: Slack setup › preflight and enable. "Verify and
// finish setup" stays the main button (it enables the bridge when it passes)
// and now shows "Verifying setup…" while it runs. A bridge already in use that
// fails its checks gets Check again inside the failure instead of "Retry
// verification" at the bottom. Nothing is verified by itself. The health
// panel's Next action names that action the same way.
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, test, vi } from "vitest";
import SlackBridgeSetupWizard from "../src/components/settings/SlackBridgeSetupWizard";
import type {
  SlackBridgeProvisioningProvider,
  SlackBridgeProvisioningView,
  SlackBridgeSetupSnapshot,
} from "../src/components/settings/slackBridgeProvisioning";
import { resetSlackBridgeReadFloorForTests } from "../src/components/settings/slackBridgeReadFloor";
import { renderWithIntl } from "./helpers/intl";

type RawHealth = NonNullable<SlackBridgeSetupSnapshot["rawHealth"]>;
type Preflight = NonNullable<SlackBridgeSetupSnapshot["preflight"]>;

const raw = (bindingState: "active" | "paused"): RawHealth => ({
  install: { state: "active", epochs: { grant: "g1", connection: "1", scope: "s1", credential: "c1" } },
  credential: { state: "active" },
  bindings: [{ id: "binding-1", state: bindingState }],
  audiences: [{ bindingId: "binding-1", status: "matched" }],
  lastVerifiedAt: null,
  failingSurface: null,
});

function preflight(scope: "passed" | "failed"): Preflight {
  return {
    state: scope === "passed" ? "passed" : "failed",
    checks: [
      { id: "oauth", state: "passed" },
      { id: "endpoint", state: "passed" },
      { id: "scope", state: scope },
      { id: "audience", state: "passed" },
    ],
  };
}

function view(stage: SlackBridgeSetupSnapshot["stage"], options: { bindingState?: "active" | "paused"; scope?: "passed" | "failed" } = {}): SlackBridgeProvisioningView {
  return {
    kind: "ready",
    snapshot: {
      stage,
      workspaceName: "Acme",
      raftChannels: [{ id: "raft-1", name: "design" }],
      slackChannels: [{ id: "slack-1", name: "design", isMember: true }],
      channelPairs: [{ raftChannelId: "raft-1", slackChannelId: "slack-1" }],
      preflight: stage === "health" ? null : preflight(options.scope ?? "failed"),
      rawHealth: raw(options.bindingState ?? "paused"),
    },
  };
}

function provider(first: SlackBridgeProvisioningView) {
  let answerPreflight: (value: SlackBridgeProvisioningView) => void = () => {};
  const p: SlackBridgeProvisioningProvider & { load: ReturnType<typeof vi.fn>; runPreflight: ReturnType<typeof vi.fn>; enable: ReturnType<typeof vi.fn> } = {
    load: vi.fn(() => Promise.resolve(first)),
    connect: () => Promise.reject(new Error("unused")),
    beginOAuth: () => Promise.reject(new Error("unused")),
    saveChannelPairs: () => Promise.reject(new Error("unused")),
    runPreflight: vi.fn(() => new Promise<SlackBridgeProvisioningView>((resolve) => { answerPreflight = resolve; })),
    enable: vi.fn(() => Promise.resolve(view("health", { bindingState: "active" }))),
  };
  return { p, answer: (value: SlackBridgeProvisioningView) => answerPreflight(value) };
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

// While loading, the spinner's label joins the accessible name: find by text.
const verifyButton = () => screen.queryByText("Verify and finish setup")?.closest("button") ?? null;
const spins = (button: HTMLElement, label: string) => button.querySelector(`[aria-label="${label}"]`) !== null;

test("first setup: Verify and finish setup shows Verifying… while it runs, and nothing is verified by itself", async () => {
  const { p, answer } = provider(view("enable"));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  await tick(5 * 60_000);
  fireEvent(document, new window.Event("visibilitychange"));
  await tick();
  assert.equal(p.runPreflight.mock.calls.length, 0);
  assert.ok(screen.queryByRole("button", { name: "Check again" }) === null);
  const button = verifyButton()!;
  fireEvent.click(button);
  await tick();
  assert.equal(p.runPreflight.mock.calls.length, 1);
  assert.equal(button.getAttribute("aria-disabled"), "true");
  assert.ok(spins(button, "Verifying setup…"));
  answer(view("enable", { scope: "failed" }));
  await tick();
  assert.ok(verifyButton());
  assert.ok(verifyButton()!.getAttribute("aria-disabled") !== "true");
});

test("preflight step: the same button and loading state", async () => {
  const { p } = provider(view("preflight"));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  fireEvent.click(verifyButton()!);
  await tick();
  assert.ok(spins(verifyButton()!, "Verifying setup…"));
});

test("a bridge in use that fails: Check again inside the failure, no Retry verification", async () => {
  const { p, answer } = provider(view("enable", { bindingState: "active" }));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  assert.ok(screen.queryByRole("button", { name: "Retry verification" }) === null);
  assert.ok(verifyButton() === null);
  const recheck = screen.getByTestId("slack-bridge-verify-recheck");
  assert.equal(recheck.textContent, "Check again");
  const failure = recheck.closest('[data-slot="banner"]') ?? recheck.parentElement!.parentElement!;
  assert.ok(within(failure as HTMLElement).queryByText(/Check again/));
  fireEvent.click(recheck);
  await tick();
  assert.equal(p.runPreflight.mock.calls.length, 1);
  assert.ok(spins(recheck, "Checking…"));
  answer(view("enable", { bindingState: "active", scope: "passed" }));
  await tick();
  assert.equal(p.enable.mock.calls.length, 1);
  assert.ok(screen.queryByTestId("slack-bridge-verify-recheck") === null);
});

test("when verifying passes and the step goes, focus moves to the bridge's title", async () => {
  const { p, answer } = provider(view("enable"));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  const button = verifyButton()!;
  act(() => { button.focus(); });
  fireEvent.click(button);
  await tick();
  answer(view("enable", { scope: "passed" }));
  await tick();
  assert.ok(verifyButton() === null);
  assert.ok(document.activeElement === screen.getByTestId("slack-bridge-title"), "focus on the title");
});

test("a member's read-only view has neither button", async () => {
  const { p } = provider(view("enable", { bindingState: "active" }));
  renderWithIntl(<SlackBridgeSetupWizard canManage={false} provider={p} />);
  await tick();
  assert.ok(verifyButton() === null);
  assert.ok(screen.queryByTestId("slack-bridge-verify-recheck") === null);
});

test("Check again doesn't switch back on a bridge paused elsewhere meanwhile", async () => {
  const { p, answer } = provider(view("enable", { bindingState: "active" }));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  fireEvent.click(screen.getByTestId("slack-bridge-verify-recheck"));
  await tick();
  answer(view("enable", { bindingState: "paused", scope: "passed" }));
  await tick();
  assert.equal(p.enable.mock.calls.length, 0);
});

test("when the focused verify button goes because the step moved, focus moves to the title", async () => {
  const { p, answer } = provider(view("preflight"));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  const button = verifyButton()!;
  act(() => { button.focus(); });
  fireEvent.click(button);
  await tick();
  // Still failing, now at the enable step with a bridge in use: Check again in the notice.
  answer(view("enable", { bindingState: "active", scope: "failed" }));
  await tick();
  assert.ok(document.activeElement === screen.getByTestId("slack-bridge-title"), "focus on the title");
});

test("the health panel's Next action names the renamed button: Check again, not Retry verification", async () => {
  // Active, never verified: the projection's action is retry_verification.
  const { p } = provider(view("health", { bindingState: "active" }));
  renderWithIntl(<SlackBridgeSetupWizard canManage provider={p} />);
  await tick();
  const health = within(screen.getByTestId("slack-bridge-health"));
  assert.ok(health.queryByText("Check again") !== null, "Next action reads Check again");
  assert.ok(screen.queryByText("Retry verification") === null);
});
