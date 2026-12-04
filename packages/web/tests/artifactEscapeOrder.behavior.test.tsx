// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// One Esc closes one thing in the Artifact viewer, and focus moved into the page is not a press there
// (InNOut, #proj-workspace:#385, staging web 0be81ade8):
// 1. Who can see it (the scope chip's popover, opened on hover): one Esc closed it and the whole viewer.
// 2. Chrome: with a comment card open, Tab from the head's last button into the page closed the card.
// 3. A card open and who can see it open over it, the focus on the head: one Esc closed both.
// In the viewer the scope chip lives only in the details (ArtifactDetailsTitle's popover, a Base UI Popover that
// closes on an Esc at its trigger once no popover inside it is open), so who can see it opens over the details.
// The viewer here is its Esc as the real one has it (`useArtifactSurfaceKeyDown` on the element holding the
// head, the card and the page); the details, the chip, the card (ArtifactCardShell, a raft-ui Popover on the
// dismissal layer through useDismissable) and the registry are the real ones. Keys go through the window's capture
// phase, the React root and the document, as a browser sends them (`pressLikeABrowser`).
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { vi } from "vitest";
import { installInputModality } from "@botiverse/raft-ui";
import { asArtifactId, asChannelId } from "@botiverse/raft-shared";
import type { ArtifactHome, ArtifactViewerData } from "@botiverse/raft-shared";

const surface = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../src/apps/artifacts/ArtifactSurface", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/apps/artifacts/ArtifactSurface")>()),
  useArtifactSurface: () => surface.current,
}));

import { ArtifactDetailsTitle } from "../src/apps/artifacts/ArtifactDetailsTitle";
import ArtifactScopeLabel from "../src/apps/artifacts/ArtifactScopeLabel";
import { ArtifactCardShell } from "../src/apps/artifacts/ArtifactCardShell";
import { useArtifactSurfaceKeyDown } from "../src/apps/artifacts/ArtifactSurface";
import type { DismissBy } from "../src/apps/artifacts/artifactDismissLayer";
import { pageEscaped } from "../src/apps/artifacts/artifactPageSignals";
import { setArtifactShareHost } from "../src/apps/artifacts/artifactShareHost";
import { fakeArtifactSource } from "../src/apps/artifacts/fakeArtifactSource";
import { useDismissable } from "../src/apps/artifacts/useArtifactDismiss";
import { coreArtifactShareHost } from "../src/components/message/artifactShareHost";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

const DM_HOME: ArtifactHome = { kind: "conversation", conversation: { id: asChannelId("c-dm"), name: "Judith", type: "dm" } };

const undo: Array<() => void> = [];
let viewerData: ArtifactViewerData;

beforeAll(async () => {
  const result = await fakeArtifactSource.viewer({ id: asArtifactId("pt_fake-bundle-report"), version: null });
  if (result.status !== "ok") throw new Error("the fake Artifact didn't open");
  // A DM's: its chip opens who can see it.
  viewerData = { ...result.data, card: { ...result.data.card, home: DM_HOME } };
});

beforeEach(() => {
  setArtifactShareHost(coreArtifactShareHost);
  useServerStore.setState({ current: { id: "server-acme", slug: "acme", name: "Acme", role: "member" } as never });
  surface.current = { data: viewerData, presence: null, actions: {}, chipRef: { current: null }, pickVersion: () => {} };
});

afterEach(() => {
  for (const step of undo.splice(0)) step();
  cleanup();
  document.body.replaceChildren();
  document.documentElement.removeAttribute("data-input-modality");
  setArtifactShareHost(null);
  useServerStore.setState({ current: null });
  surface.current = null;
  openCardLater = null;
});

/** A thread's card as a desktop draws it: a real raft-ui Popover on the dismissal layer, gone once something closes it. */
function PopoverCard({ closes }: { closes: DismissBy[] }) {
  const popup = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(true);
  const [anchor] = useState(() => {
    const element = document.createElement("div");
    document.body.append(element);
    return element;
  });
  const { change } = useDismissable(open, {
    surface: "thread-card",
    mark: "mark-1",
    element: () => popup.current,
    close: (by) => {
      if (by !== "closed") closes.push(by);
      setOpen(false);
    },
  });
  const popover = useMemo(() => ({ ref: popup, anchor }), [anchor]);
  return (
    <ArtifactCardShell phone={false} open={open} onOpenChange={change} label="Thread" testId="thread-card" armed={false} popover={popover}>
      <div />
    </ArtifactCardShell>
  );
}

