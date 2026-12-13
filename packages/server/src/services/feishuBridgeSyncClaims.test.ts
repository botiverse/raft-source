// The Feishu member sync's cross-replica locks (F4b follow-up; Tenny #72
// de52675d, peng #73): a lock is given back only by its holder's token
// (compare and delete), so a holder that stalled past the lock's expiry never
// deletes the lock another replica has taken since. In memory, against a
// Redis double, and against a real Redis when FEISHU_SYNC_CLAIMS_REDIS_URL is
// set (local proof of the Lua script; not wired in CI).
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

import Redis from "ioredis";
import { afterEach, test, vi } from "vitest";

import * as redis from "../redis";
import { createFeishuSyncClaims } from "./feishuBridgeSyncClaims";

const REAL_REDIS_URL = process.env.FEISHU_SYNC_CLAIMS_REDIS_URL;

let restore: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const undo of restore.reverse()) await undo();
  restore = [];
});

function useRedis(client: unknown) {
  const spies = [
    vi.spyOn(redis, "isRedisAvailable").mockReturnValue(true),
    vi.spyOn(redis, "getBoundedRedis").mockReturnValue(client as ReturnType<typeof redis.getBoundedRedis>),
  ];
  restore.push(() => spies.forEach((spy) => spy.mockRestore()));
}

/** A Redis double: SET EX NX, and the unlock script run as Redis would (GET equal to the token, then DEL). */
function redisDouble(options: { failing?: boolean } = {}) {
  const keys = new Map<string, { value: string; untilMs: number }>();
  const calls: string[] = [];
  const live = (key: string) => {
    const entry = keys.get(key);
    if (entry && entry.untilMs <= Date.now()) keys.delete(key);
    return keys.get(key);
  };
  return {
    keys,
    calls,
    async set(key: string, value: string, _ex: "EX", seconds: number, nx?: "NX") {
      if (options.failing) throw new Error("redis down");
      if (nx && live(key)) return null;
      keys.set(key, { value, untilMs: Date.now() + seconds * 1000 });
      return "OK";
    },
    async eval(script: string, numKeys: number, key: string, token: string) {
      if (options.failing) throw new Error("redis down");
      calls.push(`eval ${numKeys} ${key}`);
      assert.match(script, /GET.*==\s*ARGV\[1\].*DEL/su);
      if (live(key)?.value !== token) return 0;
      keys.delete(key);
      return 1;
    },
    async del() {
      throw new Error("an unconditional DEL must not be used to give a lock back");
    },
  };
}

test("memory: a lock is given back by its holder's token only; an expired holder cannot delete the next holder's lock", async () => {
  let nowMs = 1_000_000;
  const claims = createFeishuSyncClaims({ nowMs: () => nowMs });
  const first = await claims.lock("k", 45);
  assert.equal(first.kind, "locked");
  assert.deepEqual(await claims.lock("k", 45), { kind: "held" });
  await claims.unlock("k", "someone-else");
  assert.deepEqual(await claims.lock("k", 45), { kind: "held" }, "a wrong token gives nothing back");
  nowMs += 46_000; // the first holder stalls past its expiry
  const second = await claims.lock("k", 45);
  assert.equal(second.kind, "locked");
  if (first.kind !== "locked" || second.kind !== "locked") return;
  assert.notEqual(first.token, second.token);
  await claims.unlock("k", first.token);
  assert.deepEqual(await claims.lock("k", 45), { kind: "held" }, "the stalled holder did not delete the new lock");
  await claims.unlock("k", second.token);
  assert.equal((await claims.lock("k", 45)).kind, "locked", "the holder gives it back");
});

test("Redis: the lock is SET NX with a random token and given back only through the compare-and-delete script; a Redis error is `unavailable`", async () => {
  const double = redisDouble();
  useRedis(double);
  const claims = createFeishuSyncClaims();
  const first = await claims.lock("feishu-bridge:chat-read:b:1:1", 45);
  assert.equal(first.kind, "locked");
  if (first.kind !== "locked") return;
  assert.equal(double.keys.get("feishu-bridge:chat-read:b:1:1")!.value, first.token);
  // Expired, then taken by another replica.
  double.keys.set("feishu-bridge:chat-read:b:1:1", { value: "other-replica", untilMs: Date.now() + 45_000 });
  await claims.unlock("feishu-bridge:chat-read:b:1:1", first.token);
  assert.equal(double.keys.get("feishu-bridge:chat-read:b:1:1")?.value, "other-replica");
  assert.deepEqual(double.calls, ["eval 1 feishu-bridge:chat-read:b:1:1"]);

  restore.pop()!();
  useRedis(redisDouble({ failing: true }));
  assert.deepEqual(await createFeishuSyncClaims().lock("k", 45), { kind: "unavailable" });
  await createFeishuSyncClaims().unlock("k", "t"); // best effort: no throw
});

test.skipIf(!REAL_REDIS_URL)("real Redis: an old holder expires, a new holder takes the lock, the old holder's unlock leaves it; the new holder's unlock frees it", async () => {
  const client = new Redis(REAL_REDIS_URL!, { maxRetriesPerRequest: 0 });
  restore.push(async () => { await client.quit(); });
  useRedis(client);
  const key = `feishu-bridge:test:${Date.now()}`;
  const claims = createFeishuSyncClaims();
  const old = await claims.lock(key, 1);
  assert.equal(old.kind, "locked");
  await sleep(1_200); // the old holder stalls past its expiry
  const next = await claims.lock(key, 45);
  assert.equal(next.kind, "locked");
  if (old.kind !== "locked" || next.kind !== "locked") return;
  await claims.unlock(key, old.token);
  assert.equal(await client.get(key), next.token, "the old holder's unlock did not delete the new lock");
  assert.deepEqual(await claims.lock(key, 45), { kind: "held" });
  await claims.unlock(key, next.token);
  assert.equal(await client.get(key), null);
});
