import assert from "node:assert/strict";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useState } from "react";
import type { ReactNode } from "react";
import type { IntlShape } from "react-intl";

// QA T6 (#proj-workspace:#479): a task's first reply made its conversation while its tab was in front; behind another
// tab, the tab's thread panel (kept mounted, its timeline still at its bottom) saved the read of every reply that came,
// so nothing counted on the tab and the server's unread stayed 0. A hidden tab's panel saves no live read; shown, it does.

const saved = vi.hoisted(() => [] as Array<{ channelId: string; seq: number }>);
const socketHandlers = vi.hoisted(() => new Map<string, Set<(payload: unknown) => void>>());

vi.mock("../src/api/socket", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/socket")>();
  const socket = {
    on: (event: string, handler: (payload: unknown) => void) => {
      const handlers = socketHandlers.get(event) ?? new Set();
      handlers.add(handler);
      socketHandlers.set(event, handlers);
      return socket;
    },
    off: (event: string, handler: (payload: unknown) => void) => {
      socketHandlers.get(event)?.delete(handler);
      return socket;
    },
    emit: () => socket,
    connected: false,
  };
  return { ...actual, getSocket: () => socket };
});

// The live read's save (useOpenThreadReadAgain's persistLiveRead): recorded, not sent.
vi.mock("../src/store/messageStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/store/messageStore")>();
  return {
    ...actual,
    queueThreadLiveReplyReadSync: (channelId: string, seq: number) => {
      saved.push({ channelId, seq });
      return true;
    },
  };
});

const { default: api } = await import("../src/api/client");
const { THREAD_LIVE_REPLY_READ_DEBOUNCE_MS } = await import("../src/features/thread/threadLiveReplies");
const { TaskSurfaceContext, useTaskSurfaceAnchor } = await import("../src/features/thread/taskSurface");
const { createTaskTabSurface } = await import("../src/features/thread/taskTabSurface");
const { useThreadTimeline } = await import("../src/features/thread/useThreadTimeline");
type Message = import("../src/store/messageStore").Message;

const CONVERSATION = "conv-first";
const formatMessage = (({ id }: { id: string }) => id) as IntlShape["formatMessage"];

function reply(seq: number): Message {
  return {
    id: `r-${seq}`, seq, channelId: CONVERSATION, senderType: "agent", senderId: "agent-1", senderName: "Juno",
    messageType: "chat", content: `reply ${seq}`, createdAt: "2026-11-29T00:00:00.000Z",
    conversationContext: { channelType: "task", taskId: "task-first" },
  } as unknown as Message;
}

function deliver(message: Message) {
  act(() => {
    for (const handler of [...(socketHandlers.get("message:new") ?? [])]) handler(message);
  });
}

/** Past the live read's debounce (createThreadLiveReadBatcher). */
const afterDebounce = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, THREAD_LIVE_REPLY_READ_DEBOUNCE_MS + 100); }));

/** The tab's body: the task conversation's timeline on the tab's own surface, bound to whatever the surface binds. */
function useTabTimeline() {
  const threadChannelId = useTaskSurfaceAnchor((anchor) => anchor?.threadChannelId ?? null);
  const [messages, setMessages] = useState<Message[]>([]);
  return useThreadTimeline({
    threadChannelId, explicitThreadChannelId: threadChannelId, parentMessageId: null, parentTaskId: "task-first",
    focusedMessageId: null, isTaskModalSurface: true, threadBucket: [], messages, setMessages,
    coerceThreadIngress: (incoming) => [...incoming], consumeFocusedMessage: () => {}, formatMessage,
  });
}

beforeEach(() => {
  saved.length = 0;
  vi.spyOn(api, "get").mockImplementation(async (url: string) => {
    if (url.startsWith(`/messages/channel/${CONVERSATION}`)) return { data: { messages: [reply(1)] } };
    return { data: {} };
  });
  vi.spyOn(api, "post").mockImplementation(async () => ({ data: {} }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("a conversation bound while the tab is in front: behind another tab, a reply's read is never saved; in front again, it is", async () => {
  // The task has no conversation when its tab opens.
  const surface = createTaskTabSurface({ taskId: "task-first", parentChannelId: "ch-first", conversationChannelId: null }, 1, "acme", true);
  const wrapper = ({ children }: { children: ReactNode }) => <TaskSurfaceContext value={surface}>{children}</TaskSurfaceContext>;
  const { result, unmount } = renderHook(() => useTabTimeline(), { wrapper });

  // Its first reply creates it while the tab is in front: the tab binds it (useTaskConversationModel).
  act(() => {
    surface.bindConversationChannel("task-first", CONVERSATION);
  });
  await waitFor(() => assert.equal(result.current.loading, false));

  deliver(reply(2));
  await afterDebounce();
  assert.deepEqual(saved, [{ channelId: CONVERSATION, seq: 2 }], "in front: a reply landing at the bottom is read");

  // Another tab comes to the front: this one's body stays mounted, its timeline at its bottom.
  surface.setShown(false);
  deliver(reply(3));
  await afterDebounce();
  assert.deepEqual(saved, [{ channelId: CONVERSATION, seq: 2 }], "hidden: the reply stays unread");

  surface.setShown(true);
  deliver(reply(4));
  await afterDebounce();
  unmount();
  assert.deepEqual(saved, [{ channelId: CONVERSATION, seq: 2 }, { channelId: CONVERSATION, seq: 4 }], "in front again: read as before");
});

test("the dialog's surface (no isShown) saves the live read as before", async () => {
  const { result, unmount } = renderHook(() => {
    const [messages, setMessages] = useState<Message[]>([]);
    return useThreadTimeline({
      threadChannelId: CONVERSATION, explicitThreadChannelId: CONVERSATION, parentMessageId: null, parentTaskId: "task-first",
      focusedMessageId: null, isTaskModalSurface: true, threadBucket: [], messages, setMessages,
      coerceThreadIngress: (incoming) => [...incoming], consumeFocusedMessage: () => {}, formatMessage,
    });
  });
  await waitFor(() => assert.equal(result.current.loading, false));
  deliver(reply(2));
  await afterDebounce();
  unmount();
  assert.deepEqual(saved, [{ channelId: CONVERSATION, seq: 2 }]);
});
