import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import "./helpers/domSetup";
import { vi } from "vitest";
import {
  __resetBootTimingForTest,
  bootTablesRowsBucket,
  markBootMilestone,
  markBootTablesRestored,
  setBootLongTaskSnapshotProvider,
  startBootTiming,
} from "../src/boot/bootTiming";
import { RUNTIME_API_BASE } from "../src/runtimeEndpoints";

/** The marks between the bundle and the first frame (locale, mounted, tables, layout render, answers, long tasks). */

let events: Array<Record<string, unknown>> = [];
let clock = 100;
/** This build's API base, as the page resolves it. */
const API = new URL(RUNTIME_API_BASE, window.location.href).href.replace(/\/$/, "");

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

function at(ms: number, mark: () => void): void {
  clock = ms;
  mark();
}

function resourceEntries(entries: Array<{ name: string; responseEnd: number; initiatorType?: string }>): void {
  const original = performance.getEntriesByType.bind(performance);
  vi.spyOn(performance, "getEntriesByType").mockImplementation(((type: string) =>
    type === "resource"
      ? entries.map((entry) => ({ initiatorType: "fetch", entryType: "resource", ...entry }))
      : original(type)) as typeof performance.getEntriesByType);
}

test("a load reports every first-frame mark, in boot order, once", () => {
  setBootLongTaskSnapshotProvider(() => ({ maxLongTaskMs: 812.4, longTaskCount: 3, totalBlockingTimeMs: 1203.6 }));
  resourceEntries([
    { name: `${API}/auth/me`, responseEnd: 450 },
    { name: `${API}/servers`, responseEnd: 480 },
  ]);
  at(100, () => startBootTiming({ pathname: "/s/acme/channel/c1", search: "" }));
  at(200, () => markBootTablesRestored(4_321));
  at(300, () => markBootMilestone("locale"));
  at(400, () => markBootMilestone("mounted"));
  at(410, () => markBootMilestone("auth_sent"));
  at(900, () => markBootMilestone("auth"));
  at(950, () => markBootMilestone("servers"));
  at(1_000, () => markBootMilestone("layout_render"));
  at(1_100, () => markBootMilestone("frame"));
  // Later marks (StrictMode's second render, another server's layout) do not move the first.
  at(1_150, () => markBootMilestone("layout_render"));
  at(1_150, () => markBootMilestone("mounted"));
  at(1_150, () => markBootMilestone("locale"));
  at(1_150, () => markBootTablesRestored(5));
  at(1_200, () => markBootMilestone("content"));

  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.tables_ms, 200);
  assert.equal(event.tables_rows_bucket, "1k-9k");
  assert.equal(event.locale_ms, 300);
  assert.equal(event.mounted_ms, 400);
  assert.equal(event.auth_answered_ms, 450);
  assert.equal(event.servers_answered_ms, 480);
  assert.equal(event.layout_render_ms, 1_000);
  assert.equal(event.max_long_task_ms, 812);
  assert.equal(event.long_task_count, 3);
  assert.equal(event.total_blocking_ms, 1_204);
  // auth_answered_ms is not in the chain: a boot script's answer can come before auth_sent_ms, even bundle_ms.
  const order = ["bundle_ms", "locale_ms", "mounted_ms", "auth_sent_ms", "auth_ms", "servers_ms", "layout_render_ms", "frame_ms", "content_ms"];
  for (let index = 1; index < order.length; index += 1) {
    const [before, after] = [order[index - 1]!, order[index]!];
    assert.ok((event[before] as number) <= (event[after] as number), `${before} <= ${after}`);
  }
  assert.ok((event.auth_answered_ms as number) <= (event.auth_ms as number));
  assert.ok((event.servers_answered_ms as number) <= (event.servers_ms as number));
});

test("marks not reached, no tables read and no long-task timing are null, not 0", () => {
  resourceEntries([]);
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  markBootTablesRestored(null);
  markBootMilestone("content");
  const [event] = events;
  assert.equal(typeof event.tables_ms, "number", "the read finished");
  assert.equal(event.tables_rows_bucket, null);
  for (const key of ["locale_ms", "mounted_ms", "auth_answered_ms", "servers_answered_ms", "layout_render_ms", "max_long_task_ms", "long_task_count", "total_blocking_ms"]) {
    assert.equal(event[key], null, key);
  }
});

test("a throwing long-task provider costs only those fields", () => {
  setBootLongTaskSnapshotProvider(() => {
    throw new Error("boom");
  });
  startBootTiming({ pathname: "/s/acme/settings", search: "" });
  markBootMilestone("frame");
  assert.equal(events.length, 1);
  assert.equal(events[0].max_long_task_ms, null);
});

test("rows are sent only as a coarse bucket", () => {
  assert.equal(bootTablesRowsBucket(0), "0");
  assert.equal(bootTablesRowsBucket(1), "1-99");
  assert.equal(bootTablesRowsBucket(99), "1-99");
  assert.equal(bootTablesRowsBucket(100), "100-999");
  assert.equal(bootTablesRowsBucket(999), "100-999");
  assert.equal(bootTablesRowsBucket(1_000), "1k-9k");
  assert.equal(bootTablesRowsBucket(9_999), "1k-9k");
  assert.equal(bootTablesRowsBucket(10_000), "10k+");
});

