// The fair image decode scheduler (#raft-architecture:#75) with a fake
// runner: jobs are promises the test settles, no vips involved.
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  ImageDecodeQueueRefusal,
  ImageDecodeScheduler,
  imageDecodeKey,
  perKeyInflightLimit,
  type ImageDecodeClass,
  type ImageDecodeKey,
  type ImageDecodeSchedulerConfig,
} from "./decodeScheduler";
import { nativeImageDecodeConfigFromEnv } from "./nativeThumbnail";

function scheduler(overrides: Partial<ImageDecodeSchedulerConfig> = {}): ImageDecodeScheduler {
  return new ImageDecodeScheduler({
    concurrency: 1,
    queueLimit: 64,
    perKeyQueueLimit: 16,
    queueTimeoutMs: 3_000,
    backgroundQueueTimeoutMs: 30_000,
    ...overrides,
  });
}

/** A scheduler key, made the one way production makes it. */
const k = (uploaderType: string, uploaderId: string): ImageDecodeKey => imageDecodeKey({ uploaderType, uploaderId });

/** Lets every pending promise callback run. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface FakeJob {
  name: string;
  /** Settles when the job ran (with "done"/"killed") or was refused (with the refusal). */
  result: Promise<"done" | "killed" | ImageDecodeQueueRefusal>;
  finish: () => void;
  kill: () => void;
}

/** Queues a fake job; `started` records the order jobs got a slot in. */
function submit(s: ImageDecodeScheduler, started: string[], name: string, key: ImageDecodeKey, cls: ImageDecodeClass = "interactive"): FakeJob {
  let finish!: () => void;
  let kill!: () => void;
  const ran = new Promise<"done">((resolve, reject) => {
    finish = () => resolve("done");
    kill = () => reject(new Error("killed"));
  });
  const result = s.run({ key, class: cls, surface: "attachment" }, () => {
    started.push(name);
    return ran;
  }).then(
    (value) => value,
    (error: unknown) => (error instanceof ImageDecodeQueueRefusal ? error : "killed" as const),
  );
  return { name, result, finish: () => finish(), kill: () => kill() };
}

