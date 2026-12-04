/**
 * #triage:#645: the `activity:changed` the server sends to the person's own
 * room after their own object Done / undo / read, or Mark all read, carries
 * the write's X-Raft-Client-Request-Id back as `requestId`. The tab that sent
 * that id reads nothing on it; every other `activity:changed` (another tab's
 * or device's id, none, an older server) still re-reads (`activity_changed`).
 */
import assert from "node:assert/strict";
import type { InboxItem } from "../src/store/inboxStore";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}
Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: new MemoryStorage(), configurable: true });

const { useInboxStore, cancelInboxBackgroundRefresh } = await import("../src/store/inboxStore");
const { resetOwnActivityRequestsForTests, takeOwnActivityRequest, ownActivityRequestHeader } = await import("../src/store/ownActivityRequests");
const { triggerServerReset } = await import("../src/store/serverResetRegistry");
const { useServerStore } = await import("../src/store/serverStore");
const { buildMainLayoutSocketBindings } = await import("../src/store/socketBridge");
const { default: api } = await import("../src/api/client");
const { ACTIVITY_CHANGED_EVENT, ACTIVITY_CLIENT_REQUEST_ID_HEADER } = await import("@botiverse/raft-shared");

const SERVER = "server-645";
const originalGet = api.get.bind(api);
const originalPost = api.post.bind(api);

const objectRow = () => ({
  kind: "object", objectKind: "artifact", objectId: "artifact-645", summary: null, home: { kind: "server" },
  latestEvent: { at: "2026-11-26T08:00:00.000Z" }, preview: null, target: null, unreadCount: 1, hasMention: false,
  isFollowing: true, lastActivityAt: "2026-11-26T08:00:00.000Z", doneFrontierSeq: "12",
}) as unknown as InboxItem;

let triggers: string[] = [];
let posts: Array<{ url: string; requestId: string | undefined }> = [];

function activityChanged(payload: Record<string, unknown>): void {
  const binding = buildMainLayoutSocketBindings(
    { connected: true, emit: () => undefined, on: () => undefined, off: () => undefined, onAny: () => undefined, offAny: () => undefined, disconnect: () => undefined, connect: () => undefined },
    (trigger) => { triggers.push(trigger); },
    async () => undefined,
    () => undefined,
    () => undefined,
  ).find((candidate) => candidate.event === ACTIVITY_CHANGED_EVENT);
  assert.ok(binding);
  binding.handler({ serverId: SERVER, source: "object", ...payload });
}

/** The server: announces activity:changed to the writer's room with its request id, then answers. */
function serveWrites() {
  api.post = (async (url: string, _body?: unknown, config?: { headers?: Record<string, string> }) => {
    const requestId = config?.headers?.[ACTIVITY_CLIENT_REQUEST_ID_HEADER];
    posts.push({ url, requestId });
    if (url.startsWith("/objects/activity/") || url === "/channels/inbox/read-all") activityChanged({ cause: "x", ...(requestId ? { requestId } : {}) });
    return { data: { ok: true }, headers: {} };
  }) as typeof api.post;
}

function reset() {
  cancelInboxBackgroundRefresh();
  triggerServerReset();
  resetOwnActivityRequestsForTests();
  useServerStore.setState({ current: { id: SERVER, slug: "s" } as never, serverEpoch: 1 } as never);
  useInboxStore.setState({
    items: [objectRow()], groups: [], filter: "all", channelFilterId: null, scope: null, sortDirection: "desc", searchQuery: "",
    loading: false, loadingMore: false, hasMore: false, loaded: true, totalCount: 0, allCount: 0,
    totalUnreadCount: 0, activeUnreadCount: 0, objectCount: 1, objectUnreadCount: 1, objectMentionUnreadCount: 0,
    hasAcceptedWindow: true, savedWindow: false,
  });
  triggers = [];
  posts = [];
  api.get = (async () => ({ data: { items: [], totalCount: 0, totalUnreadCount: 0, activeUnreadCount: 0, hasMore: false }, headers: {} })) as typeof api.get;
  serveWrites();
}

function restore() {
  api.get = originalGet;
  api.post = originalPost;
  cancelInboxBackgroundRefresh();
  resetOwnActivityRequestsForTests();
}

test("the echo of this tab's own object read and Done reads nothing; each write sends its own request id", async () => {
  reset();
  try {
    await useInboxStore.getState().markRead(objectRow());
    await useInboxStore.getState().markDone(useInboxStore.getState().items[0] ?? objectRow());
    assert.equal(posts.length, 2);
    assert.ok(posts.every((post) => typeof post.requestId === "string" && post.requestId.length > 0), "a request id on each write");
    assert.notEqual(posts[0]!.requestId, posts[1]!.requestId, "a fresh one each");
    assert.deepEqual(triggers, [], "their echoes did not re-read the list");
  } finally { restore(); }
});

test("Mark all read sends a request id and its echo reads nothing", async () => {
  reset();
  try {
    await useInboxStore.getState().markAllRead();
    const readAll = posts.find((post) => post.url === "/channels/inbox/read-all");
    assert.ok(readAll?.requestId);
    assert.deepEqual(triggers, []);
  } finally { restore(); }
});

test("any other activity:changed re-reads as before: none, another tab's id, an older server's frame, the same id twice", async () => {
  reset();
  try {
    activityChanged({ cause: "event" });
    activityChanged({ requestId: "another-tab-1" });
    activityChanged({});
    const own = ownActivityRequestHeader()[ACTIVITY_CLIENT_REQUEST_ID_HEADER]!;
    activityChanged({ requestId: own });
    activityChanged({ requestId: own });
    assert.deepEqual(triggers, ["activity_changed", "activity_changed", "activity_changed", "activity_changed"], "only the first frame with this tab's id is skipped");
    assert.equal(takeOwnActivityRequest(own), false);
  } finally { restore(); }
});
