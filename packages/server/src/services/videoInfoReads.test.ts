import { afterEach, describe, expect, it, vi } from "vitest";
import { createVideoInfoReads } from "./videoInfoReads";

/** A read that stays open until `finish` is called, counting how many are open at once. */
function gate() {
  let open = 0;
  let peak = 0;
  const finishers: Array<() => void> = [];
  const read = (frameRate: number | null) => () => {
    open += 1;
    peak = Math.max(peak, open);
    return new Promise<number | null>((resolve) => {
      finishers.push(() => {
        open -= 1;
        resolve(frameRate);
      });
    });
  };
  const finishAll = async () => {
    while (finishers.length) {
      finishers.splice(0).forEach((finish) => finish());
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  return { read, finishAll, get peak() { return peak; }, get open() { return open; } };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createVideoInfoReads", () => {
  afterEach(() => vi.useRealTimers());

  it("reads an id once and answers again from memory", async () => {
    const reads = createVideoInfoReads();
    const read = vi.fn(async () => 25);
    expect(await reads.frameRate("a", read)).toEqual({ outcome: "read", frameRate: 25 });
    expect(await reads.frameRate("a", read)).toEqual({ outcome: "cached", frameRate: 25 });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("remembers a file that gives no rate too", async () => {
    const reads = createVideoInfoReads();
    const read = vi.fn(async () => null);
    await reads.frameRate("a", read);
    expect(await reads.frameRate("a", read)).toEqual({ outcome: "cached", frameRate: null });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("shares one read among concurrent requests for the same id", async () => {
    const reads = createVideoInfoReads();
    const g = gate();
    const read = vi.fn(g.read(30));
    const answers = Promise.all(Array.from({ length: 20 }, () => reads.frameRate("a", read)));
    await tick();
    await g.finishAll();
    expect((await answers).map((a) => a.frameRate)).toEqual(Array(20).fill(30));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("keeps at most maxConcurrent storage reads open, however many ids are asked for", async () => {
    const reads = createVideoInfoReads({ maxConcurrent: 3, maxQueued: 100 });
    const g = gate();
    const answers = Promise.all(Array.from({ length: 40 }, (_, i) => reads.frameRate(`id-${i}`, g.read(24))));
    await tick();
    expect(g.open).toBe(3);
    await g.finishAll();
    expect((await answers).every((a) => a.outcome === "read" && a.frameRate === 24)).toBe(true);
    expect(g.peak).toBe(3);
  });

  it("answers busy, not an error, past the queue, and does not remember it", async () => {
    const reads = createVideoInfoReads({ maxConcurrent: 2, maxQueued: 1 });
    const g = gate();
    const held = [reads.frameRate("a", g.read(25)), reads.frameRate("b", g.read(25)), reads.frameRate("c", g.read(25))];
    await tick();
    expect(await reads.frameRate("d", g.read(25))).toEqual({ outcome: "busy", frameRate: null });
    await g.finishAll();
    await Promise.all(held);
    expect(await reads.frameRate("d", async () => 50)).toEqual({ outcome: "read", frameRate: 50 });
  });

  it("answers busy when the wait in the queue runs out", async () => {
    vi.useFakeTimers();
    const reads = createVideoInfoReads({ maxConcurrent: 1, maxQueued: 5, queueWaitMs: 1000 });
    const g = gate();
    const held = reads.frameRate("a", g.read(25));
    const waiting = reads.frameRate("b", g.read(25));
    await vi.advanceTimersByTimeAsync(1001);
    expect(await waiting).toEqual({ outcome: "busy", frameRate: null });
    expect(g.open).toBe(1);
    vi.useRealTimers();
    await g.finishAll();
    await held;
  });

  it("passes a failed read on, frees its slot and reads again next time", async () => {
    const reads = createVideoInfoReads({ maxConcurrent: 1 });
    await expect(reads.frameRate("a", async () => { throw new Error("storage down"); })).rejects.toThrow("storage down");
    expect(await reads.frameRate("a", async () => 60)).toEqual({ outcome: "read", frameRate: 60 });
  });

  it("forgets the least recently used id past cacheEntries", async () => {
    const reads = createVideoInfoReads({ cacheEntries: 2 });
    await reads.frameRate("a", async () => 24);
    await reads.frameRate("b", async () => 25);
    await reads.frameRate("a", async () => 0); // a is now the most recent
    await reads.frameRate("c", async () => 30); // b goes
    const again = vi.fn(async () => 25);
    expect((await reads.frameRate("a", again)).outcome).toBe("cached");
    expect((await reads.frameRate("b", again)).outcome).toBe("read");
    expect(again).toHaveBeenCalledTimes(1);
  });
});
