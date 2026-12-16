import assert from "node:assert/strict";

import { limitConcurrency } from "../src/utils/concurrencyLimit";

type Deferred = { promise: Promise<string>; resolve: (v: string) => void; reject: (e: unknown) => void };
function deferred(): Deferred {
  let resolve!: (v: string) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<string>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("never more than the limit in flight, and every task eventually runs in order", async () => {
  const limit = limitConcurrency(3);
  const gates = Array.from({ length: 10 }, deferred);
  const started: number[] = [];
  let inFlight = 0;
  let peak = 0;
  const results = gates.map((gate, i) => limit(async () => {
    started.push(i);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try { return await gate.promise; } finally { inFlight -= 1; }
  }));
  await flush();
  assert.deepEqual(started, [0, 1, 2]);
  for (const [i, gate] of gates.entries()) {
    gate.resolve(`m${i}`);
    await flush();
  }
  assert.deepEqual(await Promise.all(results), gates.map((_, i) => `m${i}`));
  assert.deepEqual(started, [...gates.keys()]);
  assert.equal(peak, 3);
});

test("a rejected or throwing task frees its slot and its caller still sees the error", async () => {
  const limit = limitConcurrency(1);
  const failing = limit(() => Promise.reject(new Error("chunk 404")));
  const throwing = limit(() => { throw new Error("sync throw"); });
  const after = limit(async () => "loaded");
  await assert.rejects(failing, /chunk 404/);
  await assert.rejects(throwing, /sync throw/);
  assert.equal(await after, "loaded");
});
