import assert from "node:assert/strict";
import axios from "axios";
import type { CompletedTraceSpan, DesktopLaunchId, DesktopLaunchInfo } from "@botiverse/raft-shared";
import { parseTraceparent } from "@botiverse/raft-shared";
import "./helpers/domSetup";
import {
  __resetBootTimingForTest,
  isBootTimingActive,
  markBootMilestone,
  startBootTiming,
} from "../src/boot/bootTiming";
import { BOOT_REFRESH_GLOBAL, clearBootRefreshHandle } from "../src/boot/bootRefresh";
import type { BootRefreshHandle } from "../src/boot/bootRefresh";
import {
  __setWebHttpClientTraceSinkForTest,
  continueWebHttpClientTrace,
  finishWebHttpClientTrace,
  observePreBundleBootRefreshTrace,
  startWebHttpClientSpan,
} from "../src/utils/webHttpClientTrace";
import { refreshTokensWithDedupe } from "../src/utils/refreshCoordinator";

const VALID_LAUNCH_ID = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b" as DesktopLaunchId;

function installDesktopLaunch(launch: DesktopLaunchInfo | null): void {
  const win = window as unknown as { raftDesktop?: { isDesktop: true; launch?: DesktopLaunchInfo } };
  if (launch === null) {
    delete win.raftDesktop;
  } else {
    win.raftDesktop = { isDesktop: true, launch };
  }
}

let bootEvents: Array<Record<string, unknown>> = [];
let recordedSpans: CompletedTraceSpan[] = [];
const originalAdapter = axios.defaults.adapter;

beforeEach(() => {
  bootEvents = [];
  recordedSpans = [];
  installDesktopLaunch(null);
  clearBootRefreshHandle();
  __resetBootTimingForTest((_name, attrs) => {
    bootEvents.push(attrs);
  });
  __setWebHttpClientTraceSinkForTest({
    record(span) {
      recordedSpans.push(span);
    },
  });
});

afterEach(() => {
  axios.defaults.adapter = originalAdapter;
  installDesktopLaunch(null);
  clearBootRefreshHandle();
  __resetBootTimingForTest();
  __setWebHttpClientTraceSinkForTest(null);
});

test("slock.web.boot_timing carries Desktop launch_after + since_last_launch when both are known values, else neither", () => {
  const boot = (launch: DesktopLaunchInfo | null) => {
    bootEvents = [];
    __resetBootTimingForTest((_name, attrs) => { bootEvents.push(attrs); });
    installDesktopLaunch(launch);
    startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
    markBootMilestone("content");
    return bootEvents[0]!;
  };
  const first = boot({ resumedRoute: null, launchId: VALID_LAUNCH_ID, windowSeq: 0, launchAfter: "update", sinceLastLaunch: "ge_1d" });
  assert.equal(first.launch_after, "update");
  assert.equal(first.since_last_launch, "ge_1d");
  // Without the launch id (it is independent of the grouping keys).
  assert.equal(boot({ resumedRoute: null, launchAfter: "install", sinceLastLaunch: "none" }).launch_after, "install");
  // Older shell, a browser, or a value outside the fixed set: neither.
  for (const launch of [
    { resumedRoute: null },
    null,
    { resumedRoute: null, launchAfter: "reinstall", sinceLastLaunch: "none" } as unknown as DesktopLaunchInfo,
    { resumedRoute: null, launchAfter: "same_version", sinceLastLaunch: "3600000" } as unknown as DesktopLaunchInfo,
    { resumedRoute: null, launchAfter: "same_version" } as DesktopLaunchInfo,
  ]) {
    const attrs = boot(launch);
    assert.equal("launch_after" in attrs || "since_last_launch" in attrs, false, JSON.stringify(launch));
  }
});

