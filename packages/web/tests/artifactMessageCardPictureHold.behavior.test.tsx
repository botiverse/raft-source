/**
 * A message's Artifact card doesn't drop from the large card to the small one when a new version comes (#triage:#642).
 * The card kept from before shows the last version's screenshot; the new version's card has none until its publish
 * check is done (server cardCheckShots), so the card keeps the picture's box, empty, and reads its card again until
 * the new screenshot comes, or the check's run window has passed. Needs a DOM: run with `pnpm run test:dom`.
 */
import "./helpers/domSetup";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ArtifactCard } from "@botiverse/raft-shared";

import api from "../src/api/client";
import ArtifactMessageCard from "../src/apps/artifacts/ArtifactMessageCard";
import { apiArtifactSource } from "../src/apps/artifacts/apiArtifactSource";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { HELD_PICTURE_MAX_MS, HELD_PICTURE_REREAD_MS } from "../src/apps/artifacts/artifactCardPicture";
import { subscribeObjectSummaryInvalidation } from "../src/objects/objectSummaryLoader";
import type { ObjectSummaryInvalidation } from "../src/objects/objectSummaryLoader";
import { resetArtifactScreenshotsForTests } from "../src/apps/artifacts/artifactScreenshot";
import { TestIntlProvider } from "./helpers/intl";

let urlSeq = 0;
URL.createObjectURL = () => `blob:hold-${++urlSeq}`;
URL.revokeObjectURL = () => {};

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetArtifactScreenshotsForTests();
  setArtifactSourceForTests(null);
});

function card(id: string, version: number, preview: ArtifactCard["preview"] | { kind: "screenshot"; desktop: string; phone: null }): ArtifactCard {
  return {
    id,
    kind: "html",
    title: "桌面多开 Server",
    description: null,
    version,
    latestVersion: version,
    pinned: false,
    commentCount: 0,
    updatedAt: "2026-11-26T06:00:00Z",
    author: { type: "agent", id: "a1", name: "samuel", displayName: "Samuel", avatarUrl: null },
    home: { kind: "server" },
    facts: {},
    preview,
    settled: null,
  } as unknown as ArtifactCard;
}

const shot = (file: string) => ({ kind: "screenshot" as const, desktop: file, phone: null });

function draw(shown: ArtifactCard) {
  return (
    <TestIntlProvider>
      <ArtifactMessageCard reference={{ status: "ok", card: shown } as never} />
    </TestIntlProvider>
  );
}

