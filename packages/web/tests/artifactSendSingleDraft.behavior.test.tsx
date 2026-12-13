// Sending one Artifact review draft on its own (#proj-workspace:#421, Kirby & Tenny):
// - Every draft surface (DraftView, DraftCard in "Your drafts" & C, PendingReplyDraft) shows
//   [Edit] [Send] (Send in `outline`, never pink `primary`) at the foot and keeps Delete behind ⋯.
// - DraftView opened from Porthole (`fromPage: true`) is armed for PAGE_COMMENT_ARM_MS: pressing
//   Send during the arming window sends nothing; once disarmed, pressing Send posts that draft.
// - A rejected single-draft send shows its reason on that card without disturbing other drafts.
// - Sending one of N drafts decrements the bar to Send (N-1); sending the last draft leaves
//   comment mode (`browsing`) and hides the bar.
// - ⌘Z / ⇧⌘Z (Ctrl+Z / Ctrl+Shift+Z) on the surface undo and redo the person's draft changes (registry "undo-draft" /
//   "redo-draft", ArtifactReviewBar), but never in a field, whose own undo it is (#triage:#727).
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { vi } from "vitest";
import { ToastProvider } from "@botiverse/raft-ui";
import { asArtifactCommentDraftId, asArtifactCommentId, asArtifactId, asChannelId } from "@botiverse/raft-shared";
import type { ArtifactComment, ArtifactCommentDraft, ArtifactReviewDraftSent, ArtifactViewerData } from "@botiverse/raft-shared";

vi.mock("../src/apps/artifacts/useWorkspaceArtifactsEnabled", () => ({
  useWorkspaceArtifactsEnabled: () => true,
}));

const { TestIntlProvider } = await import("./helpers/intl");
const { PAGE_COMMENT_ARM_MS } = await import("../src/apps/artifacts/artifactPageComments");
const { ArtifactCommentsProvider } = await import("../src/apps/artifacts/ArtifactCommentsContext");
const { ArtifactReviewProvider, useArtifactReview } = await import("../src/apps/artifacts/ArtifactReviewContext");
const { ArtifactReviewBar, ArtifactReviewLayer } = await import("../src/apps/artifacts/ArtifactReviewParts");
const { DraftCard } = await import("../src/apps/artifacts/ArtifactReviewPanel");
const { PendingReplyDraft } = await import("../src/apps/artifacts/ArtifactPendingReplies");
const { ArtifactCardHoldContext } = await import("../src/apps/artifacts/artifactCardHold");
const { setArtifactSourceForTests } = await import("../src/apps/artifacts/artifactSource");
import type { ArtifactSource } from "../src/apps/artifacts/artifactSource";

const ARTIFACT_ID = asArtifactId("pt_test_421");
const DRAFT_1 = asArtifactCommentDraftId("11111111-1111-4111-8111-111111111111");
const DRAFT_2 = asArtifactCommentDraftId("22222222-2222-4222-8222-222222222222");
const ROOT_COMMENT_ID = asArtifactCommentId("c_root_421");

const ME: ArtifactComment["author"] = { type: "user", id: "u_me", name: "me", displayName: "Me", avatarUrl: null };

function makeDraft(id: typeof DRAFT_1, text: string, replyTo: typeof ROOT_COMMENT_ID | null = null): ArtifactCommentDraft {
  return {
    id,
    version: 1,
    target: replyTo ? { scope: "artifact" } : { scope: "file", path: "index.html", anchor: { type: "annotation", data: { kind: "element", label: "h1 Hero", selectors: [{ type: "CssSelector", value: "#hero" }] } } },
    body: [{ type: "text", text }],
    replyTo,
    createdAt: "2026-11-25T01:00:00.000Z",
    updatedAt: "2026-11-25T01:00:00.000Z",
    expiresAt: "2026-12-25T01:00:00.000Z",
  };
}

function makePosted(id: string, draft: ArtifactCommentDraft): ArtifactComment {
  return {
    id: asArtifactCommentId(id),
    author: ME,
    body: draft.body,
    createdAt: "2026-11-25T01:05:00.000Z",
    editedAt: null,
    deletedAt: null,
    version: draft.version,
    target: draft.target,
    replyTo: draft.replyTo,
    resolvedAt: null,
    resolvedBy: null,
  };
}

