import assert from "node:assert/strict";
import { sendDetachedChainsInFlight, sendDetachedChainsTotal } from "../metrics";
import {
  acquireConversationLane,
  DETACHED_CHAIN_LANE_HOLD_MS,
  DetachedSendChain,
  drainDetachedSendChains,
  getConversationLaneCountForTests,
  getDetachedSendChainCount,
  isSendEarlyResponseEnabled,
  readSendEarlyResponseMode,
} from "./sendEarlyResponse";

type MetricValues = { values: Array<{ value: number; labels: Record<string, unknown> }> };

async function metricValue(metric: { get(): Promise<MetricValues> | MetricValues }, labels: Record<string, string> = {}): Promise<number> {
  const { values } = await metric.get();
  return values
    .filter((v) => Object.entries(labels).every(([key, value]) => v.labels[key] === value))
    .reduce((sum, v) => sum + v.value, 0);
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(async () => {
  await drainDetachedSendChains(Date.now() + 5_000);
});

describe("SLOCK_SEND_EARLY_RESPONSE", () => {
  test("is off unless set to on or allowlist; anything else is off", () => {
    assert.equal(readSendEarlyResponseMode({}), "off");
    assert.equal(readSendEarlyResponseMode({ SLOCK_SEND_EARLY_RESPONSE: "off" }), "off");
    assert.equal(readSendEarlyResponseMode({ SLOCK_SEND_EARLY_RESPONSE: " ON " }), "on");
    assert.equal(readSendEarlyResponseMode({ SLOCK_SEND_EARLY_RESPONSE: "allowlist" }), "allowlist");
    assert.equal(readSendEarlyResponseMode({ SLOCK_SEND_EARLY_RESPONSE: "true" }), "off");
    assert.equal(readSendEarlyResponseMode({ SLOCK_SEND_EARLY_RESPONSE: "onn" }), "off");
  });

  test("allowlist turns it on only for the listed servers, * for all", () => {
    const env = { SLOCK_SEND_EARLY_RESPONSE: "allowlist", SLOCK_SEND_EARLY_RESPONSE_SERVER_IDS: " s1, s2 ," };
    assert.equal(isSendEarlyResponseEnabled("s1", env), true);
    assert.equal(isSendEarlyResponseEnabled("s2", env), true);
    assert.equal(isSendEarlyResponseEnabled("s3", env), false);
    assert.equal(isSendEarlyResponseEnabled(null, env), false);
    assert.equal(isSendEarlyResponseEnabled("s3", { ...env, SLOCK_SEND_EARLY_RESPONSE_SERVER_IDS: "*" }), true);
    assert.equal(isSendEarlyResponseEnabled("s1", { SLOCK_SEND_EARLY_RESPONSE_SERVER_IDS: "s1" }), false);
    assert.equal(isSendEarlyResponseEnabled("any", { SLOCK_SEND_EARLY_RESPONSE: "on" }), true);
  });
});

describe("conversation lanes", () => {
  test("run one chain at a time, lowest seq first, and are dropped once empty", async () => {
    const order: number[] = [];
    const releaseFirst = await acquireConversationLane("c1", 10);
    // Reaching the lane out of seq order while it is busy: still run by seq.
    const third = acquireConversationLane("c1", 12).then((release) => { order.push(12); release(); });
    const second = acquireConversationLane("c1", 11).then((release) => { order.push(11); release(); });
    // Another conversation is not held up by this one.
    const other = await acquireConversationLane("c2", 99);
    order.push(99);
    other();
    await tick();
    assert.deepEqual(order, [99]);
    releaseFirst();
    await Promise.all([second, third]);
    assert.deepEqual(order, [99, 11, 12]);
    assert.equal(getConversationLaneCountForTests(), 0);
  });

  test("a release called twice frees the lane once", async () => {
    const release = await acquireConversationLane("c3", 1);
    let started = 0;
    const next = acquireConversationLane("c3", 2).then((r) => { started += 1; return r; });
    const afterNext = acquireConversationLane("c3", 3).then((r) => { started += 1; return r; });
    release();
    release();
    const releaseNext = await next;
    await tick();
    assert.equal(started, 1, "the second release must not start the third chain while the second runs");
    releaseNext();
    (await afterNext)();
    assert.equal(getConversationLaneCountForTests(), 0);
  });
});

describe("DetachedSendChain", () => {
  test("answers at commit while the rest of the pipeline is still running", async () => {
    const rest = deferred();
    const chain = new DetachedSendChain<{ id: string }>();
    let finished = false;
    const answer = chain.run(async () => {
      await chain.committed({ laneKey: "a1", seq: 1, response: { id: "early" }, holdAnswerMs: 0 });
      await rest.promise;
      finished = true;
      return { id: "full" };
    });
    assert.deepEqual(await answer, { id: "early" });
    assert.equal(finished, false);
    assert.equal(await metricValue(sendDetachedChainsInFlight), 1);
    assert.equal(getDetachedSendChainCount(), 1);
    rest.resolve();
    await drainDetachedSendChains(Date.now() + 5_000);
    assert.equal(finished, true);
    assert.equal(await metricValue(sendDetachedChainsInFlight), 0);
    assert.equal(getConversationLaneCountForTests(), 0);
  });

  test("a throw before the commit is the send's own error", async () => {
    const chain = new DetachedSendChain<{ id: string }>();
    await assert.rejects(chain.run(async () => { throw new Error("archived"); }), /archived/);
    assert.equal(await metricValue(sendDetachedChainsInFlight), 0);
  });

  test("a chain failing after the commit answers the send, is counted, and never rejects unhandled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failedBefore = await metricValue(sendDetachedChainsTotal, { outcome: "failed" });
      const chain = new DetachedSendChain<{ id: string }>();
      const answer = await chain.run(async () => {
        await chain.committed({ laneKey: "a2", seq: 5, response: { id: "early" }, holdAnswerMs: 0 });
        await tick();
        throw new Error("emit failed");
      });
      assert.deepEqual(answer, { id: "early" });
      await drainDetachedSendChains(Date.now() + 5_000);
      await tick();
      assert.equal(await metricValue(sendDetachedChainsTotal, { outcome: "failed" }), failedBefore + 1);
      assert.equal(await metricValue(sendDetachedChainsInFlight), 0);
      assert.equal(getConversationLaneCountForTests(), 0, "a failed chain must give its lane back");
      assert.deepEqual(unhandled, []);
      assert.ok(consoleError.mock.calls.some(([line]) => String(line).includes("post-commit chain failed")));
    } finally {
      process.off("unhandledRejection", onUnhandled);
      consoleError.mockRestore();
    }
  });

  test("a hold answers with the full answer when it comes in time, else with the committed one", async () => {
    const inTime = new DetachedSendChain<{ id: string }>();
    const full = inTime.run(async () => {
      await inTime.committed({ laneKey: "a3", seq: 1, response: { id: "early" }, holdAnswerMs: 1_000 });
      assert.equal(inTime.awaitingAnswer(), true);
      assert.ok(inTime.remainingHoldMs() > 0);
      inTime.answerWith({ id: "with-warnings" });
      assert.equal(inTime.awaitingAnswer(), false);
      assert.equal(inTime.remainingHoldMs(), 0);
      return { id: "with-warnings" };
    });
    assert.deepEqual(await full, { id: "with-warnings" });

    const late = new DetachedSendChain<{ id: string }>();
    const never = deferred();
    const answer = late.run(async () => {
      await late.committed({ laneKey: "a4", seq: 1, response: { id: "early" }, holdAnswerMs: 20 });
      await never.promise;
      return { id: "too-late" };
    });
    assert.deepEqual(await answer, { id: "early" });
    never.resolve();
  });

  test("the caller's after-chain work runs after the chain, inside its lane", async () => {
    const order: string[] = [];
    const chain = new DetachedSendChain<{ id: string }>();
    await chain.run(async () => {
      await chain.committed({ laneKey: "a5", seq: 1, response: { id: "m1" }, holdAnswerMs: 0 });
      await tick();
      order.push("chain");
      return { id: "m1" };
    }, async (answer) => { order.push(`after:${answer.id}`); });
    const next = new DetachedSendChain<{ id: string }>();
    await next.run(async () => {
      await next.committed({ laneKey: "a5", seq: 2, response: { id: "m2" }, holdAnswerMs: 0 });
      order.push("next chain");
      return { id: "m2" };
    });
    await drainDetachedSendChains(Date.now() + 5_000);
    assert.deepEqual(order, ["chain", "after:m1", "next chain"]);
  });

  test("two sends of one conversation: the second's chain waits for the first, so delivery follows seq", async () => {
    const delivered: number[] = [];
    const slowFirst = deferred();
    const send = (seq: number, slow?: Promise<void>) => {
      const chain = new DetachedSendChain<{ seq: number }>();
      return chain.run(async () => {
        await chain.committed({ laneKey: "conv", seq, response: { seq }, holdAnswerMs: 0 });
        if (slow) await slow;
        delivered.push(seq);
        return { seq };
      });
    };
    // Both answered before either chain delivered.
    assert.deepEqual(await send(1, slowFirst.promise), { seq: 1 });
    assert.deepEqual(await send(2), { seq: 2 });
    await tick();
    assert.equal(delivered.length, 0);
    slowFirst.resolve();
    await drainDetachedSendChains(Date.now() + 5_000);
    assert.deepEqual(delivered, [1, 2]);
  });
});

