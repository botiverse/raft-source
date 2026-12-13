// The shell's own legacy openers (workspace/legacyOpeners, #proj-workspace:#479)
// open a file, a thread and a channel panel with the same calls, and the same
// arguments, as today's call sites: ChannelFilesPanel openPreview and
// MessageItem's attachment handlers; MessageItem handleOpenThreadReplies
// (with its ⌘-click window path); ActionCardEntityRef / toChannelTasks and
// ChannelMembers; channel details through ChatPanel's own openOverflow. So
// moving those call sites onto openObject changes nothing.
import assert from "node:assert/strict";
import { beforeEach, test, vi } from "vitest";

const m = vi.hoisted(() => ({
  lightboxOpen: vi.fn((..._args: unknown[]) => {}),
  openDocumentPreview: vi.fn(async (..._args: unknown[]) => {}),
  openMediaPreview: vi.fn(async (..._args: unknown[]) => {}),
  download: vi.fn(async (..._args: unknown[]) => {}),
  raiseMainWindow: vi.fn(async () => true),
  openThread: vi.fn(async (..._args: unknown[]) => {}),
  closeProfile: vi.fn(),
  openProfile: vi.fn((..._args: unknown[]) => {}),
  isChatNewWindowClick: vi.fn((..._args: unknown[]) => false),
  openThreadInWindowOrWarn: vi.fn((..._args: unknown[]): "opened" | "limit" | "disabled" => "disabled"),
  storedChannelType: "channel" as string,
}));

vi.mock("../src/store/imageLightboxStore", () => ({ useImageLightboxStore: { getState: () => ({ open: m.lightboxOpen }) } }));
vi.mock("../src/components/message/openDocumentPreview", () => ({ openDocumentPreview: m.openDocumentPreview }));
vi.mock("../src/components/message/openMediaPreview", () => ({ openMediaPreview: m.openMediaPreview }));
vi.mock("../src/components/message/downloadAttachment", () => ({ downloadAttachmentById: m.download }));
vi.mock("../src/features/objectWindows/raiseMainWindow", () => ({ raiseMainWindow: m.raiseMainWindow }));
vi.mock("../src/store/threadStore", () => ({ useThreadStore: { getState: () => ({ openThread: m.openThread }) } }));
vi.mock("../src/store/profileStore", () => ({
  useProfileStore: { getState: () => ({ closeProfile: m.closeProfile, openProfile: m.openProfile }) },
}));
vi.mock("../src/features/objectWindows", () => ({
  isChatNewWindowClick: m.isChatNewWindowClick,
  openThreadInWindowOrWarn: m.openThreadInWindowOrWarn,
}));
vi.mock("../src/store/channelStore", () => ({ useChannelStore: { getState: () => ({}) } }));
vi.mock("../src/store/storedChannel", () => ({ findStoredChannel: () => ({ type: m.storedChannelType }) }));
vi.mock("../src/hooks/useAppNavigate", () => ({ useAppNavigate: () => ({ toChannel: vi.fn() }) }));
vi.mock("../src/i18n/locale", () => ({ DEFAULT_LOCALE: "en" }));
vi.mock("../src/i18n/messages", () => ({ shownLocaleMessages: () => ({ locale: "en", messages: {} }) }));

import { useChannelDetailsRequestStore } from "../src/workspace/channelDetailsRequest";
import { openObject } from "../src/workspace/openObject";
import type { FileObjectRef, OpenOptions } from "../src/workspace/openObject";
import "../src/workspace/legacyOpeners/shellLegacyOpeners";
import { openFileLegacy } from "../src/workspace/legacyOpeners/fileOpener";
import { openPanelLegacy } from "../src/workspace/legacyOpeners/panelOpener";
import { openThreadLegacy } from "../src/workspace/legacyOpeners/threadOpener";