function makeViewerData(): ArtifactViewerData {
  return {
    card: {
      id: ARTIFACT_ID,
      title: "Prototype",
      description: null,
      kind: "html",
      version: 1,
      latestVersion: 1,
      commentCount: 1,
      home: { kind: "conversation", conversationId: asChannelId("ch_1"), conversationLabel: "#proj-workspace" },
      author: ME,
      following: true,
      createdAt: "2026-11-25T00:00:00.000Z",
      updatedAt: "2026-11-25T00:00:00.000Z",
    },
    files: [{ path: "index.html", entry: true, kind: "html", contentType: "text/html", sizeBytes: 128 }],
    versions: [{ version: 1, label: null, note: null, publisher: ME, createdAt: "2026-11-25T00:00:00.000Z", sizeBytes: 128, fileCount: 1, changedPaths: ["index.html"] }],
    capabilities: { comment: true, publish: true, settle: true, rename: true, moveHome: false, narrowHome: false, unpublish: false, delete: false, takedown: false },
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setArtifactSourceForTests(null);
  document.body.innerHTML = "";
});

describe("#421 single Artifact draft send", () => {
  it("DraftView opened fromPage blocks Send while armed and sends only after PAGE_COMMENT_ARM_MS", async () => {
    vi.useFakeTimers();
    const d1 = makeDraft(DRAFT_1, "send me later");
    const d2 = makeDraft(DRAFT_2, "keep me as draft");
    const sendCalls: string[] = [];
    const source = {
      kind: "stand-in",
      getComments: async () => ({ comments: [], olderCursor: null }),
      reviewDrafts: async () => ({ drafts: [d1, d2] }),
      sendReviewDraft: async (_id: unknown, draftId: string): Promise<ArtifactReviewDraftSent> => {
        sendCalls.push(draftId);
        return { status: "ok", comment: makePosted("c_posted_1", d1), notified: [] };
      },
    } as unknown as ArtifactSource;
    setArtifactSourceForTests(source);

    let api: ReturnType<typeof useArtifactReview> = null;
    function Probe() {
      api = useArtifactReview();
      useEffect(() => {}, []);
      return (
        <>
          <ArtifactReviewLayer viewer={() => document.body} />
          <ArtifactReviewBar kind="html" />
        </>
      );
    }

    render(
      <TestIntlProvider>
        <ToastProvider>
          <ArtifactCommentsProvider data={makeViewerData()}>
            <ArtifactReviewProvider>
              <Probe />
            </ArtifactReviewProvider>
          </ArtifactCommentsProvider>
        </ToastProvider>
      </TestIntlProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    assert.equal(screen.getByTestId("artifact-review-bar").getAttribute("data-count"), "2");

    // Simulate Porthole `porthole/annotate.activated` opening DraftView (`fromPage: true`).
    act(() => {
      api!.enterCommenting();
    });
    act(() => {
      api!.frame.onAnnotation({ type: "activated", id: DRAFT_1, rect: { x: 120, y: 120, width: 20, height: 20 } }, { left: 0, top: 0, width: 800, height: 600, focused: false });
    });

    const view = screen.getByTestId("artifact-draft-view");
    assert.equal(view.getAttribute("data-armed"), "true", "DraftView starts armed when opened fromPage");
    const sendBtn = screen.getByTestId("artifact-draft-view-send");
    assert.equal(sendBtn.textContent, "Send");

    // Clicking Send inside the arming window sends nothing.
    act(() => {
      fireEvent.click(sendBtn);
    });
    assert.deepEqual(sendCalls, [], "no network call while armed");

    // Advance past PAGE_COMMENT_ARM_MS: now Send dispatches for DRAFT_1 alone, leaving DRAFT_2 in the bar.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PAGE_COMMENT_ARM_MS + 20);
    });
    assert.equal(view.getAttribute("data-armed"), null, "disarmed after arming window");

    await act(async () => {
      fireEvent.click(sendBtn);
    });
    assert.deepEqual(sendCalls, [DRAFT_1]);
    assert.ok(screen.queryByTestId("artifact-draft-view") === null, "DraftView closed after sending");
    assert.equal(screen.getByTestId("artifact-review-bar").getAttribute("data-count"), "1", "remaining draft stays in bar");
    assert.equal(api!.status, "commenting", "still in comment mode while 1 draft remains");

    // Sending the last remaining draft exits comment mode (`browsing`) and hides the bar.
    await act(async () => {
      await api!.sendDraft(DRAFT_2);
    });
    assert.deepEqual(sendCalls, [DRAFT_1, DRAFT_2]);
    assert.equal(api!.status, "browsing", "sending the last draft returns to browsing");
    assert.ok(screen.queryByTestId("artifact-review-bar") === null, "bar hides at 0 drafts in browsing");
  });

  it("DraftCard and PendingReplyDraft render [Edit] [Send], keep Delete in ⋯, and show inline rejection on failure", async () => {
    const rootComment: ArtifactComment = {
      id: ROOT_COMMENT_ID,
      author: ME,
      body: [{ type: "text", text: "root thread" }],
      createdAt: "2026-11-25T00:10:00.000Z",
      editedAt: null,
      deletedAt: null,
      version: 1,
      target: { scope: "artifact" },
      replyTo: null,
      resolvedAt: null,
      resolvedBy: null,
    };
    const d1 = makeDraft(DRAFT_1, "card draft");
    const replyDraft = makeDraft(DRAFT_2, "reply draft", ROOT_COMMENT_ID);
    let sendAttempts = 0;
    let heldCalls = 0;
    let holdFn: (() => void) | null = () => { heldCalls += 1; };
    const source = {
      kind: "stand-in",
      getComments: async () => ({ comments: [rootComment], olderCursor: null }),
      reviewDrafts: async () => ({ drafts: [d1, replyDraft] }),
      sendReviewDraft: async (_id: unknown, draftId: typeof DRAFT_1): Promise<ArtifactReviewDraftSent> => {
        sendAttempts += 1;
        return {
          status: "rejected",
          draftId,
          code: "COMMENT_NOT_FOUND",
          error: "parent gone",
        };
      },
    } as unknown as ArtifactSource;
    setArtifactSourceForTests(source);

    function Harness({ hold }: { hold: (() => void) | null }) {
      const review = useArtifactReview();
      const rejectionFor = (id: typeof DRAFT_1) => (review?.problem?.kind === "rejected" && review.problem.rejection.draftId === id ? review.problem.rejection : null);
      return (
        <div>
          <DraftCard draft={d1} editing={false} onEdit={() => {}} rejection={rejectionFor(DRAFT_1)} />
          <ArtifactCardHoldContext.Provider value={hold}>
            <div data-thread-id={ROOT_COMMENT_ID} tabIndex={-1}>
              <PendingReplyDraft
                draft={replyDraft}
                thread={{ id: ROOT_COMMENT_ID, root: rootComment, first: rootComment, replies: [], lastAt: rootComment.createdAt }}
              />
            </div>
          </ArtifactCardHoldContext.Provider>
        </div>
      );
    }

    const view = render(
      <TestIntlProvider>
        <ToastProvider>
          <ArtifactCommentsProvider data={makeViewerData()}>
            <ArtifactReviewProvider>
              <Harness hold={holdFn} />
            </ArtifactReviewProvider>
          </ArtifactCommentsProvider>
        </ToastProvider>
      </TestIntlProvider>,
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    // Both surfaces show Edit + Send buttons in the card foot, and no inline Delete button outside ⋯.
    assert.ok(screen.getByTestId("artifact-review-draft-edit"));
    assert.ok(screen.getByTestId("artifact-review-draft-send"));
    assert.ok(screen.getByTestId("artifact-review-draft-more"));
    assert.ok(screen.queryByTestId("artifact-review-draft-delete") === null, "Delete is inside ⋯ until opened");

    assert.ok(screen.getByTestId("artifact-comment-pending-edit"));
    assert.ok(screen.getByTestId("artifact-comment-pending-send"));
    assert.ok(screen.getByTestId("artifact-comment-pending-more"));
    assert.ok(screen.queryByTestId("artifact-comment-pending-delete") === null, "Pending reply Delete is inside ⋯ until opened");

    // While ArtifactCardHoldContext is active (P134 / THREAT_MODEL §6), Send is blocked and notifies the hold.
    await act(async () => {
      fireEvent.click(screen.getByTestId("artifact-comment-pending-send"));
    });
    assert.equal(heldCalls, 1, "hold callback invoked");
    assert.equal(sendAttempts, 0, "no sendReviewDraft call while held");

    // Once the hold is lifted by a real pointer press, clicking Send runs and surfaces inline rejection on failure.
    holdFn = null;
    view.rerender(
      <TestIntlProvider>
        <ToastProvider>
          <ArtifactCommentsProvider data={makeViewerData()}>
            <ArtifactReviewProvider>
              <Harness hold={holdFn} />
            </ArtifactReviewProvider>
          </ArtifactCommentsProvider>
        </ToastProvider>
      </TestIntlProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("artifact-comment-pending-send"));
    });
    assert.equal(sendAttempts, 1);
    assert.ok(screen.getByTestId("artifact-comment-pending-reason"), "rejection shown on PendingReplyDraft");
    assert.ok(screen.queryByTestId("artifact-review-draft-reason") === null, "other draft unaffected");
  });
});

