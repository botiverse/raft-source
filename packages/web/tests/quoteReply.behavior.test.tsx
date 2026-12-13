import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ResolvedInlineQuote, ResolvedInlineQuotesMap } from "@botiverse/raft-shared";
import { toast } from "@botiverse/raft-ui";
import { setToastManager } from "../src/components/toastBridge";

import api from "../src/api/client";
import InlineMarkdownPreview from "../src/components/markdown/InlineMarkdownPreview";
import ForwardedBundleCard from "../src/components/message/ForwardedBundleCard";
import MessageItem from "../src/components/message/MessageItem";
import { QuoteReplyBlocks } from "../src/components/message/QuoteReplyBlocks";
import { QuoteReplyPreview } from "../src/components/message/QuoteReplyPreview";
import { resolveThreadHeaderOriginal, threadOriginalFirstLine } from "../src/features/thread/threadHeaderTitle";
import {
  QuotedMessageLocalJumpContext,
  useQuoteJumpHighlightStore,
} from "../src/components/message/useJumpToQuotedMessage";
import { messageHoverToolbarActions } from "../src/components/message/MessageHoverToolbar";
import { getMessageSelectionShortcutTarget } from "../src/components/message/messageSelectionShortcutUtils";
import { emitSelectedTextQuote } from "../src/components/message/selectedTextQuote";
import { MessageInput } from "../src/features/composer/MessageInput";
import { rememberComposerQuoteMeta, useComposerQuoteStore } from "../src/features/composer/composerQuoteStore";
import { clearDraftPendingFilesForTests, clearFailedSendMentionsForTests } from "../src/features/composer/draftPendingFilesCache";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import { useMessageStore } from "../src/store/messageStore";
import type { Message, SendMessageResult } from "../src/store/messageStore";
import {
  clearResolvedQuotesHydration,
  hydrateLiveMessageResolvedQuotes,
} from "../src/store/resolvedQuotesHydrationStore";
import { refreshQuotesOfChangedMessage } from "../src/store/messageUpdatedApply";
import { useServerStore } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";
import { resetUploadCapability, withUploadCapability } from "./helpers/uploadCapability";

const CHANNEL_ID = "chan-quote-1";
const SERVER_ID = "srv-quote-1";
const originalApiGet = api.get;
const originalApiPost = api.post;
const originalToastInfo = toast.info;
const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

const SAMPLE_QUOTE_1: ResolvedInlineQuote = {
  messageId: "54a733de-1111-4222-8333-1234567890ab",
  shortId: "54a733de",
  author: { type: "user", name: "Artea" },
  createdAt: "2026-11-19T06:34:36.000Z",
  isPartial: true,
};

const SAMPLE_QUOTE_2: ResolvedInlineQuote = {
  messageId: "99bbccdd-2222-4333-8444-1234567890cd",
  shortId: "99bbccdd",
  author: { type: "agent", name: "Sage" },
  createdAt: "2026-11-19T06:40:00.000Z",
  isPartial: false,
};

function resetAll() {
  cleanup();
  api.get = originalApiGet;
  api.post = originalApiPost;
  toast.info = originalToastInfo;
  HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  useComposerQuoteStore.getState().clearAll();
  useQuoteJumpHighlightStore.getState().clear();
  clearResolvedQuotesHydration();
  clearDraftPendingFilesForTests();
  clearFailedSendMentionsForTests();
  resetUploadCapability();
}

function seedStores() {
  useAuthStore.setState({
    user: { id: "user-1", email: "u@example.com", name: "artea", displayName: "Artea", composerSendKey: "enter" },
    initialized: true,
    loading: false,
  } as never);
  useServerStore.setState({
    current: { id: SERVER_ID, name: "Raft", slug: "raft", ownerId: "user-1", role: "owner", plan: "free" },
    members: [],
    serverEpoch: 1,
  } as never);
  useChannelStore.setState({
    channels: [
      { id: CHANNEL_ID, serverId: SERVER_ID, name: "proj-chat", type: "channel", archived: false },
      { id: "dm-peer-1", serverId: SERVER_ID, name: "peer", type: "dm", archived: false },
    ],
    dmChannels: [],
  } as never);
}

const noop = () => {};

function baseMarkdownProps() {
  return {
    channels: [],
    mentionMap: new Map(),
    structuredMentionMap: new Map(),
    onNavigateChannel: noop,
    onNavigateDm: noop,
    onNavigateAgent: noop,
    onNavigateHuman: noop,
    onNavigateExternal: noop,
    timeFormatOptions: {},
    readReceiptChannelId: CHANNEL_ID,
    readReceiptMessageSeq: 1,
    readReceiptEnabled: false,
  };
}

test("MessageHoverToolbar omits quote when flag off and places quote right after thread when enabled", () => {
  assert.deepEqual(
    messageHoverToolbarActions({ canForward: true, canMore: true }),
    ["reaction", "thread", "forward", "bookmark", "more"],
  );
  assert.deepEqual(
    messageHoverToolbarActions({ canQuote: true, canForward: true, canMore: true }),
    ["reaction", "thread", "quote", "forward", "bookmark", "more"],
  );
});

