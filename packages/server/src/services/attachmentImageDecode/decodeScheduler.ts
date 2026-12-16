// The fair scheduler in front of the native image decoder
// (#raft-architecture:#75, design §3.2). It replaces one FIFO per server
// process, in which one person's slow or many uploads made everyone else's
// thumbnails wait and then fail.
//
// - P slots (SLOCK_ATTACHMENT_IMAGE_DECODE_CONCURRENCY), each one decode job.
// - Two classes. `interactive`: a request is waiting for the job.
//   `background`: nobody is (the direct-upload worker). Background jobs hold
//   at most P − 1 slots; with P = 1 a queued background job does not start
//   while an interactive one is queued. A running background job is not
//   preempted, so with P = 1 a request can still wait behind one the worker
//   already started, up to its own wait (and then be refused, queue_timeout):
//   a known limit of P = 1.
// - One FIFO per key (the acting uploader, `uploaderType:uploaderId`), keys
//   served round-robin within a class: a key that comes back after being
//   idle joins the end of the round, not its head. A key has at most K = max(1, floor(P/2))
//   jobs running, so one person's ten files run one at a time while other
//   people's interleave. With P = 1 that is the only slot: one key's slow
//   job still makes every other key wait, which is why P defaults to 2
//   (nativeThumbnail.ts).
// - Bounded: at most `perKeyQueueLimit` jobs waiting per key and `queueLimit`
//   in all; a job waits at most its class's wait. Past any of these it is
//   refused with AttachmentImageDecodeUnavailable("queue_full" |
//   "queue_timeout"), which callers already treat as "try again".
//
// A slot is held while `fn` runs and freed as soon as it settles, so a job
// whose process was killed (or abandoned when even SIGKILL could not end it)
// frees its slot at once.
import {
  imageDecodeInflight,
  imageDecodeQueueWaitSeconds,
  imageDecodeQueued,
} from "../../metrics";

export type ImageDecodeClass = "interactive" | "background";

/** What a decode job is for, as metric labels: closed sets only. */
export type ImageDecodeSurface = "attachment" | "app_icon" | "mcp_icon";

export interface ImageDecodeSchedulerConfig {
  /** P: decode jobs running at once. */
  concurrency: number;
  /** Jobs waiting in all; one more is refused (queue_full). */
  queueLimit: number;
  /** Jobs one key may have waiting; one more is refused (queue_full). */
  perKeyQueueLimit: number;
  /** How long an interactive job waits for a slot before it is refused (queue_timeout). */
  queueTimeoutMs: number;
  /** The same for a background job. */
  backgroundQueueTimeoutMs: number;
}

/** Whose job it is: `uploaderType:uploaderId`, or `server:<serverId>` when no person is behind it. Made only by imageDecodeKey. */
export type ImageDecodeKey = string & { readonly __imageDecodeKey: unique symbol };

export interface ImageDecodeTicket {
  key: ImageDecodeKey;
  class: ImageDecodeClass;
  surface: ImageDecodeSurface;
}

/** The refusal the scheduler throws; the caller maps it to its own error type. */
export class ImageDecodeQueueRefusal extends Error {
  constructor(readonly reason: "queue_full" | "queue_timeout") {
    super(reason === "queue_full" ? "image decode queue is full" : "timed out waiting for an image decode slot");
    this.name = "ImageDecodeQueueRefusal";
  }
}

/** The scheduler key of an acting uploader, or of the server when there is none. */
export function imageDecodeKey(input: { uploaderType?: string | null; uploaderId?: string | null; serverId?: string | null }): ImageDecodeKey {
  if (input.uploaderType && input.uploaderId) return `${input.uploaderType}:${input.uploaderId}` as ImageDecodeKey;
  return `server:${input.serverId ?? "unknown"}` as ImageDecodeKey;
}

/** K: jobs one key may have running at once. */
export function perKeyInflightLimit(concurrency: number): number {
  return Math.max(1, Math.floor(concurrency / 2));
}

