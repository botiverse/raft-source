import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { MemoryRouter } from "react-router-dom";

import api from "../../../api/client";
import { loadComposerFormatBar } from "../composerFormatBarChunk";
import { MessageInput } from "../MessageInput";
import { clearDraftPendingFilesForTests, clearFailedSendMentionsForTests } from "../draftPendingFilesCache";
import { useAuthStore } from "../../../store/authStore";
import { useChannelStore } from "../../../store/channelStore";
import { useMessageStore } from "../../../store/messageStore";
import type { SendMessageResult } from "../../../store/messageStore";
import { COMPOSER_LIVE_MARKDOWN_FLAG_KEY, resetServerFeatureFlagsForTests } from "../../../store/serverFeatureFlags";
import { EditorView } from "@codemirror/view";
import { useServerStore } from "../../../store/serverStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { resetUploadCapability, withUploadCapability } from "../../../../tests/helpers/uploadCapability";

// #triage:#671: with composer_live_markdown_v0 on, the expanded composer's
// field is the live Markdown editor (lazy, desktop pointer only, one text
// field); the composer reads and writes it through the same ComposerField, so
// what is typed, formatted and sent is the same Markdown. Off, or on a touch
// device, the textarea stays.
//
// Setup shared with messageInputExpand (#triage:#615, #629):
// #triage:#615 (Kirby e7362d07): a conversation's composer has Expand, last
// before Send. Expanded, it grows over the message list (the host's CSS reads
// `data-composer-expanded`); the button, Esc (after an open suggestion list
// takes its own) and a send collapse it; the draft is the same box either
// way. Not on a phone, not in the forward dialog's note.
// #triage:#629 (cindyz, option A): expanded, Enter is a new line and
// ⌘/Ctrl+Enter sends (one hint line says so); a formatting row with Collapse
// at its end (Esc in its tooltip) is at the top; Expand slides the list to its strip.

const CHANNEL_ID = "channel-expand";
const originalApiGet = api.get;
const originalApiPost = api.post;
const originalMatchMedia = window.matchMedia;
const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

function makeSendSpy() {
  const sent: string[] = [];
  const send = async (_channelId: string, content: string): Promise<SendMessageResult> => {
    sent.push(content);
    return { messageId: `message-${sent.length}`, pendingMentionActions: [], unresolvedMentionHandles: [], deliveryWarnings: [] };
  };
  return Object.assign(send, { sent });
}

async function setupComposer({ desktop = true, reducedMotion = false, finePointer = true, liveMarkdown = true, props = { expandable: true } }: { desktop?: boolean; reducedMotion?: boolean; finePointer?: boolean; liveMarkdown?: boolean; props?: Partial<ComponentProps<typeof MessageInput>> } = {}) {
  const sendMessage = makeSendSpy();
  api.get = withUploadCapability((async () => ({ data: { agents: [], humans: [] } })) as typeof api.get);
  api.post = (async (url: string, body?: unknown) => {
    if (url === "/feature-flags/evaluate") {
      const keys = (body as { keys?: string[] } | undefined)?.keys ?? [];
      return { data: { evaluations: keys.map((key) => ({ key, enabled: liveMarkdown && key === COMPOSER_LIVE_MARKDOWN_FLAG_KEY })) } };
    }
    throw new Error(`unexpected POST ${url}`);
  }) as typeof api.post;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: (desktop && query === "(min-width: 768px)") || (reducedMotion && query === "(prefers-reduced-motion: reduce)") || (finePointer && query === "(pointer: fine)"),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  });
  HTMLElement.prototype.scrollIntoView = () => undefined;
  useAuthStore.setState({
    user: { id: "user-1", email: "u@example.com", name: "user-1", displayName: "User 1", composerSendKey: "enter" },
  } as never);
  useServerStore.setState({
    current: { id: "server-1", name: "Server", slug: "server", ownerId: "user-1", role: "owner", plan: "free" },
    members: [],
  } as never);
  useChannelStore.setState({
    channels: [{ id: CHANNEL_ID, serverId: "server-1", name: "general", type: "channel", archived: false }],
    dmChannels: [],
  } as never);
  useMessageStore.setState({
    drafts: {},
    channelMessages: { [CHANNEL_ID]: [] },
    currentChannelId: CHANNEL_ID,
    messages: [],
    sendMessage,
  } as never);
  // The host's shape (ChatPanel): the list, then the footer the composer is in.
  const view = render(
    <MemoryRouter>
      <div data-testid="list-strip" data-composer-list-strip="" />
      <div>
        <MessageInput channelId={CHANNEL_ID} channelName="#general" {...props} />
      </div>
    </MemoryRouter>,
    { wrapper: TestIntlProvider },
  );
  await act(async () => {});
  const textarea = screen.getByPlaceholderText("Message #general") as HTMLTextAreaElement;
  const root = view.container.querySelector("form") as HTMLFormElement;
  return { textarea, root, sendMessage };
}

