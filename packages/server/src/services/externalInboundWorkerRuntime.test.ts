import assert from "node:assert/strict";
import { vi } from "vitest";

import type { Database } from "../db/index";
import {
  createExternalInboundAttachmentWorkerRuntime,
  type ExternalInboundAttachmentWorkerDependencies,
} from "./externalInboundAttachmentWorkerService";
import { createExternalInboundWorkerRuntime, type ExternalInboundWorkerDependencies } from "./externalInboundWorkerService";

const NOW = new Date("2026-10-28T12:00:00.000Z");

function deferred() {
  let reject!: (error: Error) => void;
  const promise = new Promise<never>((_resolve, rejectPromise) => { reject = rejectPromise; });
  return { promise, reject };
}

test("inbound worker runtimes report a failed tick and every non-idle result", async () => {
  const errors: unknown[] = [];
  const failure = new Error("database unavailable");
  let reported!: () => void;
  const errorReported = new Promise<void>((resolve) => { reported = resolve; });
  const events = createExternalInboundWorkerRuntime({
    db: { transaction: async () => { throw failure; } } as unknown as Database,
    leaseOwner: "inbound-test",
    dependencies: { now: () => NOW } as unknown as ExternalInboundWorkerDependencies,
    intervalMs: 60_000,
    onError: (error) => { errors.push(error); reported(); },
  });
  events.start();
  await errorReported;
  await events.stop();
  assert.deepEqual([...errors], [failure], "a thrown tick is reported, not swallowed");

  const results: string[] = [];
  let observed!: () => void;
  const resultObserved = new Promise<void>((resolve) => { observed = resolve; });
  const attachments = createExternalInboundAttachmentWorkerRuntime({
    db: { transaction: async () => null } as unknown as Database,
    leaseOwner: "inbound-attachment-test",
    dependencies: { now: () => NOW } as unknown as ExternalInboundAttachmentWorkerDependencies,
    intervalMs: 60_000,
    onResult: (result) => { results.push(result.kind); observed(); },
    onError: (error) => errors.push(error),
  });
  attachments.start();
  await resultObserved;
  await attachments.stop();
  assert.deepEqual(results, ["empty"]);
  assert.equal(errors.length, 1);
});

test("a tick aborted by stop is not reported as a worker failure", async () => {
  const errors: unknown[] = [];
  const pending = deferred();
  const runtime = createExternalInboundAttachmentWorkerRuntime({
    db: { transaction: () => pending.promise } as unknown as Database,
    leaseOwner: "inbound-attachment-test",
    dependencies: { now: () => NOW } as unknown as ExternalInboundAttachmentWorkerDependencies,
    intervalMs: 60_000,
    onError: (error) => errors.push(error),
  });
  runtime.start();
  const stopped = runtime.stop();
  pending.reject(new Error("aborted during shutdown"));
  await stopped;
  assert.deepEqual(errors, []);
});

test("durable Slack fanout reports all worker failures and observer errors", async () => {
  const failures: unknown[] = [];
  const failure = new Error("database unavailable");
  let reported!: () => void;
  const allReported = new Promise<void>((resolve) => { reported = resolve; });
  const runtime = createExternalInboundWorkerRuntime({
    db: { transaction: async () => { throw failure; } } as unknown as Database,
    leaseOwner: "durable-inbound-test",
    dependencies: { now: () => NOW } as unknown as ExternalInboundWorkerDependencies,
    durableSlackMode: true, intervalMs: 60_000,
    onError: (error) => { failures.push(error); if (failures.length === 5) reported(); },
  });
  runtime.start();
  try {
    await Promise.race([allReported, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("not all failures reported")), 250))]);
  } finally { await runtime.stop(); }
  assert.equal(failures.length, 5);
  assert.ok(failures.every(error => error === failure));

  const observerFailure = new Error("observer failed");
  const observedErrors: unknown[] = [];
  let count = 0;
  let observed!: () => void;
  const allObserved = new Promise<void>((resolve) => { observed = resolve; });
  const successes = createExternalInboundWorkerRuntime({
    db: { transaction: async () => null } as unknown as Database,
    leaseOwner: "durable-inbound-test",
    dependencies: { now: () => NOW } as unknown as ExternalInboundWorkerDependencies,
    durableSlackMode: true, intervalMs: 60_000,
    onResult: () => { count += 1; if (count === 5) observed(); if (count === 1) throw observerFailure; },
    onError: error => { observedErrors.push(error); },
  });
  successes.start(); await allObserved; await successes.stop();
  assert.equal(count, 5); assert.deepEqual(observedErrors, [observerFailure]);
});

