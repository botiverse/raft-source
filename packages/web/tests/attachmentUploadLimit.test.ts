import assert from "node:assert/strict";
import { vi } from "vitest";
import { ATTACHMENT_UPLOAD_CONTROL_TIMEOUT_MS } from "../src/utils/directAttachmentUpload";
import {
  resetAttachmentUploadLimitForTests,
  resolveAttachmentUploadLimits,
} from "../src/utils/attachmentUploadLimit";
import type { AttachmentUploadLimitSource } from "../src/utils/attachmentUploadLimit";
import { useMonthlyUploadQuotaStore } from "../src/store/monthlyUploadQuotaStore";
import { useServerStore } from "../src/store/serverStore";

/** The single-file ceiling the composer would check against, or null. */
async function resolveAttachmentUploadLimitBytes(api: AttachmentUploadLimitSource): Promise<number | null> {
  return (await resolveAttachmentUploadLimits(api))?.maxBytes ?? null;
}

function source(responses: Array<{ data: unknown } | Error>) {
  const calls: string[] = [];
  let index = 0;
  return {
    calls,
    get: async <T,>(path: string): Promise<{ data: T }> => {
      calls.push(path);
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (next instanceof Error) throw next;
      return next as { data: T };
    },
  };
}

beforeEach(() => {
  resetAttachmentUploadLimitForTests();
  useMonthlyUploadQuotaStore.setState({ serverId: null, quota: null });
});

test("reports the ceiling the server served, verbatim", async () => {
  // A number that matches no plan constant: anything that re-derives the
  // ceiling locally cannot produce it.
  const api = source([{ data: { maxBytes: 137 * 1024 * 1024 } }]);

  assert.equal(await resolveAttachmentUploadLimitBytes(api), 137 * 1024 * 1024);
  assert.deepEqual(api.calls, ["/attachments/upload-capabilities"]);
});

test("a different served ceiling produces a different answer", async () => {
  const api = source([{ data: { maxBytes: 12 * 1024 * 1024 } }]);

  assert.equal(await resolveAttachmentUploadLimitBytes(api), 12 * 1024 * 1024);
});

test("an unreachable capability endpoint yields null, never a substituted ceiling", async () => {
  // This is the fail-safe contract: unknown blocks the upload. Returning any
  // number here — the Free constant, the plan limit, Infinity — would reinstate
  // the defect this replaces, so the assertion is deliberately `null` and not
  // "some small number".
  const api = source([new Error("network down")]);

  assert.equal(await resolveAttachmentUploadLimitBytes(api), null);
});

test("a non-positive or non-finite served ceiling is treated as unknown", async () => {
  for (const maxBytes of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    resetAttachmentUploadLimitForTests();
    const api = source([{ data: { maxBytes } }]);
    assert.equal(await resolveAttachmentUploadLimitBytes(api), null, `maxBytes=${String(maxBytes)}`);
  }
});

test("each selection re-reads the ceiling instead of reusing an earlier answer", async () => {
  // The value is not cached on purpose. A ceiling can move under a tab that
  // never navigates: the plan can change on the same server, and the
  // direct-upload threshold can change on a deploy with no client event at all.
  const api = source([{ data: { maxBytes: 4096 } }]);

  assert.equal(await resolveAttachmentUploadLimitBytes(api), 4096);
  assert.equal(await resolveAttachmentUploadLimitBytes(api), 4096);
  assert.deepEqual(api.calls, [
    "/attachments/upload-capabilities",
    "/attachments/upload-capabilities",
  ]);
});

test("a ceiling that changes on the same server is picked up by the next selection", async () => {
  // The regression @Cody blocked on: `server:plan-updated` reaches
  // `applyServerPatch`, which does not fire the reset registry, so a cached
  // ceiling would survive a same-server plan change. Both directions are
  // wrong — a lowered cap re-creates the original defect (accept now, fail
  // later), a raised cap blocks an allowance the user has paid for.
  const api = source([
    { data: { maxBytes: 90 * 1024 * 1024 } },
    { data: { maxBytes: 12 * 1024 * 1024 } },
  ]);

  assert.equal(await resolveAttachmentUploadLimitBytes(api), 90 * 1024 * 1024);
  assert.equal(await resolveAttachmentUploadLimitBytes(api), 12 * 1024 * 1024);

  // And upward, from the new current value.
  const raised = source([{ data: { maxBytes: 200 * 1024 * 1024 } }]);
  assert.equal(await resolveAttachmentUploadLimitBytes(raised), 200 * 1024 * 1024);
});

