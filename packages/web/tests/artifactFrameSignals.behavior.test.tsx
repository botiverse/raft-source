import assert from "node:assert/strict";
import "./helpers/domSetup";
import { useMemo, useRef, useState } from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { AnnotationReport } from "@botiverse/porthole";
import type { PortholeFrameProps } from "@botiverse/porthole/react";
import { asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactWebFrame } from "@botiverse/raft-shared";

import { ArtifactCardShell } from "../src/apps/artifacts/ArtifactCardShell";
import { surfaceEntry } from "../src/apps/artifacts/artifactDismissSurfaces";
import type { ArtifactDismissSurface } from "../src/apps/artifacts/artifactDismissSurfaces";
import type { DismissBy } from "../src/apps/artifacts/artifactDismissLayer";
import { contentHostOf, setContentDomainForTests, setLoopbackContentForTests } from "../src/apps/artifacts/artifactContentDomain";
import { createEscapeDeduper, pageEscaped } from "../src/apps/artifacts/artifactPageSignals";
import { onExternalLeave } from "../src/utils/externalLeave";
import type { ExternalLeave } from "../src/utils/externalLeave";
import { openDismissable, useDismissable } from "../src/apps/artifacts/useArtifactDismiss";
import { pushShortcutLayer } from "../src/features/shortcuts/dispatcher";
import { useWebLinkChoiceStore } from "../src/features/webPreview/pageLinkOpener";
import { WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY } from "../src/store/webLinkOpenPreference";
import { TestIntlProvider } from "./helpers/intl";

const commentsSlot = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));
const reviewSlot = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));
const phoneTalkSlot = vi.hoisted(() => ({ current: null as null | { enabled: boolean } }));
const framePropsSlot = vi.hoisted(() => ({ current: null as PortholeFrameProps | null }));

vi.mock("@botiverse/porthole/react", async (importOriginal) => {
  const original = await importOriginal<typeof import("@botiverse/porthole/react")>();
  return {
    ...original,
    PortholeProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    PortholeFrame: (props: PortholeFrameProps) => {
      framePropsSlot.current = props;
      return <iframe title={props.title} sandbox="" tabIndex={-1} data-testid="fake-porthole-iframe" />;
    },
  };
});

vi.mock("../src/apps/artifacts/artifactCommentsContextRef", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/apps/artifacts/artifactCommentsContextRef")>()),
  useArtifactComments: () => commentsSlot.current,
}));

vi.mock("../src/apps/artifacts/artifactReviewContextRef", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/apps/artifacts/artifactReviewContextRef")>()),
  useArtifactReview: () => reviewSlot.current,
}));

vi.mock("../src/apps/artifacts/artifactPhoneTalkContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/apps/artifacts/artifactPhoneTalkContext")>()),
  useArtifactPhoneTalk: () => phoneTalkSlot.current,
}));

const { default: ArtifactFrame } = await import("../src/apps/artifacts/ArtifactFrame");

const ARTIFACT_ID = asArtifactId("pt_00000000-0000-0000-0000-000000000001");
const CONTENT_DOMAIN = "content.example.test";
const MARK = "mark-1";
const emptyLinks = () => Promise.resolve({ version: 1, links: [] });

const openedSurfaces: Array<() => void> = [];

function openSurface(surface: ArtifactDismissSurface, options: { mark?: string | null; typed?: boolean } = {}) {
  const closes: DismissBy[] = [];
  const el = document.createElement("div");
  if (options.typed) el.setAttribute("data-artifact-typed", "");
  document.body.append(el);
  let closed = false;
  let stop = () => {};
  const remove = () => {
    if (!closed) {
      closed = true;
      stop();
      el.remove();
    }
  };
  const entry = surfaceEntry({
    current: {
      surface,
      mark: options.mark ?? null,
      element: () => el,
      close: (by) => {
        if (by !== "closed") {
          closes.push(by);
          remove();
        }
      },
    },
  });
  stop = openDismissable(entry, document);
  openedSurfaces.push(remove);
  return { closes, remove, el };
}

