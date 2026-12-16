// One bound on sharp work for the whole server process (task #158). sharp
// decodes, resizes and encodes on libuv's thread pool, holding the decoded
// pixels in memory while it does; every place the server runs sharp (comment
// images and publish-check screenshots through objectFileImages.ts, avatars,
// App logos) shares this one limit, so a burst of uploads plus check results
// can't run many decodes at once and spike memory and CPU. Over the limit a
// call waits its turn, in call order, for IMAGE_DECODE_SLOT_WAIT_MS at most;
// then it is refused with ImageDecodeBusyError (503 "try again"). A hostile
// SVG can hold a slot past its render deadline (withImageRenderDeadline), so
// without that bound the calls behind it would wait as long as it runs
// (v1.64.0 audit L4).
//
// Attachment thumbnails and SVG previews are not decoded here at all: each
// is made by its own native libvips process (services/attachmentImageDecode,
// #raft-architecture:#72), bounded there.
//
// Sized by IMAGE_DECODE_CONCURRENCY, read once when this module loads (a
// restart applies a change). sharp's own settings (sharp.concurrency(), its
// cache) are left at their defaults.
import { AsyncLocalStorage } from "node:async_hooks";
import { isInTransaction } from "../db/ambientTransaction";
import { ImageDecodeBusyError } from "./imageDecodeBusy";
import { createConcurrencyLimiter } from "./mapWithConcurrency";
import { safeAddTraceEvent } from "../tracing/semanticTrace";

/** Image decodes at once when IMAGE_DECODE_CONCURRENCY is unset or not a number. */
export const DEFAULT_IMAGE_DECODE_CONCURRENCY = 2;
/** The most IMAGE_DECODE_CONCURRENCY may allow. */
export const MAX_IMAGE_DECODE_CONCURRENCY = 16;

/** IMAGE_DECODE_CONCURRENCY as an integer within 1..MAX, else the default. */
export function imageDecodeConcurrency(raw = process.env.IMAGE_DECODE_CONCURRENCY): number {
  const value = Number(raw?.trim());
  if (!raw?.trim() || !Number.isFinite(value)) return DEFAULT_IMAGE_DECODE_CONCURRENCY;
  return Math.min(MAX_IMAGE_DECODE_CONCURRENCY, Math.max(1, Math.floor(value)));
}

const IMAGE_DECODE_CONCURRENCY = imageDecodeConcurrency();
const limit = createConcurrencyLimiter(IMAGE_DECODE_CONCURRENCY);
// Marks work running in a slot: a call from inside one runs in that slot
// rather than waiting for a second (which, at a limit of 1, never comes). The
// mark ends with the slot: work `fn` starts without awaiting (a timer, a
// queue) still sees the store afterwards, but `held` is false by then, so it
// waits for a slot like any other call.
const holdingSlot = new AsyncLocalStorage<{ held: boolean }>();

/**
 * How long a call waits for a slot before it is refused, in milliseconds:
 * two render deadlines. Real decodes take well under a second each, so a
 * call still waiting then is behind renders that ran past their deadline
 * (a hostile SVG librsvg cannot stop), not behind a burst of ordinary ones.
 */
export const IMAGE_DECODE_SLOT_WAIT_MS = 10_000;
let slotWaitMs = IMAGE_DECODE_SLOT_WAIT_MS;

/** Test seam: the slot wait in milliseconds; null restores IMAGE_DECODE_SLOT_WAIT_MS. */
export function setImageDecodeSlotWaitForTests(ms: number | null): void {
  slotWaitMs = ms ?? IMAGE_DECODE_SLOT_WAIT_MS;
}

/**
 * Run `fn` (sharp work: build the pipeline and await its output inside it)
 * in one of the process's image-decode slots, waiting for a free one first.
 * Resolves or rejects as `fn` does; the slot is given back either way. A call
 * that waits IMAGE_DECODE_SLOT_WAIT_MS without getting one rejects with
 * ImageDecodeBusyError and never runs. How long the call waited goes on the
 * current trace as `image_decode.slot` (`wait_ms`), so a slow image can be
 * told from a long queue; a refused wait as `image_decode.slot_timeout`.
 */
