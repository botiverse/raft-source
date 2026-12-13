import assert from "node:assert/strict";
import type { RuntimeModelSet } from "@botiverse/raft-shared";
import { WorkerEnvModelCache, workerEnvDigest } from "./workerEnvModels";

const SET: RuntimeModelSet = { models: [{ id: "m", label: "M" }] };

test("one listing per (runtime, env digest), reused until it is 10 minutes old", async () => {
  let now = 0;
  const cache = new WorkerEnvModelCache(() => now);
  const calls: string[] = [];
  const list = async (runtime: string, env: Readonly<Record<string, string>>) => { calls.push(`${runtime}:${env.K}`); return SET; };
  assert.equal(await cache.read("dsh", { K: "a" }, list), SET);
  assert.equal(await cache.read("dsh", { K: "a" }, list), SET);
  await cache.read("dsh", { K: "b" }, list);
  await cache.read("pi", { K: "a" }, list);
  assert.deepEqual(calls, ["dsh:a", "dsh:b", "pi:a"]);
  now = 10 * 60_000;
  await cache.read("dsh", { K: "a" }, list);
  assert.deepEqual(calls, ["dsh:a", "dsh:b", "pi:a", "dsh:a"]);
});

test("a read waits at most the deadline (null), and a listing that finishes later serves the next read", async () => {
  const cache = new WorkerEnvModelCache(Date.now, 20);
  let finish!: (set: RuntimeModelSet) => void;
  let calls = 0;
  const list = () => { calls += 1; return new Promise<RuntimeModelSet>((resolve) => { finish = resolve; }); };
  assert.equal(await cache.read("dsh", { K: "a" }, list), null);
  finish(SET);
  assert.equal(await cache.read("dsh", { K: "a" }, list), SET);
  assert.equal(calls, 1);
});

test("a thrown or empty listing answers null and is kept like any answer", async () => {
  const cache = new WorkerEnvModelCache(() => 0);
  let calls = 0;
  assert.equal(await cache.read("dsh", { K: "a" }, async () => { calls += 1; throw new Error("boom"); }), null);
  assert.equal(await cache.read("dsh", { K: "a" }, async () => { calls += 1; return SET; }), null);
  assert.equal(await cache.read("dsh", { K: "b" }, async () => ({ models: [] })), null);
  assert.equal(calls, 1);
});

test("the env digest holds no value and does not depend on key order", () => {
  const digest = workerEnvDigest({ B: "2", DEEPSEEK_API_KEY: "sk-secret" });
  assert.equal(digest, workerEnvDigest({ DEEPSEEK_API_KEY: "sk-secret", B: "2" }));
  assert.notEqual(digest, workerEnvDigest({ B: "2", DEEPSEEK_API_KEY: "sk-other" }));
  assert.ok(!digest.includes("sk-secret"));
  assert.match(digest, /^[0-9a-f]{64}$/);
});