test("concurrent callers share a single capability request", async () => {
  const api = source([{ data: { maxBytes: 4096 } }]);

  const results = await Promise.all([
    resolveAttachmentUploadLimitBytes(api),
    resolveAttachmentUploadLimitBytes(api),
    resolveAttachmentUploadLimitBytes(api),
  ]);

  assert.deepEqual(results, [4096, 4096, 4096]);
  assert.deepEqual(api.calls, ["/attachments/upload-capabilities"]);
});

test("a failed lookup does not poison later attempts", async () => {
  // Failure must stay retryable: the ceiling is unknown right now, not
  // permanently unavailable.
  const failing = source([new Error("network down")]);
  assert.equal(await resolveAttachmentUploadLimitBytes(failing), null);

  const recovered = source([{ data: { maxBytes: 8192 } }]);
  assert.equal(await resolveAttachmentUploadLimitBytes(recovered), 8192);
});

test("the monthly quota comes with the ceiling, and the upload entries learn it", async () => {
  useServerStore.setState({ current: { id: "server-1" } as never });
  const monthlyUpload = { month: "2026-10", limitBytes: 100 * 1024 * 1024, remainingBytes: 512 * 1024 };
  const api = source([{ data: { maxBytes: 50 * 1024 * 1024, monthlyUpload } }]);

  assert.deepEqual(await resolveAttachmentUploadLimits(api), { maxBytes: 50 * 1024 * 1024, monthlyUpload });
  assert.deepEqual(useMonthlyUploadQuotaStore.getState(), { serverId: "server-1", quota: monthlyUpload });
});

test("no monthly quota (Pro), or a server too old to say, is none", async () => {
  useServerStore.setState({ current: { id: "server-1" } as never });
  for (const data of [{ maxBytes: 4096, monthlyUpload: null }, { maxBytes: 4096 }, { maxBytes: 4096, monthlyUpload: { month: "soon" } }]) {
    resetAttachmentUploadLimitForTests();
    assert.deepEqual(await resolveAttachmentUploadLimits(source([{ data }])), { maxBytes: 4096, monthlyUpload: null }, JSON.stringify(data));
    assert.equal(useMonthlyUploadQuotaStore.getState().quota, null);
  }
});

// #triage:#545: a probe that never answered kept the selection "validating"
// forever and queued every later pick behind it.
test("a capability probe that never answers is aborted and resolves as an unknown ceiling", async () => {
  vi.useFakeTimers();
  try {
    let probeSignal: AbortSignal | undefined;
    const hanging: AttachmentUploadLimitSource = {
      get: (_path, config) => {
        probeSignal = config?.signal;
        return new Promise(() => undefined);
      },
    };
    const limits = resolveAttachmentUploadLimits(hanging);
    await vi.advanceTimersByTimeAsync(ATTACHMENT_UPLOAD_CONTROL_TIMEOUT_MS);
    assert.equal(await limits, null);
    assert.equal(probeSignal?.aborted, true);

    // The timed-out request is not shared with the next selection.
    const next = source([{ data: { maxBytes: 12 } }]);
    assert.equal(await resolveAttachmentUploadLimitBytes(next), 12);
  } finally {
    vi.useRealTimers();
  }
});

test("a fresh request doesn't join one still hanging, and leaves it to the others", async () => {
  const hanging: AttachmentUploadLimitSource = { get: () => new Promise(() => undefined) };
  void resolveAttachmentUploadLimits(hanging);
  const answering = source([{ data: { maxBytes: 34 } }]);
  assert.deepEqual(await resolveAttachmentUploadLimits(answering, { fresh: true }), { maxBytes: 34, monthlyUpload: null });
  assert.deepEqual(answering.calls, ["/attachments/upload-capabilities"]);
  // Without it, the one in flight is shared (asks nothing more).
  const unused = source([{ data: { maxBytes: 56 } }]);
  let settled = false;
  void resolveAttachmentUploadLimits(unused).then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  assert.deepEqual(unused.calls, []);
});