export function withImageDecodeSlot<R>(fn: () => Promise<R>): Promise<R> {
  if (holdingSlot.getStore()?.held) return fn();
  const queuedAt = performance.now();
  const wait = {
    timeoutMs: slotWaitMs,
    onTimeout: () => {
      safeAddTraceEvent("image_decode.slot_timeout", () => ({ wait_ms: Math.round(performance.now() - queuedAt), concurrency: IMAGE_DECODE_CONCURRENCY }));
      return new ImageDecodeBusyError();
    },
  };
  return limit(async () => {
    const waitMs = Math.round(performance.now() - queuedAt);
    safeAddTraceEvent("image_decode.slot", () => ({ wait_ms: waitMs, concurrency: IMAGE_DECODE_CONCURRENCY }));
    const slot = { held: true };
    try {
      return await holdingSlot.run(slot, fn);
    } finally {
      slot.held = false;
    }
  }, wait);
}

/**
 * How long one render of an image a user or a remote server supplied (an App
 * logo or icon, an MCP server's icon) may take once it holds its decode slot,
 * in seconds (#proj-apps:#164). Real images take well under a second (on an
 * 8-core x86 dev host: a 4096x4096 PNG 75 ms, an 8000x8000 PNG 0.25 s, a plain
 * SVG a few ms, as sharp renders it at the output size), so 5 s leaves a 20x
 * margin for a slower or busy host while a hostile SVG is still answered
 * within the request. Also sharp's own `timeout({ seconds })` on the pipeline.
 */
export const IMAGE_RENDER_DEADLINE_SECONDS = 5;
let renderDeadlineMs = IMAGE_RENDER_DEADLINE_SECONDS * 1000;

/** Test seam: the render deadline in milliseconds; null restores IMAGE_RENDER_DEADLINE_SECONDS. */
export function setImageRenderDeadlineForTests(ms: number | null): void {
  renderDeadlineMs = ms ?? IMAGE_RENDER_DEADLINE_SECONDS * 1000;
}

/** A render still running at the deadline (withImageRenderDeadline), or stopped by sharp's own timeout. */
export class ImageRenderDeadlineError extends Error {
  constructor() {
    super(`the image did not render within ${IMAGE_RENDER_DEADLINE_SECONDS} s`);
    this.name = "ImageRenderDeadlineError";
  }
}

/** sharp's own timeout error ("timeout: N% complete"). */
function isSharpTimeout(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("timeout:");
}

/**
 * An image is never rendered inside a DB transaction: a slow one would hold
 * the transaction's row locks while it renders (#proj-apps:#164). A caller
 * that does is a bug, refused (a 500) rather than left to hold a lock.
 */
export function refuseImageRenderInsideTransaction(): void {
  if (isInTransaction()) throw new Error("Images are rendered before the transaction that stores them (#proj-apps:#164)");
}

/**
 * Run `fn` (sharp work over untrusted bytes, each pipeline built with
 * `.timeout({ seconds: IMAGE_RENDER_DEADLINE_SECONDS })`) in an image-decode
 * slot, within the render deadline. Rejects with ImageRenderDeadlineError when
 * the deadline passes or sharp's timeout fires; otherwise as `fn` does.
 *
 * The deadline starts when the slot is held (waiting for one is not the
 * image's doing) and rejects when it passes, whether or not the render has
 * stopped: sharp's timeout is only checked between libvips progress updates,
 * and librsvg renders an SVG in calls it cannot interrupt, so a hostile SVG
 * can run on past it. Such a render keeps its slot until it really ends, so
 * at most IMAGE_DECODE_CONCURRENCY of them run at once and the rest of the
 * thread pool stays free; its late result is dropped. Calls waiting behind it
 * are refused after IMAGE_DECODE_SLOT_WAIT_MS (ImageDecodeBusyError). Killing it needs a
 * process boundary (#raft-architecture:#75).
 */
export function withImageRenderDeadline<R>(fn: () => Promise<R>): Promise<R> {
  return new Promise<R>((resolve, reject) => {
    withImageDecodeSlot(async () => {
      const deadline = setTimeout(() => reject(new ImageRenderDeadlineError()), renderDeadlineMs);
      try {
        return await fn();
      } finally {
        clearTimeout(deadline);
      }
    }).then(resolve, (error: unknown) => reject(isSharpTimeout(error) ? new ImageRenderDeadlineError() : error));
  });
}
