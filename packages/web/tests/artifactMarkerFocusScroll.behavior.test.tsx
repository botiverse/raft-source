// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// #proj-workspace:#404: clicking an already-visible comment marker directly inside the Artifact
// frame (`openThreadFromFrame` via `activated`) must not pass `focusedAnnotation` (`focusedMark`)
// back to Porthole (`annotate.focus` -> `window.scrollBy`), which scrolled tall blocks and moved
// the marker hundreds of pixels away from under the reader's pointer. Only Raft-side jumps (picking
// a thread in the comment list, clicking a margin card, or landing from Activity) scroll the frame.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { vi } from "vitest";
import { asArtifactCommentId, asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactCommentId, ArtifactViewerData } from "@botiverse/raft-shared";

vi.mock("../src/apps/artifacts/useWorkspaceArtifactsEnabled", () => ({
  useWorkspaceArtifactsEnabled: () => true,
}));

const { TestIntlProvider } = await import("./helpers/intl");
const { ArtifactCommentsProvider, useArtifactComments } = await import("../src/apps/artifacts/ArtifactCommentsContext");
const { ArtifactReviewProvider, useArtifactReview } = await import("../src/apps/artifacts/ArtifactReviewContext");
const { fakeArtifactSource } = await import("../src/apps/artifacts/fakeArtifactSource");
const { setArtifactShareHost } = await import("../src/apps/artifacts/artifactShareHost");
const { coreArtifactShareHost } = await import("../src/components/message/artifactShareHost");

const ID = asArtifactId("pt_fake-bundle-report");
const THREAD_ID = asArtifactCommentId("fake-c-bundle-compressed");
const MARKER_RECT = { x: 420, y: 260, width: 32, height: 18 };
const FRAME_BOX = { left: 800, top: 88, width: 480, height: 640, focused: null };

let viewerData: ArtifactViewerData;

beforeAll(async () => {
  const result = await fakeArtifactSource.viewer({ id: ID, version: null });
  if (result.status !== "ok") throw new Error("fake Artifact failed to load");
  viewerData = result.data;
});

beforeEach(() => {
  setArtifactShareHost(coreArtifactShareHost);
});

afterEach(() => {
  cleanup();
  setArtifactShareHost(null);
});

interface HarnessSnapshot {
  comments: NonNullable<ReturnType<typeof useArtifactComments>>;
  review: NonNullable<ReturnType<typeof useArtifactReview>>;
}

function mountHarness(landOn: ArtifactCommentId | null = null) {
  const ref: { current: HarnessSnapshot | null } = { current: null };
  function Probe() {
    const comments = useArtifactComments();
    const review = useArtifactReview();
    if (comments && review) ref.current = { comments, review };
    return null;
  }
  render(
    <TestIntlProvider>
      <ArtifactCommentsProvider data={viewerData} landOn={landOn}>
        <ArtifactReviewProvider>
          <Probe />
        </ArtifactReviewProvider>
      </ArtifactCommentsProvider>
    </TestIntlProvider>,
  );
  return ref;
}

test("clicking a marker inside the frame opens its card without setting focusedMark, while list/margin/landing jumps still focus it", async () => {
  const ref = mountHarness();
  await waitFor(() => {
    assert.equal(ref.current?.comments.frame.marks.some((m) => m.id === THREAD_ID), true);
    assert.equal(ref.current?.review.frame.marks.some((m) => m.id === THREAD_ID), true);
  });

  // 1. Clicking a marker inside the frame in bubble mode (`panelOpen === false`): card opens and
  // tracks the mark, while `focusedMark` stays null on both layers so the frame does not scrollBy.
  act(() => {
    ref.current!.review.frame.onAnnotation({ type: "activated", id: THREAD_ID, rect: MARKER_RECT }, FRAME_BOX);
  });
  assert.equal(ref.current!.comments.activeThreadId, THREAD_ID);
  assert.equal(ref.current!.comments.bubble?.kind, "thread");
  assert.equal(ref.current!.comments.frame.trackedMark, THREAD_ID);
  assert.equal(ref.current!.comments.frame.focusedMark, null, "comments layer does not scroll frame on in-frame marker click");
  assert.equal(ref.current!.review.frame.focusedMark, null, "review layer does not scroll frame on in-frame marker click");

  // 2. Picking that same thread in the comment list (`setActiveThreadId`) transitions `focusedMark`
  // to the thread id so the frame brings an offscreen passage back into view.
  act(() => {
    ref.current!.comments.setActiveThreadId(THREAD_ID);
  });
  assert.equal(ref.current!.comments.frame.focusedMark, THREAD_ID);
  assert.equal(ref.current!.review.frame.focusedMark, THREAD_ID);

  // 3. With the comment list open (`panelOpen === true`), clicking a marker inside the frame selects
  // the thread in the list without scrolling the frame itself.
  act(() => {
    ref.current!.comments.setPanelOpen(true);
  });
  act(() => {
    ref.current!.review.frame.onAnnotation({ type: "activated", id: THREAD_ID, rect: MARKER_RECT }, FRAME_BOX);
  });
  assert.equal(ref.current!.comments.activeThreadId, THREAD_ID);
  assert.equal(ref.current!.comments.threadFromFrame !== null, true);
  assert.equal(ref.current!.comments.frame.focusedMark, null);
  assert.equal(ref.current!.review.frame.focusedMark, null);

  // 4. Opening a thread bubble from Raft's margin (`openThreadBubble`) still focuses the mark in the frame.
  act(() => {
    ref.current!.comments.setPanelOpen(false);
    ref.current!.comments.openThreadBubble(THREAD_ID, MARKER_RECT);
  });
  assert.equal(ref.current!.comments.frame.focusedMark, THREAD_ID);
  assert.equal(ref.current!.review.frame.focusedMark, THREAD_ID);
});

test("landing on a comment from Activity (`landOn`) still focuses its mark in the frame", async () => {
  const ref = mountHarness(THREAD_ID);
  await waitFor(() => {
    assert.equal(ref.current?.comments.frame.focusedMark, THREAD_ID);
    assert.equal(ref.current?.review.frame.focusedMark, THREAD_ID);
  });
});