interface Waiter {
  ticket: ImageDecodeTicket;
  enqueuedAt: number;
  start: () => void;
  refuse: (error: ImageDecodeQueueRefusal) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

export class ImageDecodeScheduler {
  private readonly perKeyLimit: number;
  private running = 0;
  private readonly runningByClass: Record<ImageDecodeClass, number> = { interactive: 0, background: 0 };
  private readonly runningByKey = new Map<ImageDecodeKey, number>();
  /** Per class, one FIFO per key, keys in the order they first queued. */
  private readonly queues: Record<ImageDecodeClass, Map<ImageDecodeKey, Waiter[]>> = { interactive: new Map(), background: new Map() };
  private readonly queuedByClass: Record<ImageDecodeClass, number> = { interactive: 0, background: 0 };
  private readonly queuedByKey = new Map<ImageDecodeKey, number>();
  /**
   * When each key last got a slot (a counter), while it has jobs running or
   * waiting. The round goes to the waiting key served longest ago. A key that
   * becomes active (new, or back after being idle) is placed at the end of
   * the current round (serveCount − 0.5): after every key already waiting
   * since the last serve, so keys that keep going idle and coming back cannot
   * jump ahead of a backlogged one. Ties go to the key that queued first.
   */
  private readonly lastServed = new Map<ImageDecodeKey, number>();
  private serveCount = 0;

  constructor(private readonly config: ImageDecodeSchedulerConfig) {
    this.perKeyLimit = perKeyInflightLimit(config.concurrency);
  }

  /** Runs `fn` in a slot once the ticket's turn comes; rejects with ImageDecodeQueueRefusal when it does not come in time. */
  async run<R>(ticket: ImageDecodeTicket, fn: () => Promise<R>): Promise<R> {
    await this.acquire(ticket);
    try {
      return await fn();
    } finally {
      this.release(ticket);
    }
  }

  /** For tests and diagnostics. */
  snapshot(): { running: number; queued: number; runningByClass: Record<ImageDecodeClass, number> } {
    return {
      running: this.running,
      queued: this.queuedByClass.interactive + this.queuedByClass.background,
      runningByClass: { ...this.runningByClass },
    };
  }