/** A draft store standing in for the server: what the person's drafts are after each write. */
function draftServer() {
  const drafts = new Map<string, ArtifactCommentDraft>();
  let next = 1;
  const source = {
    kind: "stand-in",
    getComments: async () => ({ comments: [], olderCursor: null }),
    reviewDrafts: async () => ({ drafts: [...drafts.values()] }),
    createReviewDraft: async (_id: unknown, input: Pick<ArtifactCommentDraft, "target" | "body">) => {
      const id = asArtifactCommentDraftId(`00000000-0000-4000-8000-00000000000${next++}`);
      const draft: ArtifactCommentDraft = {
        id,
        version: 1,
        target: input.target,
        body: input.body,
        replyTo: null,
        createdAt: "2026-11-25T01:00:00.000Z",
        updatedAt: "2026-11-25T01:00:00.000Z",
        expiresAt: "2026-12-25T01:00:00.000Z",
      };
      drafts.set(id, draft);
      return { draft };
    },
    deleteReviewDraft: async (_id: unknown, draftId: string) => {
      drafts.delete(draftId);
    },
  } as unknown as ArtifactSource;
  return { source, count: () => drafts.size };
}

/** Ctrl+Z / Ctrl+Shift+Z (jsdom is not a Mac: ⌘ is Ctrl) on `target`. */
const undoKey = (target: Element) => fireEvent.keyDown(target, { key: "z", code: "KeyZ", ctrlKey: true });
const redoKey = (target: Element) => fireEvent.keyDown(target, { key: "Z", code: "KeyZ", ctrlKey: true, shiftKey: true });