test("QuoteReplyBlocks renders interleaved multi-point verified quotes, triggers partial-jump passage highlight, and hides msg=<id> on degraded blocks", async () => {
  try {
    seedStores();
    let getCalls = 0;
    api.get = (async () => {
      getCalls += 1;
      return { data: {} };
    }) as typeof api.get;

    const jumped: string[] = [];
    const content = [
      "> follow raft design system",
      "> msg=54a733de",
      "",
      "Agreed on design.",
      "",
      "> keep agent read verbatim",
      "> msg=99bbccdd",
      "",
      "Agreed on AX.",
      "",
      "> retracted or spoofed excerpt",
      "> msg=deadbeef",
      "",
      "Still readable after degradation.",
    ].join("\n");

    const resolvedQuotes: ResolvedInlineQuotesMap = {
      "0": SAMPLE_QUOTE_1,
      "1": SAMPLE_QUOTE_2,
    };

    const { container } = render(
      <MemoryRouter initialEntries={["/s/raft/channel/chan-quote-1"]}>
        <TestIntlProvider>
          <QuotedMessageLocalJumpContext.Provider value={(id) => { jumped.push(id); return true; }}>
            <QuoteReplyBlocks
              {...baseMarkdownProps()}
              messageId="reply-multi-1"
              resolvedQuotes={resolvedQuotes}
              content={content}
            />
          </QuotedMessageLocalJumpContext.Provider>
        </TestIntlProvider>
      </MemoryRouter>,
    );

    const firstQuote = screen.getByTestId("message-quote-reply-reply-multi-1");
    assert.equal(firstQuote.getAttribute("data-quote-reply-preview"), "true");
    assert.ok(firstQuote.textContent?.includes("Artea"));
    assert.ok(firstQuote.textContent?.includes("follow raft design system"));

    const secondQuote = screen.getByTestId("message-quote-reply-reply-multi-1-1");
    assert.ok(secondQuote.textContent?.includes("Sage"));
    assert.ok(secondQuote.textContent?.includes("keep agent read verbatim"));

    // Degraded block 2 omits author/jump AND hides trailing `msg=deadbeef` in Web display
    const degraded = container.querySelector("[data-quote-reply-degraded='true']");
    assert.ok(degraded, "degraded quote block should be wrapped in degraded container");
    assert.ok(degraded.querySelector("blockquote"), "degraded quote renders as plain blockquote");
    assert.ok(degraded.textContent?.includes("retracted or spoofed excerpt"));
    assert.ok(!degraded.textContent?.includes("msg=deadbeef"), "degraded quote must hide trailing msg=<id> line in Web UI");
    assert.equal(getCalls, 0, "verified/degraded HTTP-loaded message must never trigger extra fetch on mount");

    // Each quote is a chip: a passage starts with "…", a whole message does not.
    const firstChip = screen.getByTestId("message-quote-reply-reply-multi-1-chip");
    const secondChip = screen.getByTestId("message-quote-reply-reply-multi-1-1-chip");
    assert.equal(firstChip.querySelector("[data-quote-chip-excerpt]")?.textContent, "…follow raft design system");
    assert.equal(secondChip.querySelector("[data-quote-chip-excerpt]")?.textContent, "keep agent read verbatim");
    assert.equal(firstChip.tagName, "BUTTON");
    assert.equal(firstChip.getAttribute("aria-label"), "Quote from Artea: …follow raft design system. Go to the quoted message");
    assert.equal(firstChip.getAttribute("aria-expanded"), null, "no expanded state in the message");
    assert.equal(firstQuote.querySelectorAll("[data-quote-chip]").length, 1, "only the chip, nothing under it");

    // Pressing a partial quote's chip jumps straight to it and highlights the passage.
    fireEvent.click(firstChip);
    assert.deepEqual(jumped, [SAMPLE_QUOTE_1.messageId]);
    assert.equal(useQuoteJumpHighlightStore.getState().target?.messageId, SAMPLE_QUOTE_1.messageId);
    assert.equal(useQuoteJumpHighlightStore.getState().target?.passage, "follow raft design system");
    assert.equal(firstQuote.querySelectorAll("[data-quote-chip]").length, 1, "a press never opens anything in place");

    // A whole-message quote jumps without a passage highlight.
    useQuoteJumpHighlightStore.getState().clear();
    fireEvent.click(secondChip);
    assert.deepEqual(jumped, [SAMPLE_QUOTE_1.messageId, SAMPLE_QUOTE_2.messageId]);
    assert.equal(useQuoteJumpHighlightStore.getState().target, null);

    // The message's content (what agents read) is untouched by the chip display.
    assert.ok(!container.textContent?.includes("msg=54a733de"));
  } finally {
    resetAll();
  }
});

test("quote chip avatar never guesses: by the loaded message's sender, else only a single name match", () => {
  const originalAgents = useAgentStore.getState().agents;
  const originalChannelMessages = useMessageStore.getState().channelMessages;
  try {
    seedStores();
    const member = (userId: string, displayName: string) => ({
      userId, email: null, name: userId, displayName, description: null, avatarUrl: null, role: "member", joinedAt: "",
    });
    const agent = (id: string, displayName: string) => ({ id, name: id, displayName, avatarUrl: "pixel:robot" });
    const samQuote: ResolvedInlineQuote = { ...SAMPLE_QUOTE_1, author: { type: "user", name: "Sam" } };
    const sageQuote: ResolvedInlineQuote = { ...SAMPLE_QUOTE_2, author: { type: "agent", name: "Sage" } };
    const renderChips = () => render(
      <MemoryRouter initialEntries={["/s/raft/channel/chan-quote-1"]}>
        <TestIntlProvider>
          <QuoteReplyPreview messageId="m-avatar" blockIndex={0} excerpt="first" quote={samQuote} />
          <QuoteReplyPreview messageId="m-avatar" blockIndex={1} excerpt="second" quote={sageQuote} />
        </TestIntlProvider>
      </MemoryRouter>,
    );
    const avatarOf = (testId: string) => screen.getByTestId(testId).querySelector("[data-quote-chip-avatar]");

    // Two people and two agents share the quoted names, nothing loaded: no avatar, never a guess.
    useServerStore.setState({ members: [member("u-sam-1", "Sam"), member("u-sam-2", "Sam")] } as never);
    useAgentStore.setState({ agents: [agent("a-sage-1", "Sage"), agent("a-sage-2", "Sage")] } as never);
    renderChips();
    assert.ok(avatarOf("message-quote-reply-m-avatar") === null, "ambiguous person name: no avatar");
    assert.ok(avatarOf("message-quote-reply-m-avatar-1") === null, "ambiguous agent name: no avatar");
    assert.equal(screen.getByTestId("message-quote-reply-m-avatar").querySelector("[data-quote-chip-author]")?.textContent, "Sam");
    cleanup();

    // No one by that name: no avatar either.
    useServerStore.setState({ members: [member("u-kim", "Kim")] } as never);
    useAgentStore.setState({ agents: [] } as never);
    renderChips();
    assert.ok(avatarOf("message-quote-reply-m-avatar") === null, "unknown person: no avatar");
    assert.ok(avatarOf("message-quote-reply-m-avatar-1") === null, "unknown agent: no avatar");
    cleanup();

    // Exactly one with that name: their avatar.
    useServerStore.setState({ members: [member("u-sam-1", "Sam"), member("u-kim", "Kim")] } as never);
    useAgentStore.setState({ agents: [agent("a-sage-1", "Sage")] } as never);
    renderChips();
    assert.ok(avatarOf("message-quote-reply-m-avatar") !== null, "single person match shows the avatar");
    assert.ok(avatarOf("message-quote-reply-m-avatar-1") !== null, "single agent match shows the avatar");
    cleanup();

    // Names are ambiguous, but the quoted message is loaded: its sender, by id.
    useServerStore.setState({ members: [member("u-sam-1", "Sam"), member("u-sam-2", "Sam")] } as never);
    useAgentStore.setState({ agents: [agent("a-sage-1", "Sage"), agent("a-sage-2", "Sage")] } as never);
    useMessageStore.setState({
      channelMessages: {
        [CHANNEL_ID]: [
          { id: SAMPLE_QUOTE_1.messageId, channelId: CHANNEL_ID, senderType: "user", senderId: "u-sam-2", senderName: "Sam", content: "first", createdAt: SAMPLE_QUOTE_1.createdAt },
          { id: SAMPLE_QUOTE_2.messageId, channelId: CHANNEL_ID, senderType: "agent", senderId: "a-sage-1", senderName: "Sage", content: "second", createdAt: SAMPLE_QUOTE_2.createdAt },
        ],
      },
    } as never);
    renderChips();
    assert.ok(avatarOf("message-quote-reply-m-avatar") !== null, "loaded message: the sender's avatar");
    assert.ok(avatarOf("message-quote-reply-m-avatar-1") !== null, "loaded agent message: the sender's avatar");
  } finally {
    useAgentStore.setState({ agents: originalAgents });
    useMessageStore.setState({ channelMessages: originalChannelMessages });
    resetAll();
  }
});