function type(textarea: HTMLTextAreaElement, value: string) {
  fireEvent.change(textarea, { target: { value, selectionStart: value.length, selectionEnd: value.length } });
  textarea.focus();
}

async function press(target: HTMLElement, key: string, modifiers: { metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean } = {}) {
  const defaultAllowed = fireEvent.keyDown(target, { key, code: key, ...modifiers });
  await act(async () => {});
  return defaultAllowed;
}

const isExpanded = (root: HTMLElement) => root.hasAttribute("data-composer-expanded");

// jsdom lays nothing out; CodeMirror measures text ranges after an update.
const emptyRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= emptyRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

beforeAll(async () => {
  await loadComposerFormatBar();
});

afterEach(() => {
  resetUploadCapability();
  cleanup();
  clearDraftPendingFilesForTests();
  clearFailedSendMentionsForTests();
  api.get = originalApiGet;
  api.post = originalApiPost;
  Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
  HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useMessageStore.setState(useMessageStore.getInitialState(), true);
  resetServerFeatureFlagsForTests();
});


async function expand() {
  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  await act(async () => {});
}

/** The live Markdown editor once its code is in, or null when the field stays the textarea. */
async function liveEditor(): Promise<EditorView | null> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const content = document.querySelector<HTMLElement>('[data-testid="composer-live-markdown"]');
  return content ? EditorView.findFromDOM(content) : null;
}

test("flag on: expanded, the field is the live editor with the draft; typed text, a format tool and ⌘Enter send the Markdown", async () => {
  const { textarea, root, sendMessage } = await setupComposer();
  type(textarea, "hi there");
  await expand();
  const view = await waitFor(async () => {
    const found = await liveEditor();
    assert.ok(found, "the editor replaced the textarea");
    return found;
  });
  assert.ok(!document.querySelector('[data-testid="composer-textarea"]'), "no textarea while expanded");
  assert.equal(view.state.doc.toString(), "hi there");
  await act(async () => {
    view.dispatch({ selection: { anchor: 3, head: 8 } });
    fireEvent.click(screen.getByTestId("composer-format-bold"));
  });
  assert.equal(view.state.doc.toString(), "hi **there**");
  await act(async () => {
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    view.dispatch(view.state.replaceSelection(" now"), { userEvent: "input.type" });
  });
  assert.equal(await press(view.contentDOM, "Enter", { metaKey: true }), false, "⌘Enter is the composer's: send");
  await waitFor(() => assert.deepEqual(sendMessage.sent, ["hi **there** now"]));
  assert.equal(isExpanded(root), false, "the send collapses it; the textarea is back");
  assert.ok(screen.getByPlaceholderText("Message #general") instanceof HTMLTextAreaElement);
});

test("flag on: Collapse gives the textarea back with the editor's text", async () => {
  const { textarea } = await setupComposer();
  type(textarea, "draft");
  await expand();
  const view = await waitFor(async () => {
    const found = await liveEditor();
    assert.ok(found);
    return found;
  });
  await act(async () => { view.dispatch(view.state.replaceSelection(" **kept**"), { userEvent: "input.type" }); });
  fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
  await act(async () => {});
  const back = screen.getByPlaceholderText("Message #general") as HTMLTextAreaElement;
  assert.equal(back.value, "draft **kept**");
});

test("flag off, the textarea stays expanded too", async () => {
  const { textarea } = await setupComposer({ liveMarkdown: false });
  await expand();
  assert.equal(await liveEditor(), null);
  assert.ok(screen.getByPlaceholderText("Message #general") === textarea);
});

test("flag on with a touch pointer (phones, tablets), the textarea stays", async () => {
  const { textarea } = await setupComposer({ finePointer: false });
  await expand();
  assert.equal(await liveEditor(), null);
  assert.ok(screen.getByPlaceholderText("Message #general") === textarea);
});

test("flag on, not expanded: the textarea", async () => {
  const { textarea } = await setupComposer();
  assert.equal(await liveEditor(), null);
  assert.ok(screen.getByPlaceholderText("Message #general") === textarea);
});

test("flag on: the caret and focus go into the editor on Expand and back to the textarea on Collapse", async () => {
  const { textarea } = await setupComposer();
  type(textarea, "hello world");
  textarea.setSelectionRange(5, 5);
  await expand();
  const view = await waitFor(async () => {
    const found = await liveEditor();
    assert.ok(found);
    return found;
  });
  assert.equal(view.state.selection.main.head, 5, "the caret where it was in the textarea");
  assert.ok(view.hasFocus, "focus went with it");
  await act(async () => { view.dispatch({ selection: { anchor: 2 } }); });
  fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
  await act(async () => {});
  const back = screen.getByPlaceholderText("Message #general") as HTMLTextAreaElement;
  assert.ok(document.activeElement === back, "focus is back in the textarea, not on the page");
  assert.equal(back.selectionStart, 2);
});
