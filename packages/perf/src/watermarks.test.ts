import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildCohort } from "./cohort";
import { checkWatermarks, parseWatermarkFile, readCohort, readValues } from "./watermarks";

const file = { marks: { scroll_slow_frame_pct: { max: 30 }, channel_switch_ms: { max: 800 } } };

describe("checkWatermarks", () => {
  it("passes at or under the line", () => {
    expect(checkWatermarks({ scroll_slow_frame_pct: 30, channel_switch_ms: 400 }, file)).toMatchObject({ ok: true, checked: 2, breaches: [], missing: [] });
  });
  it("reports each metric over its line and by how much", () => {
    const r = checkWatermarks({ scroll_slow_frame_pct: 41.5, channel_switch_ms: 400 }, file);
    expect(r.ok).toBe(false);
    expect(r.breaches).toEqual([{ metric: "scroll_slow_frame_pct", value: 41.5, max: 30, overBy: 11.5 }]);
  });
  it("a watermarked metric with no value fails: not measured is not a pass", () => {
    const r = checkWatermarks({ scroll_slow_frame_pct: 10, channel_switch_ms: null }, file);
    expect(r).toMatchObject({ ok: false, missing: ["channel_switch_ms"] });
  });
  it("no watermarks at all is not ok", () => {
    expect(checkWatermarks({ a: 1 }, { marks: {} }).ok).toBe(false);
  });
  it("supports min lower-bound watermarks (e.g. under_1s_pct pass rate) and combined min+max bounds", () => {
    const passRateFile = parseWatermarkFile({
      marks: {
        "cold_routine.under_1s_pct": { min: 60 },
        "cold_routine.open_to_content_p50_ms": { min: 100, max: 1000 },
      },
    });
    expect(checkWatermarks({ "cold_routine.under_1s_pct": 60, "cold_routine.open_to_content_p50_ms": 850 }, passRateFile)).toMatchObject({
      ok: true,
      checked: 2,
      breaches: [],
    });
    const breached = checkWatermarks({ "cold_routine.under_1s_pct": 42.5, "cold_routine.open_to_content_p50_ms": 1120 }, passRateFile);
    expect(breached.ok).toBe(false);
    expect(breached.breaches).toEqual([
      { metric: "cold_routine.under_1s_pct", value: 42.5, min: 60, underBy: 17.5 },
      { metric: "cold_routine.open_to_content_p50_ms", value: 1120, max: 1000, overBy: 120 },
    ]);
    expect(() => parseWatermarkFile({ marks: { a: { min: 200, max: 100 } } })).toThrow(/min \(200\) > max \(100\)/);
  });
});

describe("checkWatermarks: the page the lines were set on", () => {
  const paged = { page: { server: "qa", channel: "busy" }, marks: { channel_switch_ms: { max: 350 } } };
  it("holds the lines against values of the same page; the values may name more than the lines do", () => {
    expect(checkWatermarks({ channel_switch_ms: 375 }, paged, { server: "qa", channel: "busy", other: "all" })).toMatchObject({ ok: false, checked: 1, pageMatch: "same", pageDiffers: [], breaches: [{ metric: "channel_switch_ms", overBy: 25 }] });
    expect(checkWatermarks({ channel_switch_ms: 300 }, paged, { server: "qa", channel: "busy" })).toMatchObject({ ok: true, pageMatch: "same" });
  });
  it("values of another page neither pass nor fail: nothing is checked, and it is not ok", () => {
    // under the line, and still not a pass
    expect(checkWatermarks({ channel_switch_ms: 100 }, paged, { server: "qa", channel: "small" })).toEqual({ ok: false, checked: 0, breaches: [], missing: [], pageMatch: "different", pageDiffers: [{ key: "channel", lines: "busy", values: "small" }] });
    // over the line, and not a breach
    expect(checkWatermarks({ channel_switch_ms: 900 }, paged, { channel: "busy" })).toMatchObject({ ok: false, breaches: [], pageMatch: "different", pageDiffers: [{ key: "server", lines: "qa", values: null }] });
    // a value of another type is reported as it is
    expect(checkWatermarks({ channel_switch_ms: 100 }, paged, { server: "qa", channel: 7 }).pageDiffers).toEqual([{ key: "channel", lines: "busy", values: 7 }]);
  });
  it("without a page on either side the lines are held as before, and the result says the page is unknown", () => {
    expect(checkWatermarks({ channel_switch_ms: 300 }, paged)).toMatchObject({ ok: true, checked: 1, pageMatch: "unknown" });
    expect(checkWatermarks({ channel_switch_ms: 300, scroll_slow_frame_pct: 20 }, file, { server: "qa", channel: "busy" })).toMatchObject({ ok: true, pageMatch: "unknown" });
  });
});