test("hydrateLiveMessageResolvedQuotes upgrades a WS-received message via per-viewer GET /messages/:id/resolved-quotes", async () => {
  try {
    seedStores();
    const requestedUrls: string[] = [];
    api.get = (async (url: string) => {
      requestedUrls.push(url);
      return { data: { resolvedQuotes: { "0": SAMPLE_QUOTE_1 } } };
    }) as typeof api.get;

    const liveContent = "> follow raft design system\n> msg=54a733de\n\nLive WS reply.";
    render(
      <MemoryRouter initialEntries={["/s/raft/channel/chan-quote-1"]}>
        <TestIntlProvider>
          <QuoteReplyBlocks
            {...baseMarkdownProps()}
            messageId="ws-live-1"
            resolvedQuotes={undefined}
            content={liveContent}
          />
        </TestIntlProvider>
      </MemoryRouter>,
    );

    assert.ok(screen.queryByTestId("message-quote-reply-ws-live-1") === null);

    act(() => {
      hydrateLiveMessageResolvedQuotes({ id: "ws-live-1", content: liveContent });
    });

    await waitFor(() => {
      assert.ok(screen.getByTestId("message-quote-reply-ws-live-1"));
    });
    assert.deepEqual(requestedUrls, ["/messages/ws-live-1/resolved-quotes"]);
  } finally {
    resetAll();
  }
});

test("QuoteReplyBlocks draws what became of each quoted message (slock#18101): one muted line, never its words or msg=<id>", () => {
  try {
    seedStores();
    const jumped: string[] = [];
    // A list page's copy, as the server projects it for this reader.
    const content = [
      "> (quoted message deleted)",
      "> msg=54a733de",
      "",
      "> (quoted text was edited)",
      "> msg=99bbccdd",
      "",
      "> (quoted message unavailable)",
      "> msg=0badc0de",
      "",
      "> (quoted message deleted)",
      "> msg=7c3a2e5f",
      "",
      "> a status naming another message",
      "> msg=1234abcd",
      "",
      "> msg=feedface",
      "",
      "```",
      "> msg=c0ffee00",
      "```",
      "",
      "My reply.",
    ].join("\n");
    const quoteStatuses = new Map([
      [0, { index: 0, msgId: "54a733de", status: "deleted" as const }],
      [1, { index: 1, msgId: "99bbccdd", status: "edited" as const }],
      [2, { index: 2, msgId: "0badc0de", status: "unavailable" as const }],
      [3, { index: 3, msgId: "7c3a2e5f", status: "deleted" as const }], // sent as `hidden`
      [4, { index: 4, msgId: "ffff0000", status: "deleted" as const }],
    ]);
    const { container } = render(
      <MemoryRouter initialEntries={["/s/raft/channel/chan-quote-1"]}>
        <TestIntlProvider>
          <QuotedMessageLocalJumpContext.Provider value={(id) => { jumped.push(id); return true; }}>
            <QuoteReplyBlocks
              {...baseMarkdownProps()}
              messageId="reply-status-1"
              resolvedQuotes={{ "1": SAMPLE_QUOTE_2 }}
              quoteStatuses={quoteStatuses}
              content={content}
            />
          </QuotedMessageLocalJumpContext.Provider>
        </TestIntlProvider>
      </MemoryRouter>,
    );
    assert.equal(screen.getByTestId("message-quote-status-reply-status-1-0").textContent, "This message was deleted");
    assert.equal(screen.getByTestId("message-quote-status-reply-status-1-2").textContent, "You can't view this message");
    assert.equal(screen.getByTestId("message-quote-status-reply-status-1-3").textContent, "This message was deleted");
    assert.equal(screen.getByTestId("message-quote-status-reply-status-1-4").textContent, "You can't view this message");
    const bare = container.querySelector("[data-testid^='message-quote-status-reply-status-1-bare-']");
    assert.equal(bare?.textContent, "You can't view this message");
    for (const line of ["message-quote-status-reply-status-1-0", "message-quote-status-reply-status-1-2"]) {
      assert.ok(screen.getByTestId(line).querySelector("button, a") === null, "no jump, author or time");
    }

    // A passage edited out of its message: says so, keeps the author and the jump, no highlight.
    const edited = screen.getByTestId("message-quote-reply-reply-status-1-1-chip");
    assert.equal(edited.querySelector("[data-quote-chip-excerpt]")?.textContent, "The quoted text was edited");
    assert.ok(screen.getByTestId("message-quote-reply-reply-status-1-1").textContent?.includes("Sage"));
    fireEvent.click(edited);
    assert.deepEqual(jumped, [SAMPLE_QUOTE_2.messageId]);
    assert.equal(useQuoteJumpHighlightStore.getState().target, null);

    const text = container.textContent ?? "";
    assert.ok(!text.includes("(quoted"), "the server's placeholder words are never shown");
    assert.ok(!text.includes("msg=feedface"), "a quote holding only msg=<id> never shows it");
    assert.ok(text.includes("msg=c0ffee00"), "fenced code stays as written");
    assert.ok(text.includes("My reply."));

    // Cody (#64 a0646d9a): a deleted quote is exactly these two lines; with its status missing or late, still never the placeholder.
    cleanup();
    const exact = "> (quoted message deleted)\n> msg=12345678\n\nAfter the quote.";
    const late = render(
      <MemoryRouter initialEntries={["/s/raft/channel/chan-quote-1"]}>
        <TestIntlProvider>
          <QuoteReplyBlocks {...baseMarkdownProps()} messageId="reply-status-late" content={exact} />
        </TestIntlProvider>
      </MemoryRouter>,
    );
    assert.equal(screen.getByTestId("message-quote-status-reply-status-late-0").textContent, "This message was deleted");
    assert.ok(!(late.container.textContent ?? "").includes("(quoted message deleted)"));
    assert.ok(!(late.container.textContent ?? "").includes("msg=12345678"));
  } finally {
    resetAll();
  }
});