function locateArtifact(_id: typeof ARTIFACT_ID, _version: number): Promise<ArtifactWebFrame> {
  const origin = `https://${contentHostOf(ARTIFACT_ID, CONTENT_DOMAIN)}`;
  return Promise.resolve({
    url: `${origin}/index.html`,
    origin,
    door: { url: `${origin}/__porthole/door/_raft?ticket=t1` },
  });
}

async function mountArtifactFrame(
  withLayer = true,
  options: { kind?: "html" | "markdown" | "pdf"; phoneTalkEnabled?: boolean | null } = {},
) {
  const kind = options.kind ?? "html";
  let phoneTalkEnabled = options.phoneTalkEnabled ?? null;
  let annotating: { elements: boolean | "hold"; text: boolean } | null = null;
  let reviewStatus: "browsing" | "commenting" | "reviewing" = "browsing";
  const layerAnnotationSpy = vi.fn((report: AnnotationReport) => {
    if (report.type === "cancelled" && annotating !== null && reviewStatus !== "reviewing") {
      pageEscaped(window);
    }
  });

  if (withLayer) {
    const frameLayer = {
      marks: [],
      focusedMark: null,
      trackedMark: null,
      trackedSelection: false,
      annotating: () => annotating,
      onAnnotation: layerAnnotationSpy,
      handle: { current: null },
      box: { current: null },
    };
    commentsSlot.current = {
      data: { card: { id: ARTIFACT_ID, version: 1 }, capabilities: { comment: true } },
      frame: frameLayer,
      margin: { shown: false, places: null },
      framePage: { onInitialized: () => {}, onPage: () => {} },
    };
    reviewSlot.current = {
      get status() { return reviewStatus; },
      frame: frameLayer,
    };
  } else {
    commentsSlot.current = null;
    reviewSlot.current = null;
  }
  phoneTalkSlot.current = phoneTalkEnabled === null ? null : { enabled: phoneTalkEnabled };

  const renderElement = () => (
    <TestIntlProvider>
      <ArtifactFrame
        id={ARTIFACT_ID}
        version={1}
        kind={kind}
        title="Test Page"
        pageUrl="https://app.raft.build/artifacts/pt_1"
        locate={locateArtifact}
        analytics={false}
        links={emptyLinks}
      />
    </TestIntlProvider>
  );

  const view = render(renderElement());
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
  await waitFor(() => {
    assert.ok(framePropsSlot.current !== null);
  });

  return {
    layerAnnotationSpy,
    setAnnotating(next: { elements: boolean | "hold"; text: boolean } | null) {
      annotating = next;
      act(() => {
        view.rerender(renderElement());
      });
    },
    setReviewStatus(next: "browsing" | "commenting" | "reviewing") {
      reviewStatus = next;
      act(() => {
        view.rerender(renderElement());
      });
    },
    setPhoneTalkEnabled(next: boolean | null) {
      phoneTalkEnabled = next;
      phoneTalkSlot.current = next === null ? null : { enabled: next };
      act(() => {
        view.rerender(renderElement());
      });
    },
  };
}

/**
 * A thread's card for MARK as a desktop draws it: a real raft-ui Popover (ArtifactCardShell) on the
 * layer through `useDismissable`. It stays open and on the layer whatever closes it, as a card
 * does until React renders its close, so a second word of the same press finds it still there.
 */
