// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// #triage:#587 site 3: Screen B after a Computer connects, no usable runtime
// list yet. The step follows the Computer's own detection state: pending waits
// on "Detecting runtime…" with no hint; incomplete says so at once, with Check
// again for people who may ask the Computer and whom to ask for everyone else.
// Check again is "Detecting runtime…" until the Computer answers; a failed
// request or no answer in 10 s brings the hint back; a refetch of equal data
// is no answer. Only an older Computer that reports no detection state, or one
// that finished while the server has no verdict yet, gets the 15 s wait.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render as rtlRender, screen } from "@testing-library/react";
import { getSetupRuntimeOptions } from "@botiverse/raft-shared";
import type { RuntimeSelectionOption } from "@botiverse/raft-shared";
import ServerSetupComputerRuntimeStep from "../src/components/onboarding/ServerSetupComputerRuntimeStep";
import type { ServerSetupComputer } from "../src/components/onboarding/ServerSetupComputerRuntimeStep";
import type { ServerSetupRuntimeStatus } from "../src/components/onboarding/serverSetupProjection";
import { TestIntlProvider } from "./helpers/intl";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
beforeEach(() => { vi.useFakeTimers(); });

const noop = () => undefined;
// A detection report as the server sends it: stamped with its own time.
let reportAt = 0;
const report = (status: "pending" | "complete" | "incomplete") => ({ status, updatedAtMs: ++reportAt });

function noRuntimeOptions(): RuntimeSelectionOption[] {
  return getSetupRuntimeOptions().map((runtime) => ({
    runtimeId: runtime.id,
    capabilityStatus: runtime.binary === "" ? "update_required" as const : "not_installed" as const,
    admissionStatus: "available_for_new" as const,
    admissionReason: null,
    current: false,
    availableForNew: true,
    manageableForCurrentAgent: false,
    canSelectInThisContext: false,
  }));
}

const base: ServerSetupComputer = { id: "computer-1", name: "MacBook-Pro", status: "online", runtimeIds: [], isComputer: true, canRescanRuntimes: true };

function setup(computer: Partial<ServerSetupComputer>, request: () => Promise<unknown> = async () => undefined, runtimeStatus: ServerSetupRuntimeStatus = "checking") {
  const step = (next: Partial<ServerSetupComputer>, status: ServerSetupRuntimeStatus = runtimeStatus) => (
    <TestIntlProvider>
      <ServerSetupComputerRuntimeStep
        computer={{ ...base, ...next }}
        runtimeStatus={status}
        runtimeOptions={noRuntimeOptions()}
        serverSlug="launch"
        setupCommand="raft-computer setup /launch"
        canReset
        onStartOver={noop}
        onRetryRuntimes={request}
        onNext={noop}
      />
    </TestIntlProvider>
  );
  const view = rtlRender(step(computer));
  return { rerender: (next: Partial<ServerSetupComputer>, status?: ServerSetupRuntimeStatus) => view.rerender(step(next, status)) };
}

