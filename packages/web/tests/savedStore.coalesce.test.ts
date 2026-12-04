import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";
import api from "../src/api/client";
import { triggerServerReset } from "../src/store/serverResetRegistry";
import { useSavedStore } from "../src/store/savedStore";

describe("savedStore loadSaved coalescing and freshness", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    triggerServerReset();
  });

  test("coalesces concurrent identical loadSaved calls instead of discarding the boot preload", async () => {
    let resolveFirst!: (value: { data: { saved: unknown[]; hasMore: boolean; total: number } }) => void;
    const getSpy = vi.spyOn(api, "get").mockImplementation(
      () => new Promise((resolve) => { resolveFirst = resolve; }) as never,
    );

    const preloadPromise = useSavedStore.getState().loadSaved();
    const mountPromise = useSavedStore.getState().loadSaved({
      query: "",
      sortDirection: "desc",
      skipIfFreshMs: 5_000,
    });

    assert.equal(getSpy.mock.calls.length, 1, "mount joins the in-flight preload rather than firing a second GET");
    resolveFirst({
      data: {
        saved: [{ messageId: "m1", channelId: "c1", channelName: "general", channelType: "channel", content: "hi", senderType: "human", senderId: "u1", senderName: "Alice", senderAvatarUrl: null, createdAt: "2026-11-24T00:00:00Z", savedAt: "2026-11-24T00:00:00Z", parentChannelId: null, parentChannelName: null, parentChannelType: null, parentMessageId: null }],
        hasMore: false,
        total: 1,
      },
    });
    const [ok1, ok2] = await Promise.all([preloadPromise, mountPromise]);
    assert.equal(ok1, true);
    assert.equal(ok2, true);
    assert.equal(useSavedStore.getState().loaded, true);
    assert.equal(useSavedStore.getState().saved.length, 1);

    // A mount right after preload completes skips redundant refetch within skipIfFreshMs.
    const freshOk = await useSavedStore.getState().loadSaved({
      query: "",
      sortDirection: "desc",
      skipIfFreshMs: 5_000,
    });
    assert.equal(freshOk, true);
    assert.equal(getSpy.mock.calls.length, 1);

    // Manual pull-to-refresh (force: true) always hits the network.
    getSpy.mockResolvedValueOnce({ data: { saved: [], hasMore: false, total: 0 } } as never);
    const forcedOk = await useSavedStore.getState().loadSaved({
      query: "",
      sortDirection: "desc",
      force: true,
    });
    assert.equal(forcedOk, true);
    assert.equal(getSpy.mock.calls.length, 2);
  });

  test("saveMessage/unsaveMessage invalidates freshness so a subsequent /saved mount fetches fresh", async () => {
    const getSpy = vi.spyOn(api, "get").mockResolvedValue({ data: { saved: [], hasMore: false, total: 0 } } as never);
    vi.spyOn(api, "delete").mockResolvedValue({ data: {} } as never);

    await useSavedStore.getState().loadSaved();
    assert.equal(getSpy.mock.calls.length, 1);

    await useSavedStore.getState().unsaveMessage("m1");
    await useSavedStore.getState().loadSaved({
      query: "",
      sortDirection: "desc",
      skipIfFreshMs: 5_000,
    });
    assert.equal(getSpy.mock.calls.length, 2, "freshness cleared after write");
  });
});
