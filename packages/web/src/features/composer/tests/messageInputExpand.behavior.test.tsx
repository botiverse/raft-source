import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { MemoryRouter } from "react-router-dom";

import api from "../../../api/client";
import { loadComposerFormatBar } from "../composerFormatBarChunk";
import { MessageInput } from "../MessageInput";
import { registerShortcutHandler } from "../../shortcuts/dispatcher";
import { appShortcutPhase } from "../../../../tests/helpers/shortcutAppPhase";
import { publishShortcutUser } from "../../shortcuts/overridesState";
import { clearDraftPendingFilesForTests, clearFailedSendMentionsForTests } from "../draftPendingFilesCache";
import { useAuthStore } from "../../../store/authStore";
import { useChannelStore } from "../../../store/channelStore";
import { useMessageStore } from "../../../store/messageStore";
import type { SendMessageResult } from "../../../store/messageStore";
import { resetServerFeatureFlagsForTests } from "../../../store/serverFeatureFlags";
import { useServerStore } from "../../../store/serverStore";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { resetUploadCapability, withUploadCapability } from "../../../../tests/helpers/uploadCapability";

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

async function setupComposer({ desktop = true, reducedMotion = false, props = { expandable: true } }: { desktop?: boolean; reducedMotion?: boolean; props?: Partial<ComponentProps<typeof MessageInput>> } = {}) {
  const sendMessage = makeSendSpy();
  api.get = withUploadCapability((async () => ({ data: { agents: [], humans: [] } })) as typeof api.get);
  api.post = (async (url: string, body?: unknown) => {
    if (url === "/feature-flags/evaluate") {
      const keys = (body as { keys?: string[] } | undefined)?.keys ?? [];
      return { data: { evaluations: keys.map((key) => ({ key, enabled: false })) } };
    }
    throw new Error(`unexpected POST ${url}`);
  }) as typeof api.post;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: (desktop && query === "(min-width: 768px)") || (reducedMotion && query === "(prefers-reduced-motion: reduce)"),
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

test("Expand grows the composer and Collapse brings it back, the same box and draft, focus kept", async () => {
  const { textarea, root } = await setupComposer();
  type(textarea, "a long message\nsecond line");
  assert.equal(isExpanded(root), false);

  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  await act(async () => {});
  assert.equal(isExpanded(root), true);
  assert.ok(screen.getByPlaceholderText("Message #general") === textarea, "the same textarea, not a second editor");
  assert.equal(textarea.value, "a long message\nsecond line");
  assert.ok(document.activeElement === textarea, "focus stays in the box");
  assert.ok(screen.queryByRole("button", { name: "Expand" }) === null, "the button now says Collapse");

  fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
  await act(async () => {});
  assert.equal(isExpanded(root), false);
  assert.equal(textarea.value, "a long message\nsecond line");
  assert.ok(screen.getByRole("button", { name: "Expand" }));
});

test("the button sits last before Send in the toolbar", async () => {
  await setupComposer();
  const expandButton = screen.getByRole("button", { name: "Expand" });
  const send = screen.getByRole("button", { name: "Send" });
  assert.equal(expandButton.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING, Node.DOCUMENT_POSITION_FOLLOWING);
  const toolbarButtons = Array.from(expandButton.closest("[data-slot='composer-toolbar']")!.querySelectorAll("button"));
  assert.equal(toolbarButtons.indexOf(expandButton as HTMLButtonElement), toolbarButtons.indexOf(send as HTMLButtonElement) - 1);
});

test("Esc collapses the expanded composer and keeps the draft", async () => {
  const { textarea, root } = await setupComposer();
  type(textarea, "draft");
  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  await act(async () => {});
  assert.equal(await press(textarea, "Escape"), false, "the composer took Esc");
  assert.equal(isExpanded(root), false);
  assert.equal(textarea.value, "draft");
});

test("with the mention list open, Esc closes the list first; the next Esc collapses", async () => {
  const { textarea, root } = await setupComposer();
  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  await act(async () => { type(textarea, "@user"); });
  await waitFor(() => assert.ok(screen.getByTestId("mention-autocomplete-popover")));

  await press(textarea, "Escape");
  await waitFor(() => assert.ok(screen.queryByTestId("mention-autocomplete-popover") === null, "list closed"));
  assert.equal(isExpanded(root), true, "the first Esc was the list's");

  await press(textarea, "Escape");
  assert.equal(isExpanded(root), false);
  assert.equal(textarea.value, "@user");
});

test("Esc outside the composer's frame leaves it expanded", async () => {
  const { root } = await setupComposer();
  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  await act(async () => {});
  await press(document.body, "Escape");
  assert.equal(isExpanded(root), true);
});

test("expanded, Enter is a new line and ⌘/Ctrl+Enter sends, and the send collapses it", async () => {
  const { textarea, root, sendMessage } = await setupComposer();
  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  type(textarea, "sent from the big box");
  assert.equal(await press(textarea, "Enter"), true, "Enter left to the box: a new line");
  assert.deepEqual(sendMessage.sent, []);
  assert.equal(isExpanded(root), true);

  assert.equal(await press(textarea, "Enter", { metaKey: true }), false);
  await waitFor(() => assert.deepEqual(sendMessage.sent, ["sent from the big box"]));
  assert.equal(isExpanded(root), false);

  type(textarea, "collapsed again");
  assert.equal(await press(textarea, "Enter"), false, "collapsed, the account's Enter sends again");
  await waitFor(() => assert.deepEqual(sendMessage.sent, ["sent from the big box", "collapsed again"]));
});

test("Ctrl+Enter sends while expanded too", async () => {
  const { textarea, sendMessage } = await setupComposer();
  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  type(textarea, "with control");
  assert.equal(await press(textarea, "Enter", { ctrlKey: true }), false);
  await waitFor(() => assert.deepEqual(sendMessage.sent, ["with control"]));
});

test("expanded, one hint line says how to send, empty box or not; collapsed with Enter to send, none", async () => {
  const { textarea } = await setupComposer();
  type(textarea, "typing");
  assert.ok(screen.queryByTestId("composer-send-key-hint") === null);
  type(textarea, "");
  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  await act(async () => {});
  assert.equal(screen.getAllByTestId("composer-send-key-hint").length, 1);
  assert.match(screen.getByTestId("composer-send-key-hint").textContent ?? "", /to send/);
  assert.ok(screen.queryByText(/characters|字/) === null, "no character count");
});

test("expanded, Collapse is at the top of the box with Esc as its key, and the toolbar has no second one", async () => {
  const { root } = await setupComposer();
  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  await act(async () => {});
  const collapse = screen.getByRole("button", { name: "Collapse" });
  assert.ok(screen.getByTestId("composer-format-bar").contains(collapse));
  assert.equal(collapse.getAttribute("aria-keyshortcuts"), "Escape");
  assert.equal(screen.getAllByRole("button", { name: "Collapse" }).length, 1);
  assert.ok(screen.queryByTestId("composer-expand-toggle") === null);
  assert.ok(screen.queryByText("Esc") === null, "no Esc text on the row");
  fireEvent.click(collapse);
  await act(async () => {});
  assert.equal(isExpanded(root), false);
  assert.ok(screen.queryByTestId("composer-format-bar") === null);
});

test("a format tool writes its Markdown around the selection, the caret inside when nothing is selected", async () => {
  const { textarea } = await setupComposer();
  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  type(textarea, "make this bold");
  textarea.setSelectionRange(10, 14);
  fireEvent.click(screen.getByRole("button", { name: "Bold" }));
  await act(async () => {});
  assert.equal(textarea.value, "make this **bold**");
  assert.deepEqual([textarea.selectionStart, textarea.selectionEnd], [12, 16]);

  textarea.setSelectionRange(0, 0);
  fireEvent.click(screen.getByRole("button", { name: "Code" }));
  await act(async () => {});
  assert.equal(textarea.value, "``make this **bold**");
  assert.deepEqual([textarea.selectionStart, textarea.selectionEnd], [1, 1]);
  assert.ok(document.activeElement === textarea, "focus stays in the box");
});

test("Kirby: the bar's inline tools toggle and show pressed (aria-pressed) while the caret or selection is in their format", async () => {
  const { textarea } = await setupComposer();
  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  await act(async () => {});
  const bold = screen.getByRole("button", { name: "Bold" });
  const italic = screen.getByRole("button", { name: "Italic" });
  type(textarea, "make this bold");
  textarea.setSelectionRange(10, 14);
  await waitFor(() => assert.equal(bold.getAttribute("aria-pressed"), "false"));
  fireEvent.click(bold);
  await act(async () => {});
  assert.equal(textarea.value, "make this **bold**");
  await waitFor(() => assert.equal(bold.getAttribute("aria-pressed"), "true", "the selection is now bold"));
  assert.equal(italic.getAttribute("aria-pressed"), "false");
  fireEvent.click(bold);
  await act(async () => {});
  assert.equal(textarea.value, "make this bold", "pressed again, the marks come off");
  assert.deepEqual([textarea.selectionStart, textarea.selectionEnd], [10, 14]);
  await waitFor(() => assert.equal(bold.getAttribute("aria-pressed"), "false"));

  textarea.setSelectionRange(0, 14);
  fireEvent.click(bold);
  await act(async () => {});
  textarea.setSelectionRange(3, 3);
  await waitFor(() => assert.equal(bold.getAttribute("aria-pressed"), "true", "a caret inside bold"));
  fireEvent.click(bold);
  await act(async () => {});
  assert.equal(textarea.value, "make this bold", "the caret's whole span comes off");
  await waitFor(() => assert.equal(bold.getAttribute("aria-pressed"), "false"));
});

test("format shortcuts toggle in the textarea: off where the text has the format, merged where only part has it, an empty pair removed", async () => {
  const { textarea } = await setupComposer();
  type(textarea, "a **b** c");
  textarea.setSelectionRange(0, 9);
  await press(textarea, "b", { ctrlKey: true });
  assert.equal(textarea.value, "**a b c**", "part bold: all of it bold, no marks inside");
  await press(textarea, "b", { ctrlKey: true });
  assert.equal(textarea.value, "a b c");
  textarea.setSelectionRange(5, 5);
  await press(textarea, "i", { ctrlKey: true });
  assert.equal(textarea.value, "a b c**", "italic as `*` after a letter");
  await press(textarea, "i", { ctrlKey: true });
  assert.equal(textarea.value, "a b c", "the empty pair goes");
});

// shortcut-test: format-bold
// shortcut-test: format-italic
// shortcut-test: format-strikethrough
// shortcut-test: format-code
// shortcut-test: format-link
test("format shortcuts in the collapsed textarea: the bar's marks, the caret between with nothing selected; not mid-IME, not ⌘K", async () => {
  const { textarea, sendMessage } = await setupComposer();
  type(textarea, "make this bold");
  textarea.setSelectionRange(10, 14);
  assert.equal(await press(textarea, "b", { ctrlKey: true }), false, "Ctrl+B is the composer's, not the browser's");
  assert.equal(textarea.value, "make this **bold**");
  assert.deepEqual([textarea.selectionStart, textarea.selectionEnd], [12, 16]);
  textarea.setSelectionRange(0, 4);
  await press(textarea, "i", { ctrlKey: true });
  textarea.setSelectionRange(7, 11);
  await press(textarea, "X", { ctrlKey: true, shiftKey: true });
  assert.equal(textarea.value, "_make_ ~~this~~ **bold**");
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  await press(textarea, "e", { ctrlKey: true });
  assert.equal(textarea.value, "_make_ ~~this~~ **bold**``");
  assert.equal(textarea.selectionStart, textarea.value.length - 1, "the caret between the marks");
  fireEvent.keyDown(textarea, { key: "u", ctrlKey: true, shiftKey: true, isComposing: true });
  fireEvent.keyDown(textarea, { key: "u", ctrlKey: true, shiftKey: true, keyCode: 229 });
  assert.equal(await press(textarea, "k", { ctrlKey: true }), true, "Ctrl+K stays search's");
  assert.equal(textarea.value, "_make_ ~~this~~ **bold**``", "nothing while an IME composes");
  await press(textarea, "U", { ctrlKey: true, shiftKey: true });
  assert.equal(textarea.value, "_make_ ~~this~~ **bold**`[](https://)`");
  await press(textarea, "Enter");
  await waitFor(() => assert.deepEqual(sendMessage.sent, ["_make_ ~~this~~ **bold**`[](https://)`"]));
});

test("a format shortcut yields keys the person gave another command: sidebar on Ctrl+B toggles the sidebar, no bold", async () => {
  const { textarea } = await setupComposer();
  let sidebar = 0;
  // In MainLayout's phase (shortcutBubblePhaseDebt.ts).
  const unregister = registerShortcutHandler("sidebar", () => () => { sidebar += 1; }, { phase: appShortcutPhase("src/components/layout/MainLayout.tsx useShortcut(sidebar)") });
  try {
    publishShortcutUser({ shortcutOverrides: { sidebar: [{ mod: true, key: "B" }] } });
    type(textarea, "make this bold");
    textarea.setSelectionRange(10, 14);
    await press(textarea, "b", { ctrlKey: true });
    assert.equal(textarea.value, "make this bold", "no marks");
    assert.equal(sidebar, 1, "the person's sidebar key still works in the composer");
    await press(textarea, "i", { ctrlKey: true });
    assert.equal(textarea.value, "make this _bold_", "the other format keys are unchanged");
  } finally {
    unregister();
    publishShortcutUser(null);
  }
});

test("expanded, each inline tool's tooltip key is its shortcut (aria-keyshortcuts); the block tools have none", async () => {
  await setupComposer();
  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  await act(async () => {});
  const keysOf = (name: string) => screen.getByRole("button", { name }).getAttribute("aria-keyshortcuts");
  assert.deepEqual(["Bold", "Italic", "Strikethrough", "Code", "Link"].map(keysOf), ["Control+B", "Control+I", "Control+Shift+X", "Control+E", "Control+Shift+U"]);
  assert.equal(keysOf("Bulleted list"), null);
});

test("a line tool prefixes each line the selection touches, and the Markdown is what is sent", async () => {
  const { textarea, sendMessage } = await setupComposer();
  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  type(textarea, "one\ntwo\nthree");
  textarea.setSelectionRange(1, 5);
  fireEvent.click(screen.getByRole("button", { name: "Bulleted list" }));
  await act(async () => {});
  assert.equal(textarea.value, "- one\n- two\nthree");
  await press(textarea, "Enter", { metaKey: true });
  await waitFor(() => assert.deepEqual(sendMessage.sent, ["- one\n- two\nthree"]));
});

function stubStripMotion() {
  const strip = screen.getByTestId("list-strip");
  const animations: Keyframe[][] = [];
  // jsdom lays nothing out: the strip is 600px tall, 120px while the composer after it is expanded.
  strip.getBoundingClientRect = () => ({ height: strip.nextElementSibling?.querySelector("[data-composer-expanded]") ? 120 : 600 }) as DOMRect;
  strip.animate = ((keyframes: Keyframe[]) => {
    animations.push(keyframes);
    return { cancel: () => undefined } as Animation;
  }) as typeof strip.animate;
  return animations;
}

test("Expand slides the list from its height down to the strip's; Collapse is instant", async () => {
  await setupComposer();
  const animations = stubStripMotion();
  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  await act(async () => {});
  assert.deepEqual(animations.map((frames) => frames.map((frame) => frame.height)), [["600px", "120px"]]);
  fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
  await act(async () => {});
  assert.deepEqual(animations.map((frames) => frames.map((frame) => frame.height)), [["600px", "120px"]], "no motion on Collapse");
  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  await act(async () => {});
  assert.equal(animations.length, 2, "the next Expand slides again");
});

test("with reduced motion the switch is instant", async () => {
  await setupComposer({ reducedMotion: true });
  const animations = stubStripMotion();
  fireEvent.click(screen.getByRole("button", { name: "Expand" }));
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
  await act(async () => {});
  assert.deepEqual(animations, []);
});

test("no Expand on a phone", async () => {
  const { root } = await setupComposer({ desktop: false });
  assert.ok(screen.queryByRole("button", { name: "Expand" }) === null, "no Expand");
  assert.equal(isExpanded(root), false);
});

test("no Expand where the host does not offer it, or on a compact composer (the forward dialog's note)", async () => {
  await setupComposer({ props: {} });
  assert.ok(screen.queryByRole("button", { name: "Expand" }) === null, "no Expand");
  cleanup();
  await setupComposer({ props: { expandable: true, variant: "compact" } });
  assert.ok(screen.queryByRole("button", { name: "Expand" }) === null, "no Expand");
});
