import "./helpers/domSetup";

// #587 site 1: the App setup card checks itself while setup is pending, shows
// "Check again" only while pending, and a failed background check keeps what
// is shown instead of hiding the setup link.
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, test, vi } from "vitest";
import api from "../src/api/client";
import { AppSetupPanel } from "../src/components/integrations/AppSetup";
import { renderWithIntl } from "./helpers/intl";

const pending = { status: "pending", description: null, revision: 1, completedAt: null, canConfigure: true, url: "https://stamp.build/setup" };
const complete = { ...pending, status: "complete", completedAt: "2026-11-23T00:00:00Z" };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function tick(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

test("pending: Check again on the status line; polls; done: no button", async () => {
  const get = vi.spyOn(api, "get").mockResolvedValue({ data: pending } as never);
  renderWithIntl(<AppSetupPanel clientId="c1" serverId="s1" />);
  await tick();
  assert.ok(screen.getByRole("button", { name: "Check again" }));
  assert.ok(screen.queryByRole("button", { name: /Refresh status/ }) === null);
  assert.equal(get.mock.calls.length, 1);
  get.mockResolvedValue({ data: complete } as never);
  await tick(10_000);
  assert.equal(get.mock.calls.length, 2);
  assert.ok(screen.queryByRole("button", { name: "Check again" }) === null);
  await tick(30_000);
  assert.equal(get.mock.calls.length, 2);
});

test("a failed background check keeps the setup link; a failed press shows Retry", async () => {
  const get = vi.spyOn(api, "get").mockResolvedValue({ data: pending } as never);
  renderWithIntl(<AppSetupPanel clientId="c1" serverId="s1" />);
  await tick();
  get.mockRejectedValue(new Error("offline"));
  await tick(10_000);
  assert.equal(get.mock.calls.length, 2);
  assert.ok(screen.getByRole("button", { name: "Check again" }));
  assert.ok(screen.queryByText("Could not load configuration status.") === null);
  fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  await tick();
  assert.ok(screen.getByText("Could not load configuration status."));
  assert.ok(screen.getByRole("button", { name: "Retry" }));
});