test("a room broadcast's quote holds an empty box until this reader's answer, then a live delete refreshes the replies quoting it", async () => {
  try {
    seedStores();
    const quoted = "54a733de-1111-4222-8333-1234567890ab";
    const answers: Array<(data: unknown) => void> = [];
    const requested: string[] = [];
    api.get = ((url: string) => {
      requested.push(url);
      return new Promise((resolve) => answers.push((data) => resolve({ data })));
    }) as typeof api.get;

    // What `message:new` carries: no statuses, the "unavailable" placeholder where the words go.
    const broadcast = "> (quoted message unavailable)\n> msg=54a733de\n\nLive reply.";
    const reply = { id: "ws-live-status", channelId: CHANNEL_ID, content: broadcast } as Message;
    useMessageStore.setState({ channelMessages: { [CHANNEL_ID]: [reply] } } as never);
    act(() => hydrateLiveMessageResolvedQuotes(reply));
    render(
      <MemoryRouter initialEntries={["/s/raft/channel/chan-quote-1"]}>
        <TestIntlProvider>
          <QuoteReplyBlocks {...baseMarkdownProps()} messageId="ws-live-status" content={broadcast} />
        </TestIntlProvider>
      </MemoryRouter>,
    );
    const waiting = screen.getByTestId("message-quote-status-ws-live-status-0");
    assert.equal(waiting.getAttribute("aria-busy"), "true");
    assert.equal(waiting.textContent, "", "nothing said before the answer");

    await act(async () => answers.shift()!({
      content: "> follow raft design system\n> msg=54a733de\n\nLive reply.",
      resolvedQuotes: { "0": SAMPLE_QUOTE_1 },
      quoteStatuses: {},
    }));
    await waitFor(() => assert.ok(screen.getByTestId("message-quote-reply-ws-live-status")));
    assert.ok(screen.getByTestId("message-quote-reply-ws-live-status").textContent?.includes("follow raft design system"));

    // The quoted message is deleted live: the loaded replies quoting it ask again.
    act(() => refreshQuotesOfChangedMessage({ id: quoted, channelId: CHANNEL_ID, deletedAt: "2026-12-03T10:00:00.000Z" }));
    assert.deepEqual(requested, ["/messages/ws-live-status/resolved-quotes", "/messages/ws-live-status/resolved-quotes"]);
    await act(async () => answers.shift()!({
      content: "> (quoted message deleted)\n> msg=54a733de\n\nLive reply.",
      resolvedQuotes: {},
      quoteStatuses: { "0": { index: 0, msgId: "54a733de", status: "deleted" } },
    }));
    await waitFor(() => assert.equal(screen.getByTestId("message-quote-status-ws-live-status-0").textContent, "This message was deleted"));

    // A message nobody quotes changing asks nothing.
    act(() => refreshQuotesOfChangedMessage({ id: "99bbccdd-2222-4333-8444-1234567890cd", channelId: CHANNEL_ID, deletedAt: "2026-12-03T10:00:00.000Z" }));
    assert.equal(requested.length, 2);
  } finally {
    useMessageStore.setState({ channelMessages: {} } as never);
    resetAll();
  }
});

test("an edit while resolved-quotes is out: the old answer never stands in for the new words, and the new words are asked for (Jasper, #18122)", async () => {
  try {
    seedStores();
    const answers: Array<(data: unknown) => void> = [];
    api.get = (() => new Promise((resolve) => answers.push((data) => resolve({ data })))) as typeof api.get;
    const ref = "> (quoted message unavailable)\n> msg=54a733de\n\n";
    const before = { id: "ws-edit-race", content: `${ref}first words` };
    const after = { id: "ws-edit-race", content: `${ref}second words` };
    const view = (content: string) => (
      <MemoryRouter initialEntries={["/s/raft/channel/chan-quote-1"]}>
        <TestIntlProvider>
          <QuoteReplyBlocks {...baseMarkdownProps()} messageId="ws-edit-race" content={content} />
        </TestIntlProvider>
      </MemoryRouter>
    );

    // 1. The broadcast copy asks; 2. the author edits while that is out (message:updated forces).
    act(() => hydrateLiveMessageResolvedQuotes(before));
    const { container, rerender } = render(view(before.content));
    act(() => hydrateLiveMessageResolvedQuotes(after, { force: true }));
    rerender(view(after.content));
    assert.equal(answers.length, 1, "one request at a time");

    // 3. The old answer lands: dropped, and the new words are asked for.
    await act(async () => answers.shift()!({
      content: "> follow raft design system\n> msg=54a733de\n\nfirst words",
      resolvedQuotes: { "0": SAMPLE_QUOTE_1 },
      quoteStatuses: {},
    }));
    assert.ok(!(container.textContent ?? "").includes("first words"), "the pre-edit words never show");
    assert.ok((container.textContent ?? "").includes("second words"));
    await waitFor(() => assert.equal(answers.length, 1, "asked again for the edited words"));
    await act(async () => answers.shift()!({
      content: "> follow raft design system\n> msg=54a733de\n\nsecond words",
      resolvedQuotes: { "0": SAMPLE_QUOTE_1 },
      quoteStatuses: {},
    }));
    await waitFor(() => assert.ok(screen.getByTestId("message-quote-reply-ws-edit-race")));
    assert.ok((container.textContent ?? "").includes("second words"));

    // An answer already in: the next edit drops it at once, before anything is asked.
    const third = { id: "ws-edit-race", content: `${ref}third words` };
    act(() => hydrateLiveMessageResolvedQuotes(third, { force: true }));
    rerender(view(third.content));
    assert.ok(!(container.textContent ?? "").includes("second words"));
    assert.ok((container.textContent ?? "").includes("third words"));
  } finally {
    resetAll();
  }
});

