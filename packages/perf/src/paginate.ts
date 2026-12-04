#!/usr/bin/env node
/**
 * raft-perf paginate: pull-up / infinite-scroll list load-more regression tool
 * (#proj-frontend:#101).
 *
 * Opens a paginated list page (e.g. `/s/<slug>/tasks?tab=all`, `/activity`,
 * `/artifacts`, `/saved`, or any custom `--path`), scrolls the scroller to its
 * bottom `--steps` times per run, and splits each page append into:
 *   - scroll_to_request_ms: scroll -> pagination API request departure
 *   - api_ms: pagination API round-trip
 *   - response_to_paint_ms: API response -> new rows painted (rAF)
 *   - total_ms: scroll -> new rows painted
 *   - longtask_ms + optional --trace Chrome workSplit (script / style / layout / forced reflow)
 *
 *   RAFT_PERF_EMAIL=… RAFT_PERF_PASSWORD=… \
 *   npx raft-perf paginate --preset tasks-all --fixture bench-v1 --runs 3 --steps 4 --trace
 *
 * Exit codes: 0 measured (or insufficient_rows on short lists), 2 failed.
 */

import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import process from "node:process";
import { parseArgs } from "node:util";
import { cliArgs } from "./args";
import { loadBenchFixture } from "./benchFixture";
import { BrowserError, openBrowser, planBrowser } from "./browser";
import { withCdpTimeouts } from "./cdp";
import {
  type BrowserDeviceProbe,
  buildCohort,
  dominantString,
  parseConnectRttMs,
  parseEdgeColo,
  probeBrowserDevice,
} from "./cohort";
import { hostBenchmarkMedian, hostExtra } from "./hostHealth";
import { isProductionHost } from "./page";
import {
  PAGINATE_PRESETS,
  type PaginateRun,
  type PaginateStepSample,
  paginateToPageRunRows,
  resolvePaginateTarget,
  summarizePaginateSteps,
} from "./paginateStats";
import { scrubAuthSecrets } from "./project";
import {
  DIAGNOSE_TRACE_CATEGORIES,
  type TraceEvent,
  type WorkSplit,
  findTraceMark,
  workSplitRange,
} from "./workSplit";

const HELP = `raft-perf paginate — measure pull-up / infinite-scroll list pagination latency

Required env (unless --storage-state is given): RAFT_PERF_EMAIL, RAFT_PERF_PASSWORD (a test account).
Options:
  --preset <name>         built-in list preset: ${Object.keys(PAGINATE_PRESETS).join(" | ")}
  --origin <url>          web origin (default https://raft-app-staging.botiverse.dev)
  --api <url>             API origin (default: --origin)
  --fixture <name|file>   benchmark fixture supplying --server (e.g. bench-v1)
  --server <slug>         server slug for --preset path templates
  --path </...>           explicit page path (overrides --preset path template)
  --scroller <css>        scrollable container selector (overrides --preset)
  --row-selector <css>    row selector counted before/after each step (overrides --preset)
  --ready-selector <css>  selector indicating initial page content is ready
  --api-match <substr>    URL substring matching pagination API calls (overrides --preset)
  --runs <n>              repetitions (default 3)
  --steps <n>             load-more scroll steps per run (default 4)
  --step-timeout-ms <n>   wait budget per load-more step before stopping (default 5000)
  --trace                 record a Chrome trace per step (script / style / layout / forced reflow)
  --storage-state <file>  Playwright storageState JSON file (alternative to email/password login)
  --out <file>            also write the JSON report here
  --jsonl <file>          also write one ScopeDB perf.page_runs row per run (needs --project)
  --project <name>        with --jsonl: product name (default raft-web)
  --env <name>            with --jsonl: environment name (default staging)
  --run-id <id>           with --jsonl: shared run_id across suite steps
  --browser <where>       local | browser-run (default local)
  --chromium-arg <a>      extra Chromium switch (repeatable)
  --allow-production      allow measuring *.raft.build origins
  -h, --help              show help
`;

class PaginateError extends Error {}
function fail(message: string): never {
  throw new PaginateError(message);
}