describe("DetachedSendChain lane place and bound", () => {
  test("the lane place is taken at the commit, before the answer is built", async () => {
    const order: string[] = [];
    const slowBuild = deferred();
    const first = new DetachedSendChain<{ id: string }>();
    const firstAnswer = first.run(async () => {
      await first.committed({
        laneKey: "b1", seq: 1, holdAnswerMs: 0,
        buildResponse: async () => { await slowBuild.promise; return { id: "m1" }; },
      });
      order.push("chain 1");
      return { id: "m1" };
    });
    // Send 2 commits and is answered while send 1 is still building its answer.
    const second = new DetachedSendChain<{ id: string }>();
    assert.deepEqual(await second.run(async () => {
      await second.committed({ laneKey: "b1", seq: 2, holdAnswerMs: 0, response: { id: "m2" } });
      order.push("chain 2");
      return { id: "m2" };
    }), { id: "m2" });
    await tick();
    assert.deepEqual(order, []);
    slowBuild.resolve();
    assert.deepEqual(await firstAnswer, { id: "m1" });
    await drainDetachedSendChains(Date.now() + 5_000);
    assert.deepEqual(order, ["chain 1", "chain 2"]);
  });

  test("an answer that cannot be built is the send's error and gives the lane place back", async () => {
    const chain = new DetachedSendChain<{ id: string }>();
    await assert.rejects(chain.run(async () => {
      await chain.committed({ laneKey: "b2", seq: 1, holdAnswerMs: 0, buildResponse: async () => { throw new Error("label read failed"); } });
      return { id: "never" };
    }), /label read failed/);
    await drainDetachedSendChains(Date.now() + 5_000);
    await tick();
    assert.equal(getConversationLaneCountForTests(), 0);
    assert.equal(await metricValue(sendDetachedChainsInFlight), 0);
  });

  test("a stuck chain gives its conversation's lane to the next chain after the bound", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stuck = deferred();
    try {
      const first = new DetachedSendChain<{ id: string }>();
      await first.run(async () => {
        await first.committed({ laneKey: "b3", seq: 1, holdAnswerMs: 0, response: { id: "m1" } });
        await stuck.promise;
        return { id: "m1" };
      });
      let secondRan = false;
      const second = new DetachedSendChain<{ id: string }>();
      await second.run(async () => {
        await second.committed({ laneKey: "b3", seq: 2, holdAnswerMs: 0, response: { id: "m2" } });
        secondRan = true;
        return { id: "m2" };
      });
      await tick();
      assert.equal(secondRan, false);
      vi.advanceTimersByTime(DETACHED_CHAIN_LANE_HOLD_MS);
      await tick();
      await tick();
      assert.equal(secondRan, true);
    } finally {
      stuck.resolve();
      vi.useRealTimers();
      warn.mockRestore();
    }
    await drainDetachedSendChains(Date.now() + 5_000);
    assert.equal(getConversationLaneCountForTests(), 0);
  });
});

describe("drainDetachedSendChains", () => {
  test("waits for chains in flight until the deadline and reports what was left", async () => {
    assert.deepEqual(await drainDetachedSendChains(Date.now() + 10), { pendingAtStart: 0, pendingAtDeadline: 0 });
    const stuck = deferred();
    const chain = new DetachedSendChain<{ id: string }>();
    await chain.run(async () => {
      await chain.committed({ laneKey: "d1", seq: 1, response: { id: "early" }, holdAnswerMs: 0 });
      await stuck.promise;
      return { id: "full" };
    });
    assert.deepEqual(await drainDetachedSendChains(Date.now() + 20), { pendingAtStart: 1, pendingAtDeadline: 1 });
    stuck.resolve();
    assert.deepEqual(await drainDetachedSendChains(Date.now() + 5_000), { pendingAtStart: 1, pendingAtDeadline: 0 });
  });
});
