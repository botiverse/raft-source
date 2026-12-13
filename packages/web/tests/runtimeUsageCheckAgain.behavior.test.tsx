// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { vi } from "vitest";
import type { RuntimeAccountUsageSnapshot } from "@botiverse/raft-shared";

import { TestIntlProvider } from "./helpers/intl";
import { RuntimeUsageCard } from "../src/components/machine/RuntimeAccountUsageChip";
import { RuntimeAccountUsageClient } from "../src/utils/runtimeAccountUsageClient";
import type { RuntimeAccountUsageReadResult, RuntimeAccountUsageRefreshResult } from "../src/utils/runtimeAccountUsageClient";
import { RuntimeAuthClient } from "../src/utils/runtimeAuthClient";

// #587 site 6: the usage card's "Check again". The card checks by itself
// (stale_or_missing, not waited for) when it opens or the tab comes back with
// a snapshot over 2 minutes old; Check again (manual) waits for the answer.

const NOW = Date.parse("2026-11-23T12:00:00.000Z");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function snapshotAt(collectedAt: number, health: "ok" | "reauth_required" = "ok"): RuntimeAccountUsageSnapshot {
  return {
    protocolVersion: 2,
    provider: "codex",
    collectedAt: new Date(collectedAt).toISOString(),
    staleAfter: "2099-11-19T03:30:00.000Z",
    collectorVersion: "test",
    accounts: [{
      accountKey: "a".repeat(64),
      planLabel: "pro",
      maskedLabel: "t***t@botiverse.dev",
      health,
      windows: health === "ok" ? [{ id: "w_week", label: "Codex · 1 week", status: "ok", usedRatio: 0.42, resetsAt: "2099-11-24T09:00:00.000Z" }] : [],
    }],
  };
}

function authClient() {
  return new RuntimeAuthClient(
    {
      get: async <T,>() => ({
        status: { collectedAt: new Date(NOW).toISOString(), runtimes: { codex: { kind: "logged_in" } } },
        availability: "ok",
        runtimes: ["codex"],
        logoutRuntimes: ["codex"],
        canAct: true,
        runtimeUpgrade: false,
        upgradableRuntimes: [],
      }) as T,
      post: async <T,>() => ({}) as T,
    },
    { current: () => null, onReplaced: () => () => {} },
  );
}

/** A card whose reads answer `reads()` and whose refreshes are answered by `onRefresh`, recording each reason. */
function renderCard(options: {
  reads: () => RuntimeAccountUsageReadResult;
  onRefresh: (reason: string) => Promise<RuntimeAccountUsageRefreshResult>;
}) {
  const reasons: string[] = [];
  const usageClient = new RuntimeAccountUsageClient(
    async () => options.reads(),
    async (_url, body) => {
      const reason = (body as { reason: string }).reason;
      reasons.push(reason);
      return options.onRefresh(reason);
    },
  );
  render(
    <TestIntlProvider>
      <RuntimeUsageCard runtimeId="codex" provider="codex" serverId="s1" machineId="m1" client={usageClient} authClient={authClient()} />
    </TestIntlProvider>,
  );
  return { reasons };
}

function updatedLine(): string {
  return screen.getByTestId("runtime-usage-updated").textContent ?? "";
}

test("a snapshot under 2 minutes old: no Check again, no countdown, and opening the card checks nothing", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const { reasons } = renderCard({
    reads: () => ({ state: "fresh", snapshot: snapshotAt(NOW - 30_000) }),
    onRefresh: async () => ({ accepted: true, state: "requested" }),
  });
  await waitFor(() => assert.equal(screen.queryByTestId("runtime-usage-updated") !== null, true));
  assert.equal(screen.queryByTestId("runtime-usage-refresh") === null, true, "no button while the snapshot is under 2 minutes old");
  assert.equal(/again in|\d+\s*s\b/i.test(updatedLine()), false, "no countdown");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
  assert.deepEqual(reasons, []);
});

test("opening with an 8-minute-old snapshot checks once in the background (stale_or_missing, no spinner); its answer replaces the numbers", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  let snapshot = snapshotAt(NOW - 8 * 60_000);
  const { reasons } = renderCard({
    reads: () => ({ state: "fresh", snapshot }),
    onRefresh: async () => {
      // The Computer's reading lands in the server's cache a moment later.
      snapshot = snapshotAt(NOW);
      return { accepted: true, state: "requested" };
    },
  });
  await waitFor(() => assert.deepEqual(reasons, ["stale_or_missing"]));
  const button = screen.getByTestId("runtime-usage-refresh");
  assert.equal(button.textContent, "Check again");
  assert.equal(button.getAttribute("data-loading") === "true", false, "the card's own check does not spin");
  assert.match(updatedLine(), /8 minutes ago/);
  // The quiet reads pick up the new snapshot: "this minute", and no button under 2 minutes.
  await waitFor(() => assert.equal(screen.queryByTestId("runtime-usage-refresh") === null, true), { timeout: 4_000 });
  assert.match(updatedLine(), /this minute/);
  assert.deepEqual(reasons, ["stale_or_missing"], "one check, not one per read");
});

