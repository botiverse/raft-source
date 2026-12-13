import "./helpers/domSetup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { asArtifactId, asServerId } from "@botiverse/raft-shared";
import type { ArtifactCard, ArtifactId, ArtifactViewerData } from "@botiverse/raft-shared";

import { setProductEventServerIdGetter } from "../src/analytics/track";
import { resetArtifactOpenIntentForTests } from "../src/apps/artifacts/artifactOpenIntent";
import {
  ARTIFACT_PRELOAD_MAX_CONCURRENT,
  resetArtifactPreloadForTests,
  useArtifactCardPreload,
} from "../src/apps/artifacts/artifactPreload";
import {
  artifactSource,
  peekPreloadedArtifactDetails,
  setArtifactSourceForTests,
  useArtifactViewer,
} from "../src/apps/artifacts/artifactSource";
import type { ArtifactSource, ArtifactViewerResult } from "../src/apps/artifacts/artifactApi";

type ObserverRecord = {
  callback: IntersectionObserverCallback;
  options?: IntersectionObserverInit;
  elements: Set<Element>;
};

const observers: ObserverRecord[] = [];

class FakeIntersectionObserver implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin: string;
  readonly thresholds: ReadonlyArray<number>;
  private readonly record: ObserverRecord;

  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.rootMargin = options?.rootMargin ?? "0px";
    this.thresholds = Array.isArray(options?.threshold) ? options.threshold : [options?.threshold ?? 0];
    this.record = { callback, options, elements: new Set() };
    observers.push(this.record);
  }
  observe(target: Element): void {
    this.record.elements.add(target);
  }
  unobserve(target: Element): void {
    this.record.elements.delete(target);
  }
  disconnect(): void {
    this.record.elements.clear();
  }
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

function triggerIntersection(rootMarginExact: string, target: Element, isIntersecting: boolean): void {
  const observer = observers.find((o) => (o.options?.rootMargin ?? "0px") === rootMarginExact);
  if (!observer) throw new Error(`No IntersectionObserver matching ${rootMarginExact}`);
  observer.callback(
    [{ target, isIntersecting } as IntersectionObserverEntry],
    {} as IntersectionObserver,
  );
}

