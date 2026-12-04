/**
 * Artifacts grid screenshot loading (#proj-frontend:#107):
 * - Sibling cards under the same scroll container share one IntersectionObserver
 *   and cache `scrollRootOf` across the commit rather than forcing N synchronous
 *   layouts and N observer instances.
 * - Concurrent full-size screenshot blob fetches are capped (<= 4 in flight) so
 *   initial grid mount does not burst 15+ PNG downloads + CORS preflights at once.
 * - Cached screenshots render immediately without creating an observer.
 */
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { useState } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, test, vi } from "vitest";
import type { ArtifactCard } from "@botiverse/raft-shared";

import api from "../src/api/client";
import { resetArtifactScreenshotsForTests, useArtifactScreenshotSrc } from "../src/apps/artifacts/artifactScreenshot";

let urlSeq = 0;
URL.createObjectURL = () => `blob:shot-${++urlSeq}`;
URL.revokeObjectURL = () => {};

function screenshotCard(index: number): ArtifactCard {
  return {
    id: `pt_shot_${index}`,
    version: 1,
    title: `Artifact ${index}`,
    preview: {
      kind: "screenshot",
      desktop: `file_desktop_${index}`,
      phone: null,
    },
  } as unknown as ArtifactCard;
}

function CardProbe({ card }: { card: ArtifactCard }) {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const { src, loading } = useArtifactScreenshotSrc(card, false, node);
  return (
    <div
      ref={setNode}
      data-testid={`card-${card.id}`}
      data-src={src ?? ""}
      data-loading={loading ? "1" : "0"}
    />
  );
}

interface FakeObserverInstance {
  callback: IntersectionObserverCallback;
  options: IntersectionObserverInit | undefined;
  targets: Set<Element>;
  disconnected: boolean;
  triggerIntersect(targets?: Iterable<Element>): void;
}

function installFakeIntersectionObserver() {
  const original = globalThis.IntersectionObserver;
  const instances: FakeObserverInstance[] = [];
  class FakeIntersectionObserver implements IntersectionObserver {
    readonly root: Element | Document | null;
    readonly rootMargin: string;
    readonly thresholds: ReadonlyArray<number> = [0];
    private readonly record: FakeObserverInstance;

    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.root = options?.root ?? null;
      this.rootMargin = options?.rootMargin ?? "0px";
      this.record = {
        callback,
        options,
        targets: new Set(),
        disconnected: false,
        triggerIntersect: (targets) => {
          const list = [...(targets ?? this.record.targets)];
          const entries = list.map((target) => ({
            target,
            isIntersecting: true,
          }) as IntersectionObserverEntry);
          callback(entries, this);
        },
      };
      instances.push(this.record);
    }

    observe(target: Element) {
      this.record.targets.add(target);
    }

    unobserve(target: Element) {
      this.record.targets.delete(target);
    }

    disconnect() {
      this.record.disconnected = true;
      this.record.targets.clear();
    }

    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }
  globalThis.IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver;
  return {
    instances,
    restore() {
      globalThis.IntersectionObserver = original;
    },
  };
}

afterEach(() => {
  cleanup();
  resetArtifactScreenshotsForTests();
  vi.restoreAllMocks();
});

test("sibling screenshot cards share one IntersectionObserver, cap concurrent reads at 4, and skip observers once cached", async () => {
  const io = installFakeIntersectionObserver();
  const pending: Array<{ route: string; resolve: () => void }> = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const getSpy = vi.spyOn(api, "get").mockImplementation((route: string) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise((resolve) => {
      pending.push({
        route,
        resolve: () => {
          inFlight -= 1;
          resolve({ data: new Blob(["png"], { type: "image/png" }) } as never);
        },
      });
    });
  });

  try {
    const cards = Array.from({ length: 8 }, (_, index) => screenshotCard(index));
    const view = render(
      <div data-testid="grid">
        {cards.map((card) => (
          <CardProbe key={card.id} card={card} />
        ))}
      </div>,
    );

    assert.equal(io.instances.length, 1, "all 8 cards share one IntersectionObserver");
    assert.equal(io.instances[0]!.targets.size, 8, "all 8 cards are observed by the shared observer");
    assert.equal(getSpy.mock.calls.length, 0, "no screenshot fetched before intersecting");

    await act(async () => {
      io.instances[0]!.triggerIntersect();
    });

    assert.equal(maxInFlight, 4, "at most 4 screenshot requests run concurrently");
    assert.equal(pending.length, 4, "first 4 requests start immediately while 4 wait in the queue");
    assert.equal(io.instances[0]!.disconnected, true, "shared observer disconnects once all targets intersect");

    // Drain first batch of 4; remaining 4 should start.
    await act(async () => {
      for (const req of pending.splice(0, 4)) req.resolve();
    });
    assert.equal(maxInFlight, 4, "concurrency stays capped at 4 for the queued batch");
    assert.equal(pending.length, 4, "second batch of 4 starts as slots free up");

    await act(async () => {
      for (const req of pending.splice(0, 4)) req.resolve();
    });

    assert.equal(getSpy.mock.calls.length, 8, "all 8 screenshots eventually load");
    for (const card of cards) {
      const el = view.getByTestId(`card-${card.id}`);
      assert.match(el.getAttribute("data-src") ?? "", /^blob:shot-/);
      assert.equal(el.getAttribute("data-loading"), "0");
    }

    // Re-mounting a card whose screenshot is already cached needs no observer or fetch.
    const observersBefore = io.instances.length;
    const remounted = render(<CardProbe card={cards[0]!} />);
    const el = remounted.getAllByTestId(`card-${cards[0]!.id}`).at(-1)!;
    assert.match(el.getAttribute("data-src") ?? "", /^blob:shot-/);
    assert.equal(io.instances.length, observersBefore, "cached screenshot does not allocate an IntersectionObserver");
    assert.equal(getSpy.mock.calls.length, 8, "cached screenshot does not re-fetch");
  } finally {
    io.restore();
  }
});