function PopoverCard({ closes, typed = false }: { closes: DismissBy[]; typed?: boolean }) {
  const popup = useRef<HTMLDivElement | null>(null);
  const [anchor] = useState(() => {
    const element = document.createElement("div");
    document.body.append(element);
    return element;
  });
  const { change } = useDismissable(true, {
    surface: "thread-card",
    mark: MARK,
    element: () => popup.current,
    close: (by) => {
      if (by !== "closed") closes.push(by);
    },
  });
  const popover = useMemo(() => ({ ref: popup, anchor }), [anchor]);
  return (
    <ArtifactCardShell phone={false} open onOpenChange={change} label="Thread" testId="popover-card" armed={false} popover={popover}>
      {typed ? <div data-artifact-typed="" /> : <div />}
    </ArtifactCardShell>
  );
}

/** The focus goes from Raft's document into the page's frame and this window blurs (a real `blur` FocusEvent), as on a press there. */
function blurToPage() {
  document.querySelector<HTMLIFrameElement>("[data-testid='fake-porthole-iframe']")!.focus();
  fireEvent.blur(window);
}

function activatedReport(id: string): AnnotationReport {
  return {
    type: "activated",
    id,
    rect: { x: 10, y: 20, width: 16, height: 16 },
  };
}

beforeEach(() => {
  setLoopbackContentForTests(false);
  setContentDomainForTests(CONTENT_DOMAIN);
  framePropsSlot.current = null;
  commentsSlot.current = null;
  reviewSlot.current = null;
  phoneTalkSlot.current = null;
});

afterEach(() => {
  for (const remove of openedSurfaces.splice(0)) remove();
  cleanup();
  document.body.innerHTML = "";
  setContentDomainForTests(undefined);
  setLoopbackContentForTests(null);
});

describe("createEscapeDeduper", () => {
  it("consumes a single FIFO echo regardless of elapsed time and resets on clear()", () => {
    const deduper = createEscapeDeduper();
    assert.equal(deduper.takeEcho(), false);

    deduper.noteTextCancel();
    assert.equal(deduper.takeEcho(), true);
    assert.equal(deduper.takeEcho(), false);

    deduper.noteTextCancel();
    deduper.clear();
    assert.equal(deduper.takeEcho(), false);
  });
});

