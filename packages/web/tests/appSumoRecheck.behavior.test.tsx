import "./helpers/domSetup";

// #triage:#587 site 13: the AppSumo page checks a pending license itself
// (every 10 s while visible, and on return), "Check again" sits on the status
// line, terminal states have no button, and a failed load offers Retry.
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, test, vi } from "vitest";
import api from "../src/api/client";
import AppSumoRedemptionPage from "../src/pages/AppSumoRedemptionPage";
import { useServerStore } from "../src/store/serverStore";
import { renderWithIntl } from "./helpers/intl";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(useServerStore.getState(), "loadServers").mockResolvedValue(undefined as never);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function tick(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

function renderPage() {
  return renderWithIntl(<MemoryRouter><AppSumoRedemptionPage /></MemoryRouter>);
}

test("pending: Check again on the status line, polling every 10 s; bound: no button", async () => {
  const get = vi.spyOn(api, "get").mockResolvedValue({ data: { status: "pending" } } as never);
  renderPage();
  await tick();
  assert.equal(get.mock.calls.length, 1);
  assert.ok(screen.getByText("Verifying your license…"));
  assert.ok(screen.getByRole("button", { name: "Check again" }));
  // #710 item 15: an outline Button right after the status, not a borderless one.
  assert.ok(screen.getByRole("button", { name: "Check again" }).className.split(" ").includes("border-line-strong"), "Check again is an outline Button");
  assert.ok(screen.queryByRole("button", { name: "Refresh" }) === null);
  get.mockResolvedValue({ data: { status: "bound" } } as never);
  await tick(10_000);
  assert.equal(get.mock.calls.length, 2);
  assert.ok(screen.queryByRole("button", { name: "Check again" }) === null);
  assert.ok(screen.getByRole("button", { name: "Open servers" }));
  await tick(30_000);
  assert.equal(get.mock.calls.length, 2);
});

test("a failed background check keeps the pending line; a failed first load offers Retry", async () => {
  const get = vi.spyOn(api, "get").mockResolvedValue({ data: { status: "pending" } } as never);
  renderPage();
  await tick();
  get.mockRejectedValue(new Error("offline"));
  await tick(10_000);
  assert.ok(screen.getByText("Verifying your license…"));
  assert.ok(screen.queryByRole("button", { name: "Retry" }) === null);
  cleanup();
  get.mockClear();
  renderPage();
  await tick();
  assert.ok(screen.getByText("We could not check or activate this license."));
  get.mockResolvedValue({ data: { status: "pending" } } as never);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await tick();
  assert.ok(screen.getByText("Verifying your license…"));
});

test("ready: no Refresh; the server list is re-read with each ready answer, and coming back checks again", async () => {
  const loadServers = vi.spyOn(useServerStore.getState(), "loadServers").mockResolvedValue(undefined as never);
  const get = vi.spyOn(api, "get").mockResolvedValue({ data: { status: "ready", claimId: "claim-1", tier: 1 } } as never);
  renderPage();
  await tick();
  assert.equal(get.mock.calls.length, 1);
  assert.equal(loadServers.mock.calls.length, 1);
  assert.ok(screen.getByText("Unlimited"));
  assert.ok(screen.queryByRole("button", { name: "Refresh" }) === null);
  await tick(30_000);
  assert.equal(get.mock.calls.length, 1);
  fireEvent(document, new window.Event("visibilitychange"));
  await tick();
  assert.equal(get.mock.calls.length, 2);
  assert.equal(loadServers.mock.calls.length, 2);
});
