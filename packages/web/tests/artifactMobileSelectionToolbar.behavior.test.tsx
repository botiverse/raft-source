// Mobile / touch text selection & keyboard-attached reply bar (#proj-workspace:#423, raft-design #1431, Kirby):
// - On a touch screen (`(pointer: coarse)`), selecting text (`writing: false`) renders raft-ui's
//   non-modal TextSelectionToolbar centered at the bottom of the text column (`data-placement="column-bottom"`),
//   staying stationary while selection handles are dragged (`pagePressed`) and leaving when unselected.
// - Tapping Comment (`artifact-review-comment-now`) synchronously focuses the `<textarea>` inside the tap
//   gesture (so iOS Safari opens the keyboard + dictation in one tap) and renders a compact one-line reply
//   bar above the keyboard (`bottom-0` fallback) with `DismissBackdrop` (`data-slot="dismiss-backdrop"`), no title, and no quote.
// - Tapping `DismissBackdrop`, `✕` (`artifact-review-comment-cancel`), or pressing Escape with typed words saves them
//   directly as a draft without confirmation; tapping Send posts the comment and closes the bar cleanly without
//   popping open a modal Drawer bottom sheet.
// - Picked elements (`kind === "element"`) on touch and mouse selections in narrow windows (`!touch`) keep the Drawer bottom sheet.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { useEffect, useRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, it, vi } from "vitest";
import { ToastProvider } from "@botiverse/raft-ui";
import { asArtifactCommentDraftId, asArtifactCommentId, asArtifactId, asChannelId } from "@botiverse/raft-shared";
import type { ArtifactComment, ArtifactCommentDraft, ArtifactViewerData } from "@botiverse/raft-shared";
import type { AnnotationReport } from "@botiverse/porthole";

vi.mock("../src/apps/artifacts/useWorkspaceArtifactsEnabled", () => ({
  useWorkspaceArtifactsEnabled: () => true,
}));

const { TestIntlProvider } = await import("./helpers/intl");
const { PAGE_COMMENT_ARM_MS } = await import("../src/apps/artifacts/artifactPageComments");
const { pagePressed } = await import("../src/apps/artifacts/artifactPageSignals");
const { ArtifactCommentsProvider, useArtifactComments } = await import("../src/apps/artifacts/ArtifactCommentsContext");
const { ArtifactListComposeContext } = await import("../src/apps/artifacts/artifactListCompose");
const { ArtifactReviewProvider, TOUCH_QUERY, useArtifactReview } = await import("../src/apps/artifacts/ArtifactReviewContext");
const { ArtifactReviewHeaderActions, ArtifactReviewLayer } = await import("../src/apps/artifacts/ArtifactReviewParts");
const { ArtifactTouchSelectionToolbar } = await import("../src/apps/artifacts/ArtifactSelectionComposer");
const { ArtifactPhoneTalkBar, ArtifactPhoneTalkComposer, ArtifactPhoneTalkProvider } = await import("../src/apps/artifacts/ArtifactPhoneTalkBar");
const { default: ArtifactCommentBubble } = await import("../src/apps/artifacts/ArtifactCommentBubble");
const { PHONE_QUERY } = await import("../src/apps/artifacts/artifactPhoneHistory");
const { setArtifactSourceForTests } = await import("../src/apps/artifacts/artifactSource");
import type { ArtifactSource } from "../src/apps/artifacts/artifactSource";

const ARTIFACT_ID = asArtifactId("pt_test_423");
const ME = { type: "user" as const, id: "u_me", name: "me", displayName: "Me", avatarUrl: null };
const realMatchMedia = window.matchMedia;