async function tick(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

const hint = () => screen.queryByTestId("onboarding-runtimes-not-reported");
const checkAgain = () => screen.queryByRole("button", { name: "Check again" });
const detecting = () => screen.getByTestId("onboarding-connect-log").textContent?.includes("Detecting runtime") === true;
const noRuntimeCard = () => screen.queryByRole("heading", { name: "No usable runtime yet" });
const httpError = (status: number) => Object.assign(new Error(String(status)), { response: { status, data: {} } });

test("pending: no hint, even after 15 s; Detecting runtime… meanwhile", async () => {
  setup({ runtimeDetection: report("pending") });
  await tick(60_000);
  assert.ok(hint() === null);
  assert.ok(detecting());
});

test("incomplete: the hint at once, with Check again and Start over", async () => {
  setup({ runtimeDetection: report("incomplete") });
  await tick();
  assert.ok(hint() !== null);
  assert.equal(hint()!.textContent?.includes("Runtime detection didn't finish."), true);
  assert.ok(checkAgain() !== null);
  assert.ok(screen.queryByTestId("onboarding-runtimes-start-over") !== null);
  assert.ok(screen.queryByTestId("onboarding-runtimes-check-again-not-allowed") === null);
});

test("incomplete, without permission: whom to ask, no button", async () => {
  setup({ runtimeDetection: report("incomplete"), canRescanRuntimes: false });
  await tick();
  assert.ok(checkAgain() === null);
  assert.equal(screen.getByTestId("onboarding-runtimes-check-again-not-allowed").textContent,
    "Ask this Computer's creator or someone with the Edit Machines capability to check again.");
});

test("Check again: Detecting runtime… past the 200, until the Computer answers", async () => {
  let requests = 0;
  const { rerender } = setup({ runtimeDetection: report("incomplete") }, async () => { requests += 1; }, "not_ready");
  assert.ok(noRuntimeCard() !== null, "not_ready: the no-runtime card");
  fireEvent.click(checkAgain()!);
  await tick(5_000);
  assert.equal(requests, 1);
  assert.ok(hint() === null, "the hint collapses");
  assert.ok(noRuntimeCard() === null, "detecting: no failure card meanwhile");
  assert.ok(detecting());
  rerender({ runtimeDetection: report("pending") }, "not_ready");
  await tick(20_000);
  assert.ok(hint() === null, "pending: still detecting, past the 10 s wait");
  assert.ok(noRuntimeCard() === null);
  assert.ok(detecting());
  rerender({ runtimeDetection: report("incomplete") }, "not_ready");
  await tick();
  assert.ok(hint() !== null, "incomplete again: the hint is back");
  assert.ok(noRuntimeCard() !== null, "and the card");
});

test("Check again with no answer in 10 s: the hint is back", async () => {
  setup({ runtimeDetection: report("incomplete") });
  fireEvent.click(checkAgain()!);
  await tick(9_900);
  assert.ok(hint() === null);
  await tick(200);
  assert.ok(hint() !== null);
  assert.ok(checkAgain() !== null);
});

test("a failed request brings the hint back at once; a 403 says whom to ask", async () => {
  setup({ runtimeDetection: report("incomplete") }, async () => { throw new Error("Network Error"); });
  fireEvent.click(checkAgain()!);
  await tick();
  assert.ok(hint() !== null);
  assert.ok(checkAgain() !== null);
  cleanup();

  setup({ runtimeDetection: report("incomplete") }, async () => { throw httpError(409); });
  fireEvent.click(checkAgain()!);
  await tick();
  assert.ok(hint() !== null, "offline (409): the hint is back");
  cleanup();

  setup({ runtimeDetection: report("incomplete") }, async () => { throw httpError(403); });
  fireEvent.click(checkAgain()!);
  await tick();
  assert.ok(hint() !== null);
  assert.ok(checkAgain() === null);
  assert.ok(screen.queryByTestId("onboarding-runtimes-check-again-not-allowed") !== null);
});

test("an older Computer that reports no detection state: the hint after 15 s, its own copy", async () => {
  setup({ runtimeDetection: null });
  await tick(14_000);
  assert.ok(hint() === null, "the normal gap says nothing");
  await tick(1_000);
  assert.ok(hint() !== null);
  assert.equal(hint()!.textContent?.includes("MacBook-Pro is online but hasn't listed its runtimes yet. Restart Raft Computer there."), true);
  assert.equal(hint()!.textContent?.includes("check again."), false);
  assert.ok(checkAgain() !== null);
});

test("an older Computer: a new wait starts its own 15 s (offline, then online again)", async () => {
  const { rerender } = setup({ runtimeDetection: null });
  await tick(15_000);
  assert.ok(hint() !== null);
  rerender({ runtimeDetection: null, status: "offline" });
  await tick();
  rerender({ runtimeDetection: null, status: "online" });
  await tick();
  assert.ok(hint() === null, "the earlier timeout does not carry over");
  await tick(15_000);
  assert.ok(hint() !== null);
});

test("no hint once the server has a usable answer", async () => {
  setup({ runtimeIds: ["claude"], runtimeDetection: report("incomplete") }, undefined, "ready_recommended");
  await tick(30_000);
  assert.ok(hint() === null);
});

test("Check again: a refetch that hands over equal copies is not an answer", async () => {
  const detection = report("incomplete");
  const { rerender } = setup({ runtimeDetection: detection, runtimeIds: [] });
  fireEvent.click(checkAgain()!);
  await tick(1_000);
  rerender({ runtimeDetection: { ...detection }, runtimeIds: [] });
  await tick(1_000);
  assert.ok(hint() === null);
  assert.ok(detecting());
});

test("detection complete but no server verdict yet: after 15 s the hint, with Start over", async () => {
  setup({ runtimeDetection: report("complete") });
  await tick(14_000);
  assert.ok(hint() === null);
  await tick(1_000);
  assert.ok(hint() !== null);
  assert.ok(screen.queryByTestId("onboarding-runtimes-start-over") !== null);
});

test("another Computer is a new wait", async () => {
  const { rerender } = setup({ runtimeDetection: null });
  await tick(15_000);
  assert.ok(hint() !== null);
  rerender({ id: "computer-2", name: "Mac-mini", runtimeDetection: null });
  await tick();
  assert.ok(hint() === null, "the first Computer's wait does not carry over");
  await tick(15_000);
  assert.ok(hint() !== null);
});

test("focus: on the connect log while detecting, on Check again when it comes back", async () => {
  setup({ runtimeDetection: report("incomplete") }, async () => { throw new Error("Network Error"); });
  checkAgain()!.focus();
  fireEvent.click(checkAgain()!);
  assert.ok(document.activeElement === screen.getByTestId("onboarding-connect-log"));
  await tick();
  assert.ok(document.activeElement === checkAgain());
});
