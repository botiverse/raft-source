import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { HEARTBEAT_SCOPES_SET_EVENT, type HeartbeatPayload } from "@botiverse/raft-shared";

import {
  attachHeartbeatScopesHandler,
  HEARTBEAT_SCOPES_MAX_UPDATES_PER_MINUTE,
  type HeartbeatScopesSocket,
} from "./heartbeatScopes";

function createFakeSocket(): {
  socket: HeartbeatScopesSocket;
  emitted: HeartbeatPayload[];
  fire: (event: string, body: unknown) => void;
} {
  const handlers = new Map<string, Array<(body: unknown) => void>>();
  const emitted: HeartbeatPayload[] = [];
  const socket: HeartbeatScopesSocket = {
    connected: true,
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    emit(event, payload) {
      if (event === "heartbeat") emitted.push(payload);
    },
  };
  return {
    socket,
    emitted,
    fire(event, body) {
      for (const h of handlers.get(event) ?? []) h(body);
    },
  };
}

async function settle() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

describe("attachHeartbeatScopesHandler", () => {
  test("drops unauthorized scopes, includes authorized scopeSeqs on heartbeat without touching DB on tick, and seeds cold misses once", async () => {
    const { socket, emitted, fire } = createFakeSocket();
    const cache = new Map<string, number>([["ch-warm", 42]]);
    let dbReads = 0;
    let redisReads = 0;

    const controller = attachHeartbeatScopesHandler(socket, {
      serverId: "srv-1",
      getMaxSeq: () => 500,
      getChannelMaxSeqs: async (_serverId, ids) => {
        redisReads += 1;
        const out: Record<string, number> = {};
        for (const id of ids) {
          const val = cache.get(id);
          if (val !== undefined) out[id] = val;
        }
        return out;
      },
      authorizeScope: async (channelId) => {
        if (channelId === "ch-secret") return null;
        if (channelId === "ch-joint") return { channelId: "ch-joint", storageChannelId: "canon-joint" };
        return { channelId, storageChannelId: channelId };
      },
      readChannelMaxSeqFromDb: async (storageChannelId) => {
        dbReads += 1;
        return storageChannelId === "canon-joint" ? 88 : 10;
      },
      seedChannelMaxSeq: (_serverId, channelId, seq) => {
        cache.set(channelId, seq);
      },
      now: () => 1234,
    });

    // Before scopes registered: heartbeat has no scopeSeqs and does not call Redis.
    await controller.emitHeartbeat();
    assert.deepEqual(emitted, [{ seq: 500, ts: 1234 }]);
    assert.equal(redisReads, 0);

    // Register warm + cold joint + unauthorized secret channel.
    fire(HEARTBEAT_SCOPES_SET_EVENT, { channelIds: ["ch-warm", "ch-joint", "ch-secret"] });
    await settle();

    assert.deepEqual(controller.getVisibleScopes(), ["ch-warm", "ch-joint"]);
    assert.equal(dbReads, 1, "only cold authorized scope queried DB once on registration");

    // Heartbeat emits per-scope seqs with zero additional DB reads.
    const dbReadsBeforeTick = dbReads;
    await controller.emitHeartbeat();
    assert.equal(dbReads, dbReadsBeforeTick, "heartbeat tick never queries DB");
    assert.deepEqual(emitted.at(-1), {
      seq: 500,
      ts: 1234,
      scopeSeqs: { "ch-warm": 42, "ch-joint": 88 },
    });

    controller.dispose();
  });

  test("omits scopeSeqs when Redis fails so client falls back safely to server-wide seq", async () => {
    const { socket, emitted, fire } = createFakeSocket();
    const controller = attachHeartbeatScopesHandler(socket, {
      serverId: "srv-1",
      getMaxSeq: () => 777,
      getChannelMaxSeqs: async () => null,
      authorizeScope: async (channelId) => ({ channelId, storageChannelId: channelId }),
      readChannelMaxSeqFromDb: async () => 10,
      seedChannelMaxSeq: () => undefined,
      now: () => 5678,
    });

    fire(HEARTBEAT_SCOPES_SET_EVENT, { channelIds: ["ch-1"] });
    await settle();
    await controller.emitHeartbeat();

    assert.deepEqual(emitted.at(-1), { seq: 777, ts: 5678 });
    assert.equal("scopeSeqs" in emitted.at(-1)!, false);
    controller.dispose();
  });

  test("ignores stale out-of-order scope authorization responses", async () => {
    const { socket, fire } = createFakeSocket();
    let resolveSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => { resolveSlow = resolve; });

    const controller = attachHeartbeatScopesHandler(socket, {
      serverId: "srv-1",
      getMaxSeq: () => 100,
      getChannelMaxSeqs: async () => ({}),
      authorizeScope: async (channelId) => {
        if (channelId === "ch-old") await slowGate;
        return { channelId, storageChannelId: channelId };
      },
      readChannelMaxSeqFromDb: async () => 0,
      seedChannelMaxSeq: () => undefined,
    });

    fire(HEARTBEAT_SCOPES_SET_EVENT, { channelIds: ["ch-old"] });
    fire(HEARTBEAT_SCOPES_SET_EVENT, { channelIds: ["ch-new"] });
    await settle();
    assert.deepEqual(controller.getVisibleScopes(), ["ch-new"]);

    resolveSlow();
    await settle();
    assert.deepEqual(controller.getVisibleScopes(), ["ch-new"], "stale auth response must not clobber newer scopes");
    controller.dispose();
  });

  test("rate-limits excessive heartbeat:scopes updates per socket to protect DB authorization", async () => {
    const { socket, fire } = createFakeSocket();
    let clock = 10_000;
    let authCalls = 0;

    const controller = attachHeartbeatScopesHandler(socket, {
      serverId: "srv-1",
      getMaxSeq: () => 100,
      getChannelMaxSeqs: async () => ({}),
      authorizeScope: async (channelId) => {
        authCalls += 1;
        return { channelId, storageChannelId: channelId };
      },
      readChannelMaxSeqFromDb: async () => 0,
      seedChannelMaxSeq: () => undefined,
      now: () => clock,
    });

    for (let i = 0; i < HEARTBEAT_SCOPES_MAX_UPDATES_PER_MINUTE + 5; i += 1) {
      fire(HEARTBEAT_SCOPES_SET_EVENT, { channelIds: [`ch-${i}`] });
    }
    await settle();
    assert.equal(authCalls, HEARTBEAT_SCOPES_MAX_UPDATES_PER_MINUTE, "updates past per-minute cap are dropped before auth");

    // Once the 60s window slides, updates resume.
    clock += 60_001;
    fire(HEARTBEAT_SCOPES_SET_EVENT, { channelIds: ["ch-after-window"] });
    await settle();
    assert.deepEqual(controller.getVisibleScopes(), ["ch-after-window"]);
    controller.dispose();
  });

  test("emits plain heartbeat on time when getChannelMaxSeqs hangs and never stalls subsequent ticks", async () => {
    const { socket, emitted, fire } = createFakeSocket();
    let getCalls = 0;
    let clock = 1000;

    const controller = attachHeartbeatScopesHandler(socket, {
      serverId: "srv-1",
      getMaxSeq: () => 900,
      getChannelMaxSeqs: async () => {
        getCalls += 1;
        // First call during registration returns warm map; heartbeat calls hang forever.
        if (getCalls === 1) return { "ch-1": 10 };
        return new Promise<Record<string, number> | null>(() => {});
      },
      authorizeScope: async (channelId) => ({ channelId, storageChannelId: channelId }),
      readChannelMaxSeqFromDb: async () => 10,
      seedChannelMaxSeq: () => undefined,
      now: () => clock,
      scopeReadTimeoutMs: 20,
    });

    fire(HEARTBEAT_SCOPES_SET_EVENT, { channelIds: ["ch-1"] });
    await settle();
    assert.deepEqual(controller.getVisibleScopes(), ["ch-1"]);

    // First heartbeat: Redis read hangs, so timeout fires and plain heartbeat is emitted on time.
    clock = 2000;
    await controller.emitHeartbeat();
    assert.deepEqual(emitted, [{ seq: 900, ts: 2000 }]);
    assert.equal("scopeSeqs" in emitted[0]!, false);
    assert.equal(getCalls, 2);

    // Second heartbeat while first Redis read is STILL stuck: emits immediately without piling up another Redis call.
    clock = 3000;
    await controller.emitHeartbeat();
    assert.deepEqual(emitted, [
      { seq: 900, ts: 2000 },
      { seq: 900, ts: 3000 },
    ]);
    assert.equal(getCalls, 2, "must not start overlapping Redis reads while one is hung");

    controller.dispose();
  });
});
