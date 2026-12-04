import assert from "node:assert/strict";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useCallback } from "react";
import { createPortal } from "react-dom";
import { afterEach, describe, test } from "vitest";

import {
  DisableFrameHost,
  FrameHostLayer,
  FrameHostProvider,
  FrameSlot,
  HostedFramePortal,
  getHostedFrameElement,
  isHostedFrameVisible,
  remeasureHostedFrames,
  suspendFramePointers,
  useFrameHost,
  useHostedFrame,
} from "../src/components/layout/frameHost";
import { moveNodeInto } from "../src/components/ui/moveNode";

function renderRailClaimed({ claim, claimedByLabel }: { claim: () => void; claimedByLabel?: string }) {
  return (
    <button type="button" data-testid="rail-claim-btn" onClick={claim}>
      Open in {claimedByLabel}
    </button>
  );
}

const TABS_A = ["a"] as const;
const TABS_AB = ["a", "b"] as const;
const TABS_ABC = ["a", "b", "c"] as const;
let recordedEvictions: string[] = [];
function recordEviction(id: string) {
  recordedEvictions.push(id);
}

function renderChannelClaimed({ claim, claimedByLabel }: { claim: () => void; claimedByLabel?: string }) {
  return (
    <button type="button" data-testid="channel-claim-btn" onClick={claim}>
      Open in {claimedByLabel}
    </button>
  );
}

