import assert from "node:assert/strict";
import { renderHook, waitFor } from "@testing-library/react";
import { useState } from "react";
import type { IntlShape } from "react-intl";

vi.mock("../../../api/socket", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/socket")>();
  const socket = { on: () => socket, off: () => socket, emit: () => socket, connected: false };
  return { ...actual, getSocket: () => socket };
});

const { default: api } = await import("../../../api/client");
const { setToastManager } = await import("../../../components/toastBridge");
const { useThreadTimeline } = await import("../useThreadTimeline");
const { __resetMessageNotFoundTraceForTest, __setMessageNotFoundEmitterForTest, captureMessageNotFoundBoot, noteMessageOpenIntent } = await import("../../../utils/messageNotFoundTrace");
type Message = import("../../../store/messageStore").Message;

// Bug #555: a thread opened on a reply that is gone falls back to its latest replies. When the app knows it
// replayed the address by itself (here: the page was reloaded on it) nobody asked for that reply just now: no
// "Message not found" toast, reported shown:false. An open it can't tell (`other`) and a person's keep the toast.

const THREAD_ID = "th-1";
const PARENT_ID = "p-1";
const GONE_ID = "0a1b2c3d-0000-4000-8000-00000000dead";
const THREAD_ADDRESS = `/s/acme/channel/c-1?thread=c-1:${PARENT_ID}&msg=${GONE_ID}`;
const formatMessage = (({ id }: { id: string }) => id) as IntlShape["formatMessage"];

function reply(seq: number): Message {
  return {
    id: `r-${seq}`, seq, channelId: THREAD_ID, senderType: "user", senderId: "u-1", senderName: "Juno",
    messageType: "chat", content: `reply ${seq}`, createdAt: "2026-11-01T00:00:00.000Z",
  } as Message;
}

function useTimeline() {
  const [messages, setMessages] = useState<Message[]>([]);
  return useThreadTimeline({
    threadChannelId: THREAD_ID, explicitThreadChannelId: THREAD_ID, parentMessageId: PARENT_ID, parentTaskId: null,
    focusedMessageId: GONE_ID, isTaskModalSurface: false, threadBucket: [], messages, setMessages,
    coerceThreadIngress: (incoming) => [...incoming], consumeFocusedMessage: () => {}, formatMessage,
  });
}

async function openOnGoneReply() {
  const toasts: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  setToastManager({ add: (toast) => { toasts.push(toast.title); } });
  __setMessageNotFoundEmitterForTest((_name, attrs) => events.push(attrs));
  vi.spyOn(api, "get").mockImplementation(async (url: string) => {
    if (url.startsWith(`/messages/context/${GONE_ID}`)) throw Object.assign(new Error("404"), { response: { status: 404, data: { code: "message_not_found" } } });
    if (url.startsWith(`/messages/channel/${THREAD_ID}`)) return { data: { messages: [reply(1), reply(2)] } };
    return { data: {} };
  });
  const { result, unmount } = renderHook(() => useTimeline());
  await waitFor(() => assert.equal(result.current.loading, false));
  const state = { toasts, events, focusTargetMissing: result.current.focusTargetMissing };
  unmount();
  return state;
}

/** This page loaded on the thread's address by a reload. */
function reloadedOnThreadAddress() {
  window.history.replaceState(null, "", THREAD_ADDRESS);
  vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type: "reload" }] as unknown as PerformanceEntryList);
  captureMessageNotFoundBoot();
}

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  setToastManager(null);
  __setMessageNotFoundEmitterForTest(null);
  __resetMessageNotFoundTraceForTest();
});

test("a reloaded address whose focused reply is gone opens at the latest replies quietly", async () => {
  reloadedOnThreadAddress();
  const { toasts, events, focusTargetMissing } = await openOnGoneReply();
  assert.deepEqual(toasts, [], "no toast for a reply nobody asked for");
  assert.equal(focusTargetMissing, true, "the focus does not wait for the reply");
  assert.deepEqual(events.map((attrs) => [attrs.surface, attrs.trigger_kind, attrs.restore_kind, attrs.shown]), [["thread_focus", "replay", "reload", false]]);
});

test("an open with no noted action and no known replay (`other`) still gets the toast", async () => {
  // E.g. a permalink or ref chip that opens the thread without noting an intent.
  window.history.replaceState(null, "", THREAD_ADDRESS);
  const { toasts, events } = await openOnGoneReply();
  assert.deepEqual(toasts, ["message.chatPanel.messageNotFound"]);
  assert.deepEqual(events.map((attrs) => [attrs.trigger, attrs.restore_kind, attrs.shown]), [["url_restore", "other", true]]);
});

test("a person opening a gone reply still gets the Message not found toast, on a reloaded address too", async () => {
  reloadedOnThreadAddress();
  noteMessageOpenIntent(GONE_ID, "thread_focus");
  const { toasts, events } = await openOnGoneReply();
  assert.deepEqual(toasts, ["message.chatPanel.messageNotFound"]);
  assert.deepEqual(events.map((attrs) => [attrs.surface, attrs.trigger, attrs.shown]), [["thread_focus", "thread_focus", true]]);
});
