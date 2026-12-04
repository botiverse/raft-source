/**
 * Pure presets, aggregation, and ScopeDB row formatting for `raft-perf paginate`
 * (pull-up / infinite-scroll list load-more regression, #proj-frontend:#101).
 *
 * Pinning scroll-to-request, API RTT, response-to-paint, total step latency,
 * rows/page, long tasks, and optional Chrome trace work-split (script, style,
 * layout, forced reflow) prevents silent O(N^2) rendering and animation-frame
 * regressions on long paginated lists such as `/tasks?tab=all`.
 */

import { type Cohort, cohortExtra } from "./cohort";
import { median } from "./frames";
import type { PageRunRow } from "./pageRuns";
import type { WorkSplit } from "./workSplit";

export interface PaginatePreset {
  name: string;
  /** Path template with `{{server}}` placeholder (e.g. `/s/{{server}}/tasks?tab=all`). */
  pathTemplate: string;
  /** Scrollable container element to scroll to bottom. */
  scrollerSelector: string;
  /** Row selector counted before and after each pagination step. */
  rowSelector: string;
  /** Selector indicating initial list content is ready before stepping. */
  readySelector: string;
  /** Substring matched against CDP request URLs to identify the pagination API call. */
  apiMatch: string;
}

export const PAGINATE_PRESETS: Record<string, PaginatePreset> = {
  "tasks-all": {
    name: "tasks-all",
    pathTemplate: "/s/{{server}}/tasks?tab=all",
    scrollerSelector: "[data-task-virtual-scroll]",
    rowSelector: '[data-testid="tasks-page-row"]',
    readySelector: '[data-testid="tasks-page-list-all"], [data-testid="tasks-page-list-all-empty"], [data-testid="tasks-page-empty"]',
    apiMatch: "/api/tasks/server?",
  },
  activity: {
    name: "activity",
    pathTemplate: "/s/{{server}}/activity",
    scrollerSelector: '[data-testid="inbox-scroll"]',
    rowSelector: '[data-testid="inbox-day-group"] button',
    readySelector: '[data-testid="inbox-day-group"], [data-testid="inbox-scroll"]:not([aria-busy="true"]) [data-slot="empty-state"], [data-testid="inbox-load-failed"]',
    apiMatch: "/api/channels/inbox",
  },
  artifacts: {
    name: "artifacts",
    pathTemplate: "/s/{{server}}/artifacts",
    scrollerSelector: '[data-testid="artifacts-all-list"]',
    rowSelector: "[data-artifact-open]",
    readySelector: '[data-testid="artifacts-all-rows"], [data-testid="artifacts-dashboard-grid"], [data-testid="artifacts-all-empty"], [data-testid="artifacts-dashboard-off"], [data-testid="artifacts-dashboard"] [data-slot="empty-state"]',
    apiMatch: "/api/artifacts",
  },
  saved: {
    name: "saved",
    pathTemplate: "/s/{{server}}/saved",
    scrollerSelector: '[data-testid="saved-list-scroller"]',
    rowSelector: "[data-saved-row]",
    readySelector: '[data-testid="saved-list-scroller"]:not([aria-busy="true"]) [data-saved-row], [data-testid="saved-list-scroller"]:not([aria-busy="true"]) [data-slot="empty-state"], [data-testid="saved-list-scroller"]:not([aria-busy="true"]) [data-testid="saved-history-hidden"]',
    apiMatch: "/api/channels/saved",
  },
};

export interface ResolvedPaginateTarget {
  label: string;
  path: string;
  scrollerSelector: string;
  rowSelector: string;
  readySelector: string;
  apiMatch: string;
}

export function resolvePaginateTarget(options: {
  preset?: string;
  server?: string;
  path?: string;
  scroller?: string;
  rowSelector?: string;
  readySelector?: string;
  apiMatch?: string;
}): ResolvedPaginateTarget {
  const presetName = options.preset?.trim();
  const base = presetName ? PAGINATE_PRESETS[presetName] : undefined;
  if (presetName && !base) {
    throw new Error(`unknown --preset "${presetName}" (known: ${Object.keys(PAGINATE_PRESETS).join(", ")})`);
  }
  const server = options.server?.trim();
  let path = options.path?.trim();
  if (!path && base) {
    if (!server) {
      throw new Error(`--preset ${base.name} requires --server <slug> or --fixture <name> (or an explicit --path)`);
    }
    path = base.pathTemplate.replace("{{server}}", encodeURIComponent(server));
  }
  if (!path || !path.startsWith("/")) {
    throw new Error(`paginate requires --preset <name> (with --server/--fixture) or --path "/..."`);
  }
  const scrollerSelector = options.scroller?.trim() || base?.scrollerSelector;
  const rowSelector = options.rowSelector?.trim() || base?.rowSelector;
  const readySelector = options.readySelector?.trim() || base?.readySelector || rowSelector;
  const apiMatch = options.apiMatch?.trim() || base?.apiMatch || "/api/";
  if (!scrollerSelector) throw new Error("paginate requires --scroller <css> (or a built-in --preset)");
  if (!rowSelector) throw new Error("paginate requires --row-selector <css> (or a built-in --preset)");
  return {
    label: base?.name ?? "custom",
    path,
    scrollerSelector,
    rowSelector,
    readySelector: readySelector!,
    apiMatch,
  };
}