describe("ArtifactFrame Porthole 0.20.0 press and escape signals", () => {
  it("onPress is an external leave of the Artifact's frame that closes an open empty card, and the card's own marker pressed leaves it closed", async () => {
    const { layerAnnotationSpy } = await mountArtifactFrame(true);
    const leaves: ExternalLeave[] = [];
    const off = onExternalLeave((leave) => { leaves.push(leave); });
    const card = openSurface("thread-card", { mark: MARK });

    act(() => {
      framePropsSlot.current?.onPress?.();
    });
    assert.deepEqual(card.closes, ["externalPress"]);
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0]?.area, "artifact-frame");
    assert.equal(leaves[0]?.kind, "press");
    assert.ok(leaves[0]?.host?.hasAttribute("data-artifact-frame"));

    act(() => {
      framePropsSlot.current?.onAnnotation?.(activatedReport(MARK));
    });
    assert.equal(layerAnnotationSpy.mock.calls.length, 0, "the marker's `activated` from that press must not reopen its card");
    off();
  });

  // With the focus in Raft's document, one press in the page reaches Raft twice: the page's report
  // (`onPress`), and this window's blur, which the card's Popover takes as a press outside it
  // (raft-ui). Nothing else listens for that blur. Either can come first, in the same task.
  it.each(["blur", "report"] as const)("a press in the page closes a Popover card once when the %s comes first, and its marker pressed leaves it closed", async (first) => {
    const { layerAnnotationSpy } = await mountArtifactFrame(true);
    const closes: DismissBy[] = [];
    render(<PopoverCard closes={closes} />);

    act(() => {
      if (first === "blur") blurToPage();
      framePropsSlot.current?.onPress?.();
      if (first === "report") blurToPage();
    });
    assert.deepEqual(closes, ["externalPress"], "the blur and the report are one press: the card, still on the layer, is closed once");

    act(() => {
      framePropsSlot.current?.onAnnotation?.(activatedReport(MARK));
    });
    assert.equal(layerAnnotationSpy.mock.calls.length, 0, "the second word of the press must not forget which card it closed");

    act(() => {
      framePropsSlot.current?.onAnnotation?.(activatedReport("mark-other"));
    });
    assert.equal(layerAnnotationSpy.mock.calls.length, 1, "a different mark still opens normally");
  });

  it("one blur into the page is heard once from two open Popover cards, and leaves the one holding typed words", async () => {
    await mountArtifactFrame(true);
    const typedCloses: DismissBy[] = [];
    const emptyCloses: DismissBy[] = [];
    render(<PopoverCard closes={typedCloses} typed />);
    render(<PopoverCard closes={emptyCloses} />);

    act(() => {
      blurToPage();
    });
    assert.deepEqual(emptyCloses, ["externalPress"], "each Popover says the same blur: the empty card is closed once");
    assert.deepEqual(typedCloses, [], "typed words are never closed by the page");
  });

  it("onEscape when annotating is null closes an empty surface and preserves a typed box", async () => {
    await mountArtifactFrame(true);
    const box = openSurface("page-button-box");

    act(() => {
      framePropsSlot.current?.onEscape?.();
    });
    assert.deepEqual(box.closes, ["externalEscape"]);
    box.remove();

    const typed = openSurface("inline-box", { typed: true });
    act(() => {
      framePropsSlot.current?.onEscape?.();
    });
    assert.deepEqual(typed.closes, []);
  });

  it("suppresses the duplicate onEscape after text-mode cancelled so one Escape closes only one surface", async () => {
    const host = await mountArtifactFrame(true);
    host.setAnnotating({ elements: false, text: true });

    const findBar = openSurface("find-bar");
    const card = openSurface("thread-card", { mark: MARK });

    act(() => {
      framePropsSlot.current?.onAnnotation?.({ type: "cancelled" });
    });
    assert.deepEqual(card.closes, ["externalEscape"]);
    assert.deepEqual(findBar.closes, []);

    act(() => {
      framePropsSlot.current?.onEscape?.();
    });
    assert.deepEqual(findBar.closes, [], "duplicate onEscape after text cancelled must not close the second layer");
  });

  it("does not arm text-mode suppression for element-pick cancelled so a subsequent Escape closes the next surface", async () => {
    const host = await mountArtifactFrame(true);
    host.setAnnotating({ elements: true, text: false });

    const findBar = openSurface("find-bar");
    const card = openSurface("thread-card", { mark: MARK });

    act(() => {
      framePropsSlot.current?.onAnnotation?.({ type: "cancelled" });
    });
    assert.deepEqual(card.closes, ["externalEscape"]);
    card.remove();

    act(() => {
      framePropsSlot.current?.onEscape?.();
    });
    assert.deepEqual(findBar.closes, ["externalEscape"]);
  });

  it("suppresses the duplicate onEscape in touch hold mode ({ elements: 'hold', text: true })", async () => {
    const host = await mountArtifactFrame(true);
    host.setAnnotating({ elements: "hold", text: true });

    const findBar = openSurface("find-bar");
    const card = openSurface("thread-card", { mark: MARK });

    act(() => {
      framePropsSlot.current?.onAnnotation?.({ type: "cancelled" });
    });
    assert.deepEqual(card.closes, ["externalEscape"]);
    assert.deepEqual(findBar.closes, []);

    act(() => {
      framePropsSlot.current?.onEscape?.();
    });
    assert.deepEqual(findBar.closes, [], "duplicate onEscape after touch-hold cancelled must not close the second layer");
  });

  it("forgets an echo that never came once nothing asked of the page echoes Escape, so the page's next Escape is not swallowed", async () => {
    const host = await mountArtifactFrame(true);
    host.setAnnotating({ elements: false, text: true });

    const findBar = openSurface("find-bar");
    const card = openSurface("thread-card", { mark: MARK });

    // `cancelled` with no `onEscape` after it: the page took that Escape for itself.
    act(() => {
      framePropsSlot.current?.onAnnotation?.({ type: "cancelled" });
    });
    assert.deepEqual(card.closes, ["externalEscape"]);

    // The comment box opens (nothing is asked of the page while it is), with no press in the page.
    host.setAnnotating(null);
    act(() => {
      framePropsSlot.current?.onEscape?.();
    });
    assert.deepEqual(findBar.closes, ["externalEscape"], "the first Escape in the page after the mode changed closes the next surface");
  });

  it("clears pending escape deduplication when onPress arrives before a later onEscape", async () => {
    const host = await mountArtifactFrame(true);
    host.setAnnotating({ elements: false, text: true });

    const findBar = openSurface("find-bar");
    const card = openSurface("thread-card", { mark: MARK });

    act(() => {
      framePropsSlot.current?.onAnnotation?.({ type: "cancelled" });
    });
    assert.deepEqual(card.closes, ["externalEscape"]);

    act(() => {
      framePropsSlot.current?.onPress?.();
    });
    act(() => {
      framePropsSlot.current?.onEscape?.();
    });
    assert.deepEqual(findBar.closes, ["externalEscape"]);
  });

  it("onPress leaves a surface holding typed words open", async () => {
    await mountArtifactFrame(true);
    const typed = openSurface("inline-box", { typed: true });

    act(() => {
      framePropsSlot.current?.onPress?.();
    });
    assert.deepEqual(typed.closes, []);
  });

  it("ignores onEscape in Mode C (reviewing)", async () => {
    const host = await mountArtifactFrame(true);
    host.setReviewStatus("reviewing");
    const findBar = openSurface("find-bar");

    act(() => {
      framePropsSlot.current?.onEscape?.();
    });
    assert.deepEqual(findBar.closes, []);
  });

  it("ignores onPress, this window's blur into the page, and onEscape while a modal layer is open", async () => {
    await mountArtifactFrame(true);
    const closes: DismissBy[] = [];
    render(<PopoverCard closes={closes} />);
    const removeModal = pushShortcutLayer("dialog", { modal: true, doc: document });

    try {
      act(() => {
        blurToPage();
        framePropsSlot.current?.onPress?.();
        framePropsSlot.current?.onEscape?.();
      });
      assert.deepEqual(closes, []);
    } finally {
      removeModal();
    }
  });

  it("wires onPress and onEscape on the public page branch without layer", async () => {
    await mountArtifactFrame(false);
    const leaves: ExternalLeave[] = [];
    const off = onExternalLeave((leave) => { leaves.push(leave); });
    const findBar = openSurface("find-bar");

    act(() => {
      framePropsSlot.current?.onPress?.();
    });
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0]?.area, "artifact-frame");
    assert.equal(leaves[0]?.kind, "press");
    assert.ok(leaves[0]?.host?.hasAttribute("data-artifact-frame"));
    assert.deepEqual(findBar.closes, [], "find bar ignores presses");

    act(() => {
      framePropsSlot.current?.onEscape?.();
    });
    assert.deepEqual(findBar.closes, ["externalEscape"]);
    off();
  });
});

