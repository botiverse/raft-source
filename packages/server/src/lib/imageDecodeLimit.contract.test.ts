import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ImageDecodeBusyError } from "./imageDecodeBusy";
import {
  DEFAULT_IMAGE_DECODE_CONCURRENCY,
  IMAGE_DECODE_SLOT_WAIT_MS,
  imageDecodeConcurrency,
  ImageRenderDeadlineError,
  MAX_IMAGE_DECODE_CONCURRENCY,
  setImageDecodeSlotWaitForTests,
  setImageRenderDeadlineForTests,
  withImageDecodeSlot,
  withImageRenderDeadline,
} from "./imageDecodeLimit";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** Run `count` calls through `slot`, each held until the test lets it go; counts the peak in flight. */
function heldCalls(slot: typeof withImageDecodeSlot, count: number, failing: number[] = []) {
  let inFlight = 0;
  let peak = 0;
  const started: number[] = [];
  const releases = new Map<number, () => void>();
  const results = Array.from({ length: count }, (_, id) => slot(async () => {
    started.push(id);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise<void>((resolve) => releases.set(id, resolve));
    inFlight -= 1;
    if (failing.includes(id)) throw new Error(`decode ${id} failed`);
    return id;
  }));
  return { results, started, releases, peak: () => peak, inFlight: () => inFlight };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("IMAGE_DECODE_CONCURRENCY is an integer clamped to 1..16, the default 2 when unset or not a number", () => {
  assert.equal(DEFAULT_IMAGE_DECODE_CONCURRENCY, 2);
  assert.equal(MAX_IMAGE_DECODE_CONCURRENCY, 16);
  assert.equal(imageDecodeConcurrency(undefined), 2);
  assert.equal(imageDecodeConcurrency(""), 2);
  assert.equal(imageDecodeConcurrency("  "), 2);
  assert.equal(imageDecodeConcurrency("many"), 2);
  assert.equal(imageDecodeConcurrency("3"), 3);
  assert.equal(imageDecodeConcurrency(" 4 "), 4);
  assert.equal(imageDecodeConcurrency("2.9"), 2);
  assert.equal(imageDecodeConcurrency("0"), 1);
  assert.equal(imageDecodeConcurrency("-5"), 1);
  assert.equal(imageDecodeConcurrency("1000"), 16);
});

test("withImageDecodeSlot runs at most the default number of calls at once, in call order", async () => {
  const calls = heldCalls(withImageDecodeSlot, 6);
  await tick();
  assert.deepEqual(calls.started, [0, 1]);
  for (let id = 0; id < 6; id += 1) {
    calls.releases.get(id)!();
    await calls.results[id];
    await tick();
  }
  assert.deepEqual(await Promise.all(calls.results), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(calls.started, [0, 1, 2, 3, 4, 5]);
  assert.equal(calls.peak(), DEFAULT_IMAGE_DECODE_CONCURRENCY);
});

test("a failed decode rejects its own call and gives its slot to the next", async () => {
  const calls = heldCalls(withImageDecodeSlot, 3, [0]);
  await tick();
  assert.deepEqual(calls.started, [0, 1]);
  calls.releases.get(0)!();
  await assert.rejects(calls.results[0]!, /decode 0 failed/);
  await tick();
  assert.deepEqual(calls.started, [0, 1, 2]);
  calls.releases.get(1)!();
  calls.releases.get(2)!();
  assert.deepEqual(await Promise.all(calls.results.slice(1)), [1, 2]);
  assert.equal(calls.inFlight(), 0);
});

test("the shared limit is sized by IMAGE_DECODE_CONCURRENCY when the module loads", async () => {
  vi.stubEnv("IMAGE_DECODE_CONCURRENCY", "3");
  vi.resetModules();
  const { withImageDecodeSlot: slot } = await import("./imageDecodeLimit");
  const calls = heldCalls(slot, 5);
  await tick();
  assert.deepEqual(calls.started, [0, 1, 2]);
  for (const release of calls.releases.values()) release();
  while (calls.started.length < 5) {
    await tick();
    for (const release of calls.releases.values()) release();
  }
  await Promise.all(calls.results);
  assert.equal(calls.peak(), 3);
});

test("a call made from inside a slot runs in it rather than waiting for another (no deadlock at 1)", async () => {
  vi.stubEnv("IMAGE_DECODE_CONCURRENCY", "1");
  vi.resetModules();
  const { withImageDecodeSlot: slot } = await import("./imageDecodeLimit");
  const nested = await slot(async () => slot(async () => "inner"));
  assert.equal(nested, "inner");
  // The outer slot was given back: the next call runs.
  assert.equal(await slot(async () => "after"), "after");
});

test("the in-slot exemption ends with the slot: work started there and run later waits like any call", async () => {
  vi.stubEnv("IMAGE_DECODE_CONCURRENCY", "1");
  vi.resetModules();
  const { withImageDecodeSlot: slot } = await import("./imageDecodeLimit");
  const order: string[] = [];
  let late: Promise<void> | undefined;
  await slot(async () => {
    // Not awaited: it runs after this slot is given back.
    setTimeout(() => { late = slot(async () => { order.push("late"); }); }, 0);
  });
  let releaseHolder!: () => void;
  const holder = slot(() => new Promise<void>((resolve) => { order.push("holder"); releaseHolder = resolve; }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(order, ["holder"], "the late call waits for the one slot");
  releaseHolder();
  await holder;
  await late;
  assert.deepEqual(order, ["holder", "late"]);
});

test("each call records how long it waited for a slot on the current trace", async () => {
  vi.stubEnv("IMAGE_DECODE_CONCURRENCY", "1");
  vi.resetModules();
  const events: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  vi.doMock("../tracing/semanticTrace", () => ({
    safeAddTraceEvent: (name: string, getAttrs: () => Record<string, unknown>) => { events.push({ name, attrs: getAttrs() }); },
  }));
  try {
    const { withImageDecodeSlot: slot } = await import("./imageDecodeLimit");
    await slot(async () => "one");
    assert.equal(events.length, 1);
    assert.equal(events[0]!.name, "image_decode.slot");
    assert.equal(typeof events[0]!.attrs.wait_ms, "number");
    assert.equal(events[0]!.attrs.concurrency, 1);
  } finally {
    vi.doUnmock("../tracing/semanticTrace");
  }
});

test("every server module that runs sharp goes through withImageDecodeSlot (or withImageRenderDeadline, which runs in one)", () => {
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // Test helpers build fixtures with sharp; they never run in the server.
        if (full !== path.join(src, "test")) walk(full);
        continue;
      }
      if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
      const source = readFileSync(full, "utf8");
      if (/from "sharp"/.test(source) && !/(withImageDecodeSlot|withImageRenderDeadline)\(/.test(source)) offenders.push(path.relative(src, full));
    }
  };
  walk(src);
  assert.deepEqual(offenders, []);
});

// Attachment bytes are decoded by a native libvips process per image
// (services/attachmentImageDecode, #raft-architecture:#72), never in this
// process: incident 12-09, a malformed HEIC took the whole server down
// through an in-process decoder.
const ATTACHMENT_DECODE_MODULES = [
  "routes/attachments.ts",
  "services/attachmentUploadWriterService.ts",
  "services/attachmentDirectUploadThumbnailService.ts",
  "services/attachmentThumbnailWorkerService.ts",
  "services/attachmentThumbnailJobService.ts",
  "services/attachmentImageDecode/nativeThumbnail.ts",
  "services/attachmentImageDecode/webpContainer.ts",
  "lib/svgRaster.ts",
];
const importsModule = (source: string, name: string) =>
  new RegExp(`(?:from|import|require)\\s*\\(?\\s*["']${name}["']`).test(source);

test("the attachment thumbnail path never decodes in the server process", () => {
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const file of ATTACHMENT_DECODE_MODULES) {
    const source = readFileSync(path.join(src, file), "utf8");
    for (const decoder of ["sharp", "heic-decode"]) {
      assert.equal(importsModule(source, decoder), false, `${file} must not import ${decoder}`);
    }
  }

  // heic-decode (libheif as WASM) is gone from the server altogether.
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|mts|js|mjs)$/.test(entry.name) && importsModule(readFileSync(full, "utf8"), "heic-decode")) {
        offenders.push(path.relative(src, full));
      }
    }
  };
  walk(src);
  assert.deepEqual(offenders, []);
});