test("QuoteReplyPreview shows one uniform toast for every 404 (missing/private/DM/history_limited)", async () => {
  try {
    seedStores();
    const traceId = "b".repeat(32);
    api.get = (async () => {
      const error = new Error("Not found") as Error & { response?: { status: number; headers: Record<string, string> } };
      error.response = { status: 404, headers: { "x-trace-id": traceId } };
      throw error;
    }) as typeof api.get;

    // Through the app's toast bridge: an info toast that carries the failed read's trace id (bug #555).
    const toasts: string[] = [];
    const traceIds: Array<string | undefined> = [];
    setToastManager({ add: (shown) => {
      if (shown.type === "info") {
        toasts.push(shown.title);
        traceIds.push(shown.data?.traceId);
      }
      return "";
    } });

    render(
      <MemoryRouter initialEntries={["/s/raft/channel/chan-quote-1"]}>
        <TestIntlProvider>
          <QuoteReplyPreview
            messageId="reply-404"
            blockIndex={0}
            excerpt="follow raft design system"
            quote={SAMPLE_QUOTE_1}
          />
        </TestIntlProvider>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId("message-quote-reply-reply-404-chip"));
    await waitFor(() => {
      assert.equal(toasts.length, 1);
    });
    assert.match(toasts[0]!, /isn't available/i);
    assert.deepEqual(traceIds, [traceId]);
  } finally {
    setToastManager(null);
    resetAll();
  }
});

test("MessageItem hides Quote when right-clicking inside [data-quote-reply-preview] and shows Quote on body right-click", async () => {
  try {
    seedStores();
    const replyMsg: Message = {
      id: "msg-with-quote-1",
      channelId: CHANNEL_ID,
      senderType: "user",
      senderId: "user-1",
      senderName: "artea",
      senderDisplayName: "Artea",
      messageType: "chat",
      content: "> follow raft design system\n> msg=54a733de\n\nMy reply body text.",
      createdAt: "2026-11-19T07:00:00.000Z",
      resolvedQuotes: { "0": SAMPLE_QUOTE_1 },
    };

    render(
      <MemoryRouter initialEntries={["/s/raft/channel/chan-quote-1"]}>
        <TestIntlProvider>
          <MessageItem
            message={replyMsg}
            mentionMap={new Map()}
            channels={[{ id: CHANNEL_ID, name: "proj-chat", description: null, type: "channel", createdAt: "2026-11-01T00:00:00.000Z" }]}
          />
        </TestIntlProvider>
      </MemoryRouter>,
    );

    const quoteBar = screen.getByTestId("message-quote-reply-msg-with-quote-1");
    fireEvent.contextMenu(quoteBar);
    await waitFor(() => {
      assert.ok(screen.queryByTestId("message-context-quote") === null);
    });

    const bodyText = screen.getByText("My reply body text.");
    fireEvent.contextMenu(bodyText);
    await waitFor(() => {
      assert.ok(screen.getByTestId("message-context-quote"));
    });
  } finally {
    resetAll();
  }
});

test("getMessageSelectionShortcutTarget ignores selections inside [data-quote-reply-preview]", () => {
  try {
    const body = document.createElement("div");
    body.setAttribute("data-message-selectable", "true");
    body.setAttribute("data-message-id", "msg-select-1");
    body.setAttribute("data-quote-channel-id", CHANNEL_ID);
    body.setAttribute("data-quote-author-name", "Artea");
    body.setAttribute("data-quote-author-type", "user");
    body.setAttribute("data-quote-created-at", "2026-11-19T07:00:00.000Z");

    const preview = document.createElement("div");
    preview.setAttribute("data-quote-reply-preview", "true");
    const previewText = document.createTextNode("quoted ancestor text");
    preview.appendChild(previewText);
    body.appendChild(preview);
    document.body.appendChild(body);

    const range = document.createRange();
    range.setStart(previewText, 0);
    range.setEnd(previewText, 6);
    const fakeSelection = {
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: previewText,
      focusNode: previewText,
      getRangeAt: () => range,
      toString: () => "quoted",
    } as unknown as Selection;

    assert.equal(getMessageSelectionShortcutTarget(fakeSelection), null);
  } finally {
    document.body.innerHTML = "";
  }
});

test("MessageInput serializes ComposerQuoteBar directly into unified `> ...\\n> msg=<id>` Markdown without extra payload", async () => {
  await withUploadCapability(async () => {
    const originalSend = useMessageStore.getState().sendMessage;
    const originalAddOptimistic = useMessageStore.getState().addOptimisticMessage;
    const sentCalls: Array<{ channelId: string; content: string }> = [];
    const optimisticCalls: Message[] = [];
    try {
      seedStores();
      useMessageStore.setState({
        addOptimisticMessage: (msg: Message) => {
          optimisticCalls.push(msg);
        },
        sendMessage: async (channelId: string, content: string): Promise<SendMessageResult> => {
          sentCalls.push({ channelId, content });
          return { messageId: "sent-1", pendingMentionActions: [], unresolvedMentionHandles: [] };
        },
      });

      render(
        <MemoryRouter initialEntries={["/s/raft/channel/chan-quote-1"]}>
          <TestIntlProvider>
            <MessageInput channelId={CHANNEL_ID} channelName="proj-chat" />
          </TestIntlProvider>
        </MemoryRouter>,
      );

      act(() => {
        emitSelectedTextQuote(CHANNEL_ID, "follow raft design system", {
          messageId: SAMPLE_QUOTE_1.messageId,
          authorName: "Artea",
          authorType: "user",
          createdAt: SAMPLE_QUOTE_1.createdAt,
          isPartial: true,
        });
      });

      await waitFor(() => {
        assert.ok(screen.getByTestId("composer-quote-bar"));
      });
      const textarea = screen.getByTestId("composer-textarea") as HTMLTextAreaElement;
      assert.equal(textarea.value, "", "textarea stays clean while ComposerQuoteBar holds the pending quote");

      fireEvent.change(textarea, { target: { value: "Agreed!" } });
      fireEvent.keyDown(textarea, { key: "Enter" });

      await waitFor(() => {
        assert.equal(sentCalls.length, 1);
      });
      assert.equal(
        sentCalls[0]!.content,
        "> follow raft design system\n> msg=54a733de\n\nAgreed!",
      );
      assert.equal(optimisticCalls[0]?.resolvedQuotes?.["0"]?.messageId, SAMPLE_QUOTE_1.messageId);
      assert.equal(optimisticCalls[0]?.resolvedQuotes?.["0"]?.isPartial, true);
      assert.ok(screen.queryByTestId("composer-quote-bar") === null, "composer quote bar clears on send");
    } finally {
      useMessageStore.setState({
        sendMessage: originalSend,
        addOptimisticMessage: originalAddOptimistic,
      });
      resetAll();
    }
  });
});

test("MessageInput falls back to plain `> ...` insertion when quoting without source metadata", async () => {
  await withUploadCapability(async () => {
    try {
      seedStores();
      render(
        <MemoryRouter initialEntries={["/s/raft/channel/chan-quote-1"]}>
          <TestIntlProvider>
            <MessageInput channelId={CHANNEL_ID} channelName="proj-chat" />
          </TestIntlProvider>
        </MemoryRouter>,
      );

      act(() => {
        emitSelectedTextQuote(CHANNEL_ID, "plain quoted words");
      });

      const textarea = screen.getByTestId("composer-textarea") as HTMLTextAreaElement;
      await waitFor(() => {
        assert.equal(textarea.value, "> plain quoted words\n\n");
      });
      assert.ok(screen.queryByTestId("composer-quote-bar") === null);
    } finally {
      resetAll();
    }
  });
});

test("MessageInput supports calm stacked quotes, inline insert-below button, empty-row Backspace, ArrowUp intro line, and optimistic resolvedQuotes", async () => {
  await withUploadCapability(async () => {
    const originalSend = useMessageStore.getState().sendMessage;
    const originalAddOptimistic = useMessageStore.getState().addOptimisticMessage;
    const sentCalls: Array<{ channelId: string; content: string }> = [];
    const optimisticCalls: Message[] = [];
    try {
      seedStores();
      useMessageStore.setState({
        drafts: {},
        addOptimisticMessage: (msg: Message) => { optimisticCalls.push(msg); },
        sendMessage: async (channelId: string, content: string): Promise<SendMessageResult> => {
          sentCalls.push({ channelId, content });
          return { messageId: "sent-multi-1", pendingMentionActions: [], unresolvedMentionHandles: [] };
        },
      });

      render(
        <MemoryRouter initialEntries={["/s/raft/channel/chan-quote-1"]}>
          <TestIntlProvider>
            <MessageInput channelId={CHANNEL_ID} channelName="proj-chat" />
          </TestIntlProvider>
        </MemoryRouter>,
      );

      // Quote 1 + Quote 2 back-to-back -> stacked strips, quiet counter stays hidden below 7
      act(() => {
        emitSelectedTextQuote(CHANNEL_ID, "first quoted point", {
          messageId: SAMPLE_QUOTE_1.messageId,
          authorName: "Artea",
          authorType: "user",
          createdAt: SAMPLE_QUOTE_1.createdAt,
          isPartial: true,
        });
      });
      act(() => {
        emitSelectedTextQuote(CHANNEL_ID, "second quoted point", {
          messageId: SAMPLE_QUOTE_2.messageId,
          authorName: "Sage",
          authorType: "agent",
          createdAt: SAMPLE_QUOTE_2.createdAt,
          isPartial: false,
        });
      });

      await waitFor(() => {
        assert.ok(screen.getByTestId("composer-quote-card-0"));
        assert.ok(screen.getByTestId("composer-quote-card-1"));
        assert.ok(screen.getByTestId("composer-quote-insert-below-0"));
        assert.ok(screen.queryByTestId("composer-quote-insert-below-1") === null, "bottom quote already has trailing textarea below it");
        assert.ok(screen.queryByTestId("composer-quote-count") === null, "quiet counter stays hidden below 7 quotes");
      });

      // Open interleaved gap below Q1, then press Backspace in the empty row ->
      // must remove ONLY the empty row and NEVER arm or delete Q1.
      fireEvent.click(screen.getByTestId("composer-quote-insert-below-0"));
      const emptyMidBox = screen.getByTestId("composer-textarea") as HTMLTextAreaElement;
      assert.equal(emptyMidBox.value, "");
      emptyMidBox.setSelectionRange(0, 0);
      fireEvent.keyDown(emptyMidBox, { key: "Backspace" });
      await waitFor(() => {
        assert.equal(screen.getByTestId("composer-quote-blocks").getAttribute("data-quote-count"), "2");
        assert.ok(screen.getByTestId("composer-quote-insert-below-0"), "empty interleaved row collapsed cleanly");
        assert.equal(screen.getByTestId("composer-quote-card-0").getAttribute("data-quote-armed"), null);
      });

      // Press ArrowUp at caret 0 when no earlier text block exists -> seamlessly opens intro line above Q1
      const bottomBoxBeforeIntro = screen.getByTestId("composer-textarea") as HTMLTextAreaElement;
      bottomBoxBeforeIntro.setSelectionRange(0, 0);
      fireEvent.keyDown(bottomBoxBeforeIntro, { key: "ArrowUp" });
      const topBox = screen.getByTestId("composer-textarea") as HTMLTextAreaElement;
      assert.equal(topBox.getAttribute("aria-label"), "Reply before quote from Artea");
      fireEvent.change(topBox, { target: { value: "Two quick thoughts:" } });

      // Insert interleaved reply between Q1 and Q2 via native inline icon button
      fireEvent.click(screen.getByTestId("composer-quote-insert-below-0"));
      const midBox = screen.getByTestId("composer-textarea") as HTMLTextAreaElement;
      assert.equal(midBox.getAttribute("aria-label"), "Reply below quote from Artea");
      fireEvent.change(midBox, { target: { value: "Reply to first." } });
      assert.ok(screen.queryByTestId("composer-quote-insert-below-0") === null, "inline insert button hides once reply text exists below Q1");

      // Type trailing reply below Q2
      const trailingBoxes = Array.from(document.querySelectorAll("textarea[data-composer-block-id]")) as HTMLTextAreaElement[];
      const trailingBox = trailingBoxes[trailingBoxes.length - 1]!;
      assert.equal(trailingBox.getAttribute("aria-label"), "Reply below quote from Sage");
      fireEvent.focus(trailingBox);
      fireEvent.change(trailingBox, { target: { value: "Reply to second." } });

      // Draft persists live in messageStore.drafts[channelId]
      assert.equal(
        useMessageStore.getState().drafts[CHANNEL_ID],
        [
          "Two quick thoughts:",
          "",
          "> first quoted point",
          "> msg=54a733de",
          "",
          "Reply to first.",
          "",
          "> second quoted point",
          "> msg=99bbccdd",
          "",
          "Reply to second.",
        ].join("\n"),
      );

      fireEvent.keyDown(trailingBox, { key: "Enter" });
      await waitFor(() => {
        assert.equal(sentCalls.length, 1);
      });
      assert.equal(sentCalls[0]!.content, [
        "Two quick thoughts:",
        "",
        "> first quoted point",
        "> msg=54a733de",
        "",
        "Reply to first.",
        "",
        "> second quoted point",
        "> msg=99bbccdd",
        "",
        "Reply to second.",
      ].join("\n"));
      assert.equal(optimisticCalls[0]?.resolvedQuotes?.["0"]?.messageId, SAMPLE_QUOTE_1.messageId);
      assert.equal(optimisticCalls[0]?.resolvedQuotes?.["1"]?.messageId, SAMPLE_QUOTE_2.messageId);
    } finally {
      useMessageStore.setState({
        drafts: {},
        sendMessage: originalSend,
        addOptimisticMessage: originalAddOptimistic,
      });
      resetAll();
    }
  });
});

test("MessageInput shows every quote, at the top or between paragraphs, as the same chip with a labelled × and full width on a phone", async () => {
  await withUploadCapability(async () => {
    try {
      seedStores();
      rememberComposerQuoteMeta({
        messageId: SAMPLE_QUOTE_1.messageId,
        authorName: "Artea",
        authorType: "user",
        excerpt: "follow raft design system",
        isPartial: true,
        createdAt: SAMPLE_QUOTE_1.createdAt,
      });
      rememberComposerQuoteMeta({
        messageId: SAMPLE_QUOTE_2.messageId,
        authorName: "Sage",
        authorType: "agent",
        excerpt: "keep agent read verbatim",
        isPartial: false,
        createdAt: SAMPLE_QUOTE_2.createdAt,
      });
      useMessageStore.setState({
        drafts: {
          [CHANNEL_ID]: [
            "> follow raft design system",
            "> msg=54a733de",
            "",
            "Agreed on design.",
            "",
            "> keep agent read verbatim",
            "> msg=99bbccdd",
            "",
            "Agreed on AX.",
          ].join("\n"),
        },
      });

      render(
        <MemoryRouter initialEntries={["/s/raft/channel/chan-quote-1"]}>
          <TestIntlProvider>
            <MessageInput channelId={CHANNEL_ID} channelName="proj-chat" />
          </TestIntlProvider>
        </MemoryRouter>,
      );

      const top = await screen.findByTestId("composer-quote-card-0");
      const inline = screen.getByTestId("composer-quote-card-1");
      const topChip = top.querySelector("[data-quote-chip]")!;
      const inlineChip = inline.querySelector("[data-quote-chip]")!;

      // One style: a quote between paragraphs is the same filled chip as one at the top.
      assert.equal(topChip.className, inlineChip.className);
      assert.match(topChip.className, /\bbg-fill-muted\b/);
      assert.match(topChip.className, /\brounded-chip\b/);

      // Phone (the type scale's phone: below md or a touch screen) makes every chip
      // the full width of the input so the × line up; desktop hugs up to 360px.
      assert.match(topChip.className, /(^|\s)w-full(\s|$)/);
      assert.match(topChip.className, /md:pointer-fine:w-fit/);
      assert.match(topChip.className, /md:pointer-fine:max-w-\[360px\]/);

      // Footnote type, muted ink; a passage starts with "…", a whole message does not.
      const jump = topChip.querySelector("button")!;
      assert.match(jump.className, /\btext-footnote\b/);
      assert.match(jump.className, /\btext-foreground-muted\b/);
      assert.equal(top.querySelector("[data-quote-chip-excerpt]")?.textContent, "…follow raft design system");
      assert.equal(inline.querySelector("[data-quote-chip-excerpt]")?.textContent, "keep agent read verbatim");
      assert.equal(top.querySelector("[data-quote-chip-author]")?.textContent, "Artea");

      // One quote to a screen reader, with its controls inside: jump and ×.
      assert.equal(top.getAttribute("role"), "group");
      assert.equal(top.getAttribute("aria-label"), "Quote from Artea: …follow raft design system");
      assert.equal(inline.getAttribute("aria-label"), "Quote from Sage: keep agent read verbatim");
      assert.equal(jump.getAttribute("aria-label"), "Jump to quoted message from Artea");

      // × is always there (no hover-only opacity), inside the chip, a focusable labelled button.
      const remove = screen.getByTestId("composer-quote-clear");
      assert.equal(remove.tagName, "BUTTON");
      assert.equal(remove.getAttribute("aria-label"), "Remove quote");
      assert.ok(topChip.contains(remove));
      assert.doesNotMatch(remove.className, /opacity-0/);
      remove.focus();
      assert.ok(document.activeElement === remove, "× takes keyboard focus");
      assert.ok(inlineChip.contains(screen.getByTestId("composer-quote-remove-1")));

      fireEvent.click(remove);
      await waitFor(() => {
        assert.equal(screen.getByTestId("composer-quote-blocks").getAttribute("data-quote-count"), "1");
      });
    } finally {
      useMessageStore.setState({ drafts: {} });
      resetAll();
    }
  });
});

test("MessageInput allows multi-excerpt from same message, rejects exact duplicate, enforces 10-quote cap, and supports two-step Backspace", async () => {
  await withUploadCapability(async () => {
    const shownToasts: Array<{ title: string; type?: string }> = [];
    setToastManager({
      add: (shown) => {
        shownToasts.push({ title: shown.title, type: shown.type });
        return "";
      },
    });
    try {
      seedStores();
      useMessageStore.setState({ drafts: {} });

      render(
        <MemoryRouter initialEntries={["/s/raft/channel/chan-quote-1"]}>
          <TestIntlProvider>
            <MessageInput channelId={CHANNEL_ID} channelName="proj-chat" />
          </TestIntlProvider>
        </MemoryRouter>,
      );

      // Same messageId, 2 different excerpts -> both allowed
      act(() => {
        emitSelectedTextQuote(CHANNEL_ID, "first sentence from same message", {
          messageId: SAMPLE_QUOTE_1.messageId,
          authorName: "Artea",
          authorType: "user",
          createdAt: SAMPLE_QUOTE_1.createdAt,
          isPartial: true,
        });
      });
      act(() => {
        emitSelectedTextQuote(CHANNEL_ID, "second sentence from same message", {
          messageId: SAMPLE_QUOTE_1.messageId,
          authorName: "Artea",
          authorType: "user",
          createdAt: SAMPLE_QUOTE_1.createdAt,
          isPartial: true,
        });
      });
      await waitFor(() => {
        assert.equal(screen.getByTestId("composer-quote-blocks").getAttribute("data-quote-count"), "2");
      });

      // Exact same (messageId, normalized excerpt) -> rejected with info toast
      act(() => {
        emitSelectedTextQuote(CHANNEL_ID, "  FIRST   sentence from same message ", {
          messageId: SAMPLE_QUOTE_1.messageId,
          authorName: "Artea",
          authorType: "user",
          createdAt: SAMPLE_QUOTE_1.createdAt,
          isPartial: true,
        });
      });
      assert.equal(screen.getByTestId("composer-quote-blocks").getAttribute("data-quote-count"), "2");
      assert.ok(shownToasts.some((t) => t.type === "info" && /already quoted/i.test(t.title)));

      // Two-step Backspace at caret 0 below card 1: 1st press arms (the chip turns
      // danger-soft with a danger ring and the hint follows it), 2nd removes
      const textarea = screen.getByTestId("composer-textarea") as HTMLTextAreaElement;
      textarea.setSelectionRange(0, 0);
      fireEvent.keyDown(textarea, { key: "Backspace" });
      await waitFor(() => {
        const armedCard = screen.getByTestId("composer-quote-card-1");
        assert.equal(armedCard.getAttribute("data-quote-armed"), "true");
        const armedChip = armedCard.querySelector("[data-quote-chip]")!;
        assert.match(armedChip.className, /\bbg-danger-soft\b/);
        assert.match(armedChip.className, /\binset-ring-danger-strong\b/);
        assert.doesNotMatch(armedChip.className, /\bbg-fill-muted\b/);
        assert.ok(armedChip.textContent?.includes("Artea"), "the author stays whole on the armed chip");
        assert.match(screen.getByTestId("composer-quote-armed-hint-1").textContent ?? "", /again to remove/i);
        const restingChip = screen.getByTestId("composer-quote-card-0").querySelector("[data-quote-chip]")!;
        assert.match(restingChip.className, /\bbg-fill-muted\b/);
        assert.equal(screen.getByTestId("composer-quote-card-0").getAttribute("data-quote-armed"), null);
      });
      fireEvent.keyDown(textarea, { key: "Backspace" });
      await waitFor(() => {
        assert.equal(screen.getByTestId("composer-quote-blocks").getAttribute("data-quote-count"), "1");
      });

      // Fill up to 10 quotes, then 11th triggers warning toast
      for (let i = 2; i <= 10; i += 1) {
        const hex = i.toString(16).padStart(8, "0");
        act(() => {
          emitSelectedTextQuote(CHANNEL_ID, `point #${i}`, {
            messageId: `${hex}-1111-4222-8333-1234567890ab`,
            authorName: "Artea",
            authorType: "user",
            createdAt: SAMPLE_QUOTE_1.createdAt,
            isPartial: true,
          });
        });
      }
      await waitFor(() => {
        assert.equal(screen.getByTestId("composer-quote-count").textContent, "10/10");
      });

      act(() => {
        emitSelectedTextQuote(CHANNEL_ID, "eleventh point", {
          messageId: "0000000b-1111-4222-8333-1234567890ab",
          authorName: "Artea",
          authorType: "user",
          createdAt: SAMPLE_QUOTE_1.createdAt,
          isPartial: true,
        });
      });
      assert.equal(screen.getByTestId("composer-quote-blocks").getAttribute("data-quote-count"), "10");
      assert.ok(shownToasts.some((t) => t.type === "warning" && /10/.test(t.title)));
    } finally {
      setToastManager(null);
      useMessageStore.setState({ drafts: {} });
      resetAll();
    }
  });
});

test("MessageInput persists structured quotes across unmount/remount and restores all quotes on send failure", async () => {
  await withUploadCapability(async () => {
    const originalSend = useMessageStore.getState().sendMessage;
    const originalAddOptimistic = useMessageStore.getState().addOptimisticMessage;
    const originalRemoveOptimistic = useMessageStore.getState().removeOptimisticMessage;
    try {
      seedStores();
      useMessageStore.setState({
        drafts: {},
        addOptimisticMessage: noop,
        removeOptimisticMessage: noop,
        sendMessage: async () => {
          throw new Error("network down");
        },
      });

      const firstRender = render(
        <MemoryRouter initialEntries={["/s/raft/channel/chan-quote-1"]}>
          <TestIntlProvider>
            <MessageInput channelId={CHANNEL_ID} channelName="proj-chat" />
          </TestIntlProvider>
        </MemoryRouter>,
      );

      act(() => {
        emitSelectedTextQuote(CHANNEL_ID, "persisted quote excerpt", {
          messageId: SAMPLE_QUOTE_1.messageId,
          authorName: "Artea",
          authorType: "user",
          createdAt: SAMPLE_QUOTE_1.createdAt,
          isPartial: true,
        });
      });
      await waitFor(() => {
        assert.ok(screen.getByTestId("composer-quote-bar"));
      });
      fireEvent.change(screen.getByTestId("composer-textarea"), { target: { value: "Draft reply" } });

      // Unmount (channel switch / reload) and remount with only drafts[channelId] persisted
      firstRender.unmount();

      render(
        <MemoryRouter initialEntries={["/s/raft/channel/chan-quote-1"]}>
          <TestIntlProvider>
            <MessageInput channelId={CHANNEL_ID} channelName="proj-chat" />
          </TestIntlProvider>
        </MemoryRouter>,
      );

      await waitFor(() => {
        assert.ok(screen.getByTestId("composer-quote-bar"));
      });
      assert.ok(screen.getByTestId("composer-quote-bar").textContent?.includes("Artea"));
      assert.ok(screen.getByTestId("composer-quote-bar").textContent?.includes("persisted quote excerpt"));
      assert.equal((screen.getByTestId("composer-textarea") as HTMLTextAreaElement).value, "Draft reply");

      // Trigger failing send -> quote card + reply text must restore intact
      fireEvent.keyDown(screen.getByTestId("composer-textarea"), { key: "Enter" });
      await waitFor(() => {
        assert.ok(screen.getByTestId("composer-quote-bar"));
        assert.equal((screen.getByTestId("composer-textarea") as HTMLTextAreaElement).value, "Draft reply");
      });

      // Removing the last quote card returns to stock 0-quote textarea with reply text preserved
      fireEvent.click(screen.getByTestId("composer-quote-clear"));
      await waitFor(() => {
        assert.ok(screen.queryByTestId("composer-quote-blocks") === null);
        assert.equal((screen.getByTestId("composer-textarea") as HTMLTextAreaElement).value, "Draft reply");
      });
    } finally {
      useMessageStore.setState({
        drafts: {},
        sendMessage: originalSend,
        addOptimisticMessage: originalAddOptimistic,
        removeOptimisticMessage: originalRemoveOptimistic,
      });
      resetAll();
    }
  });
});

test("InlineMarkdownPreview, ForwardedBundleCard, and threadHeaderTitle never leak raw > msg=<id> refs", () => {
  const quoteReply = "> Status page banner goes live at 9:00 PT\n> msg=c54e1234\n\nCan we move it to **8:30** so it's up before the flags flip?";

  // InlineMarkdownPreview (Activity, QuotedMessageCard, TaskSource, HistoryPaywall, AgentDMConversationCard)
  const previewView = render(
    <TestIntlProvider>
      <InlineMarkdownPreview markdown={quoteReply} />
    </TestIntlProvider>,
  );
  assert.equal(previewView.container.textContent, "Can we move it to 8:30 so it's up before the flags flip?");
  previewView.unmount();

  // Collapsed legacy preview passed to InlineMarkdownPreview
  const legacyView = render(
    <TestIntlProvider>
      <InlineMarkdownPreview markdown="> Status page banner goes live at 9:00 PT > msg=c54e1…" />
    </TestIntlProvider>,
  );
  assert.equal(legacyView.container.textContent, "Status page banner goes live at 9:00 PT…");
  legacyView.unmount();

  // ForwardedBundleCard preserves the blockquote cleanly while hiding `> msg=<id>`
  const forwardView = render(
    <TestIntlProvider>
      <ForwardedBundleCard
        metadata={{
          kind: "forwarded-bundle",
          forwardedItems: [
            {
              sourceMessageId: "m-fwd-1",
              sourceAuthorSnapshot: { type: "user", name: "Maya Chen" },
              contentSnapshot: quoteReply,
            },
          ],
        }}
      />
    </TestIntlProvider>,
  );
  const forwardText = forwardView.container.textContent ?? "";
  assert.ok(forwardText.includes("Status page banner goes live at 9:00 PT"), forwardText);
  assert.ok(forwardText.includes("Can we move it to 8:30"), forwardText);
  assert.ok(!forwardText.includes("msg=c54e1234"), forwardText);
  forwardView.unmount();

  // Thread header title (both loaded parent and glimpse preview)
  const formatMessage = (({ id }: { id: string }) => id) as Parameters<typeof threadOriginalFirstLine>[1];
  assert.equal(
    threadOriginalFirstLine({ content: quoteReply }, formatMessage),
    "Can we move it to 8:30 so it's up before the flags flip?",
  );
  const headerFromGlimpse = resolveThreadHeaderOriginal({
    parentMessage: null,
    glimpse: { senderType: "user", senderId: "u-maya", senderName: "Maya Chen", preview: quoteReply },
    unavailable: false,
    senderName: "Maya Chen",
    formatMessage,
  });
  assert.deepEqual(headerFromGlimpse, {
    state: "shown",
    sender: "Maya Chen",
    text: "Can we move it to 8:30 so it's up before the flags flip?",
  });
});
