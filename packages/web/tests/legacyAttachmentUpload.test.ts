import assert from "node:assert/strict";
import axios from "axios";
import { vi } from "vitest";

import { AttachmentUploadClientError, AttachmentUploadTimeoutError } from "../src/utils/directAttachmentUpload";
import type { UploadPhaseTimings } from "../src/utils/directAttachmentUpload";
import {
  LEGACY_ATTACHMENT_UPLOAD_IDLE_TIMEOUT_MS,
  LEGACY_ATTACHMENT_UPLOAD_RESPONSE_TIMEOUT_MS,
  postLegacyAttachment,
  uploadLegacyAttachmentWithIdleTimeout,
} from "../src/utils/legacyAttachmentUpload";

type ScheduledDeadline = {
  active: boolean;
  onTimeout: () => void;
  timeoutMs: number;
};

function fakeDeadlineScheduler() {
  const deadlines: ScheduledDeadline[] = [];
  return {
    deadlines,
    scheduleDeadline(onTimeout: () => void, timeoutMs: number) {
      const deadline = { active: true, onTimeout, timeoutMs };
      deadlines.push(deadline);
      return () => {
        deadline.active = false;
      };
    },
  };
}

function pendingUntilAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const abort = () => reject(new DOMException("Request aborted", "AbortError"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

test("legacy upload progress renews the idle deadline and a true stall becomes retryable", async () => {
  const scheduler = fakeDeadlineScheduler();
  let markProgress = () => undefined;
  const result = uploadLegacyAttachmentWithIdleTimeout({
    scheduleDeadline: scheduler.scheduleDeadline,
    upload: async (context) => {
      markProgress = context.markProgress;
      return pendingUntilAbort(context.signal);
    },
  });

  assert.equal(scheduler.deadlines.length, 1);
  assert.equal(scheduler.deadlines[0]?.timeoutMs, LEGACY_ATTACHMENT_UPLOAD_IDLE_TIMEOUT_MS);
  markProgress();
  assert.equal(scheduler.deadlines[0]?.active, false, "progress cancels the stale deadline");
  assert.equal(scheduler.deadlines.length, 2, "progress starts a fresh idle window");

  scheduler.deadlines[1]!.onTimeout();
  await assert.rejects(
    result,
    (error: unknown) => error instanceof AttachmentUploadClientError
      && error.code === "UPLOAD_STALLED"
      && error.retryable,
  );
  assert.equal(scheduler.deadlines[1]?.active, false, "terminal cleanup cancels the live deadline");
});

test("legacy upload swaps the transfer-stall deadline for the response deadline after every byte is sent", async () => {
  const scheduler = fakeDeadlineScheduler();
  let markProgress = () => undefined;
  let markTransferComplete = () => undefined;
  let finishUpload: (value: string) => void = () => undefined;
  const result = uploadLegacyAttachmentWithIdleTimeout({
    scheduleDeadline: scheduler.scheduleDeadline,
    upload: async (context) => {
      markProgress = context.markProgress;
      markTransferComplete = context.markTransferComplete;
      return await new Promise<string>((resolve) => {
        finishUpload = resolve;
      });
    },
  });

  markProgress();
  assert.equal(scheduler.deadlines.length, 2);
  assert.equal(scheduler.deadlines[1]?.active, true);

  markTransferComplete();
  assert.equal(
    scheduler.deadlines[1]?.active,
    false,
    "server-side saving must not be mislabeled as a stalled browser transfer",
  );
  assert.equal(scheduler.deadlines.length, 3, "the wait for the answer is bounded too");
  assert.equal(scheduler.deadlines[2]?.timeoutMs, LEGACY_ATTACHMENT_UPLOAD_RESPONSE_TIMEOUT_MS);
  markProgress();
  assert.equal(scheduler.deadlines.length, 3, "late progress cannot re-arm a completed transfer");

  finishUpload("attachment-after-slow-save");
  assert.equal(await result, "attachment-after-slow-save");
});

test("caller cancellation stays cancellation instead of being misreported as a stall", async () => {
  const scheduler = fakeDeadlineScheduler();
  const caller = new AbortController();
  const result = uploadLegacyAttachmentWithIdleTimeout({
    signal: caller.signal,
    scheduleDeadline: scheduler.scheduleDeadline,
    upload: ({ signal }) => pendingUntilAbort(signal),
  });

  caller.abort(new DOMException("Composer closed", "AbortError"));
  await assert.rejects(
    result,
    (error: unknown) => error instanceof DOMException
      && error.name === "AbortError"
      && !(error instanceof AttachmentUploadClientError),
  );
  assert.equal(scheduler.deadlines[0]?.active, false);
});

// #triage:#545: the response to a fully sent upload used to be awaited
// forever (a network switch or a backgrounded tab loses it), leaving the
// attachment at ~99%.
test("an upload whose answer never comes after the last byte ends in a retryable stall and is aborted", async () => {
  vi.useFakeTimers();
  try {
    let requestSignal: AbortSignal | undefined;
    let rejected = false;
    const result = uploadLegacyAttachmentWithIdleTimeout({
      upload: async (context) => {
        requestSignal = context.signal;
        context.markProgress();
        context.markTransferComplete();
        // Never settles, even once aborted: the deadline must not depend on it.
        return await new Promise<string>(() => undefined);
      },
    });
    const settled = assert.rejects(
      result,
      (error: unknown) => error instanceof AttachmentUploadTimeoutError
        && error.code === "UPLOAD_STALLED"
        && error.phase === "response"
        && error.retryable,
    ).then(() => { rejected = true; });

    await vi.advanceTimersByTimeAsync(LEGACY_ATTACHMENT_UPLOAD_IDLE_TIMEOUT_MS);
    assert.equal(rejected, false, "server-side saving is not a stalled transfer");
    await vi.advanceTimersByTimeAsync(LEGACY_ATTACHMENT_UPLOAD_RESPONSE_TIMEOUT_MS - LEGACY_ATTACHMENT_UPLOAD_IDLE_TIMEOUT_MS);
    await settled;
    assert.equal(requestSignal?.aborted, true, "the request is aborted so a late answer cannot land");
    assert.equal(vi.getTimerCount(), 0);
  } finally {
    vi.useRealTimers();
  }
});

test("a success arriving after the response deadline is not used", async () => {
  const scheduler = fakeDeadlineScheduler();
  let finishUpload: (value: string) => void = () => undefined;
  const result = uploadLegacyAttachmentWithIdleTimeout({
    scheduleDeadline: scheduler.scheduleDeadline,
    upload: async (context) => {
      context.markTransferComplete();
      return await new Promise<string>((resolve) => {
        finishUpload = resolve;
      });
    },
  });

  scheduler.deadlines.at(-1)!.onTimeout();
  finishUpload("late-attachment");
  await assert.rejects(
    result,
    (error: unknown) => error instanceof AttachmentUploadTimeoutError && error.phase === "response",
  );
});

test("the legacy POST records sending the body and waiting for the server's answer (#triage:#560)", async () => {
  vi.useFakeTimers({ now: 2_000_000 });
  try {
    const timings: UploadPhaseTimings = { prepareMs: 12 };
    const file = Object.assign(new Blob([new Uint8Array(8)], { type: "image/jpeg" }), { name: "p.jpg", lastModified: 0 }) as File;
    const uploaded = await postLegacyAttachment({
      api: {
        post: (async (_url: string, _body: unknown, config: { onUploadProgress: (event: unknown) => void }) => {
          vi.setSystemTime(Date.now() + 5_000);
          config.onUploadProgress({ loaded: 8, total: 8 });
          vi.setSystemTime(Date.now() + 1_200);
          return { data: { attachments: [{ id: "a-1", thumbnailUrl: null }] } };
        }) as never,
      },
      channelId: "channel-1",
      file,
      timings,
      onProgress: () => undefined,
    });
    assert.equal(uploaded.id, "a-1");
    assert.deepEqual(timings, { prepareMs: 12, requestBodyMs: 5_000, responseWaitMs: 1_200 });
  } finally {
    vi.useRealTimers();
  }
});

test("a legacy POST answered with an HTTP error still records the wait, and a resent body is timed afresh", async () => {
  vi.useFakeTimers({ now: 3_000_000 });
  try {
    const file = Object.assign(new Blob([new Uint8Array(8)], { type: "image/jpeg" }), { name: "p.jpg", lastModified: 0 }) as File;
    const failed: UploadPhaseTimings = {};
    await assert.rejects(postLegacyAttachment({
      api: {
        post: (async (_url: string, _body: unknown, config: { onUploadProgress: (event: unknown) => void }) => {
          vi.setSystemTime(Date.now() + 2_000);
          config.onUploadProgress({ loaded: 8, total: 8 });
          vi.setSystemTime(Date.now() + 90_000);
          throw new axios.AxiosError("HTTP 500", "ERR_BAD_RESPONSE", undefined, null, { status: 500 } as never);
        }) as never,
      },
      channelId: "channel-1",
      file,
      timings: failed,
      onProgress: () => undefined,
    }));
    assert.deepEqual(failed, { requestBodyMs: 2_000, responseWaitMs: 90_000 });

    // As api/client.ts does after a 401: refresh the token, send the same request again.
    // Real axios, so the per-send hook runs as it does in the app; a small body
    // reports one progress event at full size on each send.
    const resent: UploadPhaseTimings = {};
    const progress: number[] = [];
    let sends = 0;
    const client = axios.create({
      adapter: async (config) => {
        sends += 1;
        vi.setSystemTime(Date.now() + (sends === 1 ? 1_000 : 4_000));
        config.onUploadProgress?.({ loaded: 8, total: 8, bytes: 8, lengthComputable: true } as never);
        vi.setSystemTime(Date.now() + (sends === 1 ? 600 : 300));
        if (sends === 1) {
          throw new axios.AxiosError("expired", "ERR_BAD_REQUEST", config, null, { status: 401, statusText: "", headers: {}, config, data: {} });
        }
        return { status: 200, statusText: "OK", headers: {}, config, data: { attachments: [{ id: "a-2", thumbnailUrl: null }] } };
      },
    });
    client.interceptors.response.use(undefined, async (error) => {
      vi.setSystemTime(Date.now() + 2_000); // the token refresh
      return client(error.config);
    });
    await postLegacyAttachment({
      api: client,
      channelId: "channel-1",
      file,
      timings: resent,
      onProgress: (value) => progress.push(value),
    });
    assert.equal(sends, 2);
    assert.deepEqual(resent, { requestBodyMs: 4_000, responseWaitMs: 300 });
    assert.deepEqual(progress, [99, 99], "the resend moves the progress bar again");
  } finally {
    vi.useRealTimers();
  }
});
