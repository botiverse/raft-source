import assert from "node:assert/strict";
import { vi } from "vitest";
import * as redis from "../redis";

/**
 * A Redis double for the counts replicas share, on a clock the test moves:
 * the fixed-window counter's script (services/fixedWindowRateLimit.ts: INCRBY
 * and a TTL on one key), the app.ts limiters' store's
 * (services/sharedRateLimitStore.ts: INCR and a PEXPIRE on one key) and the
 * slots' (services/sharedSlots.ts: leases in a
 * sorted set, ZREM to give one back), and plain string keys with a TTL (GET,
 * SET ... EX, DEL: services/agentScreenService.ts). Every replica of a test
 * talks to it, as to the one Redis; `failing` throws on every call (Redis down),
 * `hanging` never answers a string-key call (Redis stuck); both can be switched
 * on and off later (`mode`). `bounded` also answers for the bounded client
 * (getBoundedRedis), for counters with a deadline: without it such a counter
 * counts in memory, not here.
 */
export function installFakeRedis(initial: { failing?: boolean; hanging?: boolean; bounded?: boolean } = {}) {
  const options = { failing: initial.failing ?? false, hanging: initial.hanging ?? false };
  const never = () => new Promise<never>(() => {});
  const counters = new Map<string, { count: number; expiresAtMs: number }>();
  const leases = new Map<string, Map<string, number>>();
  const strings = new Map<string, { value: string; expiresAtMs: number }>();
  const clock = { now: 0 };
  const client = {
    async eval(script: string, numKeys: number, key: string, ...args: string[]) {
      if (options.failing) throw new Error("redis down");
      assert.equal(numKeys, 1);
      if (/INCRBY/.test(script)) {
        const [windowSeconds = "60", units = "1"] = args;
        let entry = counters.get(key);
        if (entry && entry.expiresAtMs <= clock.now) entry = undefined;
        const next = { count: (entry?.count ?? 0) + Number(units), expiresAtMs: entry?.expiresAtMs ?? clock.now + Number(windowSeconds) * 1000 };
        counters.set(key, next);
        return [next.count, Math.ceil((next.expiresAtMs - clock.now) / 1000)];
      }
      if (/PEXPIRE/.test(script) && /INCR/.test(script)) {
        const [windowMs = "60000"] = args;
        let entry = counters.get(key);
        if (entry && entry.expiresAtMs <= clock.now) entry = undefined;
        const next = { count: (entry?.count ?? 0) + 1, expiresAtMs: entry?.expiresAtMs ?? clock.now + Number(windowMs) };
        counters.set(key, next);
        return [next.count, next.expiresAtMs - clock.now];
      }
      if (/ZREMRANGEBYSCORE/.test(script)) {
        const [nowMs, expiresAtMs, limit, id] = args;
        const held = leases.get(key) ?? new Map<string, number>();
        for (const [lease, until] of held) if (until <= Number(nowMs)) held.delete(lease);
        leases.set(key, held);
        if (held.size >= Number(limit)) return 0;
        held.set(id!, Number(expiresAtMs));
        return 1;
      }
      throw new Error(`unexpected script: ${script.trim().slice(0, 60)}`);
    },
    async get(key: string) {
      if (options.failing) throw new Error("redis down");
      if (options.hanging) return never();
      const entry = strings.get(key);
      if (!entry || entry.expiresAtMs <= clock.now) return null;
      return entry.value;
    },
    async set(key: string, value: string, mode: string, seconds: number) {
      if (options.failing) throw new Error("redis down");
      if (options.hanging) return never();
      assert.equal(mode, "EX");
      strings.set(key, { value, expiresAtMs: clock.now + seconds * 1000 });
      return "OK";
    },
    async del(key: string) {
      if (options.failing) throw new Error("redis down");
      if (options.hanging) return never();
      return strings.delete(key) ? 1 : 0;
    },
    async zrem(key: string, member: string) {
      if (options.failing) throw new Error("redis down");
      return leases.get(key)?.delete(member) ? 1 : 0;
    },
  };
  const spies = [
    vi.spyOn(redis, "isRedisAvailable").mockReturnValue(true),
    vi.spyOn(redis, "getRedis").mockReturnValue(client as unknown as ReturnType<typeof redis.getRedis>),
    // `bounded`: the same one Redis through the bounded client too (counters with a deadline: the agent API's budgets).
    ...(initial.bounded ? [vi.spyOn(redis, "getBoundedRedis").mockReturnValue(client as unknown as ReturnType<typeof redis.getBoundedRedis>)] : []),
  ];
  return { counters, leases, strings, clock, mode: options, restore: () => spies.forEach((spy) => spy.mockRestore()) };
}
