import assert from "node:assert/strict";
import "./helpers/domSetup";
import { vi } from "vitest";
import { __resetBootTimingForTest, bootAuthConnectionAttrs, markBootMilestone, startBootTiming } from "../src/boot/bootTiming";
import { RUNTIME_API_BASE } from "../src/runtimeEndpoints";

/** The connection behind the /auth/me response boot_timing times (auth_*_ms connection fields, auth_reused_conn). */

let events: Array<Record<string, unknown>> = [];
let clock = 100;
const API = new URL(RUNTIME_API_BASE, window.location.href).href.replace(/\/$/, "");
const PROXY = "app://raft/__raft/boot-read/api";

type Entry = { name: string; responseEnd: number } & Partial<Record<"startTime" | "fetchStart" | "connectStart" | "connectEnd" | "secureConnectionStart" | "requestStart" | "responseStart", number>>;

beforeEach(() => {
  events = [];
  clock = 100;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  __resetBootTimingForTest((_name, attrs) => events.push(attrs));
});

afterEach(() => {
  __resetBootTimingForTest();
  vi.restoreAllMocks();
});

function resourceEntries(entries: Entry[]): void {
  const original = performance.getEntriesByType.bind(performance);
  vi.spyOn(performance, "getEntriesByType").mockImplementation(((type: string) =>
    type === "resource" ? entries.map((entry) => ({ initiatorType: "fetch", entryType: "resource", ...entry })) : original(type)) as typeof performance.getEntriesByType);
}

function load(entries: Entry[]): Record<string, unknown> {
  resourceEntries(entries);
  clock = 100;
  startBootTiming({ pathname: "/s/acme/settings", search: "" });
  clock = 900;
  markBootMilestone("auth");
  clock = 1_000;
  markBootMilestone("frame");
  assert.equal(events.length, 1);
  return events[0]!;
}

/** The request opened its own connection (DNS, TCP, TLS); queueing before the request goes out after it. */
const COLD: Entry = {
  name: `${API}/auth/me`,
  startTime: 120.2,
  fetchStart: 120.2,
  connectStart: 140.4,
  connectEnd: 260.6,
  secureConnectionStart: 190.1,
  requestStart: 480.5,
  responseStart: 590.4,
  responseEnd: 600.7,
};

test("a new connection: every phase time, in ms since navigation start, with the TLS start", () => {
  const event = load([COLD]);
  assert.equal(event.auth_answered_ms, 601);
  assert.equal(event.auth_start_ms, 120);
  assert.equal(event.auth_connect_start_ms, 140);
  assert.equal(event.auth_connect_end_ms, 261);
  assert.equal(event.auth_secure_start_ms, 190);
  assert.equal(event.auth_request_start_ms, 481);
  assert.equal(event.auth_response_start_ms, 590);
  assert.equal(event.auth_reused_conn, false);
  // The readout for a preflight / queue: time before the request that is not the connection.
  const beforeRequest = (event.auth_request_start_ms as number) - (event.auth_start_ms as number);
  const connect = (event.auth_connect_end_ms as number) - (event.auth_connect_start_ms as number);
  assert.equal(beforeRequest - connect, 240);
});

test("a reused connection: connectStart = connectEnd (= fetchStart), no TLS start", () => {
  const event = load([{ name: `${API}/auth/me`, startTime: 120, fetchStart: 120, connectStart: 120, connectEnd: 120, secureConnectionStart: 0, requestStart: 300, responseStart: 420, responseEnd: 430 }]);
  assert.equal(event.auth_reused_conn, true);
  assert.equal(event.auth_connect_start_ms, 120);
  assert.equal(event.auth_connect_end_ms, 120);
  assert.equal(event.auth_secure_start_ms, null);
  assert.equal(event.auth_request_start_ms, 300);
  assert.equal(event.auth_response_start_ms, 420);
});