test("slock.web.boot_timing carries Desktop launch_id + window_seq when valid, and omits both when absent or malformed", () => {
  installDesktopLaunch({ resumedRoute: null, launchId: VALID_LAUNCH_ID, windowSeq: 0 });
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  markBootMilestone("content");
  assert.equal(bootEvents.length, 1);
  assert.equal(bootEvents[0]!.launch_id, VALID_LAUNCH_ID);
  assert.equal(bootEvents[0]!.window_seq, 0);

  // Older Desktop shell (neither field)
  bootEvents = [];
  __resetBootTimingForTest((_name, attrs) => { bootEvents.push(attrs); });
  installDesktopLaunch({ resumedRoute: null });
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  markBootMilestone("content");
  assert.equal("launch_id" in bootEvents[0]!, false);
  assert.equal("window_seq" in bootEvents[0]!, false);

  // Malformed values rejected defensively
  for (const bad of [
    { resumedRoute: null, launchId: "not-a-uuid" as DesktopLaunchId, windowSeq: 0 },
    { resumedRoute: null, launchId: VALID_LAUNCH_ID, windowSeq: -1 },
    { resumedRoute: null, launchId: VALID_LAUNCH_ID, windowSeq: 1.5 },
  ]) {
    bootEvents = [];
    __resetBootTimingForTest((_name, attrs) => { bootEvents.push(attrs); });
    installDesktopLaunch(bad);
    startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
    markBootMilestone("content");
    assert.equal("launch_id" in bootEvents[0]!, false);
    assert.equal("window_seq" in bootEvents[0]!, false);
  }
});

test("web.http.client attaches launch_id + window_seq ONLY to boot routes during boot, and NEVER after boot settles", () => {
  installDesktopLaunch({ resumedRoute: null, launchId: VALID_LAUNCH_ID, windowSeq: 2 });
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  assert.equal(isBootTimingActive(), true);

  // Boot routes during active boot carry launch_id + window_seq
  for (const [method, url] of [
    ["POST", "/auth/refresh"],
    ["GET", "/auth/me"],
    ["GET", "/servers"],
    ["GET", "/channels/c1"],
    ["GET", "/messages/channel/c1?limit=50"],
    ["GET", "/messages/dm/d1?limit=50"],
  ] as const) {
    startWebHttpClientSpan(method, url, undefined, "https://api.raft.build/api").end({ statusCode: 200 });
  }
  assert.equal(recordedSpans.length, 6);
  for (const span of recordedSpans) {
    assert.equal(span.attrs?.launch_id, VALID_LAUNCH_ID, `boot span ${span.attrs?.["http.route"]} should have launch_id`);
    assert.equal(span.attrs?.window_seq, 2, `boot span ${span.attrs?.["http.route"]} should have window_seq`);
  }

  // Non-boot route during boot must NOT carry launch_id or window_seq
  recordedSpans = [];
  startWebHttpClientSpan("POST", "/messages", undefined, "https://api.raft.build/api").end({ statusCode: 200 });
  startWebHttpClientSpan("GET", "/tasks/server?limit=50", undefined, "https://api.raft.build/api").end({ statusCode: 200 });
  for (const span of recordedSpans) {
    assert.equal("launch_id" in (span.attrs ?? {}), false, `non-boot route ${span.attrs?.["http.route"]} must omit launch_id`);
    assert.equal("window_seq" in (span.attrs ?? {}), false, `non-boot route ${span.attrs?.["http.route"]} must omit window_seq`);
  }

  // Once boot_timing reports, NO subsequent request may carry launch_id or window_seq
  markBootMilestone("content");
  assert.equal(isBootTimingActive(), false);

  recordedSpans = [];
  for (const [method, url] of [
    ["POST", "/auth/refresh"],
    ["GET", "/auth/me"],
    ["GET", "/servers"],
    ["GET", "/channels/c1"],
    ["GET", "/messages/channel/c1?limit=50"],
  ] as const) {
    startWebHttpClientSpan(method, url, undefined, "https://api.raft.build/api").end({ statusCode: 200 });
  }
  assert.equal(recordedSpans.length, 5);
  for (const span of recordedSpans) {
    assert.equal("launch_id" in (span.attrs ?? {}), false, `post-boot ${span.attrs?.["http.route"]} must omit launch_id`);
    assert.equal("window_seq" in (span.attrs ?? {}), false, `post-boot ${span.attrs?.["http.route"]} must omit window_seq`);
  }
});