describe("checkWatermarks: the cohort the lines were set on", () => {
  const cohorted = parseWatermarkFile({
    cohort: { browserWhere: "local", fixture: "bench-v1@5395d2b0", benchmarkMs: 9.0 },
    page: { server: "qa-perf-bench", channel: "bench-v1" },
    marks: { channel_switch_ms: { max: 350 } },
  });
  const matching = buildCohort({
    browserWhere: "local",
    hostCpuCount: 12,
    hostBenchmarkMs: 9.2,
    device: { browserCpuCount: 12, browserMemoryGb: 8, browserBenchmarkMs: 9.2 },
    fixture: "bench-v1@5395d2b0",
  });
  it("passes when both page and cohort match", () => {
    expect(checkWatermarks({ channel_switch_ms: 300 }, cohorted, { server: "qa-perf-bench", channel: "bench-v1" }, matching)).toMatchObject({
      ok: true,
      checked: 1,
      pageMatch: "same",
      cohortMatch: "same",
      cohortDiffers: [],
    });
  });
  it("refuses a Browser Run report or a machine swap against local lines", () => {
    const remote = buildCohort({ browserWhere: "browser-run", hostCpuCount: 12, hostBenchmarkMs: 9.0, device: { browserCpuCount: 4, browserMemoryGb: 2, browserBenchmarkMs: 21.0 }, fixture: "bench-v1@5395d2b0" });
    const res = checkWatermarks({ channel_switch_ms: 150 }, cohorted, { server: "qa-perf-bench", channel: "bench-v1" }, remote);
    expect(res.ok).toBe(false);
    expect(res.checked).toBe(0);
    expect(res.cohortMatch).toBe("different");
    expect(res.cohortDiffers?.map((d) => d.field)).toEqual(["browserWhere", "benchmarkMs"]);
  });
});

describe("readValues and readCohort", () => {
  it("a report gives its metrics, its page, and its cohort", () => {
    const raw = { tool: "raft-perf interact", cohort: { browserWhere: "local" }, page: { server: "qa", channel: "busy" }, metrics: { channel_switch_ms: 300 } };
    expect(readValues(raw)).toEqual({ values: { channel_switch_ms: 300 }, page: { server: "qa", channel: "busy" } });
    expect(readCohort(raw)).toEqual({ browserWhere: "local" });
  });
  it("flattens raft-perf load multi-page reports as <page>.<metric> and derives project/env/state/net identity", () => {
    const raw = {
      tool: "raft-perf load",
      project: "raft-web",
      env: "staging",
      state: "cold",
      net: "fast",
      pages: {
        tasks: { shell_ms: 630, ready_ms: 880, max_raf_gap_ms: 140, api_requests: [] },
        "tasks-all": { shell_ms: 580, ready_ms: 1010, max_raf_gap_ms: null },
      },
    };
    const read = readValues(raw);
    expect(read).toEqual({
      values: {
        "tasks.shell_ms": 630,
        "tasks.ready_ms": 880,
        "tasks.max_raf_gap_ms": 140,
        "tasks-all.shell_ms": 580,
        "tasks-all.ready_ms": 1010,
        "tasks-all.max_raf_gap_ms": null,
      },
      page: { project: "raft-web", env: "staging", state: "cold", net: "fast" },
    });
    const wf = parseWatermarkFile({
      page: { project: "raft-web", env: "staging", state: "cold", net: "fast" },
      marks: {
        "tasks.ready_ms": { max: 1200 },
        "tasks.max_raf_gap_ms": { max: 500 },
        "tasks-all.ready_ms": { max: 1400 },
      },
    });
    expect(checkWatermarks(read.values, wf, read.page)).toMatchObject({ ok: true, checked: 3, pageMatch: "same" });
    expect(checkWatermarks(read.values, wf, { ...read.page, state: "repeat" })).toMatchObject({ ok: false, checked: 0, pageMatch: "different" });
  });
  it("a flat object of values may carry a page too, and it is compared: it cannot pass as 'no page'", () => {
    const read = readValues({ page: { server: "x", channel: "y" }, channel_switch_ms: 300 });
    expect(read).toEqual({ values: { channel_switch_ms: 300 }, page: { server: "x", channel: "y" } });
    expect(checkWatermarks(read.values, { page: { server: "qa", channel: "busy" }, marks: { channel_switch_ms: { max: 350 } } }, read.page)).toMatchObject({ ok: false, pageMatch: "different" });
  });
  it("no page, or a page that is not an object, is no page; values that are not an object are refused", () => {
    expect(readValues({ channel_switch_ms: 300 }).page).toBeNull();
    expect(readCohort({ channel_switch_ms: 300 })).toBeNull();
    expect(readValues({ page: "wa-main", metrics: { a: 1 } })).toEqual({ values: { a: 1 }, page: null });
    expect(() => readValues([1])).toThrow(/not a JSON object/);
    expect(() => readValues(null)).toThrow(/not a JSON object/);
  });
});