beforeEach(() => {
  vi.clearAllMocks();
  m.isChatNewWindowClick.mockReturnValue(false);
  m.openThreadInWindowOrWarn.mockReturnValue("disabled");
  m.storedChannelType = "channel";
});

const HOST = { id: "msg-1", channelId: "ch-1", senderId: "u-2", senderType: "user" as const };

function fileRef(filename: string, mimeType: string, extra: Partial<FileObjectRef> = {}): FileObjectRef {
  return { kind: "file", fileId: "file-1", file: { filename, mimeType, sizeBytes: 1234, width: 10, height: 20 }, ...extra };
}

/** The MessageAttachment today's callers build from the same file (ChannelFilesPanel fileToMessageAttachment). */
function attachment(filename: string, mimeType: string) {
  return { id: "file-1", filename, mimeType, sizeBytes: 1234, width: 10, height: 20, thumbnailUrl: null };
}

const formatMessage = vi.fn() as never;

// --- file: the Files panel ---------------------------------------------------

test("Files panel: an image opens alone in the lightbox", () => {
  assert.equal(openFileLegacy(fileRef("a.png", "image/png"), { from: "panel" }), true);
  assert.deepEqual(m.lightboxOpen.mock.calls, [[[attachment("a.png", "image/png")], 0]]);
  assert.equal(m.raiseMainWindow.mock.calls.length, 0);
});

test("Files panel: a document previews, downloading when previews are off", async () => {
  openFileLegacy(fileRef("a.pdf", "application/pdf"), { from: "panel" });
  assert.equal(m.openDocumentPreview.mock.calls.length, 1);
  const [att, options] = m.openDocumentPreview.mock.calls[0] as unknown as [unknown, { onFallbackDownload: () => Promise<void>; commentContext?: unknown }];
  assert.deepEqual(att, attachment("a.pdf", "application/pdf"));
  assert.equal(options.commentContext, undefined);
  await options.onFallbackDownload();
  assert.deepEqual(m.download.mock.calls, [[attachment("a.pdf", "application/pdf")]]);
});

test("Files panel: HTML, video and audio preview, each downloading its file when previews are off", async () => {
  openFileLegacy(fileRef("a.html", "text/html"), { from: "panel" });
  openFileLegacy(fileRef("a.mp4", "video/mp4"), { from: "panel" });
  openFileLegacy(fileRef("a.mp3", "audio/mpeg"), { from: "panel" });
  assert.deepEqual(m.openMediaPreview.mock.calls.map(([kind, att]) => [kind, att]), [
    ["html", attachment("a.html", "text/html")],
    ["video", attachment("a.mp4", "video/mp4")],
    ["audio", attachment("a.mp3", "audio/mpeg")],
  ]);
  for (const [, , options] of m.openMediaPreview.mock.calls) {
    assert.equal((options as { commentContext?: unknown }).commentContext, undefined);
    await (options as { onFallbackDownload: () => Promise<void> }).onFallbackDownload();
  }
  assert.deepEqual(m.download.mock.calls, [
    [attachment("a.html", "text/html")],
    [attachment("a.mp4", "video/mp4")],
    [attachment("a.mp3", "audio/mpeg")],
  ]);
});

test("Files panel: a file with no preview downloads", () => {
  openFileLegacy(fileRef("a.zip", "application/zip"), { from: "panel" });
  assert.deepEqual(m.download.mock.calls, [[attachment("a.zip", "application/zip")]]);
  assert.equal(m.openDocumentPreview.mock.calls.length + m.openMediaPreview.mock.calls.length + m.lightboxOpen.mock.calls.length, 0);
});