describe("Artifact review undo and redo keys", () => {
  // shortcut-test: undo-draft
  // shortcut-test: redo-draft
  it("Ctrl+Z undoes the draft just added and Ctrl+Shift+Z makes it again; in a field the keys are the field's", async () => {
    const server = draftServer();
    setArtifactSourceForTests(server.source);
    let api: ReturnType<typeof useArtifactReview> = null;
    function Surface() {
      api = useArtifactReview();
      return (
        <>
          <input aria-label="A field on the surface" />
          <ArtifactReviewBar kind="html" />
        </>
      );
    }
    render(
      <TestIntlProvider>
        <ToastProvider>
          <ArtifactCommentsProvider data={makeViewerData()}>
            <ArtifactReviewProvider>
              <Surface />
            </ArtifactReviewProvider>
          </ArtifactCommentsProvider>
        </ToastProvider>
      </TestIntlProvider>,
    );
    await waitFor(() => assert.ok(api !== null && api.drafts !== null, "drafts loaded"));
    // Comment mode, where drafts are written (the bar stays up with none).
    act(() => { api!.enterCommenting(); });
    await act(async () => {
      await api!.addDraftAt({ scope: "artifact" }, [{ type: "text", text: "tighten the hero copy" }]);
    });
    assert.equal(server.count(), 1);
    await waitFor(() => assert.equal(screen.getByTestId("artifact-review-bar").getAttribute("data-count"), "1"));

    // In a field ⌘Z is the field's own undo: the draft stays, and the key is left to the field.
    const field = screen.getByRole("textbox", { name: "A field on the surface" });
    field.focus();
    assert.equal(undoKey(field), true, "not taken in a field");
    assert.equal(server.count(), 1, "the draft stays");

    field.blur();
    assert.equal(undoKey(document.body), false, "taken on the surface");
    await waitFor(() => assert.equal(server.count(), 0, "undone: the draft is deleted"));

    // The undo's write done, there is something to redo (the bar's Redo is enabled).
    await waitFor(() => assert.equal(screen.getByTestId("artifact-review-redo").hasAttribute("disabled"), false));
    assert.equal(redoKey(document.body), false, "redo taken on the surface");
    await waitFor(() => assert.equal(server.count(), 1, "redone: the draft is made again"));
  });
});