describe("parseWatermarkFile", () => {
  it("reads the page and cohort the lines were set on, and refuses malformed ones", () => {
    expect(parseWatermarkFile({ page: { server: "qa", channel: "busy" }, marks: { a: { max: 1 } } }).page).toEqual({ server: "qa", channel: "busy" });
    expect(parseWatermarkFile({ cohort: { browserWhere: "browser-run", edgeColo: "sin", maxBenchmarkMs: 7.5, minBenchmarkMs: 4 }, marks: { a: { max: 1 } } }).cohort).toEqual({
      browserWhere: "browser-run",
      edgeColo: "SIN",
      maxBenchmarkMs: 7.5,
      minBenchmarkMs: 4,
    });
    expect(() => parseWatermarkFile({ cohort: { maxBenchmarkMs: 0 }, marks: { a: { max: 1 } } })).toThrow(/maxBenchmarkMs must be > 0/);
    expect(() => parseWatermarkFile({ cohort: { minBenchmarkMs: 8, maxBenchmarkMs: 7.5 }, marks: { a: { max: 1 } } })).toThrow(/minBenchmarkMs \(8\) > cohort\.maxBenchmarkMs \(7\.5\)/);
    expect(() => parseWatermarkFile({ cohort: {}, marks: { a: { max: 1 } } })).toThrow(/at least one constraint/);
    expect(() => parseWatermarkFile({ cohort: { browserWhere: "cloud" }, marks: { a: { max: 1 } } })).toThrow(/browserWhere/);
    expect(() => parseWatermarkFile({ page: {}, marks: { a: { max: 1 } } })).toThrow(/"page" must be/);
    expect(() => parseWatermarkFile({ page: { channel: 7 }, marks: { a: { max: 1 } } })).toThrow(/"page" must be/);
    expect(() => parseWatermarkFile({ page: "busy", marks: { a: { max: 1 } } })).toThrow(/"page" must be/);
    expect(() => parseWatermarkFile({ page: { channel: " " }, marks: { a: { max: 1 } } })).toThrow(/"page" must be/);
    expect(() => parseWatermarkFile({ page: null, marks: { a: { max: 1 } } })).toThrow(/"page" must be/);
    expect(() => parseWatermarkFile({ page: ["busy"], marks: { a: { max: 1 } } })).toThrow(/"page" must be/);
  });
  it("accepts numeric lines", () => {
    expect(parseWatermarkFile({ runner: "r", marks: { a_ms: { max: 5, note: "n" } } })).toEqual({ runner: "r", marks: { a_ms: { max: 5, note: "n" } } });
  });
  it("refuses a mark whose max is missing, mistyped or not a number: it would never be crossed", () => {
    expect(() => parseWatermarkFile({ marks: { a: { Max: 25 } } })).toThrow(/numeric "max"/);
    expect(() => parseWatermarkFile({ marks: { a: { max: "160ms" } } })).toThrow(/numeric "max"/);
    expect(() => parseWatermarkFile({ marks: { a: null } })).toThrow(/numeric "max"/);
    expect(() => parseWatermarkFile({})).toThrow(/no "marks"/);
  });
  it("Browser Run watermark files enforce maxBenchmarkMs=7.5 so slow-tier sessions return NOT COMPARABLE instead of false breaches", () => {
    const slowCohort = buildCohort({
      browserWhere: "browser-run",
      edgeColo: "HKG",
      hostCpuCount: 4,
      hostBenchmarkMs: 9.0,
      device: { browserCpuCount: 4, browserMemoryGb: 2, browserBenchmarkMs: 8.0 },
    });
    const ordinaryCohort = buildCohort({
      browserWhere: "browser-run",
      edgeColo: "TPE",
      hostCpuCount: 4,
      hostBenchmarkMs: 9.0,
      device: { browserCpuCount: 4, browserMemoryGb: 2, browserBenchmarkMs: 6.6 },
    });
    for (const filename of [
      "raft-web-pages-cold.browser-run.json",
      "raft-web-pages-repeat.browser-run.json",
      "raft-web-tasks-paginate.browser-run.json",
    ]) {
      const fullPath = resolve(import.meta.dirname, "../watermarks", filename);
      const wf = parseWatermarkFile(JSON.parse(readFileSync(fullPath, "utf8")), filename);
      expect(wf.cohort?.maxBenchmarkMs).toBe(7.5);
      const slowRes = checkWatermarks({}, wf, wf.page, slowCohort);
      expect(slowRes.ok).toBe(false);
      expect(slowRes.checked).toBe(0);
      expect(slowRes.breaches).toEqual([]);
      expect(slowRes.cohortMatch).toBe("different");
      expect(slowRes.cohortDiffers?.map((d) => d.field)).toEqual(["maxBenchmarkMs"]);

      const okValues = Object.fromEntries(Object.keys(wf.marks).map((k) => [k, 1]));
      const okRes = checkWatermarks(okValues, wf, wf.page, ordinaryCohort);
      expect(okRes.ok).toBe(true);
      expect(okRes.cohortMatch).toBe("same");
    }
  });
});