function mockRect(element: Element, left: number, top: number, width: number, height: number): void {
  Object.defineProperty(element, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      x: left,
      y: top,
      toJSON: () => ({ left, top, width, height }),
    }),
  });
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("FrameHostLayer DOM behavior", () => {
  test("preserves the exact iframe DOM node and parent across expand and cross-pane moves without reload", () => {
    let iframeMountCount = 0;

    function PersistentIframe({ id }: { id: string }) {
      const container = useHostedFrame({ id });
      const iframeRef = useCallback((node: HTMLIFrameElement | null) => {
        if (node) iframeMountCount += 1;
      }, []);
      return container
        ? createPortal(
            <iframe
              data-testid={`hosted-iframe-${id}`}
              title="Hosted Artifact"
              sandbox=""
              ref={iframeRef}
            />,
            container,
          )
        : null;
    }

    function Harness({ mode }: { mode: "beside" | "expanded" | "pane-b" }) {
      return (
        <FrameHostProvider>
          <div className="relative" data-testid="workspace-row">
            <PersistentIframe id="artifact:doc-1@1#0" />
            {mode === "beside" ? (
              <div data-testid="column-a">
                <FrameSlot id="artifact:doc-1@1#0" layer="base" data-testid="slot-beside" />
              </div>
            ) : null}
            {mode === "expanded" ? (
              <div data-testid="expanded-surface">
                <FrameSlot id="artifact:doc-1@1#0" layer="base" data-testid="slot-expanded" />
              </div>
            ) : null}
            {mode === "pane-b" ? (
              <div data-testid="pane-b">
                <FrameSlot id="artifact:doc-1@1#0" layer="cover" data-testid="slot-pane-b" />
              </div>
            ) : null}
            <FrameHostLayer />
          </div>
        </FrameHostProvider>
      );
    }

    const { rerender } = render(<Harness mode="beside" />);
    const layer = document.querySelector("[data-frame-host-layer]")!;
    mockRect(layer, 0, 0, 1200, 800);
    mockRect(screen.getByTestId("slot-beside"), 600, 40, 480, 700);
    act(() => {
      window.dispatchEvent(new window.Event("resize"));
    });

    const iframeBefore = screen.getByTestId("hosted-iframe-artifact:doc-1@1#0") as HTMLIFrameElement;
    const parentBefore = iframeBefore.parentElement;
    const entryEl = document.querySelector('[data-frame-host-entry="artifact:doc-1@1#0"]') as HTMLElement;
    assert.ok(getHostedFrameElement("artifact:doc-1@1#0") === iframeBefore, "getHostedFrameElement returns the mounted iframe");
    assert.equal(isHostedFrameVisible("artifact:doc-1@1#0"), true);
    assert.equal(entryEl.style.transform, "translate3d(600px, 40px, 0)");
    assert.equal(entryEl.style.width, "480px");
    assert.equal(entryEl.style.zIndex, "var(--z-index-raised)");

    // Expand to full row: different slot container, SAME iframe instance & SAME parentElement!
    rerender(<Harness mode="expanded" />);
    mockRect(screen.getByTestId("slot-expanded"), 0, 40, 1200, 760);
    act(() => {
      window.dispatchEvent(new window.Event("resize"));
    });

    const iframeAfterExpand = screen.getByTestId("hosted-iframe-artifact:doc-1@1#0") as HTMLIFrameElement;
    assert.ok(iframeAfterExpand === iframeBefore, "iframe DOM node must not be recreated on expand");
    assert.ok(iframeAfterExpand.parentElement === parentBefore, "iframe parentElement must never reparent on expand");
    assert.equal(entryEl.style.transform, "translate3d(0px, 40px, 0)");
    assert.equal(entryEl.style.width, "1200px");

    // Move to cover-tier pane B: still the exact same iframe & parentElement, updated z-tier
    rerender(<Harness mode="pane-b" />);
    mockRect(screen.getByTestId("slot-pane-b"), 100, 20, 400, 600);
    act(() => {
      window.dispatchEvent(new window.Event("resize"));
    });

    const iframeAfterMove = screen.getByTestId("hosted-iframe-artifact:doc-1@1#0") as HTMLIFrameElement;
    assert.ok(iframeAfterMove === iframeBefore, "iframe DOM node must survive cross-pane move");
    assert.ok(iframeAfterMove.parentElement === parentBefore, "iframe parentElement must survive cross-pane move");
    assert.equal(entryEl.style.zIndex, "var(--z-index-cover)");
    assert.equal(iframeMountCount, 1, "iframe ref should only mount once across all layout moves");
  });

  test("hides background frames with visibility:hidden + inert + blur (never display:none) and suspends pointers during drag", () => {
    function AppHarness({ visible }: { visible: boolean }) {
      useHostedFrame({
        id: "app:s1:stamp",
        render: () => (
          <>
            <iframe data-testid="stamp-iframe" title="Stamp" sandbox="" />
            <button type="button" data-testid="stamp-focusable">Focus</button>
          </>
        ),
      });
      return (
        <div className="relative">
          <FrameSlot id="app:s1:stamp" visible={visible} data-testid="stamp-slot" />
          <FrameHostLayer />
        </div>
      );
    }

    const { rerender } = render(
      <FrameHostProvider>
        <AppHarness visible />
      </FrameHostProvider>,
    );
    const layer = document.querySelector("[data-frame-host-layer]")!;
    mockRect(layer, 0, 0, 1200, 800);
    mockRect(screen.getByTestId("stamp-slot"), 200, 50, 600, 700);
    act(() => {
      window.dispatchEvent(new window.Event("resize"));
    });

    const entryEl = document.querySelector('[data-frame-host-entry="app:s1:stamp"]') as HTMLElement;
    const focusTarget = screen.getByTestId("stamp-focusable") as HTMLButtonElement;
    assert.equal(isHostedFrameVisible("app:s1:stamp"), true);
    assert.equal(entryEl.style.visibility, "visible");
    assert.equal(entryEl.style.pointerEvents, "auto");

    // Drag/resize pointer suppression
    let resume!: () => void;
    act(() => {
      resume = suspendFramePointers();
    });
    assert.equal(entryEl.style.pointerEvents, "none");
    act(() => {
      resume();
    });
    assert.equal(entryEl.style.pointerEvents, "auto");

    // Focus inside the hosted entry, then hide the slot => must blur and preserve box dimensions without display:none
    focusTarget.focus();
    assert.ok(document.activeElement === focusTarget, "hosted entry should hold focus before hiding");

    rerender(
      <FrameHostProvider>
        <AppHarness visible={false} />
      </FrameHostProvider>,
    );

    assert.equal(isHostedFrameVisible("app:s1:stamp"), false);
    assert.ok(document.activeElement !== focusTarget, "hiding a hosted frame must blur focus inside it");
    assert.equal(entryEl.style.visibility, "hidden");
    assert.equal(entryEl.style.pointerEvents, "none");
    assert.notEqual(entryEl.style.display, "none");
    assert.equal(entryEl.style.width, "600px", "preserves last non-zero width while hidden");
    assert.equal(entryEl.getAttribute("aria-hidden"), "true");
    assert.equal(entryEl.inert, true);
  });

  test("renders claimedElsewhere placeholder when two slots share an id and transfers ownership on claim()", () => {
    function MultiSlotHarness() {
      useHostedFrame({
        id: "app:s1:notes",
        render: () => <iframe data-testid="notes-iframe" title="Notes" sandbox="" />,
      });
      return (
        <div className="relative">
          <FrameSlot
            id="app:s1:notes"
            label="Main Rail"
            data-testid="slot-rail"
            renderClaimedElsewhere={renderRailClaimed}
          />
          <FrameSlot
            id="app:s1:notes"
            label="#proj-workspace"
            data-testid="slot-channel"
            renderClaimedElsewhere={renderChannelClaimed}
          />
          <FrameHostLayer />
        </div>
      );
    }

    render(
      <FrameHostProvider>
        <MultiSlotHarness />
      </FrameHostProvider>,
    );
    const layer = document.querySelector("[data-frame-host-layer]")!;
    mockRect(layer, 0, 0, 1200, 800);
    mockRect(screen.getByTestId("slot-rail"), 0, 0, 800, 700);
    mockRect(screen.getByTestId("slot-channel"), 700, 0, 480, 700);
    act(() => {
      window.dispatchEvent(new window.Event("resize"));
    });

    const iframe = screen.getByTestId("notes-iframe");
    const entryEl = document.querySelector('[data-frame-host-entry="app:s1:notes"]') as HTMLElement;
    // Channel slot mounted second => wins initially; rail slot renders placeholder
    assert.equal(entryEl.style.transform, "translate3d(700px, 0px, 0)");
    assert.equal(screen.getByTestId("rail-claim-btn").textContent, "Open in #proj-workspace");
    assert.ok(screen.queryByTestId("channel-claim-btn") === null, "winning channel slot must not show placeholder");

    // Clicking claim in rail transfers iframe without remounting it
    fireEvent.click(screen.getByTestId("rail-claim-btn"));
    assert.ok(screen.getByTestId("notes-iframe") === iframe, "claiming must reuse exact iframe node");
    assert.equal(entryEl.style.transform, "translate3d(0px, 0px, 0)");
    assert.ok(screen.queryByTestId("rail-claim-btn") === null, "claiming rail slot must clear its placeholder");
    assert.equal(screen.getByTestId("channel-claim-btn").textContent, "Open in Main Rail");
  });

  test("DisableFrameHost opts dialog subtrees out of the workspace fixed host layer", () => {
    function Probe() {
      const host = useFrameHost();
      return <span data-testid="probe">{host ? "hosted" : "inline"}</span>;
    }

    render(
      <FrameHostProvider>
        <DisableFrameHost>
          <Probe />
        </DisableFrameHost>
      </FrameHostProvider>,
    );
    assert.equal(screen.getByTestId("probe").textContent, "inline");
  });

  test("reparenting the panel host via appendChild (Safari/Firefox fallback without moveBefore) leaves hosted iframe untouched", () => {
    function PortalArtifact() {
      const container = useHostedFrame({ id: "artifact:safari-1@1#0" });
      return (
        <>
          <FrameSlot id="artifact:safari-1@1#0" data-testid="safari-slot" />
          {container
            ? createPortal(<iframe data-testid="safari-iframe" title="Safari Artifact" sandbox="" />, container)
            : null}
        </>
      );
    }

    render(
      <FrameHostProvider>
        <div className="relative" data-testid="row">
          <div data-testid="col-1">
            <div data-testid="panel-host">
              <PortalArtifact />
            </div>
          </div>
          <div data-testid="col-2" />
          <FrameHostLayer />
        </div>
      </FrameHostProvider>,
    );

    const layer = document.querySelector("[data-frame-host-layer]")!;
    const col2 = screen.getByTestId("col-2");
    const panelHost = screen.getByTestId("panel-host");
    const slot = screen.getByTestId("safari-slot");
    const iframe = screen.getByTestId("safari-iframe") as HTMLIFrameElement;
    const originalParent = iframe.parentElement;

    mockRect(layer, 0, 0, 1200, 800);
    mockRect(slot, 100, 40, 480, 700);
    act(() => {
      remeasureHostedFrames();
    });

    // Simulate Safari/Firefox moveNodeInto without moveBefore (appendChild reparents panelHost)
    const entryEl = document.querySelector('[data-frame-host-entry="artifact:safari-1@1#0"]') as HTMLElement;
    let frameNodeRemoved = false;
    const mo = new MutationObserver((records) => {
      for (const r of records) {
        if (Array.from(r.removedNodes).includes(iframe) || Array.from(r.removedNodes).includes(entryEl)) {
          frameNodeRemoved = true;
        }
      }
    });
    mo.observe(layer, { childList: true, subtree: true });

    act(() => {
      moveNodeInto(col2, panelHost);
      mockRect(slot, 650, 40, 480, 700);
      remeasureHostedFrames();
    });
    mo.disconnect();

    assert.equal(frameNodeRemoved, false, "hosted iframe must never be removed/reparented during moveNodeInto");
    assert.ok(iframe.parentElement === originalParent, "iframe stays attached to the exact same host container");
    assert.equal(entryEl.style.transform, "translate3d(650px, 40px, 0)");
    assert.equal(
      entryEl.style.zIndex,
      "var(--z-index-raised)",
      "base hosted entries must use z-raised (1) so positioned flex columns with CSS order > 0 never paint over them",
    );
  });

  test("hides hosted frame when an ancestor becomes visibility:hidden (e.g. expanded sibling column)", () => {
    function AncestorHiddenHarness({ ancestorHidden }: { ancestorHidden: boolean }) {
      return (
        <FrameHostProvider>
          <div className="relative">
            <div style={{ visibility: ancestorHidden ? "hidden" : "visible" }} data-testid="sibling-column">
              <FrameSlot id="artifact:sibling-1" data-testid="sibling-slot" />
              <HostedFramePortal id="artifact:sibling-1">
                <iframe data-testid="sibling-iframe" title="Sibling Artifact" sandbox="" />
              </HostedFramePortal>
            </div>
            <FrameHostLayer />
          </div>
        </FrameHostProvider>
      );
    }

    const { rerender } = render(<AncestorHiddenHarness ancestorHidden={false} />);
    const layer = document.querySelector("[data-frame-host-layer]")!;
    const slot = screen.getByTestId("sibling-slot");
    mockRect(layer, 0, 0, 1200, 800);
    mockRect(slot, 100, 40, 480, 700);
    act(() => {
      remeasureHostedFrames();
    });

    const entryEl = document.querySelector('[data-frame-host-entry="artifact:sibling-1"]') as HTMLElement;
    assert.equal(isHostedFrameVisible("artifact:sibling-1"), true);
    assert.equal(entryEl.style.visibility, "visible");

    // Ancestor gets visibility:hidden while keeping its non-zero rect => hosted frame must hide
    rerender(<AncestorHiddenHarness ancestorHidden />);
    act(() => {
      remeasureHostedFrames();
    });
    assert.equal(isHostedFrameVisible("artifact:sibling-1"), false);
    assert.equal(entryEl.style.visibility, "hidden");
    assert.equal(entryEl.inert, true);
  });

  test("re-registers an LRU-evicted portal entry once its slot becomes visible again without cascading", async () => {
    recordedEvictions = [];

    function EvictionHarness({ activeId, openTabs }: { activeId: "a" | "b" | "c"; openTabs: readonly ("a" | "b" | "c")[] }) {
      return (
        <FrameHostProvider maxHiddenEntries={1}>
          <div className="relative">
            {openTabs.includes("a") ? (
              <>
                <FrameSlot id="portal:a" visible={activeId === "a"} data-testid="slot-a" />
                <HostedFramePortal id="portal:a" onEvict={recordEviction}>
                  <iframe data-testid="iframe-a" title="A" sandbox="" />
                </HostedFramePortal>
              </>
            ) : null}
            {openTabs.includes("b") ? (
              <>
                <FrameSlot id="portal:b" visible={activeId === "b"} data-testid="slot-b" />
                <HostedFramePortal id="portal:b" onEvict={recordEviction}>
                  <iframe data-testid="iframe-b" title="B" sandbox="" />
                </HostedFramePortal>
              </>
            ) : null}
            {openTabs.includes("c") ? (
              <>
                <FrameSlot id="portal:c" visible={activeId === "c"} data-testid="slot-c" />
                <HostedFramePortal id="portal:c" onEvict={recordEviction}>
                  <iframe data-testid="iframe-c" title="C" sandbox="" />
                </HostedFramePortal>
              </>
            ) : null}
            <FrameHostLayer />
          </div>
        </FrameHostProvider>
      );
    }

    const { rerender } = render(<EvictionHarness activeId="a" openTabs={TABS_A} />);
    const layer = document.querySelector("[data-frame-host-layer]")!;
    mockRect(layer, 0, 0, 1200, 800);
    mockRect(screen.getByTestId("slot-a"), 0, 0, 400, 400);
    await act(async () => {
      remeasureHostedFrames();
    });
    assert.deepEqual(recordedEvictions, []);

    // Open b and switch to it => a becomes hidden (1 hidden <= max 1)
    rerender(<EvictionHarness activeId="b" openTabs={TABS_AB} />);
    mockRect(screen.getByTestId("slot-b"), 0, 0, 400, 400);
    await act(async () => {
      remeasureHostedFrames();
    });
    assert.deepEqual(recordedEvictions, []);

    // Open c and switch to it => both a and b are hidden (2 hidden > max 1) => oldest hidden (a) evicted without cascade
    rerender(<EvictionHarness activeId="c" openTabs={TABS_ABC} />);
    mockRect(screen.getByTestId("slot-c"), 0, 0, 400, 400);
    await act(async () => {
      remeasureHostedFrames();
    });
    assert.deepEqual(recordedEvictions, ["portal:a"]);
    assert.ok(screen.queryByTestId("iframe-a") === null, "evicted portal iframe is unmounted while hidden");

    // Switching back to a re-registers portal:a cleanly on demand
    rerender(<EvictionHarness activeId="a" openTabs={TABS_ABC} />);
    await act(async () => {
      remeasureHostedFrames();
    });
    assert.ok(screen.queryByTestId("iframe-a") !== null, "evicted portal iframe revives when its slot becomes visible again");
    assert.equal(isHostedFrameVisible("portal:a"), true);
  });
});
