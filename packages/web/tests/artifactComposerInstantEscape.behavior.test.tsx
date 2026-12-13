/**
 * - Test/check: desktop `SelectionBox` closes immediately on Escape while saving review drafts in
 *   the background (`#proj-workspace:#479` A4, Kirby):
 *   1. With Find bar open + typed words in the comment box: 1st Escape closes Find bar, 2nd Escape
 *      closes the comment card synchronously before `createReviewDraft` resolves (never hangs open
 *      with greyed buttons), persists the local draft immediately, and clears it once the POST resolves.
 *   2. When the background `createReviewDraft` fails, the local draft stays intact on disk and a
 *      failure toast with "Try again" retries the exact snapshotted draft save.
 */
import "./helpers/domSetup";
import { useEffect, useRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@botiverse/raft-ui";
import { asArtifactCommentDraftId, asArtifactId, asChannelId } from "@botiverse/raft-shared";
import type { ArtifactCommentDraft, ArtifactCommentDraftInput, ArtifactViewerData } from "@botiverse/raft-shared";
import type { AnnotationReport } from "@botiverse/porthole";

vi.mock("../src/apps/artifacts/useWorkspaceArtifactsEnabled", () => ({
  useWorkspaceArtifactsEnabled: () => true,
}));
vi.mock("../src/store/signedInPerson", () => ({
  useSignedInPersonId: () => "u_me",
}));

const { TestIntlProvider } = await import("./helpers/intl");
const { PAGE_COMMENT_ARM_MS } = await import("../src/apps/artifacts/artifactPageComments");
const { ArtifactCommentsProvider } = await import("../src/apps/artifacts/ArtifactCommentsContext");
const { ArtifactFindBar, ArtifactFindProvider } = await import("../src/apps/artifacts/ArtifactFindBar");
const { useArtifactFind, useArtifactFindFrame } = await import("../src/apps/artifacts/artifactFind");
const { ARTIFACT_COMMENT_DRAFTS_STORAGE_KEY_PREFIX } = await import("../src/store/appLocalDrafts");
const { ArtifactReviewProvider, TOUCH_QUERY, useArtifactReview } = await import("../src/apps/artifacts/ArtifactReviewContext");
const { ArtifactReviewLayer } = await import("../src/apps/artifacts/ArtifactReviewParts");
const { PHONE_QUERY } = await import("../src/apps/artifacts/artifactPhoneHistory");
const { setArtifactSourceForTests } = await import("../src/apps/artifacts/artifactSource");
import type { ArtifactSource } from "../src/apps/artifacts/artifactSource";

const ARTIFACT_ID = asArtifactId("pt_test_instant_escape");
const ME = { type: "user" as const, id: "u_me", name: "me", displayName: "Me", avatarUrl: null };
const realMatchMedia = window.matchMedia;

function installDesktopMedia() {
  localStorage.setItem("slock_access_token", "test-session");
  window.matchMedia = ((query: string) => ({
    matches: query !== PHONE_QUERY && query !== TOUCH_QUERY ? false : false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

function makeViewerData(): ArtifactViewerData {
  return {
    card: {
      id: ARTIFACT_ID,
      title: "Instant Escape Doc",
      description: null,
      kind: "html",
      version: 1,
      latestVersion: 1,
      commentCount: 0,
      home: { kind: "conversation", conversationId: asChannelId("ch_1"), conversationLabel: "#proj-workspace" },
      author: ME,
      following: true,
      createdAt: "2026-11-29T00:00:00.000Z",
      updatedAt: "2026-11-29T00:00:00.000Z",
    },
    files: [{ path: "index.html", entry: true, kind: "html", contentType: "text/html", sizeBytes: 512 }],
    versions: [{ version: 1, label: null, note: null, publisher: ME, createdAt: "2026-11-29T00:00:00.000Z", sizeBytes: 512, fileCount: 1, changedPaths: ["index.html"] }],
    capabilities: { comment: true, publish: true, settle: false, rename: false, moveHome: false, narrowHome: false, unpublish: false, delete: false, takedown: false },
  };
}

function makeElementSelectionReport(css: string, label: string): AnnotationReport {
  return {
    type: "selected",
    anchor: {
      kind: "element",
      label,
      selectors: [{ type: "CssSelector", value: css }],
    },
    rect: { x: 40, y: 120, width: 320, height: 32 },
    lastLineDocumentRect: { x: 40, y: 152, width: 320, height: 0 },
    scroll: { x: 0, y: 0 },
  } as unknown as AnnotationReport;
}

function storedLocalDraftTexts(): string[] {
  const raw = localStorage.getItem(`${ARTIFACT_COMMENT_DRAFTS_STORAGE_KEY_PREFIX}${ME.id}`);
  if (!raw) return [];
  const parsed = JSON.parse(raw) as Record<string, { text?: string }>;
  return Object.values(parsed).map((entry) => entry.text ?? "");
}

afterEach(() => {
  vi.useRealTimers();
  window.matchMedia = realMatchMedia;
  setArtifactSourceForTests(null);
  localStorage.clear();
  cleanup();
});

describe("SelectionBox instant close on Escape with background draft save (#479 A4)", () => {
  it("closes Find bar on 1st Escape and closes SelectionBox synchronously on 2nd Escape while saving the review draft in the background", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    installDesktopMedia();

    const pendingSaves: Array<{
      input: ArtifactCommentDraftInput;
      resolve: (value: { draft: ArtifactCommentDraft }) => void;
      reject: (reason?: unknown) => void;
    }> = [];
    let draftSeq = 0;

    setArtifactSourceForTests({
      kind: "stand-in",
      getComments: async () => ({ comments: [], olderCursor: null }),
      reviewDrafts: async () => ({ drafts: [] }),
      willNotify: async () => ({ recipients: [] }),
      mentionCandidates: async () => ({ candidates: [] }),
      createReviewDraft: (_id, input) => new Promise<{ draft: ArtifactCommentDraft }>((resolve, reject) => {
        pendingSaves.push({ input, resolve, reject });
      }),
    } as unknown as ArtifactSource);

    const harnessRef: {
      review: ReturnType<typeof useArtifactReview>;
      openFind: (() => void) | null;
    } = { review: null, openFind: null };

    function Harness() {
      const review = useArtifactReview();
      const find = useArtifactFind();
      const viewerRef = useRef<HTMLDivElement | null>(null);
      useEffect(() => {
        harnessRef.review = review;
        harnessRef.openFind = find?.openBar ?? null;
      });
      return (
        <div ref={viewerRef} tabIndex={-1} data-artifact-focus="">
          <ArtifactFindBar />
          <ArtifactReviewLayer viewer={() => viewerRef.current} />
        </div>
      );
    }

    function RegisterFind() {
      useArtifactFindFrame({
        find: async () => ({ count: 1, active: 0 }),
        step: async () => ({ count: 1, active: 0 }),
        clear: () => {},
      });
      return null;
    }

    render(
      <TestIntlProvider>
        <ToastProvider>
          <ArtifactFindProvider>
            <ArtifactCommentsProvider data={makeViewerData()} viewer={ME} enabled>
              <ArtifactReviewProvider data={makeViewerData()} enabled>
                <RegisterFind />
                <Harness />
              </ArtifactReviewProvider>
            </ArtifactCommentsProvider>
          </ArtifactFindProvider>
        </ToastProvider>
      </TestIntlProvider>,
    );

    // Wait for initial reviewDrafts load and enter Comment mode.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      harnessRef.review!.enterCommenting();
    });
    act(() => {
      harnessRef.review!.frame.onAnnotation(
        makeElementSelectionReport("#p11", "p Paragraph 11"),
        { left: 0, top: 0, width: 600, height: 600 },
      );
    });
    act(() => {
      vi.advanceTimersByTime(PAGE_COMMENT_ARM_MS + 50);
    });

    const input = screen.getByTestId("artifact-comment-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "P4 A4 draft keep" } });

    // Open Find bar while composer stays open, then put focus back in the comment box.
    act(() => {
      harnessRef.openFind?.();
    });
    expect(screen.getByTestId("artifact-find-bar")).toBeTruthy();
    input.focus();

    // 1st Escape: closes Find bar and keeps composer + typed words open.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("artifact-find-bar")).toBeNull();
    expect(screen.getByTestId("artifact-review-composer")).toBeTruthy();
    expect((screen.getByTestId("artifact-comment-input") as HTMLTextAreaElement).value).toBe("P4 A4 draft keep");
    expect(pendingSaves).toHaveLength(0);

    // 2nd Escape: closes SelectionBox IMMEDIATELY (while POST is still in-flight!) and starts background save.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("artifact-review-composer")).toBeNull();
    expect(pendingSaves).toHaveLength(1);
    expect(pendingSaves[0]!.input.body).toEqual([{ type: "text", text: "P4 A4 draft keep" }]);
    // Local draft is flushed on disk before unmount so nothing is lost while the POST is in flight.
    expect(storedLocalDraftTexts()).toEqual(["P4 A4 draft keep"]);

    // Once the background POST resolves, the server draft lands and the local draft is cleared.
    await act(async () => {
      draftSeq += 1;
      pendingSaves[0]!.resolve({
        draft: {
          id: asArtifactCommentDraftId(`d_${draftSeq}`),
          version: 1,
          target: pendingSaves[0]!.input.target,
          replyTo: null,
          body: pendingSaves[0]!.input.body,
          images: [],
          createdAt: "2026-11-29T00:00:00.000Z",
          updatedAt: "2026-11-29T00:00:00.000Z",
          expiresAt: "2026-12-06T00:00:00.000Z",
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(harnessRef.review!.draftCount).toBe(1);
    expect(storedLocalDraftTexts()).toEqual([]);
  });

  it("keeps the local draft and shows a Try again toast when background draft save fails, and retries cleanly", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    installDesktopMedia();

    const pendingSaves: Array<{
      input: ArtifactCommentDraftInput;
      resolve: (value: { draft: ArtifactCommentDraft }) => void;
      reject: (reason?: unknown) => void;
    }> = [];

    setArtifactSourceForTests({
      kind: "stand-in",
      getComments: async () => ({ comments: [], olderCursor: null }),
      reviewDrafts: async () => ({ drafts: [] }),
      willNotify: async () => ({ recipients: [] }),
      mentionCandidates: async () => ({ candidates: [] }),
      createReviewDraft: (_id, input) => new Promise<{ draft: ArtifactCommentDraft }>((resolve, reject) => {
        pendingSaves.push({ input, resolve, reject });
      }),
    } as unknown as ArtifactSource);

    const harnessRef: { review: ReturnType<typeof useArtifactReview> } = { review: null };

    function Harness() {
      const review = useArtifactReview();
      const viewerRef = useRef<HTMLDivElement | null>(null);
      useEffect(() => {
        harnessRef.review = review;
      });
      return (
        <div ref={viewerRef} tabIndex={-1} data-artifact-focus="">
          <ArtifactReviewLayer viewer={() => viewerRef.current} />
        </div>
      );
    }

    render(
      <TestIntlProvider>
        <ToastProvider>
          <ArtifactFindProvider>
            <ArtifactCommentsProvider data={makeViewerData()} viewer={ME} enabled>
              <ArtifactReviewProvider data={makeViewerData()} enabled>
                <Harness />
              </ArtifactReviewProvider>
            </ArtifactCommentsProvider>
          </ArtifactFindProvider>
        </ToastProvider>
      </TestIntlProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      harnessRef.review!.enterCommenting();
    });
    act(() => {
      harnessRef.review!.frame.onAnnotation(
        makeElementSelectionReport("#p12", "p Paragraph 12"),
        { left: 0, top: 0, width: 600, height: 600 },
      );
    });
    act(() => {
      vi.advanceTimersByTime(PAGE_COMMENT_ARM_MS + 50);
    });

    const input = screen.getByTestId("artifact-comment-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Keep me safe" } });
    input.focus();

    // Escape closes the composer immediately and starts the background save.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("artifact-review-composer")).toBeNull();
    expect(pendingSaves).toHaveLength(1);
    expect(storedLocalDraftTexts()).toEqual(["Keep me safe"]);

    // Reject the background save: local draft stays intact and error toast with Try again appears.
    await act(async () => {
      pendingSaves[0]!.reject(new Error("network timeout"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(harnessRef.review!.draftCount).toBe(0);
    expect(storedLocalDraftTexts()).toEqual(["Keep me safe"]);

    vi.useRealTimers();
    const retryBtn = await screen.findByRole("button", { name: "Try again" });
    expect(screen.getByText("Couldn't save the draft. Try again.")).toBeTruthy();

    // Clicking Try again retries the exact snapshotted draft save and clears the local draft on success.
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(pendingSaves).toHaveLength(2);
    });
    expect(pendingSaves[1]!.input.body).toEqual([{ type: "text", text: "Keep me safe" }]);

    await act(async () => {
      pendingSaves[1]!.resolve({
        draft: {
          id: asArtifactCommentDraftId("d_retry_1"),
          version: 1,
          target: pendingSaves[1]!.input.target,
          replyTo: null,
          body: pendingSaves[1]!.input.body,
          images: [],
          createdAt: "2026-11-29T00:00:00.000Z",
          updatedAt: "2026-11-29T00:00:00.000Z",
          expiresAt: "2026-12-06T00:00:00.000Z",
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(harnessRef.review!.draftCount).toBe(1);
    expect(storedLocalDraftTexts()).toEqual([]);
  });
});
