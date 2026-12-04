import assert from "node:assert/strict";
import { vi } from "vitest";
import "./helpers/domSetup";
import { countRenderedMessages, domNodeCount, RENDERED_MESSAGE_SELECTOR } from "../src/observability/domCounts";
import {
  __resetWebMemoryForTest,
  buildWebMemoryAttrs,
  hasPerformanceMemory,
  readJsHeapMb,
  startWebMemory,
  stopWebMemory,
  WEB_MEMORY_INTERVAL_MS,
  WEB_MEMORY_STARTUP_DELAY_MS,
} from "../src/observability/webMemory";
import type { PerformanceMemoryLike, PerformanceWithMemoryLike, WebMemoryAttrs } from "../src/observability/webMemory";
import { resetPrivacyModeForTests, setPrivacyMode } from "../src/store/privacyMode";
import { __resetAuthTraceForTest, webTraceCanQueue } from "../src/utils/webAuthTrace";

const MB = 1024 * 1024;
const chromiumMemory: PerformanceMemoryLike = {
  usedJSHeapSize: 123.4 * MB,
  totalJSHeapSize: 200.6 * MB,
  jsHeapSizeLimit: 4096 * MB,
};

let events: Array<{ name: string; attrs: WebMemoryAttrs }> = [];
let queueOpen = true;
let memory: PerformanceMemoryLike | null | undefined = chromiumMemory;
let memoryReads = 0;

/** A Chromium-like `performance` whose `memory` getter counts reads (a real read starts the 20-minute cache). */
function chromiumPerformance(read: () => PerformanceMemoryLike | null | undefined = () => memory): PerformanceWithMemoryLike {
  const perf = {};
  Object.defineProperty(perf, "memory", {
    configurable: true,
    enumerable: true,
    get: () => {
      memoryReads += 1;
      return read();
    },
  });
  return perf;
}

function setVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
}

function renderTimeline(rows: number): void {
  const timeline = document.createElement("div");
  timeline.setAttribute("data-testid", "message-content-surface");
  for (let index = 0; index < rows; index += 1) {
    const row = document.createElement("div");
    row.setAttribute("data-timeline-message-id", `m-c0ffee00-${index}`);
    row.setAttribute("data-message-id", `m-c0ffee00-${index}`);
    // The message body carries data-message-id too; it must not count twice.
    const body = document.createElement("div");
    body.setAttribute("data-message-id", `m-c0ffee00-${index}`);
    body.textContent = "secret message text";
    row.appendChild(body);
    timeline.appendChild(row);
  }
  document.body.appendChild(timeline);
}

beforeEach(() => {
  events = [];
  queueOpen = true;
  memory = chromiumMemory;
  memoryReads = 0;
  document.body.innerHTML = "";
  setVisibility("visible");
  vi.useFakeTimers();
  __resetWebMemoryForTest({
    emitter: (name, attrs) => events.push({ name, attrs }),
    canQueue: () => queueOpen,
    performance: () => chromiumPerformance(),
  });
});

afterEach(() => {
  __resetWebMemoryForTest();
  vi.useRealTimers();
  document.body.innerHTML = "";
  setVisibility("visible");
});

test("readJsHeapMb rounds bytes to MB and rejects absent or malformed performance.memory", () => {
  assert.deepEqual(readJsHeapMb(chromiumMemory), { used: 123, total: 201, limit: 4096 });
  assert.equal(readJsHeapMb(undefined), null);
  assert.equal(readJsHeapMb(null), null);
  assert.equal(readJsHeapMb({ usedJSHeapSize: "12", totalJSHeapSize: 1, jsHeapSizeLimit: 1 }), null);
  assert.equal(readJsHeapMb({ usedJSHeapSize: Number.NaN, totalJSHeapSize: 1, jsHeapSizeLimit: 1 }), null);
  assert.equal(readJsHeapMb({ usedJSHeapSize: -1, totalJSHeapSize: 1, jsHeapSizeLimit: 1 }), null);
});

test("counts elements and timeline message rows once each, reading no ids or text", () => {
  assert.equal(RENDERED_MESSAGE_SELECTOR, "[data-timeline-message-id]");
  renderTimeline(3);
  assert.equal(countRenderedMessages(), 3);
  assert.equal(domNodeCount(), document.getElementsByTagName("*").length);
  assert.equal(countRenderedMessages(null), null);
  assert.equal(domNodeCount(null), null);
});

test("buildWebMemoryAttrs carries numbers and closed enums only", () => {
  renderTimeline(2);
  setVisibility("hidden");
  const attrs = buildWebMemoryAttrs("periodic", { memory: chromiumMemory, uptimeMs: 95 * 60_000 + 20_000 });
  assert.ok(attrs);
  assert.equal(attrs.sample, "periodic");
  assert.equal(attrs.uptime_min, 95);
  assert.equal(attrs.js_heap_used_mb, 123);
  assert.equal(attrs.js_heap_total_mb, 201);
  assert.equal(attrs.js_heap_limit_mb, 4096);
  assert.equal(attrs.message_count, 2);
  assert.equal(attrs.dom_node_count, document.getElementsByTagName("*").length);
  assert.equal(attrs.visibility, "hidden");
  assert.equal(attrs.route_kind, "other");
  assert.equal(attrs.active_surface, "other");
  const serialized = JSON.stringify(attrs);
  assert.doesNotMatch(serialized, /c0ffee00|secret/);
  for (const [key, value] of Object.entries(attrs)) {
    assert.ok(typeof value === "number" || typeof value === "string" || value === null, `${key} is ${typeof value}`);
  }
});