export interface PaginateStepSample {
  step: number;
  rowsBefore: number;
  rowsAfter: number;
  rowsAdded: number;
  scrollToRequestMs: number | null;
  apiMs: number | null;
  responseToPaintMs: number | null;
  totalMs: number;
  longtaskMs: number;
  work?: WorkSplit | null;
}

export interface PaginateRun {
  initialRows: number;
  finalRows: number;
  steps: PaginateStepSample[];
  commitSha: string | null;
}

export interface PaginateMetrics {
  pages_loaded: number;
  rows_per_page: number | null;
  scroll_to_request_ms: number | null;
  api_ms: number | null;
  response_to_paint_ms: number | null;
  max_response_to_paint_ms: number | null;
  total_ms: number | null;
  max_total_ms: number | null;
  longtask_ms: number | null;
  script_ms: number | null;
  style_ms: number | null;
  layout_ms: number | null;
  forced_reflow_ms: number | null;
}

const maxOrNull = (values: (number | null)[]): number | null => {
  const valid = values.filter((x): x is number => x != null && Number.isFinite(x));
  return valid.length ? Math.round(Math.max(...valid) * 10) / 10 : null;
};

const medianOrNull = (values: (number | null)[]): number | null => {
  const valid = values.filter((x): x is number => x != null && Number.isFinite(x));
  return valid.length ? median(valid) : null;
};

export function summarizePaginateSteps(steps: readonly PaginateStepSample[]): PaginateMetrics {
  const withWork = steps.filter((s) => s.work != null);
  return {
    pages_loaded: steps.length,
    rows_per_page: median(steps.map((s) => s.rowsAdded)),
    scroll_to_request_ms: medianOrNull(steps.map((s) => s.scrollToRequestMs)),
    api_ms: medianOrNull(steps.map((s) => s.apiMs)),
    response_to_paint_ms: medianOrNull(steps.map((s) => s.responseToPaintMs)),
    max_response_to_paint_ms: maxOrNull(steps.map((s) => s.responseToPaintMs)),
    total_ms: median(steps.map((s) => s.totalMs)),
    max_total_ms: maxOrNull(steps.map((s) => s.totalMs)),
    longtask_ms: median(steps.map((s) => s.longtaskMs)),
    script_ms: withWork.length ? median(withWork.map((s) => s.work!.scriptMs)) : null,
    style_ms: withWork.length ? median(withWork.map((s) => s.work!.styleMs)) : null,
    layout_ms: withWork.length ? median(withWork.map((s) => s.work!.layoutMs)) : null,
    forced_reflow_ms: withWork.length ? median(withWork.map((s) => s.work!.forcedMs)) : null,
  };
}

export function paginateToPageRunRows(
  runs: readonly PaginateRun[],
  ctx: {
    project: string;
    env: string;
    runId: string;
    toolVersion: string;
    takenAt: string;
    origin: string;
    presetLabel: string;
    host: { host_cpu_count: number; host_benchmark_ms: number | null };
    cohort?: Cohort;
  },
): PageRunRow[] {
  const cohortFields = ctx.cohort ? cohortExtra(ctx.cohort) : {};
  return runs.map((run, idx) => {
    const m = summarizePaginateSteps(run.steps);
    return {
      project: ctx.project,
      env: ctx.env,
      run_id: ctx.runId,
      tool_version: ctx.toolVersion,
      taken_at: ctx.takenAt,
      origin: ctx.origin,
      commit_sha: run.commitSha,
      page: `paginate:${ctx.presetLabel}`,
      state: "warm",
      net: "fast",
      ab: "none",
      arm: "on" as const,
      run_idx: idx,
      lcp_ms: null,
      inp_ms: null,
      cls: null,
      ttfb_ms: null,
      fcp_ms: null,
      verdict: m.pages_loaded > 0 ? "measured" : "insufficient_rows",
      extra: {
        paginate_pages_loaded: m.pages_loaded,
        paginate_rows_per_page: m.rows_per_page,
        paginate_scroll_to_request_ms: m.scroll_to_request_ms,
        paginate_api_ms: m.api_ms,
        paginate_response_to_paint_ms: m.response_to_paint_ms,
        paginate_max_response_to_paint_ms: m.max_response_to_paint_ms,
        paginate_total_ms: m.total_ms,
        paginate_max_total_ms: m.max_total_ms,
        paginate_longtask_ms: m.longtask_ms,
        ...(m.script_ms != null ? { paginate_script_ms: m.script_ms } : {}),
        ...(m.style_ms != null ? { paginate_style_ms: m.style_ms } : {}),
        ...(m.layout_ms != null ? { paginate_layout_ms: m.layout_ms } : {}),
        ...(m.forced_reflow_ms != null ? { paginate_forced_reflow_ms: m.forced_reflow_ms } : {}),
        ...ctx.host,
        ...cohortFields,
      },
    };
  });
}