describe("ImageDecodeScheduler", () => {
  it("serves keys round-robin, each key's jobs in order", async () => {
    const s = scheduler();
    const started: string[] = [];
    const holder = submit(s, started, "x", k("user", "x"));
    const jobs = [
      submit(s, started, "a1", k("user", "a")),
      submit(s, started, "a2", k("user", "a")),
      submit(s, started, "a3", k("user", "a")),
      submit(s, started, "b1", k("user", "b")),
      submit(s, started, "b2", k("user", "b")),
      submit(s, started, "c1", k("agent", "c")),
    ];
    await flush();
    assert.deepEqual(started, ["x"]);
    holder.finish();
    for (let i = 0; i < jobs.length; i += 1) {
      await flush();
      jobs.find((job) => job.name === started.at(-1))!.finish();
    }
    await Promise.all(jobs.map((job) => job.result));
    assert.deepEqual(started, ["x", "a1", "b1", "c1", "a2", "b2", "a3"]);
  });

  it("runs at most K = max(1, floor(P/2)) jobs of one key at once", async () => {
    assert.deepEqual([1, 2, 3, 4, 8].map(perKeyInflightLimit), [1, 1, 1, 2, 4]);
    const s = scheduler({ concurrency: 4 });
    const started: string[] = [];
    const a = [1, 2, 3, 4].map((n) => submit(s, started, `a${n}`, k("user", "a")));
    const b = submit(s, started, "b1", k("user", "b"));
    await flush();
    assert.deepEqual(started, ["a1", "a2", "b1"]);
    assert.equal(s.snapshot().running, 3);
    a[0]!.finish();
    await flush();
    assert.deepEqual(started, ["a1", "a2", "b1", "a3"]);
    for (const job of [...a, b]) job.finish();
    await Promise.all([...a, b].map((job) => job.result));
  });

  it("background never takes the last slot", async () => {
    const s = scheduler({ concurrency: 3 });
    const started: string[] = [];
    const background = [1, 2, 3].map((n) => submit(s, started, `bg${n}`, k("user", `bg${n}`), "background"));
    await flush();
    assert.deepEqual(started, ["bg1", "bg2"]);
    const interactive = submit(s, started, "i1", k("user", "i"));
    await flush();
    assert.deepEqual(started, ["bg1", "bg2", "i1"]);
    // A free slot does not go to a third background job while two run.
    interactive.finish();
    await flush();
    assert.deepEqual(started, ["bg1", "bg2", "i1"]);
    background[0]!.finish();
    await flush();
    assert.deepEqual(started, ["bg1", "bg2", "i1", "bg3"]);
    for (const job of background) job.finish();
    await Promise.all([...background, interactive].map((job) => job.result));
  });

  it("with one slot, background runs only while no interactive job waits", async () => {
    const s = scheduler({ concurrency: 1 });
    const started: string[] = [];
    const first = submit(s, started, "bg1", k("user", "w"), "background");
    await flush();
    assert.deepEqual(started, ["bg1"], "an idle slot is used by background work");
    const bg2 = submit(s, started, "bg2", k("user", "w2"), "background");
    const i1 = submit(s, started, "i1", k("user", "i"));
    first.finish();
    await flush();
    assert.deepEqual(started, ["bg1", "i1"], "the waiting request goes first");
    i1.finish();
    await flush();
    assert.deepEqual(started, ["bg1", "i1", "bg2"]);
    bg2.finish();
    await Promise.all([first, bg2, i1].map((job) => job.result));
  });

  it("refuses past the per-key and global queue limits, and after the class's wait", async () => {
    const started: string[] = [];
    const perKey = scheduler({ perKeyQueueLimit: 2 });
    const holder = submit(perKey, started, "x", k("user", "a"));
    const queued = [submit(perKey, started, "a1", k("user", "a")), submit(perKey, started, "a2", k("user", "a"))];
    const refused = await submit(perKey, started, "a3", k("user", "a")).result;
    assert.ok(refused instanceof ImageDecodeQueueRefusal);
    assert.equal(refused.reason, "queue_full");
    // Another key still has room.
    const other = submit(perKey, started, "b1", k("user", "b"));
    holder.finish();
    for (let i = 0; i < 3; i += 1) {
      await flush();
      [...queued, other].find((job) => job.name === started.at(-1))!.finish();
    }
    await Promise.all([...queued, other].map((job) => job.result));

    const global = scheduler({ queueLimit: 2 });
    const globalHolder = submit(global, started, "g0", k("user", "g0"));
    const waiting = [submit(global, started, "g1", k("user", "g1")), submit(global, started, "g2", k("user", "g2"))];
    const full = await submit(global, started, "g3", k("user", "g3")).result;
    assert.ok(full instanceof ImageDecodeQueueRefusal && full.reason === "queue_full");
    globalHolder.finish();
    for (let i = 0; i < 2; i += 1) {
      await flush();
      waiting.find((job) => job.name === started.at(-1))!.finish();
    }
    await Promise.all(waiting.map((job) => job.result));

    const timed = scheduler({ queueTimeoutMs: 30, backgroundQueueTimeoutMs: 120 });
    const busy = submit(timed, started, "t0", k("user", "t0"));
    const interactive = submit(timed, started, "t1", k("user", "t1"));
    const background = submit(timed, started, "t2", k("user", "t2"), "background");
    const interactiveResult = await interactive.result;
    assert.ok(interactiveResult instanceof ImageDecodeQueueRefusal && interactiveResult.reason === "queue_timeout");
    await sleep(30);
    assert.equal(timed.snapshot().queued, 1, "background waits longer");
    const backgroundResult = await background.result;
    assert.ok(backgroundResult instanceof ImageDecodeQueueRefusal && backgroundResult.reason === "queue_timeout");
    busy.finish();
    await busy.result;
    assert.deepEqual(timed.snapshot(), { running: 0, queued: 0, runningByClass: { interactive: 0, background: 0 } });
  });

  it("a job that is killed frees its slot at once", async () => {
    const s = scheduler();
    const started: string[] = [];
    const killed = submit(s, started, "k", k("user", "a"));
    const next = submit(s, started, "n", k("user", "b"));
    await flush();
    killed.kill();
    assert.equal(await killed.result, "killed");
    await flush();
    assert.deepEqual(started, ["k", "n"]);
    next.finish();
    assert.equal(await next.result, "done");
  });

  it("one uploader's slow jobs do not starve another's", async () => {
    // P = 1. Uploader A sends ten jobs of JOB_MS each, then B sends one. In a
    // single FIFO, B waits for all ten (10 × JOB_MS, past its wait) and is
    // refused; here it starts as soon as A's first job is done.
    const JOB_MS = 40;
    const s = scheduler({ queueTimeoutMs: 6 * JOB_MS });
    let aDone = 0;
    const a = Array.from({ length: 10 }, () => s.run({ key: k("user", "a"), class: "interactive", surface: "attachment" }, async () => {
      await sleep(JOB_MS);
      aDone += 1;
    }).then(() => "done", (error: unknown) => error));
    let aDoneWhenBStarted = -1;
    const b = s.run({ key: k("user", "b"), class: "interactive", surface: "attachment" }, async () => {
      aDoneWhenBStarted = aDone;
      await sleep(JOB_MS);
      return "done";
    }).catch((error: unknown) => error);
    assert.equal(await b, "done", "B was not refused");
    assert.equal(aDoneWhenBStarted, 1, "B started within one job time: after A's first job, not after all of A's");
    await Promise.all(a);
  });

  it("at the default concurrency one uploader's stuck jobs never hold every slot (v1.64.0 audit L3)", async () => {
    // A cannot finish (a hostile image the kill has not reached yet); B and
    // an icon upload by C still start at once, in the slot A may not take.
    const s = new ImageDecodeScheduler(nativeImageDecodeConfigFromEnv({}));
    const started: string[] = [];
    const a = [1, 2, 3].map((n) => submit(s, started, `a${n}`, k("user", "a")));
    const b = submit(s, started, "b1", k("user", "b"));
    await flush();
    assert.deepEqual(started, ["a1", "b1"]);
    b.finish();
    await b.result;
    const c = s.run({ key: k("user", "c"), class: "interactive", surface: "app_icon" }, async () => {
      started.push("c1");
      return "done" as const;
    });
    assert.equal(await c, "done");
    assert.deepEqual(started, ["a1", "b1", "c1"]);
    for (const job of a) job.finish();
    await Promise.all(a.map((job) => job.result));
  });

  it("a key that keeps going idle and coming back does not starve a backlogged one", async () => {
    // P = 1. A has a backlog. B and C each send one job at a time, the next as
    // soon as the other's starts, so each of them is idle between its jobs.
    // A key coming back joins the end of the round: A is served within one round.
    const s = scheduler();
    const started: string[] = [];
    const a = [1, 2, 3].map((n) => submit(s, started, `a${n}`, k("user", "a")));
    let current = submit(s, started, "b1", k("user", "b"));
    await flush();
    assert.deepEqual(started, ["a1"]);
    a[0]!.finish();
    for (let round = 2; round <= 7; round += 1) {
      await flush();
      const last = started.at(-1)!;
      // Whoever just started, the other of B and C queues its next job.
      if (last.startsWith("b") || last.startsWith("c")) {
        const next = last.startsWith("b") ? `c${round}` : `b${round}`;
        const previous = current;
        current = submit(s, started, next, next.startsWith("b") ? k("user", "b") : k("user", "c"));
        previous.finish();
      } else {
        a.find((job) => job.name === last)!.finish();
      }
    }
    await flush();
    assert.deepEqual(started, ["a1", "b1", "a2", "c2", "a3", "b4", "c6", "b7"]);
    current.finish();
    await Promise.all(a.map((job) => job.result));
  });

  it("keys a job by its uploader, or by its server when there is none", () => {
    assert.equal(imageDecodeKey({ uploaderType: "user", uploaderId: "u1", serverId: "s1" }), "user:u1");
    assert.equal(imageDecodeKey({ uploaderType: "agent", uploaderId: "a1" }), "agent:a1");
    assert.equal(imageDecodeKey({ serverId: "s1" }), "server:s1");
  });
});