test("#proj-apps:#164: a render past its deadline is answered then, but keeps its slot until it really ends", async () => {
  setImageRenderDeadlineForTests(50);
  try {
    // Two renders that never finish on their own: the default two slots, both held.
    const slow = heldCalls(withImageRenderDeadline, 2);
    const refusals = slow.results.map((result) => result.then(() => null, (error: unknown) => error));
    for (const refusal of await Promise.all(refusals)) assert.ok(refusal instanceof ImageRenderDeadlineError);
    // Both were refused at the deadline, but still run: other image work waits for them.
    assert.equal(slow.inFlight(), 2);
    let started = false;
    const next = withImageDecodeSlot(async () => { started = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(started, false, "no slot until a timed-out render ends");
    slow.releases.get(0)!();
    await next;
    assert.equal(started, true);
    slow.releases.get(1)!();
  } finally {
    setImageRenderDeadlineForTests(null);
  }
});

test("#proj-apps:#164: a render within its deadline resolves as it does; a failure is its own", async () => {
  assert.equal(await withImageRenderDeadline(async () => 7), 7);
  await assert.rejects(withImageRenderDeadline(async () => { throw new Error("bad image"); }), /bad image/);
  await assert.rejects(withImageRenderDeadline(async () => { throw new Error("timeout: 50% complete"); }), ImageRenderDeadlineError, "sharp's own timeout");
});

test("v1.64.0 audit L4: a call behind renders past their deadline is refused busy after the slot wait, and no slot leaks", async () => {
  assert.equal(IMAGE_DECODE_SLOT_WAIT_MS, 10_000);
  setImageRenderDeadlineForTests(20);
  setImageDecodeSlotWaitForTests(60);
  try {
    // Two hostile renders librsvg cannot stop: answered at their deadline, both slots still held.
    const hostile = heldCalls(withImageRenderDeadline, 2);
    for (const result of hostile.results) await assert.rejects(result, ImageRenderDeadlineError);
    assert.equal(hostile.inFlight(), 2);
    // Callers behind them get a clear, retryable failure instead of waiting as long as they run.
    let ran = false;
    const started = performance.now();
    await assert.rejects(withImageDecodeSlot(async () => { ran = true; }), ImageDecodeBusyError);
    await assert.rejects(withImageRenderDeadline(async () => { ran = true; }), ImageDecodeBusyError);
    assert.equal(ran, false, "a refused call never runs");
    assert.ok(performance.now() - started >= 100, "each waited its slot wait first");
    // The refused calls took no slot: once the renders end, both slots are free again.
    hostile.releases.get(0)!();
    hostile.releases.get(1)!();
    await tick();
    const after = heldCalls(withImageDecodeSlot, 2);
    await tick();
    assert.deepEqual(after.started, [0, 1]);
    for (const release of after.releases.values()) release();
    assert.deepEqual(await Promise.all(after.results), [0, 1]);
  } finally {
    setImageRenderDeadlineForTests(null);
    setImageDecodeSlotWaitForTests(null);
  }
});
