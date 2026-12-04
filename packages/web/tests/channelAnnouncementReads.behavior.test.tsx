// When the channel announcement strip reads GET /channels/:id/announcement
// (store/channelAnnouncementStore.ts useChannelAnnouncement): on events only.
// Opening reads (not again within 30 s of an applied answer); a channel row
// reads only when the announcement it names isn't the one the store holds; a
// change while a read is in flight reads once more after it; a reconnect reads
// the shown channel; no timer; the page becoming visible or a server-wide
// summary invalidation reads only when the last read is older than 5 minutes;
// an invalidation of its own Artifact reads at once.
// The real hook and stores, the API spied, fake timers.
import assert from "node:assert/strict";
import { afterEach, beforeEach, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { CHANNEL_ANNOUNCEMENT_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";

const { default: api } = await import("../src/api/client");
const { useServerStore } = await import("../src/store/serverStore");
const { useChannelStore } = await import("../src/store/channelStore");
const { resetServerFeatureFlagsForTests, setServerFeatureFlagForTests } = await import("../src/store/serverFeatureFlags");
const { invalidateObjectSummaries, invalidateObjectSummary } = await import("../src/objects/objectSummaryLoader");
const {
  CHANNEL_ANNOUNCEMENT_OPEN_FRESH_MS,
  CHANNEL_ANNOUNCEMENT_STALE_MS,
  resetChannelAnnouncements,
  useChannelAnnouncement,
  useChannelAnnouncementPending,
  setChannelAnnouncement,
  useChannelAnnouncementUnavailable,
} = await import("../src/store/channelAnnouncementStore");

const CHANNEL = "channel-1";
const ARTIFACT = "pt_announcement";
const OTHER = "pt_other";
let reads = 0;
/** What the server answers: the announcement's Artifact id, null for none. */
let serverHas: string | null = ARTIFACT;
/** When set, each read waits for `release()` (a read in flight). */
let gated = false;
let waiting: Array<() => void> = [];
let visibility: DocumentVisibilityState = "visible";

const listRow = (extra: Record<string, unknown> = {}) => ({ id: CHANNEL, serverId: "server-1", name: "general", type: "channel", joined: true, description: null, createdAt: "2026-11-01T00:00:00.000Z", ...extra });
const answer = (artifactId: string | null) => (artifactId
  ? { artifactId, title: "Rules", version: 1, updatedAt: "2026-11-22T09:00:00.000Z", updatedBy: { type: "user", id: "u", name: null }, note: null, seen: true }
  : null);

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

/** A `channel:updated` (or single-row read) merged into the stored row. */
async function patch(extra: Record<string, unknown>) {
  await act(async () => {
    useChannelStore.getState().applyChannelPatch(listRow(extra) as never);
  });
  await flush();
}

/** A list reload (GET /channels): the row replaced, no announcement field. */
async function listReload(extra: Record<string, unknown> = {}) {
  await act(async () => {
    useChannelStore.setState({ channels: [listRow(extra)] as never });
  });
  await flush();
}

async function release() {
  const pending = waiting;
  waiting = [];
  for (const resolve of pending) resolve();
  await flush();
}

async function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  await act(async () => {
    document.dispatchEvent(new window.Event("visibilitychange"));
  });
  await flush();
}

async function mount() {
  const hook = renderHook(() => useChannelAnnouncement(CHANNEL, "channel"));
  await flush();
  return hook;
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-11-22T10:00:00.000Z") });
  reads = 0;
  serverHas = ARTIFACT;
  gated = false;
  waiting = [];
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  useServerStore.setState({ current: { id: "server-1" } as never });
  setServerFeatureFlagForTests("server-1", CHANNEL_ANNOUNCEMENT_FEATURE_FLAG_KEY, true);
  useChannelStore.setState({ channels: [listRow()] as never, dmChannels: [], loungeChannels: [] } as never);
  vi.spyOn(api, "get").mockImplementation(async (path: string) => {
    assert.equal(path, `/channels/${CHANNEL}/announcement`);
    reads += 1;
    // The server answers as of when it was asked.
    const asked = serverHas;
    if (gated) await new Promise<void>((resolve) => waiting.push(resolve));
    return { data: { announcement: answer(asked) } } as never;
  });
});