test("plain http (no TLS) on a new connection: secure start null, the rest kept", () => {
  const event = load([{ ...COLD, secureConnectionStart: 0 }]);
  assert.equal(event.auth_secure_start_ms, null);
  assert.equal(event.auth_reused_conn, false);
  assert.equal(event.auth_connect_end_ms, 261);
});

test("phase times the browser hid (cross-origin without Timing-Allow-Origin): all null, auth_answered_ms kept", () => {
  const event = load([{ name: `${API}/auth/me`, startTime: 120, fetchStart: 120, connectStart: 0, connectEnd: 0, secureConnectionStart: 0, requestStart: 0, responseStart: 0, responseEnd: 600 }]);
  assert.equal(event.auth_answered_ms, 600);
  for (const field of ["auth_start_ms", "auth_connect_start_ms", "auth_connect_end_ms", "auth_secure_start_ms", "auth_request_start_ms", "auth_response_start_ms", "auth_reused_conn"]) {
    assert.equal(event[field], null, field);
  }
});

test("main's boot-read proxy answered: no network timing of the page's own, all null", () => {
  const event = load([{ ...COLD, name: `${PROXY}/auth/me` }]);
  assert.equal(event.auth_answered_ms, 601);
  assert.equal(event.auth_request_start_ms, null);
  assert.equal(event.auth_reused_conn, null);
});

test("the fields come from the same response auth_answered_ms took (after a 401 and a refresh, the retry's)", () => {
  const event = load([
    COLD,
    { name: `${API}/auth/me`, startTime: 700, fetchStart: 700, connectStart: 700, connectEnd: 700, requestStart: 710, responseStart: 800, responseEnd: 810 },
    // After auth applied: not this load's answer.
    { ...COLD, startTime: 950, requestStart: 960, responseEnd: 990 },
  ]);
  assert.equal(event.auth_answered_ms, 810);
  assert.equal(event.auth_start_ms, 700);
  assert.equal(event.auth_request_start_ms, 710);
  assert.equal(event.auth_reused_conn, true);
});

test("no /auth/me entry: every field null; /servers entries never fill them", () => {
  const event = load([{ ...COLD, name: `${API}/servers` }]);
  assert.equal(event.auth_answered_ms, null);
  assert.equal(event.auth_request_start_ms, null);
  assert.equal(event.auth_connect_start_ms, null);
  assert.equal(event.auth_reused_conn, null);
});

test("extraction never throws on a partial entry", () => {
  assert.deepEqual(bootAuthConnectionAttrs({ name: `${API}/auth/me`, responseEnd: 10, requestStart: 5 }, false), {
    auth_start_ms: null,
    auth_connect_start_ms: null,
    auth_connect_end_ms: null,
    auth_secure_start_ms: null,
    auth_request_start_ms: 5,
    auth_response_start_ms: null,
    auth_reused_conn: null,
  });
});

test("a sub-millisecond new connection is not taken for a reused one (compared before rounding)", () => {
  const event = load([{ ...COLD, connectStart: 140.2, connectEnd: 140.6, secureConnectionStart: 140.3 }]);
  assert.equal(event.auth_connect_start_ms, 140);
  assert.equal(event.auth_connect_end_ms, 141);
  assert.equal(event.auth_reused_conn, false);
  assert.equal(event.auth_secure_start_ms, 140);
});

test("a cold start whose preflight opened the connection: the request reads reused, the cost is in the pre-request gap", () => {
  // Preflight 120-460 opened the socket (connect 130-260); the GET reuses it: connectStart = connectEnd = fetchStart.
  const event = load([{ name: `${API}/auth/me`, startTime: 120, fetchStart: 120, connectStart: 120, connectEnd: 120, requestStart: 460, responseStart: 590, responseEnd: 600 }]);
  assert.equal(event.auth_reused_conn, true);
  const gap = (event.auth_request_start_ms as number) - (event.auth_start_ms as number) - ((event.auth_connect_end_ms as number) - (event.auth_connect_start_ms as number));
  assert.equal(gap, 340);
});