test("Files panel in an object window: the main window is raised before the preview; in the main window it is not", () => {
  const mainDocument = {};
  vi.stubGlobal("document", mainDocument);
  try {
    const inObjectWindow = { nodeType: 1, ownerDocument: {} } as unknown as HTMLElement;
    openFileLegacy(fileRef("a.png", "image/png"), { from: "panel", triggerEl: inObjectWindow });
    assert.equal(m.raiseMainWindow.mock.calls.length, 1);
    assert.ok(m.raiseMainWindow.mock.invocationCallOrder[0]! < m.lightboxOpen.mock.invocationCallOrder[0]!);

    // Known from React's event alone: its currentTarget, the row.
    const rowInObjectWindow = { nodeType: 1, ownerDocument: {} };
    openFileLegacy(fileRef("a.pdf", "application/pdf"), { from: "panel", trigger: { currentTarget: rowInObjectWindow, preventDefault() {} } as never });
    assert.equal(m.raiseMainWindow.mock.calls.length, 2);

    const inMainWindow = { nodeType: 1, ownerDocument: mainDocument } as unknown as HTMLElement;
    openFileLegacy(fileRef("a.png", "image/png"), { from: "panel", triggerEl: inMainWindow });
    assert.equal(m.raiseMainWindow.mock.calls.length, 2);
  } finally {
    vi.unstubAllGlobals();
  }
});

// --- file: a message's attachment -------------------------------------------

test("a message's document and audio preview with the host message and a download fallback", () => {
  const opts: OpenOptions = { from: "conversation" };
  openFileLegacy(fileRef("a.pdf", "application/pdf", { hostMessage: HOST }), opts);
  openFileLegacy(fileRef("a.mp3", "audio/mpeg", { hostMessage: HOST }), opts);
  const [, docOptions] = m.openDocumentPreview.mock.calls[0] as unknown as [unknown, Record<string, unknown>];
  assert.deepEqual(docOptions.commentContext, { parentMessage: HOST });
  assert.equal(typeof docOptions.onFallbackDownload, "function");
  const [kind, , audioOptions] = m.openMediaPreview.mock.calls[0] as unknown as [string, unknown, Record<string, unknown>];
  assert.equal(kind, "audio");
  assert.deepEqual(audioOptions.commentContext, { parentMessage: HOST });
  assert.equal(typeof audioOptions.onFallbackDownload, "function");
});

test("a message's HTML and video preview with the host message and no download fallback", () => {
  openFileLegacy(fileRef("a.html", "text/html", { hostMessage: HOST }), { from: "conversation" });
  openFileLegacy(fileRef("a.mp4", "video/mp4", { hostMessage: HOST }), { from: "conversation" });
  assert.deepEqual(m.openMediaPreview.mock.calls, [
    ["html", attachment("a.html", "text/html"), { commentContext: { parentMessage: HOST } }],
    ["video", attachment("a.mp4", "video/mp4"), { commentContext: { parentMessage: HOST } }],
  ]);
});

test("a message's image opens in the lightbox with no comment context, and never raises the main window", () => {
  openFileLegacy(fileRef("a.png", "image/png", { hostMessage: HOST }), { from: "conversation" });
  assert.deepEqual(m.lightboxOpen.mock.calls, [[[attachment("a.png", "image/png")], 0]]);
  assert.equal(m.raiseMainWindow.mock.calls.length, 0);
});

test("an SVG without a thumbnail is not an image preview: it downloads", () => {
  openFileLegacy(fileRef("a.svg", "image/svg+xml"), { from: "conversation" });
  assert.equal(m.lightboxOpen.mock.calls.length, 0);
  assert.equal(m.download.mock.calls.length, 1);
});

// --- thread ------------------------------------------------------------------

const THREAD = { kind: "thread", parentMessageId: "msg-1", channelId: "ch-1", threadChannelId: "th-1", focusedMessageId: "reply-1" } as const;

test("a message's thread (from a conversation) closes a covering profile and opens the side thread", () => {
  assert.equal(openThreadLegacy(THREAD, { from: "conversation" }, formatMessage), true);
  assert.equal(m.closeProfile.mock.calls.length, 1);
  assert.deepEqual(m.openThread.mock.calls, [[{
    parentChannelId: "ch-1",
    parentMessageId: "msg-1",
    threadChannelId: "th-1",
    focusedMessageId: "reply-1",
  }]]);
});

