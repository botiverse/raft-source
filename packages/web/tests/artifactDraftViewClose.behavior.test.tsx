// A draft's view (ArtifactReviewParts DraftView, the dashed card beside a draft's marker) closes the
// way a thread's card does, before its Edit and after it (cindyz: "draft comment的这个框框在更改完内容后
// 关不掉": Esc closed it, a click elsewhere on the page did not). A press in the Artifact's page
// closes it on a desktop unless its Edit box holds typed words, and leaves it closed when that press
// was on its own marker (`sameMarkAgain`); a press outside it in Raft and Esc close it as before.
// Once an edit is saved the focus is back on Edit, not dropped to the page, so Esc still reaches it.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { asArtifactCommentDraftId } from "@botiverse/raft-shared";
import type { ArtifactCommentDraft, ArtifactCommentPart } from "@botiverse/raft-shared";

import { TestIntlProvider } from "./helpers/intl";

const reviewSlot = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));
const commentsSlot = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));
vi.mock("../src/apps/artifacts/ArtifactReviewContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/apps/artifacts/ArtifactReviewContext")>()),
  useArtifactReview: () => reviewSlot.current,
}));
vi.mock("../src/apps/artifacts/ArtifactCommentsContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/apps/artifacts/ArtifactCommentsContext")>()),
  useArtifactComments: () => commentsSlot.current,
}));
vi.mock("../src/apps/artifacts/artifactPhoneLayout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/apps/artifacts/artifactPhoneLayout")>()),
  useArtifactPhoneLayout: () => false,
}));

const { ArtifactReviewLayer } = await import("../src/apps/artifacts/ArtifactReviewParts");
const { sameMarkAgain } = await import("../src/apps/artifacts/useArtifactDismiss");
const { pagePressed } = await import("../src/apps/artifacts/artifactPageSignals");

const DRAFT_ID = asArtifactCommentDraftId("d1");

function makeDraft(text: string): ArtifactCommentDraft {
  return {
    id: DRAFT_ID,
    version: 1,
    target: { scope: "artifact" },
    body: [{ type: "text", text }],
    replyTo: null,
    createdAt: "2026-11-20T10:00:00.000Z",
    updatedAt: "2026-11-20T10:00:00.000Z",
    expiresAt: "2026-12-20T10:00:00.000Z",
  };
}

function setup() {
  let open = true;
  let draft = makeDraft("dont feel these stays true");
  const closeDraftView = vi.fn(() => {
    open = false;
    draw();
  });
  const updateDraft = vi.fn(async (_id: unknown, body: ArtifactCommentPart[]) => {
    draft = { ...draft, body };
    draw();
  });
  const anchor = document.createElement("button");
  document.body.append(anchor);
  const ui = () => {
    reviewSlot.current = {
      status: "browsing",
      drafts: [draft],
      draftView: open ? { draftId: DRAFT_ID, rect: { x: 600, y: 200, width: 24, height: 24 }, key: 1, fromPage: false } : null,
      selection: null,
      submitting: false,
      closeDraftView,
      updateDraft,
      removeDraft: vi.fn(),
      history: { undoStep: vi.fn(), watch: vi.fn() },
      draftCount: 1,
      draftsOffered: true,
      addDraft: vi.fn(),
    };
    commentsSlot.current = {
      data: { card: { id: "pt_test", version: 1 } },
      viewer: null,
      comments: [],
      panelOpen: false,
    };
    return <TestIntlProvider><ArtifactReviewLayer viewer={() => null} /></TestIntlProvider>;
  };
  const view = render(ui());
  function draw() {
    view.rerender(ui());
  }
  return { closeDraftView, updateDraft, isOpen: () => open };
}

/** A press on Raft's ground outside the card, as a mouse makes it. */
function pressOutside() {
  const ground = document.body;
  act(() => {
    fireEvent.pointerDown(ground, { pointerType: "mouse", button: 0 });
    fireEvent.mouseDown(ground, { button: 0 });
    fireEvent.pointerUp(ground, { pointerType: "mouse", button: 0 });
    fireEvent.mouseUp(ground, { button: 0 });
    fireEvent.click(ground, { button: 0 });
  });
}

/**
 * A press in the Artifact's page with the focus in Raft, as Raft hears it: the focus goes into its
 * frame and this window blurs, which the view's Popover takes as a press outside it (raft-ui), and
 * the page reports the press itself (Porthole's `onPress`, `pagePressed`). Both in one task.
 */
function pressInPage() {
  const frame = document.querySelector<HTMLIFrameElement>("iframe[data-test-page]") ?? document.createElement("iframe");
  if (!frame.isConnected) {
    // In an Artifact's frame box (ArtifactFrame's): a press in any other iframe is not the page's.
    const box = document.createElement("div");
    box.setAttribute("data-artifact-frame", "");
    frame.setAttribute("data-test-page", "");
    box.append(frame);
    document.body.append(box);
  }
  act(() => {
    frame.focus();
    fireEvent.blur(window);
    pagePressed(frame.parentElement, window);
  });
}

async function editAndSave(words: string, beforeSave: () => void) {
  fireEvent.click(screen.getByTestId("artifact-draft-view-edit"));
  const field = screen.getByRole("textbox");
  fireEvent.change(field, { target: { value: words } });
  assert.ok(document.querySelector("[data-artifact-typed]"), "the edit box holds typed words");
  beforeSave();
  await act(async () => {
    fireEvent.keyDown(field, { key: "Enter" });
  });
  assert.ok(screen.queryByRole("textbox") === null, "saved: the edit box is gone");
}

