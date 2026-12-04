import { describe, expect, it } from "vitest";
import {
  PAGINATE_PRESETS,
  type PaginateStepSample,
  paginateToPageRunRows,
  resolvePaginateTarget,
  summarizePaginateSteps,
} from "./paginateStats";

describe("resolvePaginateTarget", () => {
  it("resolves built-in presets with server slug and allows custom overrides", () => {
    const tasks = resolvePaginateTarget({ preset: "tasks-all", server: "qa-perf-bench" });
    expect(tasks).toEqual({
      label: "tasks-all",
      path: "/s/qa-perf-bench/tasks?tab=all",
      scrollerSelector: "[data-task-virtual-scroll]",
      rowSelector: '[data-testid="tasks-page-row"]',
      readySelector: '[data-testid="tasks-page-list-all"], [data-testid="tasks-page-list-all-empty"], [data-testid="tasks-page-empty"]',
      apiMatch: "/api/tasks/server?",
    });

    const overridden = resolvePaginateTarget({
      preset: "activity",
      path: "/s/custom/activity",
      apiMatch: "/api/activity",
    });
    expect(overridden.path).toBe("/s/custom/activity");
    expect(overridden.apiMatch).toBe("/api/activity");
    expect(overridden.scrollerSelector).toBe(PAGINATE_PRESETS.activity!.scrollerSelector);

    expect(() => resolvePaginateTarget({ preset: "tasks-all" })).toThrow(/requires --server/);
    expect(() => resolvePaginateTarget({ preset: "unknown" })).toThrow(/unknown --preset/);
    expect(() => resolvePaginateTarget({ path: "/custom" })).toThrow(/requires --scroller/);
  });
});

describe("summarizePaginateSteps and paginateToPageRunRows", () => {
  const steps: PaginateStepSample[] = [
    {
      step: 1,
      rowsBefore: 40,
      rowsAfter: 80,
      rowsAdded: 40,
      scrollToRequestMs: 25,
      apiMs: 150,
      responseToPaintMs: 95,
      totalMs: 270,
      longtaskMs: 0,
      work: {
        windowMs: 270,
        recordedMs: 270,
        taskMs: 80,
        scriptMs: 42,
        styleMs: 18,
        layoutMs: 12,
        forcedMs: 0,
        stylePasses: 2,
        styleElements: 90,
        layouts: 2,
        largeStylePasses: [],
      },
    },
    {
      step: 2,
      rowsBefore: 80,
      rowsAfter: 120,
      rowsAdded: 40,
      scrollToRequestMs: 20,
      apiMs: 152,
      responseToPaintMs: 115,
      totalMs: 287,
      longtaskMs: 55,
      work: {
        windowMs: 287,
        recordedMs: 287,
        taskMs: 95,
        scriptMs: 50,
        styleMs: 24,
        layoutMs: 16,
        forcedMs: 4,
        stylePasses: 3,
        styleElements: 120,
        layouts: 3,
        largeStylePasses: [],
      },
    },
  ];

  it("computes median, worst-case, and trace work-split metrics", () => {
    const m = summarizePaginateSteps(steps);
    expect(m.pages_loaded).toBe(2);
    expect(m.rows_per_page).toBe(40);
    expect(m.scroll_to_request_ms).toBe(22.5);
    expect(m.api_ms).toBe(151);
    expect(m.response_to_paint_ms).toBe(105);
    expect(m.max_response_to_paint_ms).toBe(115);
    expect(m.total_ms).toBe(278.5);
    expect(m.max_total_ms).toBe(287);
    expect(m.script_ms).toBe(46);
    expect(m.style_ms).toBe(21);
    expect(m.layout_ms).toBe(14);
    expect(m.forced_reflow_ms).toBe(2);
  });

  it("emits ScopeDB perf.page_runs rows with measured and insufficient_rows verdicts", () => {
    const rows = paginateToPageRunRows(
      [
        { initialRows: 40, finalRows: 120, steps, commitSha: "abc1234" },
        { initialRows: 10, finalRows: 10, steps: [], commitSha: "abc1234" },
      ],
      {
        project: "raft-web",
        env: "staging",
        runId: "run-1",
        toolVersion: "0.33.0",
        takenAt: "2026-11-23T15:00:00.000Z",
        origin: "https://raft-app-staging.botiverse.dev",
        presetLabel: "tasks-all",
        host: { host_cpu_count: 8, host_benchmark_ms: 9.2 },
      },
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      page: "paginate:tasks-all",
      verdict: "measured",
      commit_sha: "abc1234",
      extra: {
        paginate_pages_loaded: 2,
        paginate_rows_per_page: 40,
        paginate_response_to_paint_ms: 105,
        paginate_forced_reflow_ms: 2,
      },
    });
    expect(rows[1]).toMatchObject({
      page: "paginate:tasks-all",
      verdict: "insufficient_rows",
      extra: { paginate_pages_loaded: 0 },
    });
  });
});