test("a list's thread row opens the side thread and leaves the profile alone, as Search and Saved do", () => {
  openThreadLegacy(THREAD, { from: "list", list: "search" }, formatMessage);
  assert.equal(m.closeProfile.mock.calls.length, 0);
  assert.equal(m.openThread.mock.calls.length, 1);
});

test("⌘-click opens the thread in its own window, as MessageItem's, and not in the side panel", () => {
  m.isChatNewWindowClick.mockReturnValue(true);
  m.openThreadInWindowOrWarn.mockReturnValue("opened");
  m.storedChannelType = "dm";
  const triggerEl = { nodeType: 1 } as unknown as HTMLElement;
  const click = { button: 0, metaKey: true, stopPropagation: vi.fn(), currentTarget: null } as unknown as MouseEvent;
  assert.equal(openThreadLegacy(THREAD, { from: "conversation", trigger: click, triggerEl }, formatMessage), true);
  assert.deepEqual(m.isChatNewWindowClick.mock.calls, [[click]]);
  assert.deepEqual(m.openThreadInWindowOrWarn.mock.calls, [[
    "ch-1",
    "msg-1",
    { from: triggerEl, threadChannelId: "th-1", focusedMessageId: "reply-1", parentRouteKind: "dm" },
    formatMessage,
  ]]);
  assert.equal((click.stopPropagation as unknown as ReturnType<typeof vi.fn>).mock.calls.length, 1);
  assert.equal(m.openThread.mock.calls.length, 0);
});

test("⌘-click with React's event: the window opens from the element whose handler runs, and React's propagation stops", () => {
  m.isChatNewWindowClick.mockReturnValue(true);
  m.openThreadInWindowOrWarn.mockReturnValue("limit");
  const button = { nodeType: 1 };
  const reactClick = { button: 0, metaKey: true, currentTarget: button, stopPropagation: vi.fn(), preventDefault: vi.fn() };
  assert.equal(openObject(THREAD, { from: "conversation", trigger: reactClick as never }), true);
  const call = m.openThreadInWindowOrWarn.mock.calls[0]!;
  assert.equal((call[2] as { from: unknown }).from, button);
  // The at-most-N toast is worded by the shown language's formatter.
  assert.equal(typeof call[3], "function");
  assert.equal(reactClick.stopPropagation.mock.calls.length, 1);
  assert.equal(reactClick.preventDefault.mock.calls.length, 1);
  assert.equal(m.openThread.mock.calls.length, 0);
});

test("⌘-click where thread windows are off opens the side thread as a plain click", () => {
  m.isChatNewWindowClick.mockReturnValue(true);
  const click = { button: 0, metaKey: true, stopPropagation: vi.fn(), currentTarget: null } as unknown as MouseEvent;
  openThreadLegacy(THREAD, { from: "conversation", trigger: click }, formatMessage);
  assert.equal(m.openThreadInWindowOrWarn.mock.calls.length, 1);
  assert.equal(m.openThread.mock.calls.length, 1);
});

test("a key press never takes the window path", () => {
  const key = { key: "Enter", metaKey: true } as unknown as KeyboardEvent;
  openThreadLegacy(THREAD, { from: "conversation", trigger: key }, formatMessage);
  assert.equal(m.isChatNewWindowClick.mock.calls.length, 0);
  assert.equal(m.openThread.mock.calls.length, 1);
});

// --- panel -------------------------------------------------------------------

test("tasks and files panels open as the channel with that card, as toChannelTasks does", () => {
  const nav = { toChannel: vi.fn(), toDm: vi.fn() };
  assert.equal(openPanelLegacy({ kind: "panel", panel: "tasks", channelId: "ch-1" }, nav), true);
  assert.equal(openPanelLegacy({ kind: "panel", panel: "files", channelId: "ch-1" }, nav), true);
  assert.deepEqual(nav.toChannel.mock.calls, [["ch-1", { chatTab: "tasks" }], ["ch-1", { chatTab: "files" }]]);
});