test("coming back to the tab with a snapshot that has turned 2 minutes old checks once in the background", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const { reasons } = renderCard({
    reads: () => ({ state: "fresh", snapshot: snapshotAt(NOW - 60_000) }),
    onRefresh: async () => ({ accepted: true, state: "requested" }),
  });
  await waitFor(() => assert.equal(screen.queryByTestId("runtime-usage-updated") !== null, true));
  assert.deepEqual(reasons, []);
  // 61 s later (and past the client's 60 s read cache) the tab comes back.
  vi.setSystemTime(NOW + 61_000);
  await act(async () => {
    document.dispatchEvent(new window.Event("visibilitychange"));
    await Promise.resolve();
  });
  await waitFor(() => assert.deepEqual(reasons, ["stale_or_missing"]));
});

test("Check again waits for the Computer's answer with a spinner; an answer that wants a sign-in drops the old numbers", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  let answer!: (result: RuntimeAccountUsageRefreshResult) => void;
  const { reasons } = renderCard({
    reads: () => ({ state: "fresh", snapshot: snapshotAt(NOW - 8 * 60_000) }),
    onRefresh: (reason) => reason === "manual"
      ? new Promise((resolve) => { answer = resolve; })
      // The card's own check failed to send: it stays quiet.
      : Promise.reject(new Error("network")),
  });
  await waitFor(() => assert.deepEqual(reasons, ["stale_or_missing"]));
  assert.equal(screen.getAllByRole("meter").length > 0, true, "the old numbers are shown");
  const checkAgain = screen.getByTestId("runtime-usage-refresh");
  checkAgain.focus();
  fireEvent.click(checkAgain);
  await waitFor(() => assert.deepEqual(reasons, ["stale_or_missing", "manual"]));
  assert.equal(screen.getByTestId("runtime-usage-refresh").getAttribute("data-loading"), "true");
  assert.match(updatedLine(), /8 minutes ago/, "the line keeps the old time until the answer");
  await act(async () => {
    answer({ accepted: true, state: "fresh", snapshot: snapshotAt(NOW, "reauth_required") });
    await Promise.resolve();
  });
  await waitFor(() => assert.equal(screen.queryAllByRole("meter").length, 0, "no last-known meters once the account needs a sign-in"));
  assert.equal(screen.getByTestId("runtime-account-health").textContent?.length !== 0, true);
  assert.equal(screen.queryByTestId("runtime-usage-refresh") === null, true, "a just-read snapshot needs no check");
  assert.equal(screen.queryByTestId("runtime-usage-answer-flash") !== null, true, "the answer flashes the line");
  assert.equal(document.activeElement === screen.getByTestId("runtime-usage-updated").parentElement, true, "focus moves to the line, not the page, when Check again goes away");
  assert.equal(screen.getByTestId("runtime-usage-check-status").textContent, "Updated recently", "a screen reader hears the check succeeded");
});

test("a manual check that times out keeps the old numbers, says so, and Retry asks the Computer again", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const { reasons } = renderCard({
    reads: () => ({ state: "fresh", snapshot: snapshotAt(NOW - 8 * 60_000) }),
    onRefresh: async (reason) => reason === "manual"
      ? { accepted: true, state: "timeout" }
      : Promise.reject(new Error("network")),
  });
  await waitFor(() => assert.deepEqual(reasons, ["stale_or_missing"]));
  fireEvent.click(screen.getByTestId("runtime-usage-refresh"));
  await waitFor(() => assert.match(updatedLine(), /8 minutes ago · This check timed out/));
  assert.equal(screen.getAllByRole("meter").length > 0, true, "the old numbers stay");
  const retry = screen.getByTestId("runtime-usage-refresh");
  assert.equal(retry.textContent, "Retry");
  fireEvent.click(retry);
  // Not swallowed by the client's 2-minute window: a timed-out check gave it back.
  await waitFor(() => assert.deepEqual(reasons, ["stale_or_missing", "manual", "manual"]));
});