async function main(): Promise<number> {
  const { values: args } = parseArgs({
    args: cliArgs(),
    options: {
      preset: { type: "string" },
      origin: { type: "string", default: "https://raft-app-staging.botiverse.dev" },
      api: { type: "string" },
      fixture: { type: "string" },
      server: { type: "string" },
      path: { type: "string" },
      scroller: { type: "string" },
      "row-selector": { type: "string" },
      "ready-selector": { type: "string" },
      "api-match": { type: "string" },
      runs: { type: "string", default: "3" },
      steps: { type: "string", default: "4" },
      "step-timeout-ms": { type: "string", default: "5000" },
      trace: { type: "boolean", default: false },
      "storage-state": { type: "string" },
      out: { type: "string" },
      jsonl: { type: "string" },
      project: { type: "string", default: "raft-web" },
      env: { type: "string", default: "staging" },
      "run-id": { type: "string" },
      browser: { type: "string" },
      "chromium-arg": { type: "string", multiple: true, default: [] },
      "allow-production": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const origin = new URL(args.origin!).origin;
  const api = args.api ? new URL(args.api).origin : origin;
  if (isProductionHost(origin) && !args["allow-production"]) {
    fail(`refusing to run against production origin ${origin} without --allow-production`);
  }
  const runsCount = Number(args.runs);
  const stepsCount = Number(args.steps);
  const stepTimeoutMs = Number(args["step-timeout-ms"]);
  if (!Number.isInteger(runsCount) || runsCount < 1) fail("--runs must be an integer >= 1");
  if (!Number.isInteger(stepsCount) || stepsCount < 1) fail("--steps must be an integer >= 1");
  if (!Number.isInteger(stepTimeoutMs) || stepTimeoutMs < 500) fail("--step-timeout-ms must be an integer >= 500");

  const fixtureSpec = args.fixture ? loadBenchFixture(args.fixture) : null;
  const serverSlug = args.server ?? fixtureSpec?.server;
  let target;
  try {
    target = resolvePaginateTarget({
      preset: args.preset,
      server: serverSlug,
      path: args.path,
      scroller: args.scroller,
      rowSelector: args["row-selector"],
      readySelector: args["ready-selector"],
      apiMatch: args["api-match"],
    });
  } catch (error) {
    return fail((error as Error).message);
  }

  const secretsToScrub: string[] = [];
  let storageState:
    | string
    | { cookies: []; origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }> };
  if (args["storage-state"]) {
    storageState = args["storage-state"];
  } else {
    const email = process.env.RAFT_PERF_EMAIL?.trim();
    const password = process.env.RAFT_PERF_PASSWORD?.trim();
    if (!email || !password) {
      fail("set RAFT_PERF_EMAIL and RAFT_PERF_PASSWORD (or pass --storage-state <file>)");
    }
    secretsToScrub.push(password!);
    const res = await fetch(`${api}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok) fail(`login at ${api}/api/auth/login failed with HTTP ${res.status}`);
    const session = (await res.json()) as { accessToken?: string; refreshToken?: string };
    if (!session.accessToken || !session.refreshToken) {
      fail(`login at ${api}/api/auth/login returned no accessToken/refreshToken`);
    }
    secretsToScrub.push(session.accessToken, session.refreshToken);
    storageState = {
      cookies: [],
      origins: [
        {
          origin,
          localStorage: [
            { name: "slock_access_token", value: session.accessToken },
            { name: "slock_refresh_token", value: session.refreshToken },
          ],
        },
      ],
    };
  }

  const plan = planBrowser(args.browser, args["chromium-arg"], process.env);
  const opened = await openBrowser(plan);
  const { browser, describe: browserSeen } = opened;
  const edgeColos: string[] = [];
  const connectRtts: number[] = [];
  const runs: PaginateRun[] = [];
  const warnings: string[] = [];
  let deviceProbe: BrowserDeviceProbe | null = null;

  try {
    deviceProbe = await probeBrowserDevice(browser);
    const fullUrl = `${origin}${target.path}`;
    const rawBrowserCdp = args.trace ? await browser.newBrowserCDPSession().catch(() => null) : null;
    const browserCdp = rawBrowserCdp ? withCdpTimeouts(rawBrowserCdp) : null;
    let traceUnsupportedWarned = false;

    try {
      for (let r = 0; r < runsCount; r++) {
        const context = await browser.newContext({
          viewport: { width: 1440, height: 900 },
          serviceWorkers: "block",
          storageState,
        });
        try {
          const page = await context.newPage();
          await page.addInitScript(() => {
            try {
              performance.setResourceTimingBufferSize?.(1000);
            } catch {
              /* ignore */
            }
            const w = window as unknown as { __perfPaginateLongTasks: Array<{ start: number; duration: number }> };
            w.__perfPaginateLongTasks = [];
            if (typeof PerformanceObserver === "function") {
              try {
                new PerformanceObserver((list) => {
                  for (const entry of list.getEntries()) {
                    w.__perfPaginateLongTasks.push({ start: entry.startTime, duration: entry.duration });
                  }
                }).observe({ type: "longtask", buffered: true });
              } catch {
                /* ignore unsupported browser */
              }
            }
          });

          const cdp = withCdpTimeouts(await context.newCDPSession(page));
          await cdp.send("Network.enable");

          interface ApiReqWindow {
            url: string;
            startCdpSec: number;
            endCdpSec: number | null;
          }
          const activeApiReqs = new Map<string, ApiReqWindow>();
          let stepApiReqs: ApiReqWindow[] = [];

          cdp.on("Network.requestWillBeSent", (e) => {
            if (e.request.url.includes(target.apiMatch)) {
              const sample: ApiReqWindow = { url: e.request.url, startCdpSec: e.timestamp, endCdpSec: null };
              activeApiReqs.set(e.requestId, sample);
              stepApiReqs.push(sample);
            }
          });
          cdp.on("Network.responseReceived", (e) => {
            if (e.type === "Document") {
              const colo = parseEdgeColo(e.response.headers);
              if (colo) edgeColos.push(colo);
              const rtt = parseConnectRttMs(e.response.timing, e.response.protocol);
              if (rtt != null) connectRtts.push(rtt);
            }
          });
          cdp.on("Network.loadingFinished", (e) => {
            const sample = activeApiReqs.get(e.requestId);
            if (sample) sample.endCdpSec = e.timestamp;
          });
          cdp.on("Network.loadingFailed", (e) => {
            const sample = activeApiReqs.get(e.requestId);
            if (sample) sample.endCdpSec = e.timestamp;
          });

          await page.goto(fullUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
          await page.locator(target.readySelector).first().waitFor({ state: "visible", timeout: 30_000 });
          // Let initial render & any eager prefetch settle before stepping.
          await page.waitForTimeout(400);

          const commitSha = await page.evaluate(() => {
            try {
              return JSON.parse(document.getElementById("raft-frontend-release-identity")?.textContent ?? "{}").commitSha ?? null;
            } catch {
              return null;
            }
          });

          const scroller = page.locator(target.scrollerSelector).first();
          const scrollerVisible = await scroller.isVisible().catch(() => false);
          const initialRows = await page.locator(target.rowSelector).count();
          const steps: PaginateStepSample[] = [];
          const traceCdp = browserCdp ?? cdp;

          if (scrollerVisible && initialRows > 0) {
            for (let stepIdx = 1; stepIdx <= stepsCount; stepIdx++) {
              const rowsBefore = await page.locator(target.rowSelector).count();
              stepApiReqs = [];
              const ltBefore = await page.evaluate(
                () => (window as unknown as { __perfPaginateLongTasks?: unknown[] }).__perfPaginateLongTasks?.length ?? 0,
              );

              let traceEvents: TraceEvent[] = [];
              let traceDone: Promise<void> | null = null;
              let traceStarted = false;
              const onTraceChunk = (ev: { value: unknown[] }) => {
                traceEvents.push(...(ev.value as TraceEvent[]));
              };
              if (args.trace) {
                traceEvents = [];
                traceCdp.on("Tracing.dataCollected", onTraceChunk);
                traceDone = new Promise<void>((resolve) => {
                  traceCdp.once("Tracing.tracingComplete", () => resolve());
                });
                try {
                  await traceCdp.send("Tracing.start", {
                    transferMode: "ReportEvents",
                    categories: DIAGNOSE_TRACE_CATEGORIES.join(","),
                  });
                  traceStarted = true;
                } catch (err) {
                  traceCdp.off("Tracing.dataCollected", onTraceChunk);
                  traceDone = null;
                  if (!traceUnsupportedWarned) {
                    traceUnsupportedWarned = true;
                    warnings.push(`paginate --trace unavailable on ${plan.where} CDP (${(err as Error).message}); continuing without trace work-split`);
                  }
                }
              }

              const startMark = `raft-perf-paginate-start-${r}-${stepIdx}`;
              const endMark = `raft-perf-paginate-end-${r}-${stepIdx}`;
              const stepWindow = await scroller.evaluate(
                (el, { markName, apiMatch }) => {
                  const existingCount = performance
                    .getEntriesByType("resource")
                    .filter((entry) => entry.name.includes(apiMatch)).length;
                  const tScroll = performance.now();
                  performance.mark(markName);
                  el.scrollTop = el.scrollHeight;
                  return { tScroll, existingCount };
                },
                { markName: startMark, apiMatch: target.apiMatch },
              );

              const grew = await page
                .waitForFunction(
                  ({ sel, prev }) => document.querySelectorAll(sel).length > prev,
                  { sel: target.rowSelector, prev: rowsBefore },
                  { timeout: stepTimeoutMs },
                )
                .then(() => true, () => false);

              const paintRead = await page.evaluate(
                ({ markName, apiMatch, existingCount }) =>
                  new Promise<{ tPaint: number; firstStart: number | null; lastEnd: number | null }>((resolve) => {
                    requestAnimationFrame(() => {
                      const tPaint = performance.now();
                      performance.mark(markName);
                      const matched = performance
                        .getEntriesByType("resource")
                        .filter((entry): entry is PerformanceResourceTiming => entry.name.includes(apiMatch))
                        .slice(existingCount);
                      const finished = matched.filter((entry) => entry.responseEnd > 0);
                      const first = finished[0] ?? matched[0] ?? null;
                      const last = finished[finished.length - 1] ?? null;
                      resolve({
                        tPaint,
                        firstStart: first ? first.startTime : null,
                        lastEnd: last ? last.responseEnd : null,
                      });
                    });
                  }),
                { markName: endMark, apiMatch: target.apiMatch, existingCount: stepWindow.existingCount },
              );

              let work: WorkSplit | null = null;
              if (traceStarted && traceDone) {
                await traceCdp.send("Tracing.end");
                await traceDone;
                traceCdp.off("Tracing.dataCollected", onTraceChunk);
                const mStart = findTraceMark(traceEvents, startMark);
                const mEnd = findTraceMark(traceEvents, endMark);
                if (mStart && mEnd && mEnd.ts >= mStart.ts) {
                  work = workSplitRange(traceEvents, mStart.pid, mStart.tid, mStart.ts, mEnd.ts);
                }
              }

              if (!grew) break;

              const rowsAfter = await page.locator(target.rowSelector).count();
              const longtaskMs = await page.evaluate((fromIdx) => {
                const list = (window as unknown as { __perfPaginateLongTasks?: Array<{ duration: number }> }).__perfPaginateLongTasks ?? [];
                return Math.round(list.slice(fromIdx).reduce((sum, item) => sum + item.duration, 0));
              }, ltBefore);

              // Measure all sub-phases on the browser's single monotonic `performance.now()` clock
              // so remote Browser Run sessions are immune to host/browser clock skew and WS RTT.
              const finishedCdp = stepApiReqs.filter((q) => q.endCdpSec != null);
              const firstCdp = finishedCdp[0] ?? stepApiReqs[0] ?? null;
              const lastCdp = finishedCdp[finishedCdp.length - 1] ?? null;
              const scrollToRequestMs =
                paintRead.firstStart != null ? Math.round(Math.max(0, paintRead.firstStart - stepWindow.tScroll)) : null;
              const apiMs =
                paintRead.firstStart != null && paintRead.lastEnd != null
                  ? Math.round(Math.max(0, paintRead.lastEnd - paintRead.firstStart))
                  : firstCdp && lastCdp?.endCdpSec != null
                    ? Math.round(Math.max(0, (lastCdp.endCdpSec - firstCdp.startCdpSec) * 1000))
                    : null;
              const responseToPaintMs =
                paintRead.lastEnd != null ? Math.round(Math.max(0, paintRead.tPaint - paintRead.lastEnd)) : null;
              const totalMs = Math.round(Math.max(0, paintRead.tPaint - stepWindow.tScroll));

              steps.push({
                step: stepIdx,
                rowsBefore,
                rowsAfter,
                rowsAdded: Math.max(0, rowsAfter - rowsBefore),
                scrollToRequestMs,
                apiMs,
                responseToPaintMs,
                totalMs,
                longtaskMs,
                ...(args.trace ? { work } : {}),
              });
            }
          }

          const finalRows = await page.locator(target.rowSelector).count();
          runs.push({ initialRows, finalRows, steps, commitSha });
        } finally {
          await context.close();
        }
      }
    } finally {
      await browserCdp?.detach().catch(() => {});
    }
  } finally {
    const notEnded = await opened.close();
    if (notEnded) process.stderr.write(`raft-perf paginate: ${notEnded}\n`);
  }

  const allSteps = runs.flatMap((r) => r.steps);
  const metrics = summarizePaginateSteps(allSteps);
  if (allSteps.length === 0) {
    warnings.push(
      `paginate "${target.label}" (${target.path}): 0 load-more pages triggered (initialRows=${runs[0]?.initialRows ?? 0}; seed > 1 page of items to exercise pagination)`,
    );
  }

  const hostBench = hostBenchmarkMedian();
  const cpus = availableParallelism();
  const cohort = buildCohort({
    browserWhere: plan.where,
    edgeColo: dominantString(edgeColos),
    hostCpuCount: cpus,
    hostBenchmarkMs: hostBench,
    device: deviceProbe,
    connectRttSamplesMs: connectRtts,
    cpuSlowdown: 1,
    addedRttMs: 0,
    net: "fast",
  });
  const measuredAt = new Date().toISOString();
  const report = {
    tool: "raft-perf paginate",
    measuredAt,
    project: args.project,
    env: args.env,
    origin,
    preset: target.label,
    page: {
      preset: target.label,
      path: target.path,
      ...(serverSlug ? { server: serverSlug } : {}),
    },
    browser: browserSeen,
    cohort,
    requestedRuns: runsCount,
    requestedSteps: stepsCount,
    verdict: allSteps.length > 0 ? "measured" : "insufficient_rows",
    metrics,
    runs,
    warnings,
  };
  const text = scrubAuthSecrets(JSON.stringify(report, null, 2), secretsToScrub);
  process.stdout.write(`${text}\n`);
  if (args.out) writeFileSync(args.out, `${text}\n`);

  if (args.jsonl) {
    const toolVersion: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
    const runId = args["run-id"] ?? randomUUID();
    const rows = paginateToPageRunRows(runs, {
      project: args.project!,
      env: args.env!,
      runId,
      toolVersion,
      takenAt: measuredAt,
      origin,
      presetLabel: target.label,
      host: hostExtra(cpus, hostBench),
      cohort,
    });
    writeFileSync(
      args.jsonl,
      scrubAuthSecrets(rows.map((r) => JSON.stringify(r)).join("\n") + "\n", secretsToScrub),
    );
  }

  process.stderr.write(
    `raft-perf paginate ${target.label} (${target.path}): ${metrics.pages_loaded} pages (${metrics.rows_per_page ?? 0} rows/page) | total ${metrics.total_ms} ms (scroll->req ${metrics.scroll_to_request_ms}, api ${metrics.api_ms}, resp->paint ${metrics.response_to_paint_ms}, longtask ${metrics.longtask_ms})${args.trace ? ` | trace script ${metrics.script_ms} style ${metrics.style_ms} layout ${metrics.layout_ms} forced ${metrics.forced_reflow_ms} ms` : ""}\n`,
  );
  if (warnings.length) process.stderr.write(warnings.map((w) => `warning: ${scrubAuthSecrets(w, secretsToScrub)}\n`).join(""));
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const msg =
      error instanceof PaginateError || error instanceof BrowserError
        ? error.message
        : `failed: ${(error as Error)?.stack ?? String(error)}`;
    process.stderr.write(`raft-perf paginate: ${msg}\n`);
    process.exitCode = 2;
  },
);