/** Opens the card of a viewer mounted with `cardLater` (from the comments list, say: no press anywhere). */
let openCardLater: (() => void) | null = null;

/** The viewer's Esc (the card on top, else `onClose`), its head (the title opening the details), the page's frame, and maybe a card. */
function Viewer({ onClose, closes, cardLater }: { onClose: () => void; closes?: DismissBy[]; cardLater: boolean }) {
  const onKeyDown = useArtifactSurfaceKeyDown(onClose);
  const [cardShown, setCardShown] = useState(!cardLater);
  openCardLater = () => setCardShown(true);
  return (
    <div tabIndex={-1} onKeyDown={onKeyDown} data-testid="artifact-viewer">
      <ArtifactDetailsTitle testId="artifact-viewer-title" />
      <div data-artifact-frame="">
        <iframe title="page" tabIndex={-1} data-testid="page" />
      </div>
      {closes && cardShown ? <PopoverCard closes={closes} /> : null}
    </div>
  );
}

function mount(closes?: DismissBy[], { cardLater = false } = {}) {
  const onClose = vi.fn();
  render(<TestIntlProvider><MemoryRouter><Viewer onClose={onClose} closes={closes} cardLater={cardLater} /></MemoryRouter></TestIntlProvider>);
  return onClose;
}

/** The card opens over the open details: a press on the details' trigger would have been a press outside it. */
async function openCardOverDetails() {
  act(() => openCardLater?.());
  await screen.findByTestId("thread-card");
}

const shown = (testId: string) => screen.queryByTestId(testId) !== null;

/** The pointer onto the scope chip, as a mouse brings it: who can see it opens, the focus stays where it was. */
async function hoverWho() {
  const chip = screen.getByTestId("artifact-scope-label");
  fireEvent.pointerOver(chip, { pointerType: "mouse" });
  fireEvent.pointerEnter(chip, { pointerType: "mouse" });
  fireEvent.mouseEnter(chip);
  fireEvent.mouseMove(chip);
  await waitFor(() => assert.equal(shown("artifact-scope-who"), true), { timeout: 2000 });
}

/** The details open from the head's title, as a press opens them. */
async function openDetails() {
  fireEvent.click(screen.getByTestId("artifact-details-trigger"));
  await screen.findByTestId("artifact-details");
}

/** The focus on the head's details button (where InNOut had it). */
function focusHead(): HTMLElement {
  const head = screen.getByTestId("artifact-details-trigger");
  act(() => head.focus());
  assert.ok(document.activeElement === head);
  return head;
}

/**
 * A key as a browser sends it: the microtasks a listener queued run as soon as it returns, so React renders what
 * the registry's capture pass closed before the React root hears the key (a key sent from a script keeps them until
 * every listener has run). Here they run at the key's next stop, the document's capture phase. React queued its
 * render with the queueMicrotask it kept when it loaded, which the stub below never sees: flushSync renders it there.
 */
async function pressLikeABrowser(target: Element, key: string) {
  const queued: (() => void)[] = [];
  const runQueued = () => {
    flushSync(() => {});
    for (const task of queued.splice(0)) task();
  };
  const realQueueMicrotask = globalThis.queueMicrotask;
  document.addEventListener("keydown", runQueued, true);
  vi.stubGlobal("queueMicrotask", (task: () => void) => {
    queued.push(task);
    realQueueMicrotask(runQueued);
  });
  try {
    fireEvent.keyDown(target, { key });
  } finally {
    vi.unstubAllGlobals();
    document.removeEventListener("keydown", runQueued, true);
  }
  await act(async () => {
    await Promise.resolve();
  });
}

test("1. who can see it, opened on hover over the details: one Esc closes it alone and leaves the focus; then the details, then the viewer", async () => {
  const onClose = mount();
  await openDetails();
  await hoverWho();
  const head = focusHead();

  await pressLikeABrowser(head, "Escape");
  await waitFor(() => assert.equal(shown("artifact-scope-who"), false, "the popover goes"));
  assert.equal(shown("artifact-details"), true, "the details under it stay");
  assert.equal(onClose.mock.calls.length, 0, "the viewer stays");
  assert.ok(document.activeElement === head, "the focus stays where it was");

  await pressLikeABrowser(head, "Escape");
  await waitFor(() => assert.equal(shown("artifact-details"), false, "the next Esc is the details'"));
  assert.equal(onClose.mock.calls.length, 0, "and only theirs");

  await pressLikeABrowser(head, "Escape");
  assert.equal(onClose.mock.calls.length, 1, "the third closes the viewer");
});

