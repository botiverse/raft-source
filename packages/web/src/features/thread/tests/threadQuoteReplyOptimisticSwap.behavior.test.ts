// A just-sent Quote Reply in an open thread must keep its quote chip.
//
// The thread panel renders its own reply list. The sender's optimistic row
// carries the composer's `resolvedQuotes`, but the live reply that replaces it
// (`message:new` / `thread:updated`) is a room broadcast with viewer-scoped
// `resolvedQuotes` stripped. Swapping one for the other dropped them, so the
// reply showed as a plain blockquote until the async hydration fetch landed.
import assert from "node:assert/strict";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}
Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: new MemoryStorage(), configurable: true });

const { subscribeThreadLiveReplies } = await import("../threadLiveReplies");
type Message = import("../../../store/messageStore").Message;

const CONTENT = "> the quoted line\n> msg=abcd1234\n\nmy answer";
const RESOLVED = {
  "0": { messageId: "abcd1234-full", senderName: "Ada", senderType: "user", createdAt: "2026-12-01T09:00:00Z" },
} as unknown as NonNullable<Message["resolvedQuotes"]>;

function fakeSocket() {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  return {
    on: (event: string, handler: (...args: unknown[]) => void) => { handlers.set(event, handler); },
    off: (event: string) => { handlers.delete(event); },
    emit: (event: string, payload: unknown) => handlers.get(event)?.(payload),
  };
}

test("the live echo replacing my optimistic quote reply keeps its resolvedQuotes (no plain blockquote flash)", () => {
  const optimistic = {
    id: "optimistic-1",
    channelId: "thread-1",
    randomId: "r-1",
    senderType: "user",
    senderId: "me",
    senderName: "Me",
    messageType: "chat",
    content: CONTENT,
    createdAt: "2026-12-01T10:00:00Z",
    resolvedQuotes: RESOLVED,
  } as Message;
  // Room broadcast: same message, persisted, without viewer-scoped resolvedQuotes.
  const echo = {
    ...optimistic,
    id: "real-1",
    seq: 7,
    resolvedQuotes: undefined,
  } as Message;

  let messages: Message[] = [optimistic];
  const socket = fakeSocket();
  const dispose = subscribeThreadLiveReplies({
    socket,
    threadChannelId: "thread-1",
    parentMessageId: "parent-1",
    normalizeReply: (raw) => raw as Message,
    getScroll: () => ({ hasNewer: false, isNearBottom: true }),
    setMessages: (updater) => { messages = updater(messages); },
    bumpNewCount: () => {},
  });

  socket.emit("thread:updated", { threadChannelId: "thread-1", latestReply: { ...echo } });
  assert.deepEqual(messages.map((m) => m.id), ["real-1"]);
  assert.deepEqual(messages[0]!.resolvedQuotes, RESOLVED, "swap must carry the sender's resolvedQuotes");

  socket.emit("message:new", { ...echo });
  assert.deepEqual(messages.map((m) => m.id), ["real-1"]);
  assert.deepEqual(messages[0]!.resolvedQuotes, RESOLVED, "a second stripped copy must not erase them");

  dispose();
});