  private acquire(ticket: ImageDecodeTicket): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let started = false;
      const waiter: Waiter = {
        ticket,
        enqueuedAt: performance.now(),
        start: () => {
          started = true;
          resolve();
        },
        refuse: reject,
        timer: null,
      };
      // Over a limit before this job joins: it is still started if it can
      // run right away (a job that needs no queue is not refused for a full
      // one), otherwise refused.
      const queueFull = this.totalQueued() >= this.config.queueLimit
        || (this.queuedByKey.get(ticket.key) ?? 0) >= this.config.perKeyQueueLimit;
      this.enqueue(waiter);
      // Joining can only make this job eligible, never another one: every
      // other eligible job was started by the last pump.
      this.pump();
      if (started) return;
      if (queueFull) {
        this.dequeue(waiter);
        reject(new ImageDecodeQueueRefusal("queue_full"));
        this.pump();
        return;
      }
      const waitMs = ticket.class === "background" ? this.config.backgroundQueueTimeoutMs : this.config.queueTimeoutMs;
      waiter.timer = setTimeout(() => {
        waiter.timer = null;
        this.dequeue(waiter);
        imageDecodeQueueWaitSeconds.observe({ surface: ticket.surface, class: ticket.class }, (performance.now() - waiter.enqueuedAt) / 1000);
        waiter.refuse(new ImageDecodeQueueRefusal("queue_timeout"));
        // An interactive job leaving may let a background one take the slot (P = 1).
        this.pump();
      }, waitMs);
      if (typeof waiter.timer === "object" && "unref" in waiter.timer) waiter.timer.unref();
    });
  }

  private release(ticket: ImageDecodeTicket): void {
    this.running -= 1;
    this.runningByClass[ticket.class] -= 1;
    const left = (this.runningByKey.get(ticket.key) ?? 1) - 1;
    if (left > 0) this.runningByKey.set(ticket.key, left);
    else this.runningByKey.delete(ticket.key);
    this.forgetIfIdle(ticket.key);
    imageDecodeInflight.set({ class: ticket.class }, this.runningByClass[ticket.class]);
    this.pump();
  }

  /** Starts every job that may start now: interactive first, then background within its share. */
  private pump(): void {
    while (this.running < this.config.concurrency) {
      const next = this.pick("interactive") ?? (this.backgroundMayStart() ? this.pick("background") : null);
      if (!next) return;
      this.dequeue(next);
      if (next.timer) clearTimeout(next.timer);
      const { ticket } = next;
      this.running += 1;
      this.runningByClass[ticket.class] += 1;
      this.runningByKey.set(ticket.key, (this.runningByKey.get(ticket.key) ?? 0) + 1);
      this.serveCount += 1;
      this.lastServed.set(ticket.key, this.serveCount);
      imageDecodeInflight.set({ class: ticket.class }, this.runningByClass[ticket.class]);
      imageDecodeQueueWaitSeconds.observe({ surface: ticket.surface, class: ticket.class }, (performance.now() - next.enqueuedAt) / 1000);
      next.start();
    }
  }

  /** Background never takes the last slot; with one slot, it takes it only when no interactive job is waiting. */
  private backgroundMayStart(): boolean {
    if (this.config.concurrency === 1) return this.queuedByClass.interactive === 0;
    return this.runningByClass.background < this.config.concurrency - 1;
  }

  /** The head of the waiting key served longest ago that is under its in-flight limit (round-robin). */
  private pick(cls: ImageDecodeClass): Waiter | null {
    let best: Waiter | null = null;
    let bestServed = Number.POSITIVE_INFINITY;
    for (const [key, fifo] of this.queues[cls]) {
      if ((this.runningByKey.get(key) ?? 0) >= this.perKeyLimit) continue;
      const served = this.lastServed.get(key) ?? this.serveCount;
      if (served < bestServed) {
        best = fifo[0] ?? null;
        bestServed = served;
      }
    }
    return best;
  }

  private enqueue(waiter: Waiter): void {
    const { key, class: cls } = waiter.ticket;
    if (!this.lastServed.has(key)) this.lastServed.set(key, this.serveCount - 0.5);
    const fifo = this.queues[cls].get(key);
    if (fifo) fifo.push(waiter);
    else this.queues[cls].set(key, [waiter]);
    this.queuedByClass[cls] += 1;
    this.queuedByKey.set(key, (this.queuedByKey.get(key) ?? 0) + 1);
    imageDecodeQueued.set({ class: cls }, this.queuedByClass[cls]);
  }

  private dequeue(waiter: Waiter): void {
    const { key, class: cls } = waiter.ticket;
    const fifo = this.queues[cls].get(key);
    const index = fifo ? fifo.indexOf(waiter) : -1;
    if (!fifo || index < 0) return;
    fifo.splice(index, 1);
    if (fifo.length === 0) this.queues[cls].delete(key);
    this.queuedByClass[cls] -= 1;
    const left = (this.queuedByKey.get(key) ?? 1) - 1;
    if (left > 0) this.queuedByKey.set(key, left);
    else this.queuedByKey.delete(key);
    this.forgetIfIdle(key);
    imageDecodeQueued.set({ class: cls }, this.queuedByClass[cls]);
  }

  private forgetIfIdle(key: ImageDecodeKey): void {
    if (!this.runningByKey.has(key) && !this.queuedByKey.has(key)) this.lastServed.delete(key);
  }

  private totalQueued(): number {
    return this.queuedByClass.interactive + this.queuedByClass.background;
  }
}