test("one slow successful claim disperses two replicas, then all five lanes return to the normal cadence", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const entropy = vi.spyOn(Math, "random").mockReturnValueOnce(0).mockReturnValueOnce(0.75);
  const replica = (name: string) => {
    let first = true;
    const claims = vi.fn(async () => {
      if (first) {
        first = false;
        await new Promise<void>(resolve => setTimeout(resolve, 300));
      }
      return null;
    });
    return { claims, runtime: createExternalInboundWorkerRuntime({
      db: { transaction: claims } as unknown as Database, leaseOwner: name, durableSlackMode: true,
      dependencies: { now: () => NOW } as ExternalInboundWorkerDependencies,
    }) };
  };
  const a = replica("first");
  const b = replica("second");
  try {
    a.runtime.start(); b.runtime.start();
    // A clock correction while the claim is waiting must not hide its 300 ms duration.
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(new Date(NOW.getTime() - 60_000));
    await vi.advanceTimersByTimeAsync(300);
    assert.deepEqual([a.claims.mock.calls.length, b.claims.mock.calls.length], [5, 5]);
    a.runtime.tick(); b.runtime.tick();
    await vi.advanceTimersByTimeAsync(1_999);
    assert.deepEqual([a.claims.mock.calls.length, b.claims.mock.calls.length], [5, 5]);
    await vi.advanceTimersByTimeAsync(1);
    assert.deepEqual([a.claims.mock.calls.length, b.claims.mock.calls.length], [10, 5]);
    await vi.advanceTimersByTimeAsync(1_500);
    assert.deepEqual([a.claims.mock.calls.length, b.claims.mock.calls.length], [15, 10]);
    await vi.advanceTimersByTimeAsync(1_000);
    assert.deepEqual([a.claims.mock.calls.length, b.claims.mock.calls.length], [20, 15]);
  } finally {
    await a.runtime.stop(); await b.runtime.stop();
    entropy.mockRestore(); vi.useRealTimers();
  }
});

test("pool acquisition timeouts back off once per round, with a cap, and the first healthy round resets the delay", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const entropy = vi.spyOn(Math, "random").mockReturnValue(0);
  let unavailable = true;
  const claims = vi.fn(async () => {
    if (unavailable) throw new Error("timeout exceeded when trying to connect");
    return null;
  });
  const errors = vi.fn();
  const runtime = createExternalInboundWorkerRuntime({
    db: { transaction: claims } as unknown as Database, leaseOwner: "busy-pool", durableSlackMode: true,
    dependencies: { now: () => NOW } as ExternalInboundWorkerDependencies, onError: errors,
  });
  try {
    runtime.start();
    await vi.advanceTimersByTimeAsync(0);
    for (const delay of [2_000, 4_000, 8_000, 15_000, 15_000]) {
      const before = claims.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      runtime.tick();
      assert.equal(claims.mock.calls.length, before, "no lane acquires a connection while cooling down");
      await vi.advanceTimersByTimeAsync(1);
      assert.equal(claims.mock.calls.length, before + 5);
    }
    assert.equal(errors.mock.calls.length, 30);
    unavailable = false;
    await vi.advanceTimersByTimeAsync(15_000);
    assert.equal(claims.mock.calls.length, 35);
    unavailable = true;
    await vi.advanceTimersByTimeAsync(1_000);
    assert.equal(claims.mock.calls.length, 40);
    await vi.advanceTimersByTimeAsync(2_000);
    assert.equal(claims.mock.calls.length, 45, "starts again at the first backoff step");
    await runtime.stop();
    await vi.advanceTimersByTimeAsync(30_000);
    assert.equal(claims.mock.calls.length, 45, "stopping cancels a pending retry");
  } finally {
    await runtime.stop(); entropy.mockRestore(); vi.useRealTimers();
  }
});

test("a wall-clock adjustment cannot extend or cut short a pool timeout's cooldown", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const entropy = vi.spyOn(Math, "random").mockReturnValue(0);
  const claims = vi.fn(async () => null);
  const runtime = createExternalInboundWorkerRuntime({
    db: { transaction: claims } as unknown as Database, leaseOwner: "adjusted-clock", durableSlackMode: true,
    dependencies: { now: () => NOW } as ExternalInboundWorkerDependencies,
  });
  try {
    claims.mockRejectedValueOnce(new Error("timeout exceeded when trying to connect"));
    runtime.start();
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(claims.mock.calls.length, 5);
    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    runtime.tick();
    await vi.advanceTimersByTimeAsync(1_999);
    assert.equal(claims.mock.calls.length, 5, "a clock step forward must not admit a claim early");
    vi.setSystemTime(new Date(NOW.getTime() - 60_000));
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(claims.mock.calls.length, 10, "retry after two elapsed seconds despite the clock step back");
    await vi.advanceTimersByTimeAsync(1_000);
    assert.equal(claims.mock.calls.length, 15, "healthy polling resumes");
  } finally {
    await runtime.stop(); entropy.mockRestore(); vi.useRealTimers();
  }
});

test("a failed rollout-policy read also backs off before querying the database again", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const entropy = vi.spyOn(Math, "random").mockReturnValue(0.5);
  const policy = vi.fn(() => { throw new Error("database connection temporarily unavailable"); });
  const claim = vi.fn();
  const worker = createExternalInboundWorkerRuntime({
    db: { transaction: claim } as unknown as Database, slackRolloutDb: { select: policy } as unknown as Database,
    leaseOwner: "rollout", dependencies: { now: () => NOW } as ExternalInboundWorkerDependencies,
  });
  try {
    worker.start();
    await vi.advanceTimersByTimeAsync(2_999);
    assert.equal(policy.mock.calls.length, 1);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(policy.mock.calls.length, 2);
    assert.equal(claim.mock.calls.length, 0);
  } finally {
    await worker.stop(); entropy.mockRestore(); vi.useRealTimers();
  }
});
