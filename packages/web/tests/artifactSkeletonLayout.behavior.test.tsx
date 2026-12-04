/**
 * Artifacts home and direct-link loading skeletons (#proj-raft-ui:#292):
 * - Home skeleton reserves a date-group heading bar in grouped mode so the
 *   first card row never jumps down when section headings arrive.
 * - Direct-link loading header reserves the leading home-link slot (arrow +
 *   desktop label bar, arrow-only on phone widths; arrow-only on public pages)
 *   when no explicit back handler is present, preventing the title from
 *   shifting right once `← #channel` loads.
 */
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { vi } from "vitest";

import { TestIntlProvider } from "./helpers/intl";
import { ArtifactDashboardSkeleton } from "../src/apps/artifacts/ArtifactDashboardSkeleton";
import ArtifactLinkLoading, { ArtifactPageLoadingLayout } from "../src/apps/artifacts/ArtifactLinkLoading";
import { ARTIFACT_SKELETON_DELAY_MS } from "../src/apps/artifacts/artifactSkeletonShown";
import { ARTIFACT_SPLASH_APPEAR_AFTER_MS } from "../src/apps/artifacts/artifactSplash";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

test("ArtifactDashboardSkeleton reserves a date-group heading bar in grouped grid and list modes and omits it when ungrouped", async () => {
  vi.useFakeTimers();

  const { rerender } = render(
    <TestIntlProvider>
      <ArtifactDashboardSkeleton layout="grid" phone={false} />
    </TestIntlProvider>,
  );

  await act(async () => {
    vi.advanceTimersByTime(ARTIFACT_SKELETON_DELAY_MS);
  });

  const gridRoot = screen.getByTestId("artifacts-all-skeleton");
  assert.equal(gridRoot.getAttribute("data-layout"), "grid");
  assert.ok(gridRoot.querySelector('[data-testid="artifacts-skeleton-date-heading"]') !== null);
  assert.equal(screen.getAllByTestId("artifacts-skeleton-tile").length, 10);

  rerender(
    <TestIntlProvider>
      <ArtifactDashboardSkeleton layout="list" phone={false} grouped />
    </TestIntlProvider>,
  );
  const listRoot = screen.getByTestId("artifacts-all-skeleton");
  assert.equal(listRoot.getAttribute("data-layout"), "list");
  assert.ok(listRoot.querySelector('[data-testid="artifacts-skeleton-date-heading"]') !== null);
  assert.equal(screen.getAllByTestId("artifacts-skeleton-list-row").length, 8);

  rerender(
    <TestIntlProvider>
      <ArtifactDashboardSkeleton layout="grid" phone={false} grouped={false} />
    </TestIntlProvider>,
  );
  assert.ok(screen.queryByTestId("artifacts-skeleton-date-heading") === null);
});

test("ArtifactLinkLoading reserves the leading home-link slot when there is no history back action", async () => {
  vi.useFakeTimers();

  const { rerender } = render(
    <TestIntlProvider>
      <ArtifactLinkLoading />
    </TestIntlProvider>,
  );

  // Reserved before the 1s splash reveal so the title stays anchored from frame 0.
  const backSlot = screen.getByTestId("artifact-page-back-slot");
  assert.equal(backSlot.tagName, "SPAN");
  assert.equal(backSlot.getAttribute("aria-hidden"), "true");
  assert.equal(backSlot.getAttribute("tabindex"), "-1");
  assert.ok(backSlot.querySelector("svg") === null);
  assert.ok(screen.getByTestId("artifact-page-back-icon-slot").firstElementChild === null);
  const labelSlot = screen.getByTestId("artifact-page-back-label-slot");
  assert.ok(labelSlot.className.includes("hidden"));
  assert.ok(labelSlot.className.includes("md:flex"));
  assert.ok(screen.queryByTestId("artifact-page-back") === null);

  await act(async () => {
    vi.advanceTimersByTime(ARTIFACT_SPLASH_APPEAR_AFTER_MS);
  });
  assert.ok(screen.getByTestId("artifact-page-back-icon-slot").firstElementChild !== null);
  assert.ok(backSlot.querySelector("svg") === null);
  assert.ok(screen.getByTestId("artifact-page-back-label-slot").firstElementChild !== null);

  // Public page omits the conversation label slot (reserving only the leading icon slot).
  rerender(
    <TestIntlProvider>
      <ArtifactLinkLoading homeLabelSlot={false} />
    </TestIntlProvider>,
  );
  assert.ok(screen.queryByTestId("artifact-page-back-slot") !== null);
  assert.ok(screen.queryByTestId("artifact-page-back-label-slot") === null);

  // When an in-app page sits behind the link, the real Back button renders instead of the slot placeholder.
  const onGoBack = vi.fn();
  rerender(
    <TestIntlProvider>
      <ArtifactPageLoadingLayout hostShell={false} onGoBack={onGoBack} testId="artifact-page-loading">
        <div>loading</div>
      </ArtifactPageLoadingLayout>
    </TestIntlProvider>,
  );
  assert.ok(screen.queryByTestId("artifact-page-back-slot") === null);
  fireEvent.click(screen.getByTestId("artifact-page-back"));
  assert.equal(onGoBack.mock.calls.length, 1);
});
