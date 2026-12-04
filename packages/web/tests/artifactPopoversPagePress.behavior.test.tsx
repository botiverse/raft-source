// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// The Artifact viewer's non-modal popovers (details, who is here, who can see it, Discard All's
// confirm) have no backdrop, and the Artifact's page is another document: a press there never
// reaches their own press outside. Each closes on what the page reports (useCloseOnExternalLeave,
// a listener on the external-leave bus): its press, and its Esc, which closes one thing at a time.
// Every press here is the page's report alone (`pagePressed`, as ArtifactFrame's `onPress` says
// it): the focus never moves and no window blurs, so raft-ui's own close on a blur to a frame
// plays no part.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { vi } from "vitest";
import { asArtifactId, asChannelId } from "@botiverse/raft-shared";
import type { ArtifactActor, ArtifactHome, ArtifactPresence as Presence, ArtifactViewerData } from "@botiverse/raft-shared";

const review = vi.hoisted(() => ({ current: null as unknown }));
const surface = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../src/apps/artifacts/ArtifactReviewContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/apps/artifacts/ArtifactReviewContext")>()),
  useArtifactReview: () => review.current,
}));
vi.mock("../src/apps/artifacts/ArtifactSurface", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/apps/artifacts/ArtifactSurface")>()),
  useArtifactSurface: () => surface.current,
}));

const { TestIntlProvider } = await import("./helpers/intl");
const { ArtifactDetailsScope, ArtifactDetailsTitle } = await import("../src/apps/artifacts/ArtifactDetailsTitle");
const { ArtifactPresence } = await import("../src/apps/artifacts/ArtifactPresence");
const { ArtifactReviewBar } = await import("../src/apps/artifacts/ArtifactReviewParts");
const { ArtifactCommentsProvider } = await import("../src/apps/artifacts/ArtifactCommentsContext");
const { setArtifactShareHost } = await import("../src/apps/artifacts/artifactShareHost");
const { fakeArtifactSource } = await import("../src/apps/artifacts/fakeArtifactSource");
const { closeOnExternalLeave } = await import("../src/apps/artifacts/useCloseOnExternalLeave");
const { pageEscaped, pagePressed } = await import("../src/apps/artifacts/artifactPageSignals");
const { surfaceEntry } = await import("../src/apps/artifacts/artifactDismissSurfaces");
const { openDismissable } = await import("../src/apps/artifacts/useArtifactDismiss");
const { emitExternalLeave, NATIVE_BROWSER_ATTRIBUTE } = await import("../src/utils/externalLeave");
const { pushShortcutLayer } = await import("../src/features/shortcuts/dispatcher");
const { coreArtifactShareHost } = await import("../src/components/message/artifactShareHost");
const { useServerStore } = await import("../src/store/serverStore");

const ID = asArtifactId("pt_fake-bundle-report");
const DM_HOME: ArtifactHome = { kind: "conversation", conversation: { id: asChannelId("c-dm"), name: "Judith", type: "dm" } };
const kirby: ArtifactActor & { type: "agent" } = { type: "agent", id: "agent-kirby", name: "kirby", displayName: "Kirby", avatarUrl: null };
const presence: Presence = {
  viewing: [{ actor: kirby, state: "reading", path: null, since: new Date().toISOString() }],
  readCurrentVersion: [],
  readOtherVersion: [],
};

let viewerData: ArtifactViewerData;

beforeAll(async () => {
  const result = await fakeArtifactSource.viewer({ id: ID, version: null });
  if (result.status !== "ok") throw new Error("the fake Artifact didn't open");
  viewerData = result.data;
});

beforeEach(() => {
  setArtifactShareHost(coreArtifactShareHost);
  useServerStore.setState({ current: { id: "server-acme", slug: "acme", name: "Acme", role: "member" } as never });
});

afterEach(() => {
  for (const stop of opened.splice(0)) stop();
  cleanup();
  document.body.replaceChildren();
  setArtifactShareHost(null);
  useServerStore.setState({ current: null });
  review.current = null;
  surface.current = null;
});

/** A box in Raft's document with a frame in it: an Artifact's (ArtifactFrame's `data-artifact-frame`), or any other (a PDF, a preview). */
function frameBox(artifact: boolean, doc: Document = document): HTMLElement {
  const box = doc.createElement("div");
  if (artifact) box.setAttribute("data-artifact-frame", "");
  box.append(doc.createElement("iframe"));
  doc.body.append(box);
  return box;
}

