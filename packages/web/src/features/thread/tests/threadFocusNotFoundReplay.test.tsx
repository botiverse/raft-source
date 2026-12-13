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
const { useMessageStore } = await import("../../../store/messageStore");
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

function useTimeline(focusedMessageId: string) {
  const [messages, setMessages] = useState<Message[]>([]);
  return useThreadTimeline({
    threadChannelId: THREAD_ID, explicitThreadChannelId: THREAD_ID, parentChannelId: "c-1", parentMessageId: PARENT_ID, parentTaskId: null,
    focusedMessageId, isTaskModalSurface: false, threadBucket: [], messages, setMessages,
    coerceThreadIngress: (incoming) => [...incoming], consumeFocusedMessage: () => {}, formatMessage,
  });
}

const notFound = () => Object.assign(new Error("404"), { response: { status: 404, data: { code: "message_not_found" } } });

type ContextAnswer = (params: Record<string, unknown> | undefined) => unknown;

/** The thread mounted on `focusedMessageId`, every context read for it answered by `context`. */
function mountOnGoneReply(focusedMessageId = GONE_ID, context: ContextAnswer = () => { throw notFound(); }) {
  const toasts: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  setToastManager({ add: (toast) => { toasts.push(toast.title); } });
  __setMessageNotFoundEmitterForTest((_name, attrs) => events.push(attrs));
  const contextReads: Array<Record<string, unknown> | undefined> = [];
  vi.spyOn(api, "get").mockImplementation(async (url: string, config?: { params?: Record<string, unknown> }) => {
    if (url.startsWith(`/messages/context/${focusedMessageId}`)) {
      contextReads.push(config?.params);
      return { data: await context(config?.params) };
    }
    if (url.startsWith(`/messages/channel/${THREAD_ID}`)) return { data: { messages: [reply(1), reply(2)] } };
    return { data: {} };
  });
  const { result, unmount } = renderHook(() => useTimeline(focusedMessageId));
  return { toasts, events, contextReads, result, unmount };
}

async function openOnGoneReply(focusedMessageId = GONE_ID, context?: ContextAnswer) {
  const { toasts, events, contextReads, result, unmount } = mountOnGoneReply(focusedMessageId, context);
  await waitFor(() => assert.equal(result.current.loading, false));
  await waitFor(() => assert.equal(events.length, 1));
  const state = { toasts, events, contextReads, focusTargetMissing: result.current.focusTargetMissing };
  unmount();
  return state;
}

/** This page loaded on the thread's address by a reload. */
function reloadedOnThreadAddress() {
  window.history.replaceState(null, "", THREAD_ADDRESS);
  vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type: "reload" }] as unknown as PerformanceEntryList);
  captureMessageNotFoundBoot();
}

const initialMessageState = useMessageStore.getInitialState();