test("auth_answered_ms is the network's arrival of the /auth/me response auth_ms applied, from any sender", () => {
  resourceEntries([
    // A 401 with the expired token, then the retry after the refresh: auth_ms applied the second.
    { name: `${API}/auth/me`, responseEnd: 300.4 },
    { name: "app://raft/__raft/boot-read/api/auth/me", responseEnd: 700.6 },
    // Not the reads timed: another path, a later write, a non-fetch entry.
    { name: `${API}/auth/me/timezone-observation`, responseEnd: 750 },
    { name: `${API}/auth/me`, responseEnd: 2_000 },
    { name: `${API}/servers/s1/members`, responseEnd: 200 },
    { name: `${API}/servers`, responseEnd: 50, initiatorType: "script" },
    { name: `${API}/servers`, responseEnd: 820 },
  ]);
  at(100, () => startBootTiming({ pathname: "/s/acme/settings", search: "" }));
  at(900, () => markBootMilestone("auth"));
  at(1_000, () => markBootMilestone("servers"));
  at(1_100, () => markBootMilestone("frame"));
  assert.equal(events[0].auth_answered_ms, 701);
  assert.equal(events[0].servers_answered_ms, 820);
});

test("before auth applied, the first /auth/me response that arrived counts", () => {
  resourceEntries([
    { name: `${API}/auth/me`, responseEnd: 640 },
    { name: `${API}/auth/me`, responseEnd: 420 },
  ]);
  startBootTiming({ pathname: "/s/acme/channel/c1", search: "" });
  window.dispatchEvent(new window.Event("pagehide"));
  assert.equal(events[0].auth_ms, null);
  assert.equal(events[0].auth_answered_ms, 420);
});

test("the entries record each first-frame mark where it happens (both entries, the first commit, the layout, the tables)", () => {
  const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
  const webFullEntry = read("../src/boot/fullAppEntry.tsx");
  const webPublicEntry = read("../src/boot/publicArtifactEntry.tsx");
  const desktopEntry = read("../../../apps/desktop/frontend/src/main.tsx");
  for (const [name, src] of [["web-full", webFullEntry], ["web-public", webPublicEntry], ["desktop", desktopEntry]] as const) {
    assert.match(src, /const renderRoot = [^\n]*\{\n(?:\s*\/\/[^\n]*\n)*\s*markBootMilestone\("locale"\);/, `the ${name} entry marks locale as its first render starts`);
  }
  assert.match(read("../src/AppProviders.tsx"), /useLayoutEffect\(\(\) => markBootMilestone\("mounted"\), \[\]\);/);
  assert.match(read("../src/components/layout/MainLayout.tsx"), /export default function MainLayout\(\) \{\n(?:\s*\/\/[^\n]*\n)*\s*markBootMilestone\("layout_render"\);/);
  assert.match(read("../src/boot/appBoot.ts"), /hydrateLocalTables\([^)]*\)\);\n(?:\s*\/\/[^\n]*\n)*\s*void localTablesHydrated\.then\(markBootTablesRestored, /);
});

test("a milestone marked before any response ended gives null, never a later response", () => {
  resourceEntries([
    // Only re-reads after the milestones (or the applied answer had no entry).
    { name: `${API}/auth/me`, responseEnd: 950 },
    { name: `${API}/servers`, responseEnd: 1_050 },
  ]);
  at(100, () => startBootTiming({ pathname: "/s/acme/settings", search: "" }));
  at(900, () => markBootMilestone("auth"));
  at(1_000, () => markBootMilestone("servers"));
  at(1_100, () => markBootMilestone("frame"));
  assert.equal(events[0].auth_answered_ms, null);
  assert.equal(events[0].servers_answered_ms, null);
});

test("only this build's API and main's boot-read proxy count, not another origin's /api/auth/me", () => {
  resourceEntries([
    { name: "https://elsewhere.example.test/api/auth/me", responseEnd: 300 },
    { name: "app://other/__raft/boot-read/api/auth/me", responseEnd: 310 },
    { name: `${API}/auth/me-x`, responseEnd: 320 },
    { name: "app://raft/__raft/boot-read/api/servers", responseEnd: 330 },
  ]);
  at(100, () => startBootTiming({ pathname: "/s/acme/settings", search: "" }));
  at(900, () => markBootMilestone("auth"));
  at(1_000, () => markBootMilestone("servers"));
  at(1_100, () => markBootMilestone("frame"));
  assert.equal(events[0].auth_answered_ms, null);
  assert.equal(events[0].servers_answered_ms, 330);
});

test("responses the page's buffer no longer holds still count: the observer's, and those it had not delivered yet", () => {
  resourceEntries([]);
  const observed: string[] = [];
  class FakeObserver {
    constructor(private readonly callback: (list: { getEntries: () => unknown[] }) => void) {}
    observe(options: { type: string; buffered?: boolean }) {
      observed.push(`${options.type}:${options.buffered}`);
      // The buffered delivery: the boot script's /servers, from before the bundle.
      this.callback({ getEntries: () => [{ name: `${API}/servers`, responseEnd: 420, initiatorType: "fetch" }] });
    }
    // Queued but not delivered when the report runs.
    takeRecords() {
      return [{ name: `${API}/auth/me`, responseEnd: 380, initiatorType: "xmlhttprequest" }];
    }
    disconnect() {}
  }
  vi.stubGlobal("PerformanceObserver", FakeObserver);
  try {
    at(100, () => startBootTiming({ pathname: "/s/acme/settings", search: "" }));
    at(900, () => markBootMilestone("auth"));
    at(1_000, () => markBootMilestone("servers"));
    at(1_100, () => markBootMilestone("frame"));
  } finally {
    vi.unstubAllGlobals();
  }
  assert.deepEqual(observed, ["resource:true"]);
  assert.equal(events[0].auth_answered_ms, 380);
  assert.equal(events[0].servers_answered_ms, 420);
});