function installMedia({ phone, touch }: { phone: boolean; touch: boolean }) {
  window.matchMedia = ((query: string) => ({
    matches: (query === PHONE_QUERY && phone) || (query === TOUCH_QUERY && touch),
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
      title: "Mobile Article",
      description: null,
      kind: "markdown",
      version: 1,
      latestVersion: 1,
      commentCount: 0,
      home: { kind: "conversation", conversationId: asChannelId("ch_1"), conversationLabel: "#proj-workspace" },
      author: ME,
      following: true,
      createdAt: "2026-11-25T00:00:00.000Z",
      updatedAt: "2026-11-25T00:00:00.000Z",
    },
    files: [{ path: "report.md", entry: true, kind: "markdown", contentType: "text/markdown", sizeBytes: 256 }],
    versions: [{ version: 1, label: null, note: null, publisher: ME, createdAt: "2026-11-25T00:00:00.000Z", sizeBytes: 256, fileCount: 1, changedPaths: ["report.md"] }],
    capabilities: { comment: true, publish: true, settle: false, rename: false, moveHome: false, narrowHome: false, unpublish: false, delete: false, takedown: false },
  };
}

function makeTextSelectionReport(quote: string, start: number, end: number, y: number): AnnotationReport {
  return {
    type: "selected",
    anchor: {
      kind: "text",
      selectors: [
        { type: "TextQuoteSelector", exact: quote },
        { type: "TextPositionSelector", start, end },
      ],
    },
    rect: { x: 24, y, width: 180, height: 22 },
    lastLineDocumentRect: { x: 24, y, width: 180, height: 22 },
    scroll: { x: 0, y: 0 },
  } as unknown as AnnotationReport;
}

function makeElementReport(y: number): AnnotationReport {
  return {
    type: "selected",
    anchor: {
      kind: "element",
      label: "figure.hero",
      selectors: [{ type: "CssSelector", value: "figure.hero" }],
    },
    rect: { x: 24, y, width: 320, height: 140 },
    lastLineDocumentRect: { x: 24, y: y + 140, width: 320, height: 0 },
    scroll: { x: 0, y: 0 },
  } as unknown as AnnotationReport;
}

afterEach(() => {
  vi.useRealTimers();
  window.matchMedia = realMatchMedia;
  localStorage.clear();
  cleanup();
});

describe("#423 touch selection toolbar & keyboard-attached reply bar", () => {
  it("renders bottom-of-column toolbar on touch, focuses compact bar synchronously on tap, saves drafts on scrim/✕/Escape, and sends cleanly without opening a Drawer", async () => {
    vi.useFakeTimers();
    installMedia({ phone: true, touch: true });

    const createdDrafts: Array<{ body: unknown }> = [];
    const postedComments: Array<{ body: unknown }> = [];
    let draftSeq = 0;
    let commentSeq = 0;
    setArtifactSourceForTests({
      kind: "stand-in",
      getComments: async () => ({ comments: [], olderCursor: null }),
      reviewDrafts: async () => ({ drafts: [] }),
      willNotify: async () => ({ recipients: [] }),
      mentionCandidates: async () => ({ candidates: [] }),
      createReviewDraft: async (_id, input) => {
        draftSeq += 1;
        createdDrafts.push({ body: input.body });
        const draft: ArtifactCommentDraft = {
          id: asArtifactCommentDraftId(`d_${draftSeq}`),
          artifactId: ARTIFACT_ID,
          version: 1,
          target: input.target,
          replyTo: null,
          body: input.body,
          images: [],
          createdAt: "2026-11-25T00:00:00.000Z",
          updatedAt: "2026-11-25T00:00:00.000Z",
        };
        return { draft };
      },
      postComment: async (_id, input) => {
        commentSeq += 1;
        postedComments.push({ body: input.body });
        const comment: ArtifactComment = {
          id: asArtifactCommentId(`c_${commentSeq}`),
          artifactId: ARTIFACT_ID,
          version: 1,
          target: input.target,
          replyTo: null,
          author: ME,
          body: input.body,
          images: [],
          resolvedAt: null,
          resolvedBy: null,
          deletedAt: null,
          createdAt: "2026-11-25T00:00:00.000Z",
          updatedAt: "2026-11-25T00:00:00.000Z",
        };
        return { comment };
      },
    } as unknown as ArtifactSource);

    let reviewApi: ReturnType<typeof useArtifactReview> = null;
    let frameEl: HTMLDivElement | null = null;
    let columnEl: HTMLDivElement | null = null;

    function Harness() {
      const review = useArtifactReview();
      const comments = useArtifactComments();
      const localViewer = useRef<HTMLDivElement | null>(null);
      useEffect(() => {
        reviewApi = review;
      }, [review]);
      return (
        <div
          ref={(el) => {
            localViewer.current = el;
          }}
          tabIndex={-1}
          data-artifact-focus=""
        >
          <div
            ref={(el) => {
              columnEl = el;
            }}
            data-testid="test-column"
            className="relative"
          >
            <div
              ref={(el) => {
                frameEl = el;
                if (comments?.frame.box) comments.frame.box.current = el;
              }}
              data-artifact-frame=""
            />
            <ArtifactTouchSelectionToolbar />
          </div>
          <ArtifactReviewLayer viewer={() => localViewer.current} />
          <ArtifactCommentBubble boundary={localViewer.current} />
        </div>
      );
    }

    render(
      <TestIntlProvider>
        <ToastProvider>
          <ArtifactCommentsProvider data={makeViewerData()}>
            <ArtifactReviewProvider>
              <Harness />
            </ArtifactReviewProvider>
          </ArtifactCommentsProvider>
        </ToastProvider>
      </TestIntlProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    assert.ok(reviewApi && columnEl, "review context and column ready");

    // 1. Selecting a word on touch renders non-modal toolbar centered at the bottom of the column, NOT a Drawer or Popover.
    act(() => {
      reviewApi!.frame.onAnnotation(
        makeTextSelectionReport("沉浸", 4, 6, 120),
        { left: 0, top: 44, width: 390, height: 750 },
      );
    });
    const options = screen.getByTestId("artifact-review-options");
    assert.equal(options.getAttribute("data-placement"), "column-bottom");
    assert.ok(columnEl!.contains(options), "toolbar portals into the text column");
    assert.ok(options.closest("[data-slot='drawer-popup']") === null, "no Drawer mounted");
    assert.ok(document.querySelector("[data-slot='drawer-backdrop']") === null, "no scrim while selecting");

    // 2. Dragging selection handles inside the frame keeps the bottom toolbar stationary; updating selection keeps it in place.
    act(() => {
      pagePressed(frameEl, window);
    });
    assert.ok(screen.getByTestId("artifact-review-options"), "toolbar stays put while dragging handles");

    act(() => {
      reviewApi!.frame.onAnnotation(
        makeTextSelectionReport("在同一个工作区里阅读、批注与推进版本，不必在多处工具间来回切换。", 4, 36, 188),
        { left: 0, top: 44, width: 390, height: 750 },
      );
    });
    assert.ok(screen.getByTestId("artifact-review-options"), "toolbar remains at bottom for paragraph");

    // 3. Clearing selection removes the toolbar cleanly.
    act(() => {
      reviewApi!.frame.onAnnotation({ type: "unselected" } as AnnotationReport, null);
    });
    assert.ok(screen.queryByTestId("artifact-review-options") === null);

    // 4. Re-select, wait out arming, and tap Comment: synchronously focuses textarea inside tap and opens compact bar + scrim (no title, no quote, no Drawer).
    act(() => {
      reviewApi!.frame.onAnnotation(
        makeTextSelectionReport("在同一个工作区里阅读、批注与推进版本。", 4, 23, 300),
        { left: 0, top: 44, width: 390, height: 750 },
      );
    });
    act(() => {
      vi.advanceTimersByTime(PAGE_COMMENT_ARM_MS + 50);
    });

    let activeRightAfterClick: Element | null = null;
    const commentBtn = screen.getByTestId("artifact-review-comment-now");
    act(() => {
      fireEvent.click(commentBtn);
      activeRightAfterClick = document.activeElement;
    });
    const composer = screen.getByTestId("artifact-review-composer");
    const input = screen.getByTestId("artifact-comment-input");
    assert.ok(activeRightAfterClick === input, "textarea focused synchronously within the tap gesture");
    assert.ok(composer.classList.contains("bottom-0"), "bar pins to bottom-0 when keyboard inset is absent");
    assert.ok(composer.closest("[data-slot='drawer-popup']") === null, "no Drawer bottom sheet for touch selection");
    assert.ok(screen.queryByTestId("artifact-review-quote") === null, "no quote block in compact bar");

    // 5. Typing text and tapping outside in Raft (or inside the Artifact's page) saves directly as a draft without confirmation.
    act(() => {
      fireEvent.change(input, { target: { value: "这段转化漏斗结论很清晰" } });
    });
    await act(async () => {
      fireEvent.click(columnEl!);
      await vi.advanceTimersByTimeAsync(20);
    });
    assert.equal(createdDrafts.length, 1, "outside tap in Raft kept typed words as a draft");
    assert.ok(screen.queryByTestId("artifact-review-composer") === null, "bar closed after saving draft");

    // 5b. Tapping inside the Artifact's page (`pagePressed`) also saves typed words as a draft and closes the bar.
    act(() => {
      reviewApi!.frame.onAnnotation(
        makeTextSelectionReport("留存率曲线", 10, 15, 240),
        { left: 0, top: 44, width: 390, height: 750 },
      );
    });
    act(() => {
      vi.advanceTimersByTime(PAGE_COMMENT_ARM_MS + 50);
    });
    act(() => {
      fireEvent.click(screen.getByTestId("artifact-review-comment-now"));
    });
    act(() => {
      fireEvent.change(screen.getByTestId("artifact-comment-input"), { target: { value: "点页面正文也自动存草稿" } });
    });
    await act(async () => {
      pagePressed(frameEl, window);
      await vi.advanceTimersByTimeAsync(20);
    });
    assert.equal(createdDrafts.length, 2, "tap in page kept typed words as a draft");
    assert.ok(screen.queryByTestId("artifact-review-composer") === null, "bar closed after tap in page");

    // 6. Typing text and tapping close (✕) also saves directly as a draft without confirmation.
    act(() => {
      reviewApi!.frame.onAnnotation(
        makeTextSelectionReport("移动端访客转化率提升", 30, 40, 340),
        { left: 0, top: 44, width: 390, height: 750 },
      );
    });
    act(() => {
      vi.advanceTimersByTime(PAGE_COMMENT_ARM_MS + 50);
    });
    act(() => {
      fireEvent.click(screen.getByTestId("artifact-review-comment-now"));
    });
    act(() => {
      fireEvent.change(screen.getByTestId("artifact-comment-input"), { target: { value: "补一下分渠道拆分" } });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("artifact-review-comment-cancel"));
      await vi.advanceTimersByTimeAsync(20);
    });
    assert.equal(createdDrafts.length, 3, "close button (✕) also kept typed words as a draft");
    assert.ok(screen.queryByTestId("artifact-review-composer") === null);

    // 7. Pressing Escape (e.g. hardware keyboard on iPad) saves typed words as a draft and closes the bar.
    act(() => {
      reviewApi!.frame.onAnnotation(
        makeTextSelectionReport("渠道留存对比", 50, 56, 380),
        { left: 0, top: 44, width: 390, height: 750 },
      );
    });
    act(() => {
      vi.advanceTimersByTime(PAGE_COMMENT_ARM_MS + 50);
    });
    act(() => {
      fireEvent.click(screen.getByTestId("artifact-review-comment-now"));
    });
    act(() => {
      fireEvent.change(screen.getByTestId("artifact-comment-input"), { target: { value: "补充 iOS 留存曲线" } });
    });
    await act(async () => {
      fireEvent.keyDown(screen.getByTestId("artifact-comment-input"), { key: "Escape" });
      await vi.advanceTimersByTimeAsync(20);
    });
    assert.equal(createdDrafts.length, 4, "Escape key saved typed words as a draft");
    assert.ok(screen.queryByTestId("artifact-review-composer") === null, "bar closed on Escape");

    // 8. Tapping Send posts the comment and closes the bar without popping open a modal Drawer sheet.
    act(() => {
      reviewApi!.frame.onAnnotation(
        makeTextSelectionReport("核心结论", 0, 4, 80),
        { left: 0, top: 44, width: 390, height: 750 },
      );
    });
    act(() => {
      vi.advanceTimersByTime(PAGE_COMMENT_ARM_MS + 50);
    });
    act(() => {
      fireEvent.click(screen.getByTestId("artifact-review-comment-now"));
    });
    act(() => {
      fireEvent.change(screen.getByTestId("artifact-comment-input"), { target: { value: "这一句直接定稿" } });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("artifact-comment-send"));
      await vi.advanceTimersByTimeAsync(20);
    });
    assert.equal(postedComments.length, 1, "Send posted the comment");
    assert.ok(screen.queryByTestId("artifact-review-composer") === null, "bar closed after Send");
    assert.ok(document.querySelector("[data-slot='drawer-popup']") === null, "no Drawer popped open after Send");

    // 9. Picked elements on touch still open the Drawer bottom sheet (with quote / card shell).
    act(() => {
      reviewApi!.frame.onAnnotation(
        makeElementReport(200),
        { left: 0, top: 44, width: 390, height: 750 },
      );
    });
    act(() => {
      vi.advanceTimersByTime(PAGE_COMMENT_ARM_MS + 50);
    });
    const elementComposer = screen.getByTestId("artifact-review-composer");
    assert.ok(elementComposer.closest("[data-slot='drawer-popup']") !== null, "picked element on touch keeps Drawer sheet");
  });

  it("keeps Popover toolbar and Drawer bottom sheet for mouse selections in narrow layout", async () => {
    vi.useFakeTimers();
    installMedia({ phone: true, touch: false });

    setArtifactSourceForTests({
      kind: "stand-in",
      getComments: async () => ({ comments: [], olderCursor: null }),
      reviewDrafts: async () => ({ drafts: [] }),
      willNotify: async () => ({ recipients: [] }),
      mentionCandidates: async () => ({ candidates: [] }),
    } as unknown as ArtifactSource);

    let reviewApi: ReturnType<typeof useArtifactReview> = null;
    function Harness() {
      const review = useArtifactReview();
      useEffect(() => { reviewApi = review; }, [review]);
      return <ArtifactReviewLayer viewer={() => document.body} />;
    }

    render(
      <TestIntlProvider>
        <ToastProvider>
          <ArtifactCommentsProvider data={makeViewerData()}>
            <ArtifactReviewProvider>
              <Harness />
            </ArtifactReviewProvider>
          </ArtifactCommentsProvider>
        </ToastProvider>
      </TestIntlProvider>,
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });

    act(() => {
      reviewApi!.frame.onAnnotation(
        makeTextSelectionReport("沉浸", 4, 6, 120),
        { left: 0, top: 44, width: 390, height: 750 },
      );
      vi.advanceTimersByTime(PAGE_COMMENT_ARM_MS + 50);
    });
    const options = screen.getByTestId("artifact-review-options");
    assert.equal(options.getAttribute("data-placement"), null, "mouse narrow layout keeps Popover toolbar");
    act(() => {
      fireEvent.click(screen.getByTestId("artifact-review-comment-now"));
    });
    const composer = screen.getByTestId("artifact-review-composer");
    assert.ok(composer.closest("[data-slot='drawer-popup']") !== null, "mouse narrow layout opens Drawer sheet");
  });

  it("keeps HTML text-only selection and omits the Pick Element toggle on touch screens while keeping documents enabled", async () => {
    vi.useFakeTimers();
    installMedia({ phone: true, touch: true });

    setArtifactSourceForTests({
      kind: "stand-in",
      getComments: async () => ({ comments: [], olderCursor: null }),
      reviewDrafts: async () => ({ drafts: [] }),
      willNotify: async () => ({ recipients: [] }),
      mentionCandidates: async () => ({ candidates: [] }),
    } as unknown as ArtifactSource);

    const htmlData: ArtifactViewerData = {
      ...makeViewerData(),
      card: { ...makeViewerData().card, kind: "html" },
      files: [{ path: "index.html", entry: true, kind: "html", contentType: "text/html", sizeBytes: 512 }],
    };
    const calls: string[] = [];
    let reviewApi: ReturnType<typeof useArtifactReview> = null;
    function HtmlHarness() {
      const review = useArtifactReview();
      useEffect(() => { reviewApi = review; }, [review]);
      return <ArtifactReviewHeaderActions />;
    }

    render(
      <TestIntlProvider>
        <ToastProvider>
          <ArtifactCommentsProvider data={htmlData}>
            <ArtifactReviewProvider>
              <ArtifactListComposeContext.Provider value={{ compose: null, composeInList: () => {}, writeInList: () => calls.push("writeInList") }}>
                <HtmlHarness />
              </ArtifactListComposeContext.Provider>
            </ArtifactReviewProvider>
          </ArtifactCommentsProvider>
        </ToastProvider>
      </TestIntlProvider>,
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });

    assert.ok(reviewApi !== null);
    assert.deepEqual(reviewApi!.frame.annotating("html"), { elements: false, text: true }, "HTML keeps text-only selection reporting on touch (no element picking)");
    assert.deepEqual(reviewApi!.frame.annotating("markdown"), { elements: false, text: true }, "Markdown keeps text selection on touch");
    assert.deepEqual(reviewApi!.frame.annotating("pdf"), { elements: false, text: true }, "PDF keeps text selection on touch");
    assert.ok(screen.queryByTestId("artifact-review-toggle") === null, "no Pick Element comment-mode toggle in touch header");
    fireEvent.click(screen.getByTestId("artifact-review-comments"));
    assert.deepEqual(calls, ["writeInList"], "Comments button writes on whole HTML Artifact on touch");
  });

  it("shows the inline selection quote strip with × above the phone talk bar for HTML Artifacts and posts anchored text comments (#proj-workspace:#460)", async () => {
    vi.useFakeTimers();
    installMedia({ phone: true, touch: true });

    const htmlData: ArtifactViewerData = {
      ...makeViewerData(),
      card: { ...makeViewerData().card, kind: "html", title: "Q4 Launch Plan" },
      files: [{ path: "index.html", kind: "html", size: 512, entry: true, text: false, mime: "text/html" }],
    };

    const postedComments: { target: unknown; body: string }[] = [];
    setArtifactSourceForTests({
      kind: "stand-in",
      getComments: async () => ({ comments: [], olderCursor: null }),
      reviewDrafts: async () => ({ drafts: [] }),
      willNotify: async () => ({ recipients: [] }),
      mentionCandidates: async () => ({ candidates: [] }),
      postComment: async (_id: string, input: { target: unknown; body: string }) => {
        postedComments.push(input);
        return {
          comment: {
            id: "c-html-quote",
            artifactId: htmlData.card.id,
            version: 1,
            parentId: null,
            target: input.target,
            body: input.body,
            author: { type: "human", id: "u-1", name: "Artin", displayName: "Artin" },
            createdAt: "2026-11-27T08:30:00Z",
            resolvedAt: null,
            resolvedBy: null,
            deletedAt: null,
          },
        };
      },
    } as unknown as ArtifactSource);

    let clearCalls = 0;
    let reviewApi: ReturnType<typeof useArtifactReview> = null;
    function HtmlPhoneQuoteHarness() {
      const review = useArtifactReview();
      const rootRef = useRef<HTMLDivElement | null>(null);
      useEffect(() => {
        reviewApi = review;
        if (review) {
          review.frame.handle.current = {
            clearSelection: () => { clearCalls += 1; },
            focusMark: () => {},
          };
        }
      }, [review]);
      return (
        <div ref={rootRef} className="relative">
          <ArtifactTouchSelectionToolbar talkBar />
          <ArtifactPhoneTalkBar author={htmlData.card.author} variant="page" />
          <ArtifactReviewLayer viewer={() => rootRef.current} />
          <ArtifactPhoneTalkComposer author={htmlData.card.author} viewer={() => rootRef.current} />
        </div>
      );
    }

    render(
      <TestIntlProvider>
        <ToastProvider>
          <ArtifactCommentsProvider data={htmlData}>
            <ArtifactReviewProvider>
              <ArtifactPhoneTalkProvider data={htmlData} enabled onOpenVersions={() => {}}>
                <HtmlPhoneQuoteHarness />
              </ArtifactPhoneTalkProvider>
            </ArtifactReviewProvider>
          </ArtifactCommentsProvider>
        </ToastProvider>
      </TestIntlProvider>,
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });

    assert.deepEqual(reviewApi!.frame.annotating("html"), { elements: false, text: true });
    assert.ok(screen.queryByTestId("artifact-phone-selection-quote") === null);

    // 1. Selecting text in HTML attaches the single-line quote strip above the talk bar and suppresses the floating pill.
    act(() => {
      reviewApi!.frame.onAnnotation(
        makeTextSelectionReport("Northwind Labs mobile and web launch checklist", 0, 46, 120),
        { left: 0, top: 44, width: 390, height: 750 },
      );
    });
    act(() => { vi.advanceTimersByTime(PAGE_COMMENT_ARM_MS + 50); });
    assert.ok(screen.queryByTestId("artifact-review-options") === null);
    assert.equal(
      screen.getByTestId("artifact-phone-selection-quote-text").textContent,
      "Northwind Labs mobile and web launch checklist",
    );

    // 2. Tapping × clears the selection in the HTML frame and removes the quote strip.
    act(() => { fireEvent.click(screen.getByTestId("artifact-review-clear-selection")); });
    assert.equal(clearCalls, 1, "× clears native selection inside the HTML frame");
    assert.ok(screen.queryByTestId("artifact-phone-selection-quote") === null);

    // 3. Selecting again and tapping the talk bar once opens the composer with quote preview and posts anchored to index.html.
    act(() => {
      reviewApi!.frame.onAnnotation(
        makeTextSelectionReport("Milestone 1: Beta", 50, 67, 180),
        { left: 0, top: 44, width: 390, height: 750 },
      );
    });
    act(() => { fireEvent.click(screen.getByTestId("artifact-phone-talk-input")); });
    assert.equal(screen.getByTestId("artifact-review-composer-quote").textContent, "Milestone 1: Beta");
    act(() => { fireEvent.change(screen.getByTestId("artifact-comment-input"), { target: { value: "这里加上发布日期" } }); });
    await act(async () => {
      fireEvent.click(screen.getByTestId("artifact-comment-send"));
      await vi.advanceTimersByTimeAsync(20);
    });
    assert.equal(postedComments.length, 1);
    assert.equal((postedComments[0]!.target as { scope?: string; path?: string }).scope, "file");
    assert.equal((postedComments[0]!.target as { scope?: string; path?: string }).path, "index.html");
  });

  it("renders only Comment and × in the touch selection toolbar when talk bar is inactive, and clears selection on × (#366)", async () => {
    vi.useFakeTimers();
    installMedia({ phone: true, touch: true });

    setArtifactSourceForTests({
      kind: "stand-in",
      getComments: async () => ({ comments: [], olderCursor: null }),
      reviewDrafts: async () => ({ drafts: [] }),
      willNotify: async () => ({ recipients: [] }),
      mentionCandidates: async () => ({ candidates: [] }),
    } as unknown as ArtifactSource);

    let reviewApi: ReturnType<typeof useArtifactReview> = null;
    function ClearHarness() {
      const review = useArtifactReview();
      useEffect(() => { reviewApi = review; }, [review]);
      return <ArtifactTouchSelectionToolbar />;
    }

    render(
      <TestIntlProvider>
        <ToastProvider>
          <ArtifactCommentsProvider data={makeViewerData()}>
            <ArtifactReviewProvider>
              <ClearHarness />
            </ArtifactReviewProvider>
          </ArtifactCommentsProvider>
        </ToastProvider>
      </TestIntlProvider>,
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });

    act(() => {
      reviewApi!.frame.onAnnotation(
        makeTextSelectionReport("周六早上 8:00", 0, 10, 120),
        { left: 0, top: 44, width: 390, height: 750 },
      );
      vi.advanceTimersByTime(PAGE_COMMENT_ARM_MS + 50);
    });

    const options = screen.getByTestId("artifact-review-options");
    const buttons = options.querySelectorAll("button");
    assert.equal(buttons.length, 2, "touch selection toolbar exposes only Comment and × (no Copy)");
    assert.ok(screen.getByTestId("artifact-review-comment-now"));
    const clearBtn = screen.getByTestId("artifact-review-clear-selection");
    act(() => {
      fireEvent.click(clearBtn);
    });
    assert.ok(screen.queryByTestId("artifact-review-options") === null, "tapping × clears the selection toolbar");
  });

  it("attaches a single-line quote strip above the phone talk bar on document selection and opens the selection composer in one tap (#proj-workspace:#460)", async () => {
    vi.useFakeTimers();
    installMedia({ phone: true, touch: true });

    const postedComments: Array<{ target: unknown; body: unknown }> = [];
    let commentSeq = 0;
    const data = makeViewerData();
    setArtifactSourceForTests({
      kind: "stand-in",
      getComments: async () => ({ comments: [], olderCursor: null }),
      reviewDrafts: async () => ({ drafts: [] }),
      willNotify: async () => ({ recipients: [] }),
      mentionCandidates: async () => ({ candidates: [] }),
      postComment: async (_id, input) => {
        commentSeq += 1;
        postedComments.push({ target: input.target, body: input.body });
        const comment: ArtifactComment = {
          id: asArtifactCommentId(`c_quote_${commentSeq}`),
          artifactId: ARTIFACT_ID,
          version: 1,
          target: input.target,
          replyTo: null,
          author: ME,
          body: input.body,
          images: [],
          resolvedAt: null,
          resolvedBy: null,
          deletedAt: null,
          createdAt: "2026-11-27T07:30:00.000Z",
          updatedAt: "2026-11-27T07:30:00.000Z",
        };
        return { comment };
      },
    } as unknown as ArtifactSource);

    let reviewApi: ReturnType<typeof useArtifactReview> = null;
    function PhoneQuoteHarness() {
      const review = useArtifactReview();
      const localViewer = useRef<HTMLDivElement | null>(null);
      useEffect(() => { reviewApi = review; }, [review]);
      return (
        <div ref={localViewer} tabIndex={-1} data-artifact-focus="">
          <ArtifactTouchSelectionToolbar talkBar />
          <ArtifactPhoneTalkBar author={data.card.author} variant="page" />
          <ArtifactReviewLayer viewer={() => localViewer.current} />
          <ArtifactPhoneTalkComposer author={data.card.author} viewer={() => localViewer.current} />
        </div>
      );
    }

    render(
      <TestIntlProvider>
        <ToastProvider>
          <ArtifactCommentsProvider data={data}>
            <ArtifactReviewProvider>
              <ArtifactPhoneTalkProvider data={data} enabled onOpenVersions={() => {}}>
                <PhoneQuoteHarness />
              </ArtifactPhoneTalkProvider>
            </ArtifactReviewProvider>
          </ArtifactCommentsProvider>
        </ToastProvider>
      </TestIntlProvider>,
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });

    // Before selection: talk bar visible, no quote strip, no floating Comment toolbar.
    assert.ok(screen.getByTestId("artifact-phone-talk-bar") !== null);
    assert.ok(screen.queryByTestId("artifact-phone-selection-quote") === null);

    // 1. Selecting text keeps talk bar visible, suppresses floating Comment pill, and attaches the quote strip above it without auto-opening the keyboard.
    act(() => {
      reviewApi!.frame.onAnnotation(
        makeTextSelectionReport("伏见稻荷大社\nFushimi-Inari", 0, 20, 140),
        { left: 0, top: 44, width: 390, height: 750 },
      );
    });
    act(() => {
      vi.advanceTimersByTime(PAGE_COMMENT_ARM_MS + 50);
    });
    assert.ok(screen.queryByTestId("artifact-review-options") === null, "floating Comment pill suppressed when talk bar is active");
    assert.ok(screen.getByTestId("artifact-phone-talk-bar") !== null, "talk bar stays visible during selection");
    assert.equal(screen.getByTestId("artifact-phone-selection-quote-text").textContent, "伏见稻荷大社 Fushimi-Inari");
    assert.notEqual(document.activeElement?.tagName, "TEXTAREA", "keyboard does not open on selection alone");

    // 2. Updating selection (dragging handles) updates the single-line quote strip live.
    act(() => {
      reviewApi!.frame.onAnnotation(
        makeTextSelectionReport("伏见稻荷大社 Fushimi-Inari Taisha", 0, 27, 140),
        { left: 0, top: 44, width: 390, height: 750 },
      );
    });
    act(() => {
      vi.advanceTimersByTime(PAGE_COMMENT_ARM_MS + 50);
    });
    assert.equal(screen.getByTestId("artifact-phone-selection-quote-text").textContent, "伏见稻荷大社 Fushimi-Inari Taisha");

    // 3. Tapping × (with 44px expanded touch hit target) clears the selection and removes the quote strip while keeping the talk bar.
    const clearSelectionBtn = screen.getByTestId("artifact-review-clear-selection");
    assert.ok(clearSelectionBtn.className.includes("before:size-11"), "× button expands touch hit target to 44px");
    act(() => {
      fireEvent.click(clearSelectionBtn);
    });
    assert.ok(screen.queryByTestId("artifact-phone-selection-quote") === null);
    assert.ok(screen.getByTestId("artifact-phone-talk-bar") !== null);

    // 4. Selecting again and tapping the talk bar (even immediately, without waiting out arming) opens the selection composer in one tap with synchronous focus + quote preview, reserving the talk dock slot.
    act(() => {
      reviewApi!.frame.onAnnotation(
        makeTextSelectionReport("清水寺、三年坂二年坂", 30, 40, 220),
        { left: 0, top: 44, width: 390, height: 750 },
      );
    });
    let activeRightAfterTap: Element | null = null;
    act(() => {
      fireEvent.click(screen.getByTestId("artifact-phone-talk-input"));
      activeRightAfterTap = document.activeElement;
    });
    const composer = screen.getByTestId("artifact-review-composer");
    const input = screen.getByTestId("artifact-comment-input");
    assert.ok(activeRightAfterTap === input, "tapping talk bar with selection focuses textarea synchronously");
    assert.ok(composer.contains(screen.getByTestId("artifact-review-composer-quote")));
    assert.equal(screen.getByTestId("artifact-review-composer-quote").textContent, "清水寺、三年坂二年坂");
    assert.equal(screen.getByTestId("artifact-phone-talk-dock").getAttribute("data-reserved-for-composer"), "true");
    assert.ok(screen.queryByTestId("artifact-phone-talk-composer") === null, "does not open whole-Artifact talk composer");

    // 5. Sending posts the comment anchored to the selected passage and restores the talk bar cleanly.
    act(() => {
      fireEvent.change(input, { target: { value: "这里可以顺路吃抹茶" } });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("artifact-comment-send"));
      await vi.advanceTimersByTimeAsync(20);
    });
    assert.equal(postedComments.length, 1);
    assert.equal((postedComments[0]!.target as { scope?: string }).scope, "file", "posted onto the selected passage, not whole Artifact");
    assert.ok(screen.queryByTestId("artifact-review-composer") === null);
    assert.ok(screen.queryByTestId("artifact-phone-selection-quote") === null);
    assert.equal(screen.getByTestId("artifact-phone-talk-dock").getAttribute("data-reserved-for-composer"), null);
  });

  it("keeps artifact-review-composer inert while armed on the non-talk-bar touch toolbar path (#proj-workspace:#460)", async () => {
    vi.useFakeTimers();
    installMedia({ phone: true, touch: true });

    setArtifactSourceForTests({
      kind: "stand-in",
      getComments: async () => ({ comments: [], olderCursor: null }),
      reviewDrafts: async () => ({ drafts: [] }),
      willNotify: async () => ({ recipients: [] }),
      mentionCandidates: async () => ({ candidates: [] }),
    } as unknown as ArtifactSource);

    let reviewApi: ReturnType<typeof useArtifactReview> = null;
    function NonTalkBarHarness() {
      const review = useArtifactReview();
      const localViewer = useRef<HTMLDivElement | null>(null);
      useEffect(() => { reviewApi = review; }, [review]);
      return (
        <div ref={localViewer} tabIndex={-1} data-artifact-focus="">
          <ArtifactTouchSelectionToolbar />
          <ArtifactReviewLayer viewer={() => localViewer.current} />
        </div>
      );
    }

    render(
      <TestIntlProvider>
        <ToastProvider>
          <ArtifactCommentsProvider data={makeViewerData()}>
            <ArtifactReviewProvider>
              <NonTalkBarHarness />
            </ArtifactReviewProvider>
          </ArtifactCommentsProvider>
        </ToastProvider>
      </TestIntlProvider>,
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });

    act(() => {
      reviewApi!.frame.onAnnotation(
        makeTextSelectionReport("平板端防误触", 0, 6, 160),
        { left: 0, top: 44, width: 768, height: 900 },
      );
    });
    act(() => {
      reviewApi!.commentNow();
    });
    const composer = screen.getByTestId("artifact-review-composer");
    assert.equal(composer.getAttribute("data-armed"), "true", "touch toolbar path stays armed until arming window elapses");
    assert.ok(composer.hasAttribute("inert"), "touch toolbar path stays inert while armed");

    act(() => {
      vi.advanceTimersByTime(PAGE_COMMENT_ARM_MS + 50);
    });
    assert.equal(composer.getAttribute("data-armed"), null, "disarms after PAGE_COMMENT_ARM_MS");
    assert.equal(composer.hasAttribute("inert"), false, "no longer inert after arming window");
  });
});
