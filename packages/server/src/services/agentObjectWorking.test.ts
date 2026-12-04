import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const announceMock = vi.hoisted(() => vi.fn());
const redisState = vi.hoisted(() => ({
  available: false,
  kv: new Map<string, string>(),
  sets: new Map<string, Set<string>>(),
  onBeforeSetXx: null as null | ((key: string) => void),
}));

const fakeRedis = {
  async get(key: string) {
    return redisState.kv.get(key) ?? null;
  },
  async set(key: string, value: string, ...args: unknown[]) {
    const mode = args.includes("NX") ? "NX" : args.includes("XX") ? "XX" : null;
    if (mode === "NX" && redisState.kv.has(key)) return null;
    if (mode === "XX") {
      redisState.onBeforeSetXx?.(key);
      if (!redisState.kv.has(key)) return null;
    }
    redisState.kv.set(key, value);
    return "OK";
  },
  async del(key: string) {
    const hadKv = redisState.kv.delete(key);
    const hadSet = redisState.sets.delete(key);
    return hadKv || hadSet ? 1 : 0;
  },
  async sadd(key: string, member: string) {
    let set = redisState.sets.get(key);
    if (!set) {
      set = new Set();
      redisState.sets.set(key, set);
    }
    set.add(member);
    return 1;
  },
  async srem(key: string, member: string) {
    return redisState.sets.get(key)?.delete(member) ? 1 : 0;
  },
  async smembers(key: string) {
    return [...(redisState.sets.get(key) ?? [])];
  },
  async expire() {
    return 1;
  },
};

vi.mock("./objectWatchRealtime", () => ({
  announceObjectChanged: announceMock,
}));
vi.mock("../redis", () => ({
  isRedisAvailable: () => redisState.available,
  getRedis: () => {
    if (!redisState.available) throw new Error("Redis unavailable in unit test");
    return fakeRedis;
  },
}));

import {
  AGENT_OBJECT_WORKING_TTL_MS,
  __resetAgentObjectWorkingForTests,
  cancelAgentWorkingObject,
  clearAgentWorkingObject,
  clearAgentWorkingObjects,
  confirmAgentWorkingObject,
  prepareAgentWorkingObject,
  readAgentWorkingObject,
} from "./agentObjectWorking";