test("adopted pre-bundle boot GET keeps launch_id + window_seq even if page hid before adoption", () => {
  installDesktopLaunch({ resumedRoute: null, launchId: VALID_LAUNCH_ID, windowSeq: 1 });
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  markBootMilestone("content"); // closes live boot phase

  const tp = "00-11111111111111111111111111111111-2222222222222222-00";
  const cfg = { method: "get", url: "/auth/me", baseURL: "https://api.raft.build/api", headers: {} as Record<string, unknown> };
  continueWebHttpClientTrace(cfg, tp, Date.now() - 50);
  finishWebHttpClientTrace(cfg, { statusCode: 200 });

  assert.equal(recordedSpans.length, 1);
  assert.equal(recordedSpans[0]!.attrs?.launch_id, VALID_LAUNCH_ID);
  assert.equal(recordedSpans[0]!.attrs?.window_seq, 1);
});

test("observePreBundleBootRefreshTrace records one span with exact traceparent/timings/launch attrs for sent requests and none for lock-adopted siblings", async () => {
  installDesktopLaunch({ resumedRoute: null, launchId: VALID_LAUNCH_ID, windowSeq: 0 });
  const tp = "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-00";
  const headers = new Headers({ "x-amz-cf-pop": "NRT57-P2", "content-length": "256" });

  // Case 1: Already finished before bundle ran
  const finishedHandle: BootRefreshHandle = {
    rt: "rt-1",
    p: Promise.resolve({ ok: true, tokens: { accessToken: "at-2", refreshToken: "rt-2" } }),
    done: true,
    ok: true,
    tokens: { accessToken: "at-2", refreshToken: "rt-2" },
    tp,
    t: 1_700_000_000_000,
    d: 1_700_000_000_180,
    st: 200,
    h: headers,
  };
  observePreBundleBootRefreshTrace(finishedHandle, "https://api.raft.build/api");
  observePreBundleBootRefreshTrace(finishedHandle, "https://api.raft.build/api"); // idempotent

  assert.equal(recordedSpans.length, 1);
  const [span] = recordedSpans;
  assert.equal(span!.name, "web.http.client");
  assert.equal(span!.context.traceId, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(span!.context.spanId, "bbbbbbbbbbbbbbbb");
  assert.equal(span!.startTimeMs, 1_700_000_000_000);
  assert.equal(span!.endTimeMs, 1_700_000_000_180);
  assert.equal(span!.durationMs, 180);
  assert.equal(span!.status, "ok");
  assert.equal(span!.attrs?.method, "POST");
  assert.equal(span!.attrs?.["http.route"], "/api/auth/refresh");
  assert.equal(span!.attrs?.status_code, 200);
  assert.equal(span!.attrs?.edge_pop, "NRT57-P2");
  assert.equal(span!.attrs?.response_bytes, 256);
  assert.equal(span!.attrs?.launch_id, VALID_LAUNCH_ID);
  assert.equal(span!.attrs?.window_seq, 0);

  // Case 2: In-flight handle cleared from window before settling still emits once
  recordedSpans = [];
  let resolveInFlight!: (value: { ok: boolean }) => void;
  const inFlightHandle: BootRefreshHandle = {
    rt: "rt-3",
    p: new Promise((resolve) => { resolveInFlight = resolve; }),
    done: false,
    ok: false,
    tokens: null,
    tp: "00-cccccccccccccccccccccccccccccccc-dddddddddddddddd-00",
    t: 1_700_000_001_000,
  };
  (globalThis as Record<string, unknown>)[BOOT_REFRESH_GLOBAL] = inFlightHandle;
  observePreBundleBootRefreshTrace(inFlightHandle, "https://api.raft.build/api");
  clearBootRefreshHandle(inFlightHandle);
  assert.equal(recordedSpans.length, 0);

  inFlightHandle.d = 1_700_000_001_240;
  inFlightHandle.st = 502;
  inFlightHandle.done = true;
  resolveInFlight({ ok: false });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(recordedSpans.length, 1);
  assert.equal(recordedSpans[0]!.status, "error");
  assert.equal(recordedSpans[0]!.attrs?.status_code, 502);
  assert.equal(recordedSpans[0]!.attrs?.launch_id, VALID_LAUNCH_ID);
  assert.equal(recordedSpans[0]!.attrs?.window_seq, 0);

  // Case 3: Sibling window already rotated under Web Lock (no HTTP fetch sent -> no tp/t)
  recordedSpans = [];
  const lockAdoptedSibling: BootRefreshHandle = {
    rt: "rt-4",
    p: Promise.resolve({ ok: true, tokens: { accessToken: "at-5", refreshToken: "rt-5" } }),
    done: true,
    ok: true,
    tokens: { accessToken: "at-5", refreshToken: "rt-5" },
  };
  observePreBundleBootRefreshTrace(lockAdoptedSibling, "https://api.raft.build/api");
  assert.equal(recordedSpans.length, 0, "must not emit a fake HTTP span when sibling already rotated");
});

test("refreshTokensWithDedupe emits web.http.client span with traceparent, and attaches launch attrs during boot only", async () => {
  installDesktopLaunch({ resumedRoute: null, launchId: VALID_LAUNCH_ID, windowSeq: 3 });
  const wireTraceparents: Array<string | undefined> = [];
  let seq = 0;
  axios.defaults.adapter = (async (config: any) => {
    seq += 1;
    const tp = config.headers?.traceparent ?? config.headers?.get?.("traceparent");
    wireTraceparents.push(tp);
    return {
      data: { accessToken: `access-${seq}`, refreshToken: `refresh-${seq}` },
      status: 200,
      statusText: "OK",
      headers: { "x-amz-cf-pop": "ORD58-P1" },
      config,
      request: {},
    };
  }) as never;

  // Boot refresh: carries launch_id + window_seq
  localStorage.setItem("slock_access_token", "expired-at");
  localStorage.setItem("slock_refresh_token", "refresh-0");
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  await refreshTokensWithDedupe();

  assert.equal(recordedSpans.length, 1);
  assert.equal(recordedSpans[0]!.attrs?.["http.route"], "/api/auth/refresh");
  assert.equal(recordedSpans[0]!.attrs?.method, "POST");
  assert.equal(recordedSpans[0]!.attrs?.edge_pop, "ORD58-P1");
  assert.equal(recordedSpans[0]!.attrs?.launch_id, VALID_LAUNCH_ID);
  assert.equal(recordedSpans[0]!.attrs?.window_seq, 3);
  const parsedBootTp = parseTraceparent(wireTraceparents[0]);
  assert.ok(parsedBootTp);
  assert.equal(recordedSpans[0]!.context.traceId, parsedBootTp.traceId);

  // Post-boot refresh: emits span + traceparent, NEVER carries launch_id or window_seq
  markBootMilestone("content");
  recordedSpans = [];
  await refreshTokensWithDedupe();

  assert.equal(recordedSpans.length, 1);
  assert.equal(recordedSpans[0]!.attrs?.["http.route"], "/api/auth/refresh");
  assert.equal("launch_id" in (recordedSpans[0]!.attrs ?? {}), false, "post-boot refresh must omit launch_id");
  assert.equal("window_seq" in (recordedSpans[0]!.attrs ?? {}), false, "post-boot refresh must omit window_seq");
});