/** Every card is on screen: an observer that reports each target as it is observed. */
class OnScreenObserver {
  readonly root = null;
  readonly rootMargin = "0px";
  readonly thresholds = [0];
  constructor(private readonly callback: IntersectionObserverCallback) {}
  observe(target: Element) {
    queueMicrotask(() => this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
  }
  unobserve() {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] { return []; }
}

function readsScreenshots() {
  vi.stubGlobal("IntersectionObserver", OnScreenObserver);
  vi.spyOn(api, "get").mockImplementation(async () => ({ data: new Blob(["png"], { type: "image/png" }) }) as never);
}

it("keeps the picture's box when the new version's card has no screenshot yet, and fills it when one comes", async () => {
  readsScreenshots();
  const view = render(draw(card("pt_hold", 1, shot("file_v1"))));
  await act(async () => {});
  expect(screen.getByTestId("artifact-card-cover").getAttribute("data-cover")).toBe("screenshot");

  // The new version, its publish check still running: no screenshot on its card.
  view.rerender(draw(card("pt_hold", 2, { kind: "none" })));
  expect(screen.queryByTestId("artifact-card-cover")).toBeNull();
  expect(screen.getByTestId("artifact-card-cover-pending").getAttribute("data-cover-state")).toBe("held");

  // A later read has the new version's screenshot: it fills the same box.
  view.rerender(draw(card("pt_hold", 2, shot("file_v2"))));
  expect(screen.getByTestId("artifact-card-cover-pending").getAttribute("data-cover-state")).toBe("loading");
  await act(async () => {});
  expect(screen.getByTestId("artifact-card-cover").getAttribute("data-cover")).toBe("screenshot");
});

it("holds no box for a card that never had a picture, or for another Artifact", async () => {
  readsScreenshots();
  const view = render(draw(card("pt_plain", 1, { kind: "none" })));
  expect(screen.queryByTestId("artifact-card-cover-pending")).toBeNull();

  view.rerender(draw(card("pt_pictured", 1, shot("file_a"))));
  await act(async () => {});
  expect(screen.getByTestId("artifact-card-cover")).toBeTruthy();
  view.rerender(draw(card("pt_other", 1, { kind: "none" })));
  expect(screen.queryByTestId("artifact-card-cover-pending")).toBeNull();
  expect(screen.queryByTestId("artifact-card-cover")).toBeNull();
});

it("draws a Markdown excerpt that takes the picture's place as it is", async () => {
  readsScreenshots();
  const view = render(draw(card("pt_md", 1, shot("file_md"))));
  await act(async () => {});
  view.rerender(draw({ ...card("pt_md", 2, { kind: "excerpt", text: "# Plan\n\nThe words." }), kind: "markdown" } as ArtifactCard));
  expect(screen.queryByTestId("artifact-card-cover-pending")).toBeNull();
  expect(screen.getByTestId("artifact-card-excerpt")).toBeTruthy();
});

it("reads the held card again until the new screenshot comes, and lets go once no check can still run", async () => {
  readsScreenshots();
  // Through Raft's API, a card is read again by forgetting its summary.
  setArtifactSourceForTests(apiArtifactSource);
  const asked: ObjectSummaryInvalidation[] = [];
  const unsubscribe = subscribeObjectSummaryInvalidation((change) => asked.push(change));
  try {
    const view = render(draw(card("pt_wait", 1, shot("file_w1"))));
    await act(async () => {});
    vi.useFakeTimers();
    view.rerender(draw(card("pt_wait", 2, { kind: "none" })));
    expect(asked).toEqual([]);

    act(() => { vi.advanceTimersByTime(HELD_PICTURE_REREAD_MS); });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ kind: "artifact", id: "pt_wait", ref: { id: "pt_wait" } });
    expect(asked[0]?.ref).not.toHaveProperty("version");
    act(() => { vi.advanceTimersByTime(HELD_PICTURE_REREAD_MS); });
    expect(asked).toHaveLength(2);
    expect(screen.getByTestId("artifact-card-cover-pending").getAttribute("data-cover-state")).toBe("held");

    act(() => { vi.advanceTimersByTime(HELD_PICTURE_MAX_MS); });
    expect(screen.queryByTestId("artifact-card-cover-pending")).toBeNull();
    const after = asked.length;
    act(() => { vi.advanceTimersByTime(HELD_PICTURE_REREAD_MS * 4); });
    expect(asked).toHaveLength(after);
  } finally {
    unsubscribe();
  }
});

it("stops reading again once the new screenshot is on the card", async () => {
  readsScreenshots();
  // Through Raft's API, a card is read again by forgetting its summary.
  setArtifactSourceForTests(apiArtifactSource);
  const asked: ObjectSummaryInvalidation[] = [];
  const unsubscribe = subscribeObjectSummaryInvalidation((change) => asked.push(change));
  try {
    const view = render(draw(card("pt_done", 1, shot("file_d1"))));
    await act(async () => {});
    view.rerender(draw(card("pt_done", 2, { kind: "none" })));
    view.rerender(draw(card("pt_done", 2, shot("file_d2"))));
    await act(async () => {});
    expect(screen.getByTestId("artifact-card-cover")).toBeTruthy();
    vi.useFakeTimers();
    act(() => { vi.advanceTimersByTime(HELD_PICTURE_REREAD_MS * 4); });
    expect(asked).toEqual([]);
  } finally {
    unsubscribe();
  }
});
