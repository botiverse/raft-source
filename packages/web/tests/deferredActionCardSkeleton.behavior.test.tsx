/**
 * DeferredActionCard loading placeholder (#proj-raft-ui:#301):
 * - Matches `MessageActionCard` (`MessageEmbed size="item"`) outer width and
 *   top margin (`mt-2 w-full max-w-100 max-md:max-w-none`), reserving a taller
 *   expanded box for active/waiting cards and a compact header box for folded
 *   cards from frame 0 so cold-opening onto a card avoids layout jumps.
 * - Keeps the placeholder unseen for the first 1 second (raft-design Feedback)
 *   so fast chunk loads never flash a grey block, then reveals a `Skeleton`
 *   using `rounded-container` (overriding `data-[variant=block]:rounded-sticker`).
 */
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, render, screen } from "@testing-library/react";
import { vi } from "vitest";
import type { ActionCardMetadata } from "@botiverse/raft-shared";

import { ActionCardLoadingPlaceholder } from "../src/components/actions/DeferredActionCard";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

test("ActionCardLoadingPlaceholder sizes active/waiting cards expanded and ended cards folded", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-24T18:00:00Z"));

  const cases: Array<{
    label: string;
    metadata?: Pick<ActionCardMetadata, "state" | "expiresAt">;
    expanded: boolean;
  }> = [
    { label: "prepared", metadata: { state: "prepared" }, expanded: true },
    { label: "prepared with future expiresAt", metadata: { state: "prepared", expiresAt: "2026-11-25T18:00:00Z" }, expanded: true },
    { label: "frozen", metadata: { state: "frozen" }, expanded: true },
    { label: "reconfirm_required", metadata: { state: "reconfirm_required" }, expanded: true },
    { label: "legacy card without state", metadata: { state: undefined as unknown as ActionCardMetadata["state"] }, expanded: true },
    { label: "executed", metadata: { state: "executed" }, expanded: false },
    { label: "expired", metadata: { state: "expired" }, expanded: false },
    { label: "withdrawn", metadata: { state: "withdrawn" }, expanded: false },
    { label: "prepared past expiresAt", metadata: { state: "prepared", expiresAt: "2026-11-24T17:59:59Z" }, expanded: false },
    { label: "unknown future state", metadata: { state: "future_state" as ActionCardMetadata["state"] }, expanded: false },
    { label: "missing metadata", metadata: undefined, expanded: false },
  ];

  const { rerender } = render(<ActionCardLoadingPlaceholder />);
  for (const item of cases) {
    rerender(<ActionCardLoadingPlaceholder metadata={item.metadata} />);
    const box = screen.getByTestId("action-card-loading");
    assert.equal(box.getAttribute("data-card-layout"), item.expanded ? "expanded" : "folded", item.label);
    assert.ok(box.className.includes(item.expanded ? "h-48" : "h-17"), item.label);
  }
});

test("ActionCardLoadingPlaceholder reserves card box unseen for 1s, then reveals a rounded-container skeleton", async () => {
  vi.useFakeTimers();

  render(<ActionCardLoadingPlaceholder metadata={{ state: "prepared" }} />);

  const box = screen.getByTestId("action-card-loading");
  assert.equal(box.getAttribute("aria-hidden"), "true");
  assert.equal(box.getAttribute("data-select-screenshot-transient-state"), "true");
  assert.equal(box.getAttribute("data-card-layout"), "expanded");
  assert.equal(box.getAttribute("data-shown"), "false");
  assert.ok(box.className.includes("mt-2"));
  assert.ok(box.className.includes("w-full"));
  assert.ok(box.className.includes("max-w-100"));
  assert.ok(box.className.includes("max-md:max-w-none"));
  assert.ok(box.className.includes("h-48"));
  assert.ok(box.querySelector('[data-slot="skeleton"]') === null);

  await act(async () => {
    vi.advanceTimersByTime(999);
  });
  assert.equal(box.getAttribute("data-shown"), "false");
  assert.ok(box.querySelector('[data-slot="skeleton"]') === null);

  await act(async () => {
    vi.advanceTimersByTime(1);
  });
  assert.equal(box.getAttribute("data-shown"), "true");
  const skeleton = box.querySelector('[data-slot="skeleton"]');
  assert.ok(skeleton !== null);
  assert.ok(skeleton.className.includes("rounded-container"));
  assert.ok(skeleton.className.includes("data-[variant=block]:rounded-container"));
  assert.ok(!skeleton.className.includes("data-[variant=block]:rounded-sticker"));
});
