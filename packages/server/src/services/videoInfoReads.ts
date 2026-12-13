// Bounds on GET /attachments/:id/video-info (task #proj-raft-ui:#364): each read pulls up to
// VIDEO_INFO_HEAD_BYTES + VIDEO_INFO_MAX_MOOV_BYTES from storage into memory, so the process
// runs only a few at once and remembers each answer by attachment id (the bytes behind an id
// never change). Requests for an id already being read wait for that read instead of starting
// another. Past the cap a request waits briefly in a short queue; when the queue is full or the
// wait runs out it gets `busy`, which the route answers as "no rate" (never an error).

export const VIDEO_INFO_MAX_CONCURRENT_READS = 3;
export const VIDEO_INFO_MAX_QUEUED_READS = 32;
export const VIDEO_INFO_QUEUE_WAIT_MS = 3_000;
export const VIDEO_INFO_CACHE_ENTRIES = 2_000;

export type VideoInfoRead =
  | { outcome: "cached" | "read"; frameRate: number | null }
  | { outcome: "busy"; frameRate: null };

export interface VideoInfoReadsOptions {
  maxConcurrent?: number;
  maxQueued?: number;
  queueWaitMs?: number;
  cacheEntries?: number;
}

export interface VideoInfoReads {
  /**
   * `id`'s frame rate: remembered, or read with `read` within the limits. A rejected `read` is
   * passed on and not remembered (the next request reads again).
   */
  frameRate(id: string, read: () => Promise<number | null>): Promise<VideoInfoRead>;
}

export function createVideoInfoReads({
  maxConcurrent = VIDEO_INFO_MAX_CONCURRENT_READS,
  maxQueued = VIDEO_INFO_MAX_QUEUED_READS,
  queueWaitMs = VIDEO_INFO_QUEUE_WAIT_MS,
  cacheEntries = VIDEO_INFO_CACHE_ENTRIES,
}: VideoInfoReadsOptions = {}): VideoInfoReads {
  // A Map keeps insertion order: re-inserting on a hit makes the first key the least recent.
  const cache = new Map<string, number | null>();
  const inFlight = new Map<string, Promise<number | null>>();
  let running = 0;
  const queue: Array<{ start: () => void }> = [];

  const remember = (id: string, frameRate: number | null) => {
    cache.delete(id);
    cache.set(id, frameRate);
    while (cache.size > cacheEntries) cache.delete(cache.keys().next().value as string);
  };

  /** Resolves true once a slot is held, false when there is none in time. */
  const acquire = (): Promise<boolean> => {
    if (running < maxConcurrent) {
      running += 1;
      return Promise.resolve(true);
    }
    if (queue.length >= maxQueued) return Promise.resolve(false);
    return new Promise((resolve) => {
      const waiter = {
        start: () => {
          clearTimeout(timer);
          resolve(true);
        },
      };
      const timer = setTimeout(() => {
        const at = queue.indexOf(waiter);
        if (at >= 0) queue.splice(at, 1);
        resolve(false);
      }, queueWaitMs);
      queue.push(waiter);
    });
  };

  const release = () => {
    const next = queue.shift();
    if (next) next.start(); // the slot passes straight on
    else running -= 1;
  };

  return {
    async frameRate(id, read) {
      if (cache.has(id)) {
        const frameRate = cache.get(id)!;
        remember(id, frameRate);
        return { outcome: "cached", frameRate };
      }
      const pending = inFlight.get(id);
      if (pending) return { outcome: "read", frameRate: await pending };
      if (!(await acquire())) return { outcome: "busy", frameRate: null };
      // Another request may have started or finished this id while we waited for the slot.
      if (cache.has(id)) {
        release();
        const frameRate = cache.get(id)!;
        remember(id, frameRate);
        return { outcome: "cached", frameRate };
      }
      const started = inFlight.get(id);
      if (started) {
        release();
        return { outcome: "read", frameRate: await started };
      }
      let settle!: (frameRate: Promise<number | null>) => void;
      // In the map before `read` starts, so it is removed after it, whatever `read` does.
      const reading = new Promise<number | null>((resolve) => { settle = resolve; });
      inFlight.set(id, reading);
      settle((async () => {
        try {
          const frameRate = await read();
          remember(id, frameRate);
          return frameRate;
        } finally {
          inFlight.delete(id);
          release();
        }
      })());
      return { outcome: "read", frameRate: await reading };
    },
  };
}
