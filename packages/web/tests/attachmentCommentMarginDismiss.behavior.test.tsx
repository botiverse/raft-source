// A message attachment's comment margin (AttachmentCommentMargin) on the comment cards' dismissal
// layer (dismiss audit PR 4, G5): pressing the open card's own highlighted passage closes it, and
// it stays closed. In a browser the layer's capture listener closes the card, and React flushes
// that close (a microtask checkpoint after each listener) before the click reaches the margin's own
// onClick, which then sees no card open and would reopen it from the same click (review F1). A
// second capture listener here flushes React between the two, as the browser does.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { flushSync } from "react-dom";

import { TestIntlProvider } from "./helpers/intl";
import type { AttachmentComment, AttachmentCommentsState } from "../src/components/message/useAttachmentComments";

vi.mock("@botiverse/raft-ui/wip", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@botiverse/raft-ui/wip")>()),
  useCommentMarginFits: () => true,
  setCommentHighlights: () => () => {},
}));
vi.mock("../src/features/composer/MessageInput", () => ({
  MessageInput: () => <textarea aria-label="reply" />,
}));
vi.mock("../src/components/markdown/MarkdownContent", () => ({
  default: ({ source }: { source: string }) => <span>{source}</span>,
}));
// The passage is found where the test draws it, its box under the press.
vi.mock("../src/components/message/attachmentCommentPlacement", () => ({
  placeAnchor: (root: HTMLElement) => {
    const range = document.createRange();
    range.selectNodeContents(root.querySelector("[data-testid='passage']")!);
    const rect = { left: 0, right: 500, top: 0, bottom: 50, width: 500, height: 50, x: 0, y: 0, toJSON: () => ({}) };
    range.getClientRects = () => [rect] as unknown as DOMRectList;
    range.getBoundingClientRect = () => rect as DOMRect;
    return { kind: "placed", range, exact: true };
  },
}));

const { AttachmentCommentMargin } = await import("../src/components/message/AttachmentCommentMargin");

const comment: AttachmentComment = {
  id: "c1",
  channelId: "thread-1",
  senderType: "user",
  senderId: "u1",
  senderName: "Ada",
  content: "Is this right?",
  createdAt: "2026-11-20T10:00:00.000Z",
  reactions: [],
  anchor: { type: "md-section", data: { heading: "Intro", quote: "Hello world" } },
  senderAvatarUrl: null,
};

const data = {
  comments: [comment],
  pendingComments: [],
  viewer: { canComment: true, reason: "ok" },
  canComment: true,
  writeBlockedCopy: "",
  error: null,
  send: vi.fn(async () => {}),
} as unknown as AttachmentCommentsState;

function setup() {
  render(
    <TestIntlProvider>
      <AttachmentCommentMargin attachmentId="a1" filename="notes.md" parentMessage={{ id: "m1", channelId: "ch1" }} shown data={data}>
        <p data-testid="passage">Hello world</p>
      </AttachmentCommentMargin>
    </TestIntlProvider>,
  );
}

const cardOpen = () => document.querySelector("[data-message-affordance='attachment-comment-composer']") !== null;
const pressPassage = () => act(() => {
  fireEvent.click(screen.getByTestId("passage"), { clientX: 10, clientY: 10 });
});

describe("an attachment's comment card on the dismissal layer", () => {
  afterEach(() => cleanup());

  it("pressing the open card's own passage closes it, and it stays closed", () => {
    setup();
    pressPassage();
    assert.equal(cardOpen(), true, "the passage opens its discussion");
    // After the layer's capture listener (added as the card opened): React's work flushed between
    // listeners, as a browser's microtask checkpoint does for a person's click.
    const flush = () => flushSync(() => {});
    document.addEventListener("click", flush, true);
    try {
      pressPassage();
    } finally {
      document.removeEventListener("click", flush, true);
    }
    assert.equal(cardOpen(), false, "the same click doesn't open it again");
  });

  it("a press elsewhere in the viewer closes the empty card", () => {
    setup();
    pressPassage();
    assert.equal(cardOpen(), true);
    act(() => {
      fireEvent.click(document.body);
    });
    assert.equal(cardOpen(), false);
  });
});