test("buildWebMemoryAttrs returns null without performance.memory", () => {
  assert.equal(buildWebMemoryAttrs("startup", { memory: undefined }), null);
});

test("samples once after the startup delay, then every 10 minutes, until stopped", () => {
  startWebMemory();
  vi.advanceTimersByTime(WEB_MEMORY_STARTUP_DELAY_MS - 1);
  assert.equal(events.length, 0);
  vi.advanceTimersByTime(1);
  assert.deepEqual(events.map((event) => [event.name, event.attrs.sample]), [["slock.web.memory", "startup"]]);
  vi.advanceTimersByTime(WEB_MEMORY_INTERVAL_MS * 2);
  assert.deepEqual(events.map((event) => event.attrs.sample), ["startup", "periodic", "periodic"]);

  // A second start is a no-op (one timer chain per page).
  startWebMemory();
  vi.advanceTimersByTime(WEB_MEMORY_INTERVAL_MS);
  assert.equal(events.length, 4);

  stopWebMemory();
  vi.advanceTimersByTime(WEB_MEMORY_INTERVAL_MS * 3);
  assert.equal(events.length, 4);
  assert.equal(vi.getTimerCount(), 0);

  // Stopped, a later start begins a fresh chain.
  startWebMemory();
  vi.advanceTimersByTime(WEB_MEMORY_STARTUP_DELAY_MS);
  assert.deepEqual(events.slice(4).map((event) => event.attrs.sample), ["startup"]);
});

test("detects performance.memory without reading it: the first heap read is the startup sample's", () => {
  assert.equal(hasPerformanceMemory(chromiumPerformance()), true);
  assert.equal(hasPerformanceMemory({}), false);
  assert.equal(hasPerformanceMemory(null), false);
  assert.equal(memoryReads, 0, "the in-check calls no getter");

  startWebMemory();
  assert.equal(memoryReads, 0, "start schedules without reading the heap");
  vi.advanceTimersByTime(WEB_MEMORY_STARTUP_DELAY_MS - 1);
  assert.equal(memoryReads, 0, "nothing read before the first sample");
  vi.advanceTimersByTime(1);
  assert.equal(memoryReads, 1);
  assert.equal(events.length, 1);
  vi.advanceTimersByTime(WEB_MEMORY_INTERVAL_MS);
  assert.equal(memoryReads, 2, "one read per sample");
});

test("schedules nothing where performance.memory is absent (non-Chromium)", () => {
  __resetWebMemoryForTest({
    emitter: (name, attrs) => events.push({ name, attrs }),
    canQueue: () => true,
    performance: () => ({ now: () => 0 }),
  });
  startWebMemory();
  assert.equal(vi.getTimerCount(), 0);
  vi.advanceTimersByTime(WEB_MEMORY_STARTUP_DELAY_MS + WEB_MEMORY_INTERVAL_MS);
  assert.equal(events.length, 0);
});

test("measures nothing while the trace queue would drop it (no receiver or privacy mode on)", () => {
  queueOpen = false;
  const querySpy = vi.spyOn(document, "querySelectorAll");
  startWebMemory();
  vi.advanceTimersByTime(WEB_MEMORY_STARTUP_DELAY_MS + WEB_MEMORY_INTERVAL_MS);
  assert.equal(events.length, 0);
  assert.equal(querySpy.mock.calls.length, 0);
  querySpy.mockRestore();

  // Gate opens later: the next tick samples.
  queueOpen = true;
  vi.advanceTimersByTime(WEB_MEMORY_INTERVAL_MS);
  assert.deepEqual(events.map((event) => event.attrs.sample), ["periodic"]);
});

test("a throwing emitter or heap getter never escapes the timer", () => {
  __resetWebMemoryForTest({
    emitter: () => {
      throw new Error("boom");
    },
    canQueue: () => true,
    performance: () => chromiumPerformance(),
  });
  startWebMemory();
  assert.doesNotThrow(() => vi.advanceTimersByTime(WEB_MEMORY_STARTUP_DELAY_MS));

  memoryReads = 0;
  __resetWebMemoryForTest({
    emitter: (name, attrs) => events.push({ name, attrs }),
    canQueue: () => true,
    performance: () =>
      chromiumPerformance(() => {
        throw new Error("getter");
      }),
  });
  startWebMemory();
  assert.doesNotThrow(() => vi.advanceTimersByTime(WEB_MEMORY_STARTUP_DELAY_MS + WEB_MEMORY_INTERVAL_MS));
  assert.equal(events.length, 0);
  assert.equal(memoryReads, 2, "the throwing getter was reached on both ticks");
});

test("the default gate is the trace transport's own: receiver configured and privacy mode not on", () => {
  try {
    __resetAuthTraceForTest({ traceUrl: "" });
    resetPrivacyModeForTests();
    setPrivacyMode(false);
    assert.equal(webTraceCanQueue(), false, "no VITE_WEB_TRACE_URL: nothing queues");

    __resetAuthTraceForTest({ traceUrl: "https://trace.example.test" });
    assert.equal(webTraceCanQueue(), true);

    resetPrivacyModeForTests();
    assert.equal(webTraceCanQueue(), true, "unanswered: held like every other web event");

    setPrivacyMode(true);
    assert.equal(webTraceCanQueue(), false, "privacy mode on: dropped");
  } finally {
    resetPrivacyModeForTests();
    __resetAuthTraceForTest();
  }
});