test("member details open the member's profile as the channel's member list does", () => {
  const nav = { toChannel: vi.fn(), toDm: vi.fn() };
  openPanelLegacy({ kind: "panel", panel: "memberDetails", channelId: "ch-1", memberId: "u-1", memberType: "human" }, nav);
  openPanelLegacy({ kind: "panel", panel: "memberDetails", channelId: "ch-1", memberId: "a-1", memberType: "agent" }, nav);
  openPanelLegacy({ kind: "panel", panel: "memberDetails", channelId: "ch-1", memberId: "c-1", memberType: "computer" }, nav);
  assert.deepEqual(m.openProfile.mock.calls, [
    ["human", "u-1", { channelId: "ch-1" }],
    ["agent", "a-1"],
    ["computer", "c-1"],
  ]);
  assert.equal(nav.toChannel.mock.calls.length, 0);
});

test("channel details open as the conversation, then ask its ChatPanel to open them once the navigation has happened", () => {
  useChannelDetailsRequestStore.setState({ request: null });
  const nav = { toChannel: vi.fn((..._args: unknown[]) => {}), toDm: vi.fn((..._args: unknown[]) => {}) };
  assert.equal(openPanelLegacy({ kind: "panel", panel: "channelDetails", channelId: "ch-1" }, nav), true);
  assert.equal(nav.toChannel.mock.calls.length, 1);
  assert.equal(nav.toDm.mock.calls.length, 0);
  const [channelId, opts] = nav.toChannel.mock.calls[0] as [string, { onNavigated?: () => void; chatTab?: string }];
  assert.equal(channelId, "ch-1");
  assert.equal(opts.chatTab, undefined);
  // Not before the navigation (an unsaved-settings prompt may still keep the page).
  assert.equal(useChannelDetailsRequestStore.getState().request, null);
  opts.onNavigated?.();
  const request = useChannelDetailsRequestStore.getState().request;
  assert.equal(request?.channelId, "ch-1");
  assert.equal(request?.locationKey, null);
  useChannelDetailsRequestStore.setState({ request: null });
});

test("a DM's details open at the DM's own address, as its thread does", () => {
  useChannelDetailsRequestStore.setState({ request: null });
  m.storedChannelType = "dm";
  const nav = { toChannel: vi.fn((..._args: unknown[]) => {}), toDm: vi.fn((..._args: unknown[]) => {}) };
  assert.equal(openPanelLegacy({ kind: "panel", panel: "channelDetails", channelId: "dm-1" }, nav), true);
  assert.equal(nav.toChannel.mock.calls.length, 0);
  const [channelId, opts] = nav.toDm.mock.calls[0] as [string, { onNavigated?: () => void }];
  assert.equal(channelId, "dm-1");
  opts.onNavigated?.();
  assert.equal(useChannelDetailsRequestStore.getState().request?.channelId, "dm-1");
  useChannelDetailsRequestStore.setState({ request: null });
});

// --- registration ----------------------------------------------------------

test("openObject reaches the shell's openers once their module is loaded", () => {
  assert.equal(openObject(fileRef("a.png", "image/png"), { from: "panel" }), true);
  assert.equal(m.lightboxOpen.mock.calls.length, 1);
  assert.equal(openObject(THREAD, { from: "list", list: "activity" }), true);
  assert.equal(m.openThread.mock.calls.length, 1);
});

test("a panel opened before MainLayout hands over navigation: an error in development, and false", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    assert.equal(openObject({ kind: "panel", panel: "tasks", channelId: "ch-1" }, { from: "url" }), false);
    assert.equal(error.mock.calls.length, 1);
  } finally {
    error.mockRestore();
  }
});