/** A press in the Artifact's page, as the page reports it (ArtifactFrame `onPress` -> `pagePressed`). */
function pressIn(box: HTMLElement): boolean {
  let taken = false;
  act(() => {
    taken = pagePressed(box, box.ownerDocument.defaultView ?? window);
  });
  return taken;
}

/** Esc in the Artifact's page that the page left unhandled (`onEscape` -> `pageEscaped`). True: something of Raft's took it. */
function escapeIn(box: HTMLElement): boolean {
  let taken = false;
  act(() => {
    taken = pageEscaped(box.ownerDocument.defaultView ?? window, box);
  });
  return taken;
}

const opened: Array<() => void> = [];

/** An empty thread card open on the window's dismissal layer, as useDismissable opens one. */
function openCard(): { closes: string[] } {
  const closes: string[] = [];
  const el = document.createElement("div");
  document.body.append(el);
  let off: (() => void) | null = null;
  const stop = () => {
    off?.();
    off = null;
  };
  off = openDismissable(surfaceEntry({
    current: {
      surface: "thread-card",
      mark: null,
      element: () => el,
      close: (by) => {
        closes.push(by);
        stop();
      },
    },
  }), document);
  opened.push(stop);
  return { closes };
}

const shown = (testId: string) => screen.queryByTestId(testId) !== null;

async function openWho() {
  render(<TestIntlProvider><ArtifactDetailsScope home={DM_HOME} /></TestIntlProvider>);
  fireEvent.click(screen.getByTestId("artifact-scope-label"));
  await screen.findByTestId("artifact-scope-who");
}

test("who can see it: a press the Artifact's page reports closes the popover, and so does its Esc, taken", async () => {
  const page = frameBox(true);
  await openWho();
  assert.equal(pressIn(page), false, "a press is nobody's to take");
  assert.equal(shown("artifact-scope-who"), false, "a press in the Artifact's page closes it");

  fireEvent.click(screen.getByTestId("artifact-scope-label"));
  await screen.findByTestId("artifact-scope-who");
  assert.equal(escapeIn(page), true, "the Esc it closed on is taken");
  assert.equal(shown("artifact-scope-who"), false);
  assert.equal(escapeIn(page), false, "closed, it hears nothing more");
});

test("who is here: a press the Artifact's page reports closes the list", async () => {
  const page = frameBox(true);
  render(
    <TestIntlProvider>
      <MemoryRouter>
        <ArtifactCommentsProvider data={viewerData}>
          <ArtifactPresence presence={presence} />
        </ArtifactCommentsProvider>
      </MemoryRouter>
    </TestIntlProvider>,
  );
  fireEvent.click(screen.getByTestId("artifact-presence"));
  await screen.findByTestId("artifact-presence-list");

  pressIn(page);
  assert.equal(shown("artifact-presence-list"), false);
});

test("the details: a press the Artifact's page reports closes them", async () => {
  const page = frameBox(true);
  surface.current = { data: viewerData, presence: null, actions: {}, chipRef: { current: null }, pickVersion: () => {} };
  render(
    <TestIntlProvider>
      <MemoryRouter>
        <ArtifactDetailsTitle testId="artifact-viewer-title" />
      </MemoryRouter>
    </TestIntlProvider>,
  );
  fireEvent.click(screen.getByTestId("artifact-details-trigger"));
  await screen.findByTestId("artifact-details");

  pressIn(page);
  assert.equal(shown("artifact-details"), false);
});

test("Discard All's confirm: a press the Artifact's page reports cancels it, discarding nothing", async () => {
  const page = frameBox(true);
  let discarded = 0;
  review.current = {
    status: "commenting",
    draftsOffered: true,
    draftCount: 2,
    submitting: false,
    selection: null,
    history: { canUndo: false, canRedo: false, busy: false },
    discardAll: async () => { discarded += 1; },
  };
  render(<TestIntlProvider><ArtifactReviewBar kind="html" /></TestIntlProvider>);
  fireEvent.click(screen.getByTestId("artifact-review-bar-discard"));
  await screen.findByTestId("artifact-review-discard-popover");

  pressIn(page);
  assert.equal(shown("artifact-review-discard-popover"), false);
  assert.equal(discarded, 0);
});