/** Minimal JWT with `sub` so `artifactReaderScope()` resolves to a signed-in reader scope. */
function fakeJwtFor(sub: string): string {
  const b64 = (obj: object) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64({ alg: "none", typ: "JWT" })}.${b64({ type: "access", sub })}.sig`;
}

function makeCard(id: ArtifactId, kind: ArtifactCard["kind"] = "html"): ArtifactCard {
  return {
    id,
    title: `Title ${id}`,
    description: null,
    kind,
    version: 2,
    latestVersion: 2,
    pinned: false,
    updatedAt: "2026-11-28T12:00:00Z",
    commentCount: 0,
    following: false,
    author: { type: "user", id: "u1", name: "Remy" },
    home: { kind: "server" },
    facts: { fileCount: 1, totalBytes: 1200 },
  };
}

function makeViewerData(card: ArtifactCard): ArtifactViewerData {
  return {
    card,
    viewer: { type: "user", id: "u1", name: "Remy" },
    files: [{ path: card.kind === "text" ? "notes.txt" : "index.html", kind: card.kind, sizeBytes: 1200, isEntry: true }],
    versions: [{ number: card.version, publishedAt: "2026-11-28T12:00:00Z", author: card.author, note: null, fileCount: 1, totalBytes: 1200 }],
    capabilities: { comment: true, publish: false, delete: false, share: false, changeHome: false, narrowHome: false, unpublish: false, takedown: false, restore: false, settle: false },
  };
}

function PreloadHarness({ cards }: { cards: ArtifactCard[] }) {
  return (
    <div>
      {cards.map((card) => (
        <SingleCard key={card.id} card={card} />
      ))}
    </div>
  );
}

function SingleCard({ card }: { card: ArtifactCard }) {
  const ref = useArtifactCardPreload(card);
  return <div ref={ref} data-testid={`card-${card.id}`} />;
}

describe("artifactPreload viewport rules", () => {
  const origIO = globalThis.IntersectionObserver;
  const origConnection = Object.getOwnPropertyDescriptor(navigator, "connection");

  beforeEach(() => {
    observers.length = 0;
    globalThis.IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver;
    localStorage.setItem("slock_access_token", fakeJwtFor("u1"));
    setProductEventServerIdGetter(() => asServerId("22222222-2222-4222-8222-222222222222"));
    resetArtifactPreloadForTests();
    resetArtifactOpenIntentForTests();
  });

  afterEach(() => {
    cleanup();
    resetArtifactPreloadForTests();
    resetArtifactOpenIntentForTests();
    setArtifactSourceForTests(null);
    localStorage.removeItem("slock_access_token");
    setProductEventServerIdGetter(() => undefined);
    globalThis.IntersectionObserver = origIO;
    if (origConnection) Object.defineProperty(navigator, "connection", origConnection);
    else Reflect.deleteProperty(navigator as object, "connection");
  });

  it("caps concurrency at 2, cancels unstarted queued cards on viewport exit, and never calls viewer()", async () => {
    const base = artifactSource();
    const resolvers = new Map<string, (res: ArtifactViewerResult) => void>();
    const detailsCalls: string[] = [];
    const viewerSpy = vi.fn(base.viewer);

    const cards = [
      makeCard(asArtifactId("pt_11111111-1111-4111-8111-111111111111"), "html"),
      makeCard(asArtifactId("pt_22222222-2222-4222-8222-222222222222"), "markdown"),
      makeCard(asArtifactId("pt_33333333-3333-4333-8333-333333333333"), "pdf"),
      makeCard(asArtifactId("pt_44444444-4444-4444-8444-444444444444"), "text"),
    ];
    const dataById = new Map(cards.map((c) => [c.id, makeViewerData(c)]));

    setArtifactSourceForTests({
      ...base,
      viewer: viewerSpy,
      details: (target) => {
        detailsCalls.push(target.id);
        return new Promise<ArtifactViewerResult>((resolve) => {
          resolvers.set(target.id, resolve);
        });
      },
    } as ArtifactSource);

    const { getByTestId } = render(<PreloadHarness cards={cards} />);

    // All 4 cards cross the screen middle line.
    for (const card of cards) {
      triggerIntersection("-49% 0px -49% 0px", getByTestId(`card-${card.id}`), true);
    }

    // Only 2 run concurrently; cards 3 & 4 remain queued.
    expect(ARTIFACT_PRELOAD_MAX_CONCURRENT).toBe(2);
    expect(detailsCalls).toEqual([cards[0]!.id, cards[1]!.id]);
    expect(viewerSpy).not.toHaveBeenCalled();

    // Card 3 leaves the viewport before starting -> cancelled from queue!
    triggerIntersection("0px", getByTestId(`card-${cards[2]!.id}`), false);

    // Finish card 1 -> card 4 starts next (card 3 was skipped!).
    resolvers.get(cards[0]!.id)!({ status: "ok", data: dataById.get(cards[0]!.id)! });
    await waitFor(() => expect(detailsCalls).toEqual([cards[0]!.id, cards[1]!.id, cards[3]!.id]));

    // Finish card 2 & card 4 -> preloaded details are cached read-only.
    resolvers.get(cards[1]!.id)!({ status: "ok", data: dataById.get(cards[1]!.id)! });
    resolvers.get(cards[3]!.id)!({ status: "ok", data: dataById.get(cards[3]!.id)! });
    await waitFor(() => {
      expect(peekPreloadedArtifactDetails({ id: cards[3]!.id, version: null })?.card.id).toBe(cards[3]!.id);
    });
    expect(peekPreloadedArtifactDetails({ id: cards[2]!.id, version: null })).toBeNull();
    expect(viewerSpy).not.toHaveBeenCalled();
  });

  it("skips preloading completely when navigator.connection.saveData is true", () => {
    Object.defineProperty(navigator, "connection", { value: { saveData: true }, configurable: true });
    const detailsSpy = vi.fn();
    setArtifactSourceForTests({ ...artifactSource(), details: detailsSpy } as ArtifactSource);

    const card = makeCard(asArtifactId("pt_55555555-5555-4555-8555-555555555555"), "html");
    const { getByTestId } = render(<PreloadHarness cards={[card]} />);
    triggerIntersection("-49% 0px -49% 0px", getByTestId(`card-${card.id}`), true);
    expect(detailsSpy).not.toHaveBeenCalled();
  });

  it("renders non-framed Artifacts immediately from preloaded details while viewer() refreshes in parallel", async () => {
    const card = makeCard(asArtifactId("pt_66666666-6666-4666-8666-666666666666"), "text");
    const preloadedData = makeViewerData(card);
    const freshData = makeViewerData({ ...card, title: "Updated title", version: 3, latestVersion: 3 });

    let resolveViewer!: (res: ArtifactViewerResult) => void;
    setArtifactSourceForTests({
      ...artifactSource(),
      details: async () => ({ status: "ok", data: preloadedData }),
      viewer: () => new Promise<ArtifactViewerResult>((resolve) => { resolveViewer = resolve; }),
    } as ArtifactSource);

    const { getByTestId } = render(<PreloadHarness cards={[card]} />);
    triggerIntersection("-49% 0px -49% 0px", getByTestId(`card-${card.id}`), true);
    await waitFor(() => expect(peekPreloadedArtifactDetails({ id: card.id, version: null })).not.toBeNull());

    function ViewerProbe() {
      const state = useArtifactViewer({ id: card.id, version: null });
      return <div data-testid="probe">{state.status === "ok" ? `${state.data.card.title}:${state.switching}` : state.status}</div>;
    }

    const { getByTestId: getProbe } = render(<ViewerProbe />);
    // Instant ok state from preloaded details before viewer() has resolved!
    expect(getProbe("probe").textContent).toBe(`${preloadedData.card.title}:true`);

    resolveViewer({ status: "ok", data: freshData });
    await waitFor(() => expect(getProbe("probe").textContent).toBe("Updated title:false"));
  });
});