for (const mode of ["memory", "redis"] as const) {
  describe(`agentObjectWorking (${mode} store)`, () => {
    beforeEach(() => {
      announceMock.mockReset();
      redisState.available = mode === "redis";
      redisState.kv.clear();
      redisState.sets.clear();
      redisState.onBeforeSetXx = null;
      __resetAgentObjectWorkingForTests();
    });

    afterEach(() => {
      redisState.onBeforeSetXx = null;
      __resetAgentObjectWorkingForTests();
    });

    test("prepare stays invisible with zero pings until confirm; expires past TTL", async () => {
      const now = Date.UTC(2026, 10, 25, 9, 0, 0);
      const prepared = await prepareAgentWorkingObject("artifact", "pt_1", "agent-1", now);

      assert.equal(prepared.ownsPending, true);
      assert.equal(await readAgentWorkingObject("artifact", "pt_1", now), null);
      expect(announceMock).not.toHaveBeenCalled();

      assert.equal(await confirmAgentWorkingObject("artifact", "pt_1", prepared.token, now + 100), true);
      expect(announceMock).toHaveBeenCalledTimes(1);
      expect(announceMock).toHaveBeenCalledWith("artifact", "pt_1", "working");

      const live = await readAgentWorkingObject("artifact", "pt_1", now + 100 + AGENT_OBJECT_WORKING_TTL_MS - 1);
      assert.deepEqual(live, {
        agentId: "agent-1",
        since: new Date(now).toISOString(),
        expiresAt: new Date(now + 100 + AGENT_OBJECT_WORKING_TTL_MS).toISOString(),
      });

      const expired = await readAgentWorkingObject("artifact", "pt_1", now + 100 + AGENT_OBJECT_WORKING_TTL_MS);
      assert.equal(expired, null);
    });

    test("interleaved two comments: second prepare joins first pending token (ownsPending=false), second cancel does not abort first confirm", async () => {
      const now = Date.now();
      const first = await prepareAgentWorkingObject("artifact", "pt_interleaved", "agent-1", now);
      assert.equal(first.ownsPending, true);

      // Second comment arrives while first push is still in flight -> joins first token without overwriting it.
      const second = await prepareAgentWorkingObject("artifact", "pt_interleaved", "agent-1", now + 10);
      assert.equal(second.token, first.token);
      assert.equal(second.ownsPending, false);

      // Second push coalesces into unread item -> returns false -> cancel(second) must NOT delete first's pending token.
      assert.equal(await cancelAgentWorkingObject("artifact", "pt_interleaved", second), false);
      expect(announceMock).not.toHaveBeenCalled();

      // First push finishes and confirms -> agent is shown working!
      assert.equal(await confirmAgentWorkingObject("artifact", "pt_interleaved", first.token, now + 20), true);
      expect(announceMock).toHaveBeenCalledTimes(1);
      expect(announceMock).toHaveBeenCalledWith("artifact", "pt_interleaved", "working");
      assert.equal((await readAgentWorkingObject("artifact", "pt_interleaved", now + 20))?.agentId, "agent-1");
    });

    test("cancel drops an owned pending mark silently with zero pings and never disturbs an already-confirmed mark", async () => {
      const now = Date.now();
      const pending = await prepareAgentWorkingObject("artifact", "pt_offline", "agent-1", now);
      assert.equal(await cancelAgentWorkingObject("artifact", "pt_offline", pending), true);
      assert.equal(await readAgentWorkingObject("artifact", "pt_offline", now), null);
      expect(announceMock).not.toHaveBeenCalled();

      // Already confirmed entry: a second prepare joins with ownsPending=false, and cancel leaves it intact.
      const first = await prepareAgentWorkingObject("artifact", "pt_live", "agent-1", now);
      assert.equal(await confirmAgentWorkingObject("artifact", "pt_live", first.token, now), true);
      announceMock.mockClear();

      const second = await prepareAgentWorkingObject("artifact", "pt_live", "agent-1", now + 50);
      assert.equal(second.ownsPending, false);
      assert.equal(await cancelAgentWorkingObject("artifact", "pt_live", second), false);
      assert.equal((await readAgentWorkingObject("artifact", "pt_live", now + 50))?.agentId, "agent-1");
      expect(announceMock).not.toHaveBeenCalled();
    });

    test("fast reply clearing during in-flight push prevents late confirm from sticking for 5 minutes", async () => {
      const now = Date.now();
      const prepared = await prepareAgentWorkingObject("artifact", "pt_fast", "agent-1", now);

      // Agent replies/clears BEFORE push() finishes and calls confirm().
      assert.equal(await clearAgentWorkingObject("artifact", "pt_fast"), false);
      expect(announceMock).not.toHaveBeenCalled();

      // Late confirm sees token is gone -> no-op, zero pings, not stuck working.
      assert.equal(await confirmAgentWorkingObject("artifact", "pt_fast", prepared.token, now + 5), false);
      assert.equal(await readAgentWorkingObject("artifact", "pt_fast", now + 5), null);
      expect(announceMock).not.toHaveBeenCalled();
    });

    test("clearAgentWorkingObject pings once for a live confirmed entry and clearAgentWorkingObjects clears all for one agent", async () => {
      const now = Date.now();
      for (const [id, agent] of [["pt_1", "agent-1"], ["pt_2", "agent-1"], ["pt_3", "agent-2"]] as const) {
        const p = await prepareAgentWorkingObject("artifact", id, agent, now);
        await confirmAgentWorkingObject("artifact", id, p.token, now);
      }
      announceMock.mockClear();

      assert.equal(await clearAgentWorkingObject("artifact", "pt_1", "agent-other"), false);
      expect(announceMock).not.toHaveBeenCalled();

      assert.equal(await clearAgentWorkingObject("artifact", "pt_1", "agent-1"), true);
      expect(announceMock).toHaveBeenCalledTimes(1);
      expect(announceMock).toHaveBeenCalledWith("artifact", "pt_1", "working");

      // Second clear is a no-op with no spurious ping.
      assert.equal(await clearAgentWorkingObject("artifact", "pt_1"), false);
      expect(announceMock).toHaveBeenCalledTimes(1);

      announceMock.mockClear();
      const cleared = await clearAgentWorkingObjects("agent-1");
      assert.equal(cleared, 1);
      expect(announceMock).toHaveBeenCalledTimes(1);
      expect(announceMock).toHaveBeenCalledWith("artifact", "pt_2", "working");

      assert.equal(await readAgentWorkingObject("artifact", "pt_2", now), null);
      assert.equal((await readAgentWorkingObject("artifact", "pt_3", now))?.agentId, "agent-2");
    });
  });
}

describe("agentObjectWorking (Redis SET XX concurrent-clear guard)", () => {
  beforeEach(() => {
    announceMock.mockReset();
    redisState.available = true;
    redisState.kv.clear();
    redisState.sets.clear();
    redisState.onBeforeSetXx = null;
  });

  test("if clear deletes the key between confirm's GET and SET XX, SET XX refuses to recreate it and emits no ping", async () => {
    const now = Date.now();
    const prepared = await prepareAgentWorkingObject("artifact", "pt_race_xx", "agent-1", now);

    // Simulate clear deleting the key right before SET ... XX runs.
    redisState.onBeforeSetXx = (key) => {
      redisState.kv.delete(key);
    };
    assert.equal(await confirmAgentWorkingObject("artifact", "pt_race_xx", prepared.token, now + 5), false);
    assert.equal(await readAgentWorkingObject("artifact", "pt_race_xx", now + 5), null);
    expect(announceMock).not.toHaveBeenCalled();
  });
});