test("one Esc in the page closes one thing: the popover over a card first, then the card; a press closes both", async () => {
  const page = frameBox(true);
  const card = openCard();
  await openWho();

  assert.equal(escapeIn(page), true);
  assert.equal(shown("artifact-scope-who"), false, "the popover, opened last, goes first");
  assert.deepEqual(card.closes, [], "the card under it is not closed by the same Esc");
  assert.equal(escapeIn(page), true);
  assert.deepEqual(card.closes, ["externalEscape"], "the next Esc is the card's");
  assert.equal(escapeIn(page), false, "nothing left to take it");

  const again = openCard();
  fireEvent.click(screen.getByTestId("artifact-scope-label"));
  await screen.findByTestId("artifact-scope-who");
  pressIn(page);
  assert.equal(shown("artifact-scope-who"), false);
  assert.deepEqual(again.closes, ["externalPress"], "a press is outside both");
});

test("an Esc in the page is asked of what opened last first, and stops at the first that takes it", () => {
  const page = frameBox(true);
  const closed: string[] = [];
  const stopFirst = closeOnExternalLeave(document, () => closed.push("first"));
  const stopSecond = closeOnExternalLeave(document, () => closed.push("second"));
  try {
    assert.equal(escapeIn(page), true);
    assert.deepEqual(closed, ["second"]);
    stopSecond();
    // A card opened over the popover that is still open: the card is on top.
    const card = openCard();
    assert.equal(escapeIn(page), true);
    assert.deepEqual(card.closes, ["externalEscape"]);
    assert.deepEqual(closed, ["second"], "the popover under the card stays");
    assert.equal(escapeIn(page), true);
    assert.deepEqual(closed, ["second", "first"]);
  } finally {
    stopFirst();
    stopSecond();
  }
});

test("only what the dismissal layer hears, in the popover's own window, with no dialog over it, closes a popover", () => {
  // An object window (#337 PR3): another document, with its own Artifact frame.
  const host = document.createElement("iframe");
  document.body.append(host);
  const ownDoc = host.contentDocument!;
  const ownView = host.contentWindow!;
  const ownPage = frameBox(true, ownDoc);
  const mainPage = frameBox(true);
  const other = frameBox(false);
  const browser = document.createElement("div");
  browser.setAttribute(NATIVE_BROWSER_ATTRIBUTE, "");
  document.body.append(browser);

  const closed: string[] = [];
  const stopMain = closeOnExternalLeave(document, () => closed.push("main"));
  const stopOwn = closeOnExternalLeave(ownDoc, () => closed.push("own"));
  try {
    pagePressed(ownPage, ownView);
    assert.deepEqual(closed, ["own"], "a page in another window closes nothing here");
    assert.equal(pageEscaped(window), true, "a leave that names no frame is its window's");
    assert.deepEqual(closed, ["own", "main"]);
    pagePressed(other, window);
    assert.deepEqual(closed, ["own", "main"], "a frame that is not an Artifact's is no page");
    emitExternalLeave({ area: "native-browser", kind: "press", host: browser, view: window });
    assert.deepEqual(closed, ["own", "main", "main"], "a press in Desktop's native browser view beside it, as the layer hears it");
    assert.equal(emitExternalLeave({ area: "native-browser", kind: "escape", host: browser, view: window }), false, "Esc in the native browser stays with its page");
    assert.deepEqual(closed, ["own", "main", "main"]);

    const removeModal = pushShortcutLayer("dialog", { modal: true, doc: document });
    try {
      pagePressed(mainPage, window);
      assert.equal(pageEscaped(window, mainPage), false);
      assert.deepEqual(closed, ["own", "main", "main"], "under a dialog of Raft's the page's word closes nothing");
    } finally {
      removeModal();
    }
    pagePressed(mainPage, window);
    assert.deepEqual(closed, ["own", "main", "main", "main"]);
  } finally {
    stopMain();
    stopOwn();
  }
  pagePressed(mainPage, window);
  assert.equal(pageEscaped(window, mainPage), false);
  assert.deepEqual(closed, ["own", "main", "main", "main"], "stopped, it hears nothing");
});