afterEach(() => {
  cleanup();
  reviewSlot.current = null;
  commentsSlot.current = null;
  document.body.innerHTML = "";
});

describe("a draft's view closes after its Edit as before it", () => {
  it("a press outside, kept off while the edit held typed words, closes it once saved", async () => {
    const { closeDraftView, updateDraft } = setup();
    assert.ok(screen.getByTestId("artifact-draft-view-card"));
    await editAndSave("we do have creators", () => {
      pressOutside();
      assert.equal(closeDraftView.mock.calls.length, 0, "typed words: a press outside leaves it open");
      assert.ok(screen.getByTestId("artifact-draft-view-card"));
    });
    assert.equal(updateDraft.mock.calls.length, 1);
    assert.match(screen.getByTestId("artifact-draft-view-body").textContent ?? "", /we do have creators/);
    pressOutside();
    assert.equal(closeDraftView.mock.calls.length, 1, "saved: a press outside closes it");
  });

  it("Esc the edit box took does not leave the view unable to close by Esc", async () => {
    const { closeDraftView } = setup();
    await editAndSave("we do have creators", () => {
      act(() => {
        fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
      });
      assert.equal(closeDraftView.mock.calls.length, 0, "typed words: the box's Esc keeps it open");
    });
    // Saved: focus is back on Edit, where the person was, not dropped to the page.
    assert.ok(document.activeElement === screen.getByTestId("artifact-draft-view-edit"), "focus is on Edit");
    act(() => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    });
    assert.equal(closeDraftView.mock.calls.length, 1, "saved: Esc closes it");
  });

  it("a press in the viewer's chrome closes it, and Esc does", () => {
    const first = setup();
    pressOutside();
    assert.equal(first.closeDraftView.mock.calls.length, 1, "a press outside it in Raft closes it");
    cleanup();
    const second = setup();
    act(() => {
      fireEvent.keyDown(screen.getByTestId("artifact-draft-view-edit"), { key: "Escape" });
    });
    assert.equal(second.closeDraftView.mock.calls.length, 1, "Esc closes it");
  });

  it("a press in the page keeps it open while its edit holds typed words", () => {
    const { closeDraftView } = setup();
    fireEvent.click(screen.getByTestId("artifact-draft-view-edit"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "half written" } });
    pressInPage();
    assert.equal(closeDraftView.mock.calls.length, 0, "typed words are never closed by the page");
  });

  it("a press in the Artifact's page closes it, and its own marker's press leaves it closed", () => {
    const { closeDraftView } = setup();
    pressInPage();
    assert.equal(closeDraftView.mock.calls.length, 1, "a press in the page closes the draft's view, once for its blur and its report together");
    assert.equal(sameMarkAgain(DRAFT_ID, document), true, "the marker's `activated` from that press leaves it closed");
  });

  it("closed by a blank-ground press in the page, pressing the same marker within 600 ms reopens it", () => {
    vi.useFakeTimers();
    try {
      const { closeDraftView, isOpen } = setup();
      pressInPage();
      assert.equal(closeDraftView.mock.calls.length, 1);
      assert.equal(isOpen(), false, "unmounted: zero surfaces left open on the layer");

      // 600 ms later (< SAME_MARK_MS), the person presses the marker (`onPress` before `activated`).
      vi.advanceTimersByTime(600);
      const frame = document.querySelector<HTMLIFrameElement>("iframe[data-test-page]")!;
      act(() => {
        pagePressed(frame.parentElement, window);
      });
      assert.equal(sameMarkAgain(DRAFT_ID, document), false, "not swallowed as the blank-ground press");
    } finally {
      vi.useRealTimers();
    }
  });

  it("pressing its own marker while open closes it and keeps it closed in both blur-first (Firefox) and press-first (Chromium) orders", () => {
    vi.useFakeTimers();
    try {
      // Firefox order: window blur closes and unmounts the Popover before Porthole's `onPress` and `activated` arrive.
      const ff = setup();
      const ffFrame = document.createElement("iframe");
      const ffBox = document.createElement("div");
      ffBox.setAttribute("data-artifact-frame", "");
      ffBox.append(ffFrame);
      document.body.append(ffBox);
      act(() => {
        ffFrame.focus();
        fireEvent.blur(window);
      });
      assert.equal(ff.isOpen(), false, "Firefox: blur already closed and unmounted the card");
      vi.advanceTimersByTime(15);
      act(() => {
        pagePressed(ffBox, window);
      });
      assert.equal(sameMarkAgain(DRAFT_ID, document), true, "Firefox: `activated` after blur -> press stays closed");
      cleanup();
      document.body.innerHTML = "";

      // Chromium order: Porthole's `onPress` closes and unmounts the Popover before window blur and `activated` arrive.
      const cr = setup();
      const crFrame = document.createElement("iframe");
      const crBox = document.createElement("div");
      crBox.setAttribute("data-artifact-frame", "");
      crBox.append(crFrame);
      document.body.append(crBox);
      act(() => {
        pagePressed(crBox, window);
      });
      assert.equal(cr.isOpen(), false, "Chromium: press already closed and unmounted the card");
      vi.advanceTimersByTime(15);
      act(() => {
        crFrame.focus();
        fireEvent.blur(window);
      });
      assert.equal(sameMarkAgain(DRAFT_ID, document), true, "Chromium: `activated` after press -> blur stays closed");
    } finally {
      vi.useRealTimers();
    }
  });
});