afterEach(() => {
  vi.restoreAllMocks();
  useMessageStore.setState(initialMessageState, true);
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

// #triage:#713: `?thread=c-1:p-1&msg=M` where M is the channel's own message (the channel's `msg`, kept beside a
// thread opened over it) replayed by the app (`other`) before the channel's window is loaded: the URL's sync can't
// tell M from a reply, the thread asks for it (context `wrong_channel`), and said "Message not found" for a
// message that is right there in the channel.
const CHANNEL_MSG_ID = "0a1b2c3d-0000-4000-8000-0000000c4a11";

test("a replayed address whose focus is the parent channel's own message opens the thread quietly", async () => {
  window.history.replaceState(null, "", `/s/acme/channel/c-1?thread=c-1:${PARENT_ID}&msg=${CHANNEL_MSG_ID}`);
  const { toasts, events, contextReads, focusTargetMissing } = await openOnGoneReply(CHANNEL_MSG_ID, (params) => {
    if (params?.channelId !== "c-1") throw notFound();
    return { targetMessageId: CHANNEL_MSG_ID, messages: [{ ...reply(9), id: CHANNEL_MSG_ID, channelId: "c-1" }] };
  });
  assert.deepEqual(toasts, [], "no toast for a message the channel has");
  assert.equal(focusTargetMissing, true, "the thread opens at its latest replies");
  assert.deepEqual(contextReads.map((params) => params?.channelId), [THREAD_ID, "c-1"], "the thread, then the parent channel");
  assert.deepEqual(events.map((attrs) => [attrs.surface, attrs.trigger, attrs.restore_kind, attrs.cause, attrs.shown]), [["thread_focus", "url_restore", "other", "http_404", false]]);
});

test("a replayed focus that is a reply of another thread of the channel still gets the toast", async () => {
  window.history.replaceState(null, "", `/s/acme/channel/c-1?thread=c-1:${PARENT_ID}&msg=${CHANNEL_MSG_ID}`);
  const { toasts, events } = await openOnGoneReply(CHANNEL_MSG_ID, (params) => {
    if (params?.channelId !== "c-1") throw notFound();
    // As the route answers a reply read through its parent channel: the reply's own thread, and its rows.
    return {
      targetMessageId: CHANNEL_MSG_ID,
      canonicalTarget: { kind: "thread", channelId: "c-1", threadParentMessageId: "p-other", messageId: CHANNEL_MSG_ID },
      messages: [{ ...reply(9), id: CHANNEL_MSG_ID, channelId: "th-other" }],
    };
  });
  assert.deepEqual(toasts, ["message.chatPanel.messageNotFound"]);
  assert.deepEqual(events.map((attrs) => attrs.shown), [true]);
});

test("a person opening the thread on the channel's message keeps the toast, and the channel is not asked", async () => {
  window.history.replaceState(null, "", `/s/acme/channel/c-1?thread=c-1:${PARENT_ID}&msg=${CHANNEL_MSG_ID}`);
  noteMessageOpenIntent(CHANNEL_MSG_ID, "thread_focus");
  const { toasts, contextReads } = await openOnGoneReply(CHANNEL_MSG_ID, () => { throw notFound(); });
  assert.deepEqual(toasts, ["message.chatPanel.messageNotFound"]);
  assert.deepEqual(contextReads.map((params) => params?.channelId), [THREAD_ID]);
});

const CHANNEL_MSG_ADDRESS = `/s/acme/channel/c-1?thread=c-1:${PARENT_ID}&msg=${CHANNEL_MSG_ID}`;

test("a replayed focus the parent channel can't be asked about (5xx, offline) still gets the toast", async () => {
  for (const failure of [Object.assign(new Error("500"), { response: { status: 500 } }), new Error("Network Error")]) {
    window.history.replaceState(null, "", CHANNEL_MSG_ADDRESS);
    const { toasts, events, contextReads } = await openOnGoneReply(CHANNEL_MSG_ID, (params) => {
      throw params?.channelId === "c-1" ? failure : notFound();
    });
    assert.deepEqual(toasts, ["message.chatPanel.messageNotFound"], failure.message);
    assert.deepEqual(contextReads.map((params) => params?.channelId), [THREAD_ID, "c-1"]);
    assert.deepEqual(events.map((attrs) => attrs.shown), [true]);
    vi.restoreAllMocks();
  }
});

test("a replayed focus already in the parent channel's window is not asked for again, and says nothing", async () => {
  window.history.replaceState(null, "", CHANNEL_MSG_ADDRESS);
  useMessageStore.setState({ channelMessages: { "c-1": [{ ...reply(9), id: CHANNEL_MSG_ID, channelId: "c-1" }] } });
  const { toasts, events, contextReads } = await openOnGoneReply(CHANNEL_MSG_ID);
  assert.deepEqual(toasts, []);
  assert.deepEqual(contextReads.map((params) => params?.channelId), [THREAD_ID], "the thread's read only");
  assert.deepEqual(events.map((attrs) => attrs.shown), [false]);
});

test("a thread closed while the parent channel is asked tells nobody", async () => {
  window.history.replaceState(null, "", CHANNEL_MSG_ADDRESS);
  let answerChannel: (() => void) | null = null;
  const { toasts, events, contextReads, result, unmount } = mountOnGoneReply(CHANNEL_MSG_ID, (params) => {
    if (params?.channelId !== "c-1") throw notFound();
    return new Promise((_resolve, reject) => { answerChannel = () => reject(notFound()); });
  });
  await waitFor(() => assert.equal(result.current.loading, false));
  await waitFor(() => assert.equal(contextReads.length, 2, "the parent channel is being asked"));
  unmount();
  answerChannel!();
  await waitFor(() => assert.equal(events.length, 1));
  assert.deepEqual(toasts, []);
  assert.deepEqual(events.map((attrs) => [attrs.shown, attrs.superseded]), [[false, true]]);
});