describe("ArtifactFrame native touch selection on phone HTML (#proj-workspace:#460)", () => {
  it.each(["html", "markdown", "pdf"] as const)("leaves touchSelection unset on %s frames even when the phone talk bar is enabled so native copy works", async (kind) => {
    await mountArtifactFrame(true, { kind, phoneTalkEnabled: true });
    assert.equal(framePropsSlot.current?.touchSelection, undefined);
    const wrapper = document.querySelector("[data-artifact-frame]");
    assert.equal(wrapper?.className.includes("[-webkit-touch-callout:none]"), false);
  });

  it("leaves touchSelection unset on desktop / read-only HTML frames (phoneTalk disabled) and on PublicArtifactPage (no layer)", async () => {
    await mountArtifactFrame(true, { kind: "html", phoneTalkEnabled: false });
    assert.equal(framePropsSlot.current?.touchSelection, undefined);
    cleanup();
    framePropsSlot.current = null;

    await mountArtifactFrame(false, { kind: "html", phoneTalkEnabled: null });
    assert.equal(framePropsSlot.current?.touchSelection, undefined);
    const wrapper = document.querySelector("[data-artifact-frame]");
    assert.equal(wrapper?.className.includes("[-webkit-touch-callout:none]"), false);
  });
});

describe("ArtifactFrame openLink joins the one link decision for a frame's link (#proj-workspace:#506)", () => {
  const SITE = "https://example.com/guide";
  const openInSystemBrowser = vi.fn();

  function openLink(url: unknown): unknown {
    const handlers = framePropsSlot.current?.handlers as { openLink?: (request: { url: unknown }) => unknown } | undefined;
    return handlers?.openLink?.({ url });
  }

  afterEach(() => {
    delete (window as { raftDesktop?: unknown }).raftDesktop;
    window.localStorage.removeItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY);
    useWebLinkChoiceStore.setState({ asking: null });
    openInSystemBrowser.mockClear();
    vi.restoreAllMocks();
  });

  it("a browser: a new tab with noopener and noreferrer, as before; anything but http(s) is dropped", async () => {
    await mountArtifactFrame(false);
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "/relative", "file:///etc/passwd", 7]) assert.equal(openLink(bad), false);
    assert.equal(open.mock.calls.length, 0);
    assert.equal(openLink(SITE), true);
    assert.deepEqual(open.mock.calls, [[SITE, "_blank", "noopener,noreferrer"]]);
  });

  it("Raft Desktop: by How web links open (jsdom has no userActivation: the confirm's click is the activation); Raft's own page as before, window.open for main's in-app route", async () => {
    (window as { raftDesktop?: unknown }).raftDesktop = { webPreview: {}, openInSystemBrowser };
    await mountArtifactFrame(false);
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    assert.equal(openLink("javascript:alert(1)"), false, "the Artifact's own check still runs first");

    assert.equal(openLink(SITE), true);
    assert.equal(useWebLinkChoiceStore.getState().asking?.href, SITE, "not chosen yet: the first-time question");
    assert.equal(open.mock.calls.length, 0);
    useWebLinkChoiceStore.setState({ asking: null });

    window.localStorage.setItem(WEB_LINK_OPEN_PREFERENCE_STORAGE_KEY, "browser");
    assert.equal(openLink(SITE), true);
    assert.deepEqual(open.mock.calls, [[SITE, "_blank", "noopener,noreferrer"]]);

    // A link to another Artifact stays signed in: Raft Desktop's main opens it in the app (own-page route), after the confirm.
    const raftPage = "https://app.raft.build/s/acme";
    assert.equal(openLink(raftPage), true);
    assert.deepEqual(open.mock.calls[1], [raftPage, "_blank", "noopener,noreferrer"]);
    assert.equal(openInSystemBrowser.mock.calls.length, 0, "not the system browser, where the person may not be signed in");
  });
  it("Raft Desktop: without a real activation in the frame's window (a page's script), the system browser, nothing asked", async () => {
    (window as { raftDesktop?: unknown }).raftDesktop = { webPreview: {}, openInSystemBrowser };
    Object.defineProperty(window.navigator, "userActivation", { configurable: true, value: { isActive: false } });
    try {
      await mountArtifactFrame(false);
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      assert.equal(openLink(SITE), true);
      assert.deepEqual(open.mock.calls, [[SITE, "_blank", "noopener,noreferrer"]]);
      assert.equal(useWebLinkChoiceStore.getState().asking, null);
    } finally {
      delete (window.navigator as { userActivation?: unknown }).userActivation;
    }
  });
});
