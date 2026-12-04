import { describe, expect, it } from "vitest";
import { buildCohort } from "./cohort";
import { type LoadMetrics, toPageRunRows } from "./pageRuns";

const load = (arm: "on" | "off", lcp: number): LoadMetrics => ({ arm, contentMs: lcp - 10, lcp, cls: 0.01, fcp: 100, ttfb: 50, inp: null, commitSha: "abc", messagesFetched: 300, bootReads: arm === "on" ? 2 : 0, preflights: 1, status429: 0, status5xx: 0, scriptBytes: 1000 });
const ctx = { project: "raft-web", env: "staging", runId: "r1", toolVersion: "0.2.0", takenAt: "2026-11-12T00:00:00Z", origin: "https://web.example", page: "channel", state: "release", net: "fast", ab: "boot-prefetch", verdict: "better", host: { host_cpu_count: 10, host_benchmark_ms: 4.2 } };

describe("toPageRunRows", () => {
  it("one row per load, both arms, indexed per arm, with the shared context", () => {
    const rows = toPageRunRows({ on: [load("on", 400), load("on", 410)], off: [load("off", 900)] }, ctx);
    expect(rows.map((r) => [r.arm, r.run_idx, r.lcp_ms])).toEqual([["on", 0, 400], ["on", 1, 410], ["off", 0, 900]]);
    for (const r of rows) expect(r).toMatchObject({ project: "raft-web", env: "staging", run_id: "r1", tool_version: "0.2.0", commit_sha: "abc", verdict: "better" });
  });
  it("puts Raft's own metrics in extra, named with their unit", () => {
    const [r] = toPageRunRows({ on: [load("on", 400)], off: [] }, ctx);
    expect(Object.keys(r.extra).every((k) => /_(ms|count|bytes)$/.test(k))).toBe(true);
    expect(r.extra).toMatchObject({ content_ms: 390, boot_read_count: 2, preflight_count: 1 });
    expect(r.inp_ms).toBeNull();
    expect(r.ttfb_ms).toBeNull();
  });
  it("says on every row which machine measured it", () => {
    const rows = toPageRunRows({ on: [load("on", 400)], off: [load("off", 900)] }, ctx);
    for (const r of rows) expect(r.extra).toMatchObject({ host_cpu_count: 10, host_benchmark_ms: 4.2 });
    const [unknown] = toPageRunRows({ on: [load("on", 400)], off: [] }, { ...ctx, host: { host_cpu_count: 2, host_benchmark_ms: null } });
    expect(unknown.extra.host_benchmark_ms).toBeNull();
  });
  it("takes each row's commit from its own load", () => {
    const rows = toPageRunRows({ on: [{ ...load("on", 400), commitSha: "old" }], off: [{ ...load("off", 900), commitSha: "new" }] }, ctx);
    expect(rows.map((r) => r.commit_sha)).toEqual(["old", "new"]);
  });
  it("stores cohort identity and real TTFB when unintercepted (--ab none)", () => {
    const cohort = buildCohort({
      browserWhere: "browser-run",
      edgeColo: "SIN",
      hostCpuCount: 10,
      hostBenchmarkMs: 4.2,
      device: { browserCpuCount: 4, browserMemoryGb: 2, browserBenchmarkMs: 17.5 },
      connectRttSamplesMs: [12],
      fixture: "bench-v1@5395d2b0",
    });
    const [r] = toPageRunRows({ on: [{ ...load("on", 400), serverTimingMs: 28.4 }], off: [] }, { ...ctx, ab: "none", cohort, storeTtfb: true });
    expect(r.ttfb_ms).toBe(50);
    expect(r.extra).toMatchObject({
      browser_where: "browser-run",
      edge_colo: "SIN",
      fixture_tag: "bench-v1@5395d2b0",
      browser_cpu_count: 4,
      browser_benchmark_ms: 17.5,
      connect_rtt_ms: 12,
      server_timing_ms: 28.4,
    });
  });
  it("writes flat unit-suffixed LoAF metrics into extra when present without breaking unit conventions", () => {
    const [r] = toPageRunRows(
      {
        on: [
          {
            ...load("on", 400),
            loaf: {
              count: 2,
              totalMs: 210,
              blockingMs: 110,
              maxMs: 130,
              scriptMs: 170,
              styleAndLayoutMs: 30,
              forcedStyleAndLayoutMs: 24,
              topScripts: [],
            },
          },
        ],
        off: [],
      },
      ctx,
    );
    expect(Object.keys(r.extra).every((k) => /_(ms|count|bytes)$/.test(k))).toBe(true);
    expect(r.extra).toMatchObject({
      loaf_count: 2,
      loaf_total_ms: 210,
      loaf_blocking_ms: 110,
      loaf_max_ms: 130,
      loaf_forced_layout_ms: 24,
    });
  });
});