test("an offline Computer: the line says so and there is no button", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const { reasons } = renderCard({
    reads: () => ({ state: "fresh", snapshot: snapshotAt(NOW - 2 * 60 * 60_000) }),
    onRefresh: async () => ({ accepted: false, state: "computer_offline" }),
  });
  await waitFor(() => assert.deepEqual(reasons, ["stale_or_missing"]));
  await waitFor(() => assert.match(updatedLine(), /^Computer offline · Updated 2 hours ago$/));
  assert.equal(screen.queryByTestId("runtime-usage-refresh") === null, true);
});

test("Check again while the card's own check is still out waits for its reading, and a failed read on the way never leaves it spinning", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  let failNextRead = false;
  const { reasons } = renderCard({
    reads: () => {
      if (failNextRead) {
        failNextRead = false;
        throw new Error("network");
      }
      return { state: "fresh", snapshot: snapshotAt(NOW - 8 * 60_000) };
    },
    // The Computer took the card's own check; its reading never lands.
    onRefresh: async () => ({ accepted: true, state: "requested" }),
  });
  await waitFor(() => assert.deepEqual(reasons, ["stale_or_missing"]));
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.setSystemTime(NOW);
  failNextRead = true;
  await act(async () => {
    fireEvent.click(screen.getByTestId("runtime-usage-refresh"));
    await Promise.resolve();
  });
  // The client's 2-minute window holds the press: it sends nothing and waits on the check already out.
  assert.deepEqual(reasons, ["stale_or_missing"]);
  assert.equal(screen.getByTestId("runtime-usage-refresh").getAttribute("data-loading"), "true");
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  assert.equal(screen.getByTestId("runtime-usage-refresh").getAttribute("data-loading") === "true", false, "the wait ends");
  assert.match(updatedLine(), /This check timed out/);
});

test("a newer reading clears an earlier check's \"timed out\": no old outcome beside new numbers", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  let snapshot = snapshotAt(NOW - 8 * 60_000);
  const { reasons } = renderCard({
    reads: () => ({ state: "fresh", snapshot }),
    onRefresh: async (reason) => reason === "manual"
      ? { accepted: true, state: "timeout" }
      : Promise.reject(new Error("network")),
  });
  await waitFor(() => assert.deepEqual(reasons, ["stale_or_missing"]));
  fireEvent.click(screen.getByTestId("runtime-usage-refresh"));
  await waitFor(() => assert.match(updatedLine(), /This check timed out/));
  // The Computer's reading lands later; the tab comes back past the client's read cache.
  snapshot = snapshotAt(NOW + 60_000);
  vi.setSystemTime(NOW + 61_000);
  await act(async () => {
    document.dispatchEvent(new window.Event("visibilitychange"));
    await Promise.resolve();
  });
  await waitFor(() => assert.equal(/timed out/.test(updatedLine()), false));
  assert.equal(screen.queryByTestId("runtime-usage-refresh") === null, true, "a reading under 2 minutes old offers no button");
});

test("#oar-raft:#93: Antigravity usage card runs automatic stale_or_missing refresh on open and supports manual Check", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const reasons: string[] = [];
  const agyFresh: RuntimeAccountUsageSnapshot = {
    ...snapshotAt(NOW),
    provider: "antigravity",
  };
  let current: RuntimeAccountUsageReadResult = { state: "missing", snapshot: null };
  const usageClient = new RuntimeAccountUsageClient(
    async () => current,
    async (_url, body) => {
      const reason = (body as { reason: string }).reason;
      reasons.push(reason);
      if (reason === "stale_or_missing") {
        return { accepted: true, state: "requested" };
      }
      current = { state: "fresh", snapshot: agyFresh };
      return { accepted: true, state: "fresh", snapshot: agyFresh };
    },
  );
  render(
    <TestIntlProvider>
      <RuntimeUsageCard runtimeId="antigravity" provider="antigravity" serverId="s1" machineId="m1" client={usageClient} authClient={authClient()} />
    </TestIntlProvider>,
  );

  await waitFor(() => assert.deepEqual(reasons, ["stale_or_missing"]));
  assert.equal(screen.queryByTestId("runtime-usage-unavailable-terms") === null, true, "terms notice is gone");

  // Advance past the 2-minute client refresh window and trigger a manual Check.
  vi.setSystemTime(NOW + 121_000);
  await waitFor(() => assert.equal(screen.queryByTestId("runtime-usage-refresh") !== null, true));
  fireEvent.click(screen.getByTestId("runtime-usage-refresh"));
  await waitFor(() => assert.deepEqual(reasons, ["stale_or_missing", "manual"]));
  await waitFor(() => assert.match(screen.getByTestId("runtime-account-plan").textContent ?? "", /pro/i));
});