test("3. a card open, the details and who can see it over it, the focus on the head: who, the details, the card, the viewer", async () => {
  const closes: DismissBy[] = [];
  const onClose = mount(closes, { cardLater: true });
  await openDetails();
  await openCardOverDetails();
  await hoverWho();
  const head = focusHead();

  await pressLikeABrowser(head, "Escape");
  await waitFor(() => assert.equal(shown("artifact-scope-who"), false, "the popover, opened last, goes first"));
  assert.equal(shown("artifact-details"), true, "the details under it stay");
  assert.deepEqual(closes, [], "the card under them stays");
  assert.equal(shown("thread-card"), true);
  assert.equal(onClose.mock.calls.length, 0);

  await pressLikeABrowser(head, "Escape");
  await waitFor(() => assert.equal(shown("artifact-details"), false, "the second Esc is the details'"));
  assert.deepEqual(closes, [], "the card still stays");
  assert.equal(onClose.mock.calls.length, 0);

  await pressLikeABrowser(head, "Escape");
  assert.deepEqual(closes, ["escape"], "the third Esc is the card's");
  assert.equal(onClose.mock.calls.length, 0, "and only the card's");

  await pressLikeABrowser(head, "Escape");
  assert.equal(onClose.mock.calls.length, 1, "the fourth closes the viewer");
});

test("3, the focus in the page: its Esc closes who can see it, then the card opened over the details, then the details", async () => {
  const closes: DismissBy[] = [];
  mount(closes, { cardLater: true });
  await openDetails();
  await openCardOverDetails();
  await hoverWho();
  const box = screen.getByTestId("page").parentElement;
  const escapeInPage = () => {
    let taken = false;
    act(() => {
      taken = pageEscaped(window, box);
    });
    return taken;
  };

  assert.equal(escapeInPage(), true);
  await waitFor(() => assert.equal(shown("artifact-scope-who"), false));
  assert.equal(shown("artifact-details"), true, "the details under it stay");
  assert.deepEqual(closes, [], "and the card");
  assert.equal(escapeInPage(), true);
  assert.deepEqual(closes, ["externalEscape"], "the bus asks what opened last first: the card");
  assert.equal(shown("artifact-details"), true, "the details stay");
  assert.equal(escapeInPage(), true);
  await waitFor(() => assert.equal(shown("artifact-details"), false));
});

test("a chat message card's chip (no details around it): its Esc closes who can see it alone; the next is the composer's", async () => {
  const composerEscapes = vi.fn();
  render(
    <TestIntlProvider>
      <div onKeyDown={(event) => { if (event.key === "Escape") composerEscapes(); }}>
        <ArtifactScopeLabel home={DM_HOME} onCard />
        <textarea data-testid="composer" />
      </div>
    </TestIntlProvider>,
  );
  await hoverWho();
  const composer = screen.getByTestId("composer");
  act(() => composer.focus());

  await pressLikeABrowser(composer, "Escape");
  await waitFor(() => assert.equal(shown("artifact-scope-who"), false, "the popover goes"));
  assert.equal(composerEscapes.mock.calls.length, 0, "the composer never hears that Esc");
  assert.ok(document.activeElement === composer, "the focus stays in the composer");

  await pressLikeABrowser(composer, "Escape");
  assert.equal(composerEscapes.mock.calls.length, 1, "the next Esc is the composer's");
});

/** The focus goes from Raft's document into the page's frame and this window blurs, as Chrome does on Tab or a press there. */
function focusIntoPage() {
  act(() => {
    screen.getByTestId("page").focus();
    fireEvent.blur(window);
  });
}

test("2. Tab from the head's last button into the page leaves an open card open", async () => {
  undo.push(installInputModality(document));
  const closes: DismissBy[] = [];
  mount(closes);
  await screen.findByTestId("thread-card");
  const head = focusHead();

  fireEvent.keyDown(head, { key: "Tab" });
  focusIntoPage();
  assert.deepEqual(closes, [], "focus moved by the keyboard is no press in the page");
  assert.equal(shown("thread-card"), true);
});

test("2, guard: the same blur after the pointer (a press in the page) still closes the card", async () => {
  const closes: DismissBy[] = [];
  mount(closes);
  await screen.findByTestId("thread-card");
  document.documentElement.setAttribute("data-input-modality", "pointer");

  focusIntoPage();
  assert.deepEqual(closes, ["externalPress"]);
});