afterEach(() => {
  cleanup();
  resetChannelAnnouncements();
  resetServerFeatureFlagsForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("opening reads once; reopening within 30 s doesn't, after it does", async () => {
  const first = await mount();
  assert.equal(reads, 1);
  assert.equal(first.result.current?.artifactId, ARTIFACT);
  first.unmount();
  await mount();
  assert.equal(reads, 1, "reopened within 30 s");
  cleanup();
  await flush(CHANNEL_ANNOUNCEMENT_OPEN_FRESH_MS);
  await mount();
  assert.equal(reads, 2);
});

test("opened on a list row, the first channel:updated naming a new announcement reads (someone else set it)", async () => {
  serverHas = null;
  const hook = await mount();
  assert.equal(reads, 1);
  assert.equal(hook.result.current, null);
  serverHas = ARTIFACT;
  await patch({ announcementArtifactId: ARTIFACT });
  assert.equal(reads, 2);
  assert.equal(hook.result.current?.artifactId, ARTIFACT);
});

test("a row change that doesn't touch the announcement doesn't read; a change of the announcement it names does", async () => {
  await mount();
  assert.equal(reads, 1);
  await patch({ lastActivityAt: "2026-11-22T10:00:01.000Z", unreadCount: 3 });
  await patch({ lastActivityAt: "2026-11-22T10:00:02.000Z", unreadCount: 4 });
  assert.equal(reads, 1, "messages / unread / activity");
  // A rename's channel:updated names the announcement the store holds.
  await patch({ name: "renamed", announcementArtifactId: ARTIFACT });
  assert.equal(reads, 1);
  // A list reload names nothing; the same id again matches what is held.
  await listReload({ name: "renamed" });
  await patch({ name: "renamed", announcementArtifactId: ARTIFACT });
  assert.equal(reads, 1);
  // Removed.
  serverHas = null;
  await patch({ name: "renamed", announcementArtifactId: null });
  assert.equal(reads, 2);
  await patch({ name: "renamed", announcementArtifactId: null, unreadCount: 9 });
  assert.equal(reads, 2);
});

test("reopened within 30 s after a removal landed while closed: reads", async () => {
  const first = await mount();
  assert.equal(reads, 1);
  first.unmount();
  serverHas = null;
  await patch({ announcementArtifactId: null });
  assert.equal(reads, 1, "not shown: nothing reads");
  const again = await mount();
  assert.equal(reads, 2);
  assert.equal(again.result.current, null);
});

test("a single-row read's announcement wins over an older announcementArtifactId on the row", async () => {
  await mount();
  await patch({ announcementArtifactId: ARTIFACT });
  assert.equal(reads, 1);
  serverHas = OTHER;
  await patch({ announcement: answer(OTHER) });
  assert.equal(reads, 2);
  const row = useChannelStore.getState().channels[0] as { announcementArtifactId?: unknown };
  assert.equal(row.announcementArtifactId, undefined, "one field per row");
});

test("a change while a read is in flight reads once more after it", async () => {
  gated = true;
  serverHas = null;
  const hook = await mount();
  assert.equal(reads, 1);
  // Set while the open read is in flight: its answer predates it.
  serverHas = ARTIFACT;
  await patch({ announcementArtifactId: ARTIFACT });
  await patch({ announcementArtifactId: ARTIFACT, unreadCount: 2 });
  assert.equal(reads, 1, "shares the read in flight");
  await release();
  assert.equal(reads, 2, "one more after it");
  await release();
  assert.equal(hook.result.current?.artifactId, ARTIFACT);
  assert.equal(reads, 2);
});

test("a reconnect (socketBridge's reconnect invalidation) reads the shown channel once, however recent the last read; a channel no longer shown, never", async () => {
  const hook = await mount();
  assert.equal(reads, 1);
  serverHas = OTHER;
  await act(async () => invalidateObjectSummaries({ reason: "reconnect" }));
  await flush();
  assert.equal(reads, 2);
  assert.equal(hook.result.current?.artifactId, OTHER);
  hook.unmount();
  await act(async () => invalidateObjectSummaries({ reason: "reconnect" }));
  await flush();
  assert.equal(reads, 2);
});

test("an answer dropped by a server reset doesn't count as read: reopening within 30 s reads", async () => {
  gated = true;
  const first = await mount();
  assert.equal(reads, 1);
  first.unmount();
  await act(async () => {
    resetChannelAnnouncements();
  });
  await release();
  gated = false;
  const again = await mount();
  assert.equal(reads, 2);
  assert.equal(again.result.current?.artifactId, ARTIFACT);
});

test("no read while idle: no timer", async () => {
  await mount();
  assert.equal(reads, 1);
  await flush(60_000);
  await flush(10 * 60_000);
  assert.equal(reads, 1);
});

test("becoming visible within 5 minutes of the last read doesn't read; after 5 minutes it does", async () => {
  await mount();
  assert.equal(reads, 1);
  await setVisibility("hidden");
  await flush(60_000);
  await setVisibility("visible");
  assert.equal(reads, 1, "back after a minute");
  await setVisibility("hidden");
  await flush(CHANNEL_ANNOUNCEMENT_STALE_MS);
  assert.equal(reads, 1, "nothing while hidden");
  await setVisibility("visible");
  assert.equal(reads, 2, "back after more than 5 minutes");
});

test("an invalidation of its own Artifact reads at once; of another Artifact, never", async () => {
  await mount();
  assert.equal(reads, 1);
  await act(async () => invalidateObjectSummary("artifact", OTHER));
  await flush();
  assert.equal(reads, 1);
  await act(async () => invalidateObjectSummary("artifact", ARTIFACT));
  await flush();
  assert.equal(reads, 2);
  await act(async () => invalidateObjectSummary("artifact", ARTIFACT));
  await flush();
  assert.equal(reads, 3, "each one, however recent the last read");
});

test("a server-wide invalidation (activity:changed, no id) reads at most once per 5 minutes", async () => {
  await mount();
  assert.equal(reads, 1);
  await act(async () => invalidateObjectSummaries({ serverId: "server-1" }));
  await flush(60_000);
  await act(async () => invalidateObjectSummaries({ serverId: "server-1" }));
  await flush();
  assert.equal(reads, 1, "within 5 minutes of the last read");
  await flush(CHANNEL_ANNOUNCEMENT_STALE_MS);
  await act(async () => invalidateObjectSummaries({ serverId: "server-1" }));
  await flush();
  assert.equal(reads, 2);
  await act(async () => invalidateObjectSummaries({ serverId: "server-1" }));
  await flush();
  assert.equal(reads, 2);
  await act(async () => invalidateObjectSummaries({ serverId: "server-2" }));
  await flush(CHANNEL_ANNOUNCEMENT_STALE_MS);
  assert.equal(reads, 2, "another server's");
});

test("an answer saying a joint can't have one (a sharing server has it off) is held beside it, and the next answer without it clears it", async () => {
  let reason: string | undefined = "joint_server_off";
  vi.spyOn(api, "get").mockImplementation(async () => {
    reads += 1;
    return { data: { announcement: null, ...(reason ? { announcementUnavailable: reason } : {}) } } as never;
  });
  const hook = renderHook(() => ({ announcement: useChannelAnnouncement(CHANNEL, "joint"), unavailable: useChannelAnnouncementUnavailable(CHANNEL, "joint") }));
  await flush();
  assert.equal(reads, 1);
  assert.equal(hook.result.current.announcement, null);
  assert.equal(hook.result.current.unavailable, "joint_server_off");

  reason = undefined;
  await act(async () => {
    invalidateObjectSummaries({ reason: "reconnect" });
  });
  await flush();
  assert.equal(reads, 2);
  assert.equal(hook.result.current.unavailable, undefined, "cleared once every side has it on");
});

test("a pin refused as disabled (a sharing server turned it off since the last read) reads again, so the reason shows", async () => {
  let reason: string | undefined;
  vi.spyOn(api, "get").mockImplementation(async () => {
    reads += 1;
    return { data: { announcement: null, ...(reason ? { announcementUnavailable: reason } : {}) } } as never;
  });
  vi.spyOn(api, "patch").mockImplementation(async () => {
    reason = "joint_server_off";
    throw Object.assign(new Error("Request failed with status code 403"), { response: { status: 403, data: { code: "channel_announcement_disabled" } } });
  });
  const hook = renderHook(() => useChannelAnnouncementUnavailable(CHANNEL, "joint"));
  renderHook(() => useChannelAnnouncement(CHANNEL, "joint"));
  await flush();
  assert.equal(reads, 1);
  assert.equal(hook.result.current, undefined);

  let refused: unknown = null;
  await act(async () => {
    await setChannelAnnouncement(CHANNEL, ARTIFACT).catch((error: unknown) => { refused = error; });
  });
  await flush();
  assert.equal((refused as { response?: { data?: { code?: string } } } | null)?.response?.data?.code, "channel_announcement_disabled", "the refusal still reaches the dialog");
  assert.equal(reads, 2, "read again at once");
  assert.equal(hook.result.current, "joint_server_off");
});

test("useChannelAnnouncementPending reserves space only for pinned channels/DMs before first load, clears on data/null/error, retries silently after error, and excludes threads/lounges/flag-off", async () => {
  const DM = "dm-1";
  useChannelStore.setState({
    channels: [
      listRow({ id: "pinned-ch", hasAnnouncement: true }),
      listRow({ id: "stale-pin-ch", hasAnnouncement: true }),
      listRow({ id: "unpinned-ch", hasAnnouncement: false }),
      listRow({ id: "thread-1", type: "thread", hasAnnouncement: true }),
    ] as never,
    dmChannels: [
      listRow({ id: DM, type: "dm", hasAnnouncement: true }),
    ] as never,
    loungeChannels: [
      listRow({ id: "lounge-1", type: "channel", loungeAgentId: "agent-1", hasAnnouncement: true }),
    ] as never,
  } as never);

  // Unpinned channel, thread, and agent lounge never reserve space.
  for (const [id, type] of [["unpinned-ch", "channel"], ["thread-1", "thread"], ["lounge-1", "channel"]] as const) {
    const h = renderHook(() => useChannelAnnouncementPending(id, type));
    assert.equal(h.result.current, false, `${id} should not reserve`);
    h.unmount();
  }

  // Pinned DM reserves space from frame 0 while its first read is in flight, then clears once loaded (and stays false on cached reopen).
  gated = true;
  let failPinnedCh = true;
  vi.spyOn(api, "get").mockImplementation(async (path: string) => {
    reads += 1;
    if (path === `/channels/${DM}/announcement`) {
      if (gated) await new Promise<void>((resolve) => waiting.push(resolve));
      return { data: { announcement: answer(ARTIFACT) } } as never;
    }
    if (path === "/channels/stale-pin-ch/announcement") {
      if (gated) await new Promise<void>((resolve) => waiting.push(resolve));
      return { data: { announcement: null } } as never;
    }
    if (path === "/channels/pinned-ch/announcement") {
      if (gated) await new Promise<void>((resolve) => waiting.push(resolve));
      if (failPinnedCh) throw new Error("network down");
      return { data: { announcement: answer(ARTIFACT) } } as never;
    }
    return { data: { announcement: null } } as never;
  });

  const dmHook = renderHook(() => ({
    announcement: useChannelAnnouncement(DM, "dm"),
    pending: useChannelAnnouncementPending(DM, "dm"),
  }));
  assert.equal(dmHook.result.current.pending, true, "reserved on frame 0 before effect settles");
  assert.equal(dmHook.result.current.announcement, undefined);
  await release();
  assert.equal(dmHook.result.current.pending, false, "clears once loaded");
  assert.equal(dmHook.result.current.announcement?.artifactId, ARTIFACT);
  dmHook.unmount();

  const dmReopen = renderHook(() => useChannelAnnouncementPending(DM, "dm"));
  assert.equal(dmReopen.result.current, false, "cached reopen does not show placeholder");
  dmReopen.unmount();

  // Stale pin hint resolving to null collapses placeholder cleanly.
  const stale = renderHook(() => ({
    announcement: useChannelAnnouncement("stale-pin-ch", "channel"),
    pending: useChannelAnnouncementPending("stale-pin-ch", "channel"),
  }));
  assert.equal(stale.result.current.pending, true);
  await release();
  assert.equal(stale.result.current.pending, false, "resolved null collapses placeholder");
  assert.equal(stale.result.current.announcement, null);
  stale.unmount();

  // Initial read failure collapses placeholder; subsequent retry runs silently without bouncing pending back to true.
  const failing = renderHook(() => ({
    announcement: useChannelAnnouncement("pinned-ch", "channel"),
    pending: useChannelAnnouncementPending("pinned-ch", "channel"),
  }));
  assert.equal(failing.result.current.pending, true);
  await release();
  assert.equal(failing.result.current.pending, false, "error collapses placeholder");

  failPinnedCh = false;
  await act(async () => invalidateObjectSummaries({ reason: "reconnect" }));
  assert.equal(failing.result.current.pending, false, "retry after failure stays silent (no 41px layout bounce)");
  await release();
  assert.equal(failing.result.current.pending, false);
  assert.equal(failing.result.current.announcement?.artifactId, ARTIFACT);
  failing.unmount();

  // Feature flag off never reserves space.
  setServerFeatureFlagForTests("server-1", CHANNEL_ANNOUNCEMENT_FEATURE_FLAG_KEY, false);
  resetChannelAnnouncements();
  const flagOff = renderHook(() => useChannelAnnouncementPending(DM, "dm"));
  assert.equal(flagOff.result.current, false);
});
