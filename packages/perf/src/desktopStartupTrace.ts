/**
 * Pure Desktop startup profiling analyzers for `raft-perf desktop-update`:
 *
 * 1. `buildDesktopStartupWaterfall`: strictly time-conservative 6-stage
 *    end-to-end waterfall (`click -> old_exit -> swap -> process_created ->
 *    main_js_entry -> app-ready -> window-visible -> did-finish-load ->
 *    renderer-mounted -> workspace-ready -> interactive`) with explicit
 *    `unattributedGapMs` and actionable `blindSpots`.
 * 2. `analyzeDesktopStartupTrace`: multi-process Electron/Chromium
 *    `--trace-startup` JSON parser (Browser, Renderer, GPU, Network, Utility)
 *    with exact nested self-time subtraction, category splits (V8 compile/exec,
 *    IPC/Mojo, Blink style/layout, paint, GC, network), user-timing / paint
 *    marks, and automatic V8 `Profile`/`ProfileChunk` reconstruction routed
 *    through `analyzeCpuProfile` + `SourceMapRegistry`.
 * 3. `parseMacOsLaunchLog`: macOS unified-log (`log show --style compact` and
 *    `ndjson`) security/launch daemon extractor (`syspolicyd`, `amfid`,
 *    `XProtectService`, `XProtectRemediator`, `lsd`, `launchservicesd`,
 *    `runningboardd`, `trustd`, `kernel`) — works with SIP ON.
 *
 * Zero Node I/O dependencies so every analyzer runs identically on Linux and
 * macOS CI and is pinned by `desktopStartupTrace.test.ts`.
 */

import { analyzeCpuProfile, type CpuCallFrame, type CpuProfile, type CpuProfileNode, type CpuWindowAnalysis } from "./cpuProfile";
import type { SourceMapRegistry } from "./sourceMap";

export const UNATTRIBUTED_GAP_ALERT_MS = 50;

/**
 * Default Chromium `--trace-startup-categories` for Electron startup attribution.
 * Includes `disabled-by-default-v8.cpu_profiler` so a single startup trace carries
 * both cross-process slices and V8 sampling profiles for Main + Renderer.
 */
export const DEFAULT_STARTUP_TRACE_CATEGORIES = [
  "toplevel",
  "blink",
  "blink.user_timing",
  "v8",
  "v8.execute",
  "electron",
  "ipc",
  "mojom",
  "netlog",
  "loading",
  "disabled-by-default-v8.cpu_profiler",
].join(",");

/**
 * Default `--trace-startup-duration` in seconds. Chromium's built-in 5 s default
 * truncates slow SIP-enabled cold relaunches before `workspace-ready`.
 */
export const DEFAULT_STARTUP_TRACE_DURATION_SEC = 10;

/**
 * Build the Chromium/Electron CLI flags for startup tracing (`switches::kTraceStartup`).
 * Categories are passed directly as the value of `--trace-startup=<categories>`, and
 * `--trace-startup-format=json` is explicit because Chromium / Electron 44+ defaults
 * to binary Perfetto protobuf otherwise.
 */
export function buildElectronTraceStartupArgs(
  tracePath: string,
  durationSec = DEFAULT_STARTUP_TRACE_DURATION_SEC,
  categories = DEFAULT_STARTUP_TRACE_CATEGORIES,
  format: "json" | "proto" = "json",
): string[] {
  return [
    categories ? `--trace-startup=${categories}` : "--trace-startup",
    `--trace-startup-file=${tracePath}`,
    `--trace-startup-duration=${durationSec}`,
    `--trace-startup-format=${format}`,
  ];
}

/** True when a decompressed trace payload starts with JSON (`{` or `[`), rather than binary Perfetto protobuf. */
export function looksLikeJsonTrace(buf: Uint8Array): boolean {
  for (let i = 0; i < Math.min(buf.length, 64); i++) {
    const b = buf[i]!;
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) continue;
    return b === 0x7b || b === 0x5b;
  }
  return false;
}

export const DEFAULT_OS_LOG_DAEMONS = [
  "syspolicyd",
  "amfid",
  "XProtectService",
  "XProtectRemediator",
  "lsd",
  "launchservicesd",
  "runningboardd",
  "trustd",
  "kernel",
] as const;

/** macOS `log show --predicate` targeting launch, notarization, Gatekeeper, XProtect, and LaunchServices daemons. */
export const DEFAULT_OS_LOG_PREDICATE =
  'process IN {"syspolicyd","amfid","XProtectService","XProtectRemediator","lsd","launchservicesd","runningboardd","trustd","kernel"} ' +
  'OR subsystem BEGINSWITH "com.apple.syspolicy" ' +
  'OR subsystem BEGINSWITH "com.apple.MobileFileIntegrity" ' +
  'OR subsystem BEGINSWITH "com.apple.launchservices" ' +
  'OR subsystem BEGINSWITH "com.apple.runningboard"';

const round1 = (n: number): number => Math.round(n * 10) / 10;
const pct = (part: number, total: number): number => (total <= 0 ? 0 : Math.round((part / total) * 1000) / 10);

// ────────────────────────────────────────────────────────────────────────────
// 1. Conservative 6-stage Desktop Startup Waterfall
// ────────────────────────────────────────────────────────────────────────────

export interface DesktopWaterfallInput {
  /** Wall-clock ms when the user/script invoked `/usr/bin/open` (or relaunch). */
  openWallMs?: number | null;
  /** Wall-clock ms when the new OS process was created (`process.getCreationTime()`). */
  processCreatedWallMs?: number | null;
  /** Wall-clock ms when `startupProfile.ts` ran at top of main JS (`Date.now()` anchored with `t0`). */
  mainJsEntryWallMs?: number | null;
  /** Direct `mainJsEntryWallMs - processCreatedWallMs` reported by main process. */
  preMainJsMs?: number | null;
  /** From `update.relaunched`: click "Restart to update" -> new `app.ready`. */
  clickToRelaunchMs?: number | null;
  /** From `update.relaunched`: old process quit -> new `app.ready`. */
  quitToRelaunchMs?: number | null;
  /** Known bundle swap duration (ms), when measured inside the update flow. */
  swapMs?: number | null;
  /** From `--launch` external harness: `open` -> `pgrep` first saw process. */
  launchProcessPollMs?: number | null;
  /** From `--launch` external harness: `open` -> `app.ready` appeared in `desktop.log`. */
  launchReadyMs?: number | null;
  /** From `startup.summary`: monotonic ms since `main_js_entry` (`t0`). */
  marks?: Readonly<Record<string, number>> | null;
  /** Optional renderer `slock.web.boot_timing` `content_ms` delta after `did-finish-load`, if not already in `marks`. */
  rendererContentDeltaMs?: number | null;
}

export interface DesktopWaterfallStage {
  id: string;
  from: string;
  to: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  pctOfTotal: number;
  /** False when the span is an unsplit black box (e.g. missing `process.getCreationTime()` or pre-JS relaunch gap). */
  attributed: boolean;
  note?: string;
}

export interface DesktopStartupWaterfall {
  zeroAnchor: "click" | "old_exit" | "open" | "process_created" | "main_js_entry";
  terminalMilestone: string | null;
  totalMs: number | null;
  attributedMs: number;
  unattributedGapMs: number;
  gapAlert: boolean;
  /** Convenience stage totals (ms); null when that boundary was not observed. */
  summary: {
    clickToOldExitMs: number | null;
    oldExitToProcessCreatedMs: number | null;
    openToProcessCreatedMs: number | null;
    processCreatedToMainJsMs: number | null;
    mainJsToAppReadyMs: number | null;
    appReadyToWindowVisibleMs: number | null;
    windowVisibleToDidFinishLoadMs: number | null;
    mainJsToWorkspaceReadyMs: number | null;
  };
  stages: DesktopWaterfallStage[];
  largestStage: { id: string; durationMs: number; pctOfTotal: number; attributed: boolean } | null;
  blindSpots: string[];
}

const CANONICAL_POST_JS_ORDER = [
  "app-ready",
  "window-visible",
  "did-finish-load",
  "renderer-mounted",
  "session-authenticated",
  "workspace-ready",
  "content",
  "app-interactive",
] as const;

function canonicalMarkRank(label: string): number {
  const idx = (CANONICAL_POST_JS_ORDER as readonly string[]).indexOf(label);
  return idx >= 0 ? idx : CANONICAL_POST_JS_ORDER.length;
}

function finiteNonNeg(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function finiteNum(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function buildDesktopStartupWaterfall(input: DesktopWaterfallInput): DesktopStartupWaterfall {
  const marks: Record<string, number> = {};
  if (input.marks) {
    for (const [k, v] of Object.entries(input.marks)) {
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) marks[k] = round1(v);
    }
  }
  const contentDelta = finiteNonNeg(input.rendererContentDeltaMs);
  if (contentDelta !== null && marks["content"] === undefined && marks["did-finish-load"] !== undefined) {
    marks["content"] = round1(marks["did-finish-load"] + contentDelta);
  }

  const orderedMarks = Object.entries(marks)
    .filter(([k]) => (CANONICAL_POST_JS_ORDER as readonly string[]).includes(k))
    .sort((a, b) => a[1] - b[1] || canonicalMarkRank(a[0]) - canonicalMarkRank(b[0]));

  const appReadyMs = marks["app-ready"] ?? null;
  const openWallMs = finiteNum(input.openWallMs);
  const processCreatedWallMs = finiteNum(input.processCreatedWallMs);
  const mainJsEntryWallMs = finiteNum(input.mainJsEntryWallMs);

  let preMainJsMs = finiteNonNeg(input.preMainJsMs);
  if (preMainJsMs === null && processCreatedWallMs !== null && mainJsEntryWallMs !== null && mainJsEntryWallMs >= processCreatedWallMs) {
    preMainJsMs = round1(mainJsEntryWallMs - processCreatedWallMs);
  }

  const clickToRelaunchMs = finiteNonNeg(input.clickToRelaunchMs);
  const quitToRelaunchMs = finiteNonNeg(input.quitToRelaunchMs);
  const swapMs = finiteNonNeg(input.swapMs);
  const launchProcessPollMs = finiteNonNeg(input.launchProcessPollMs);
  const launchReadyMs = finiteNonNeg(input.launchReadyMs);

  const stages: DesktopWaterfallStage[] = [];
  const blindSpots: string[] = [];

  let zeroAnchor: DesktopStartupWaterfall["zeroAnchor"] = "main_js_entry";
  let cursorMs = 0;

  let clickToOldExitMs: number | null = null;
  let oldExitToProcessCreatedMs: number | null = null;
  let openToProcessCreatedMs: number | null = null;

  const pushStage = (id: string, from: string, to: string, durationMs: number, attributed: boolean, note?: string): void => {
    const dur = round1(Math.max(0, durationMs));
    const startMs = round1(cursorMs);
    const endMs = round1(cursorMs + dur);
    cursorMs = endMs;
    stages.push({ id, from, to, startMs, endMs, durationMs: dur, pctOfTotal: 0, attributed, ...(note ? { note } : {}) });
  };

  // Pre-main-JS segments: prefer update relaunch chain, else live `--launch` chain, else `process_created -> main_js_entry`.
  if (quitToRelaunchMs !== null || clickToRelaunchMs !== null) {
    if (clickToRelaunchMs !== null && quitToRelaunchMs !== null && clickToRelaunchMs >= quitToRelaunchMs) {
      zeroAnchor = "click";
      clickToOldExitMs = round1(clickToRelaunchMs - quitToRelaunchMs);
      pushStage("click_to_old_exit", "click", "old_exit", clickToOldExitMs, true);
    } else if (quitToRelaunchMs !== null) {
      zeroAnchor = "old_exit";
    } else {
      zeroAnchor = "click";
    }

    const relaunchToReady = quitToRelaunchMs ?? clickToRelaunchMs!;
    const readyPart = appReadyMs ?? 0;
    const preJsTotal = Math.max(0, relaunchToReady - readyPart);

    if (preMainJsMs !== null && preMainJsMs <= preJsTotal) {
      const beforeProc = round1(preJsTotal - preMainJsMs);
      oldExitToProcessCreatedMs = beforeProc;
      if (swapMs !== null && swapMs <= beforeProc) {
        pushStage("old_exit_to_swap", zeroAnchor === "click" && clickToOldExitMs === null ? "click" : "old_exit", "swap_done", swapMs, true);
        const swapToProc = round1(beforeProc - swapMs);
        pushStage("swap_to_process_created", "swap_done", "process_created", swapToProc, false, "OS launch / codesign / XProtect before process creation");
        if (swapToProc > UNATTRIBUTED_GAP_ALERT_MS) {
          blindSpots.push(`swap_to_process_created is ${swapToProc} ms without OS-level attribution — capture --capture-os-log or xctrace System Trace`);
        }
      } else {
        pushStage(
          "old_exit_to_process_created",
          zeroAnchor === "click" && clickToOldExitMs === null ? "click" : "old_exit",
          "process_created",
          beforeProc,
          false,
          "swap + OS launch / Gatekeeper / XProtect before process creation",
        );
        if (beforeProc > UNATTRIBUTED_GAP_ALERT_MS) {
          blindSpots.push(`old_exit_to_process_created is ${beforeProc} ms unsplit — capture swap timing + --capture-os-log`);
        }
      }
      pushStage("process_created_to_main_js", "process_created", "main_js_entry", preMainJsMs, true, "dyld + Electron native init + V8 snapshot");
    } else {
      pushStage(
        "old_exit_to_main_js",
        zeroAnchor === "click" && clickToOldExitMs === null ? "click" : "old_exit",
        "main_js_entry",
        preJsTotal,
        false,
        "missing process.getCreationTime() / preMainJsMs in startup.summary",
      );
      if (preJsTotal > UNATTRIBUTED_GAP_ALERT_MS) {
        blindSpots.push(
          `old_exit_to_main_js (${round1(preJsTotal)} ms) is an unsplit black box — log processCreatedWallMs & preMainJsMs in startup.summary and capture --capture-os-log`,
        );
      }
    }
  } else if (launchReadyMs !== null || (openWallMs !== null && processCreatedWallMs !== null)) {
    zeroAnchor = "open";
    const totalPreJs =
      launchReadyMs !== null && appReadyMs !== null
        ? Math.max(0, launchReadyMs - appReadyMs)
        : openWallMs !== null && mainJsEntryWallMs !== null
          ? Math.max(0, mainJsEntryWallMs - openWallMs)
          : null;

    if (openWallMs !== null && processCreatedWallMs !== null && processCreatedWallMs >= openWallMs) {
      openToProcessCreatedMs = round1(processCreatedWallMs - openWallMs);
      pushStage("open_to_process_created", "open", "process_created", openToProcessCreatedMs, true, "LaunchServices / codesign / XProtect before process creation");
      if (preMainJsMs !== null) {
        pushStage("process_created_to_main_js", "process_created", "main_js_entry", preMainJsMs, true, "dyld + Electron native init + V8 snapshot");
      } else if (totalPreJs !== null) {
        const rem = Math.max(0, totalPreJs - openToProcessCreatedMs);
        pushStage("process_created_to_main_js", "process_created", "main_js_entry", rem, true, "derived from launch_ready_ms - app-ready");
      }
      if (totalPreJs !== null) {
        const accountedPreJs = openToProcessCreatedMs + (preMainJsMs ?? Math.max(0, totalPreJs - openToProcessCreatedMs));
        const clockDrift = round1(totalPreJs - accountedPreJs);
        if (Math.abs(clockDrift) > UNATTRIBUTED_GAP_ALERT_MS) {
          if (clockDrift > 0) {
            pushStage("pre_main_js_clock_gap", "process_created_to_main_js", "main_js_entry", clockDrift, false, "discrepancy between open->ready and wall anchors");
          }
          blindSpots.push(`pre-main-js anchors differ from launch_ready_ms - app-ready by ${clockDrift} ms`);
        }
      }
    } else if (totalPreJs !== null) {
      if (preMainJsMs !== null && preMainJsMs <= totalPreJs) {
        openToProcessCreatedMs = round1(totalPreJs - preMainJsMs);
        pushStage("open_to_process_created", "open", "process_created", openToProcessCreatedMs, true, "derived from launch_ready_ms - app-ready - preMainJsMs");
        pushStage("process_created_to_main_js", "process_created", "main_js_entry", preMainJsMs, true, "dyld + Electron native init + V8 snapshot");
      } else if (launchProcessPollMs !== null && launchProcessPollMs <= totalPreJs) {
        pushStage("open_to_process_poll", "open", "process_poll", launchProcessPollMs, true, "pgrep 25 ms polling (replace with process.getCreationTime())");
        const rem = round1(totalPreJs - launchProcessPollMs);
        pushStage("process_poll_to_main_js", "process_poll", "main_js_entry", rem, false, "unsplit without process.getCreationTime() / preMainJsMs");
        if (rem > UNATTRIBUTED_GAP_ALERT_MS) {
          blindSpots.push(`process_poll_to_main_js (${rem} ms) lacks process.getCreationTime() / preMainJsMs — add to startup.summary`);
        }
      } else {
        pushStage("open_to_main_js", "open", "main_js_entry", totalPreJs, false, "no process_created anchor");
        if (totalPreJs > UNATTRIBUTED_GAP_ALERT_MS) {
          blindSpots.push(`open_to_main_js (${round1(totalPreJs)} ms) has no process_created anchor`);
        }
      }
    } else if (launchReadyMs !== null) {
      // No startup.summary app-ready mark yet; can only split open -> process_poll -> app.ready
      if (launchProcessPollMs !== null && launchProcessPollMs <= launchReadyMs) {
        pushStage("open_to_process_poll", "open", "process_poll", launchProcessPollMs, true, "pgrep 25 ms polling");
        pushStage("process_poll_to_app_ready", "process_poll", "app-ready", launchReadyMs - launchProcessPollMs, false, "no startup.summary marks captured");
        blindSpots.push("startup.summary marks missing — post-main-js milestones (window-visible -> workspace-ready) not captured");
      } else {
        pushStage("open_to_app_ready", "open", "app-ready", launchReadyMs, false, "no startup.summary marks captured");
        blindSpots.push("startup.summary marks missing — launch stopped at app.ready");
      }
    }
  } else if (preMainJsMs !== null) {
    zeroAnchor = "process_created";
    pushStage("process_created_to_main_js", "process_created", "main_js_entry", preMainJsMs, true, "dyld + Electron native init + V8 snapshot");
  }

  // Post-main_js_entry contiguous stages from `startup.summary`
  let prevLabel = "main_js_entry";
  let prevMarkMs = 0;
  for (const [label, markMs] of orderedMarks) {
    const delta = Math.max(0, markMs - prevMarkMs);
    const id = `${prevLabel.replaceAll("-", "_")}_to_${label.replaceAll("-", "_")}`;
    pushStage(id, prevLabel, label, delta, true);
    prevLabel = label;
    prevMarkMs = markMs;
  }

  const totalMs = stages.length > 0 ? round1(cursorMs) : null;
  if (totalMs !== null && totalMs > 0) {
    for (const s of stages) {
      s.pctOfTotal = pct(s.durationMs, totalMs);
    }
  }

  const attributedMs = round1(stages.filter((s) => s.attributed).reduce((acc, s) => acc + s.durationMs, 0));
  const unattributedGapMs = totalMs === null ? 0 : round1(totalMs - attributedMs);
  const gapAlert = Math.abs(unattributedGapMs) > UNATTRIBUTED_GAP_ALERT_MS;

  const terminalMilestone = orderedMarks.length > 0 ? orderedMarks.at(-1)![0] : stages.length > 0 ? stages.at(-1)!.to : null;
  if (orderedMarks.length > 0 && marks["workspace-ready"] === undefined && marks["content"] === undefined) {
    blindSpots.push(`waterfall ended at ${terminalMilestone} (workspace-ready / content not reached)`);
  }

  const largest = stages.length > 0 ? [...stages].sort((a, b) => b.durationMs - a.durationMs)[0]! : null;

  const windowVisibleMs = marks["window-visible"] ?? null;
  const didFinishLoadMs = marks["did-finish-load"] ?? null;
  const workspaceReadyMs = marks["workspace-ready"] ?? null;

  return {
    zeroAnchor,
    terminalMilestone,
    totalMs,
    attributedMs,
    unattributedGapMs,
    gapAlert,
    summary: {
      clickToOldExitMs,
      oldExitToProcessCreatedMs,
      openToProcessCreatedMs,
      processCreatedToMainJsMs: preMainJsMs,
      mainJsToAppReadyMs: appReadyMs,
      appReadyToWindowVisibleMs: appReadyMs !== null && windowVisibleMs !== null && windowVisibleMs >= appReadyMs ? round1(windowVisibleMs - appReadyMs) : null,
      windowVisibleToDidFinishLoadMs:
        windowVisibleMs !== null && didFinishLoadMs !== null && didFinishLoadMs >= windowVisibleMs ? round1(didFinishLoadMs - windowVisibleMs) : null,
      mainJsToWorkspaceReadyMs: workspaceReadyMs,
    },
    stages,
    largestStage: largest ? { id: largest.id, durationMs: largest.durationMs, pctOfTotal: largest.pctOfTotal, attributed: largest.attributed } : null,
    blindSpots,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// 2. Chromium `--trace-startup` Multi-Process Startup Trace Analyzer
// ────────────────────────────────────────────────────────────────────────────

export interface RawChromeTraceEvent {
  name: string;
  cat?: string;
  ph: string;
  pid: number;
  tid: number;
  ts: number;
  dur?: number;
  id?: string | number;
  args?: Record<string, unknown>;
}

export type StartupProcessRole = "browser" | "renderer" | "gpu" | "network" | "utility" | "other";

export type SliceCategory =
  | "v8Compile"
  | "v8Execute"
  | "ipcMojo"
  | "blinkStyleLayout"
  | "paintComposite"
  | "gc"
  | "networkLoading"
  | "other";

export interface TraceSliceHotspot {
  name: string;
  cat: string;
  category: SliceCategory;
  count: number;
  selfMs: number;
  wallMs: number;
  maxWallMs: number;
  firstAtMs: number;
  detail?: string;
}

export interface StartupCategoryBreakdown {
  v8CompileMs: number;
  v8ExecuteMs: number;
  ipcMojoMs: number;
  blinkStyleLayoutMs: number;
  paintCompositeMs: number;
  gcMs: number;
  networkLoadingMs: number;
  otherMs: number;
  totalBusyMs: number;
}

export interface StartupThreadAnalysis {
  tid: number;
  name: string;
  firstEventMs: number;
  lastEventMs: number;
  spanMs: number;
  sliceCount: number;
  breakdown: StartupCategoryBreakdown;
  topSelf: TraceSliceHotspot[];
  topWall: TraceSliceHotspot[];
  cpuProfile: CpuWindowAnalysis | null;
}

export interface StartupProcessAnalysis {
  pid: number;
  role: StartupProcessRole;
  name: string;
  labels: string[];
  firstEventMs: number;
  lastEventMs: number;
  spanMs: number;
  mainThread: StartupThreadAnalysis | null;
  ioThread: StartupThreadAnalysis | null;
}

export interface StartupTraceMark {
  name: string;
  atMs: number;
  pid: number;
  role: StartupProcessRole;
}

export interface DesktopStartupTraceAnalysis {
  eventCount: number;
  processCount: number;
  totalTraceSpanMs: number;
  /** Offset from trace start (Browser first event) to Renderer first event. */
  browserToRendererSpawnMs: number | null;
  /** Offset from Renderer first event to first V8 compile/execute slice on CrRendererMain. */
  rendererSpawnToFirstV8Ms: number | null;
  marks: StartupTraceMark[];
  processes: StartupProcessAnalysis[];
}

interface TraceSpan {
  name: string;
  cat: string;
  startUs: number;
  endUs: number;
  detail?: string;
}

const GC_RE = /(?:^|\.)(?:MajorGC|MinorGC|BlinkGC|CppGC|V8\.GC)/i;
const V8_COMPILE_RE = /^(?:v8\.compile|v8\.compileModule|V8\.Compile|V8\.Parse|v8\.parseOnBackground)/i;
const V8_EXEC_RE = /^(?:EvaluateScript|EvaluateModule|V8\.Execute|v8\.run|v8\.callFunction|FunctionCall|RunMicrotasks|TimerFire|FireAnimationFrame|EventDispatch|XHRLoad|XHRReadyStateChange)$/i;
const BLINK_STYLE_LAYOUT_RE = /^(?:UpdateLayoutTree|RecalcStyle|Layout|ParseHTML|ParseAuthorStyleSheet|UpdateLayerTree|HitTest|ScheduleStyleRecalculation)$/i;
const PAINT_COMPOSITE_RE = /^(?:Paint|PrePaint|CompositeLayers|Commit|RasterTask|DrawFrame|BeginMainThreadFrame|ScheduleBeginImplFrameDeadline)$/i;
const IPC_MOJO_RE = /(?:Mojo|IPC|Connector::DispatchMessage|SimpleWatcher::OnHandleReady|ChannelMojo|OnMessageReceived)/i;
const NETWORK_LOADING_RE = /(?:ResourceSendRequest|ResourceReceiveResponse|ResourceReceivedData|ResourceFinish|URLLoader|URLRequest|NavigationRequest|Fetch)/i;

const INTERESTING_MARK_RE = /^(?:navigationStart|firstPaint|firstContentfulPaint|largestContentfulPaint::Candidate|domContentLoadedEventEnd|loadEventEnd|raft:|startup:|app-ready|window-visible|did-finish-load|renderer-mounted|workspace-ready)/i;

export function classifyTraceSlice(name: string, cat: string): SliceCategory {
  if (GC_RE.test(name)) return "gc";
  if (V8_COMPILE_RE.test(name)) return "v8Compile";
  if (V8_EXEC_RE.test(name)) return "v8Execute";
  if (BLINK_STYLE_LAYOUT_RE.test(name)) return "blinkStyleLayout";
  if (PAINT_COMPOSITE_RE.test(name)) return "paintComposite";
  if (/\b(?:ipc|mojom)\b/i.test(cat) || IPC_MOJO_RE.test(name)) return "ipcMojo";
  if (/\b(?:netlog|loading)\b/i.test(cat) || NETWORK_LOADING_RE.test(name)) return "networkLoading";
  return "other";
}

function extractSliceDetail(args?: Record<string, unknown>): string | undefined {
  if (!args) return undefined;
  const data = args.data as Record<string, unknown> | undefined;
  const url = typeof data?.url === "string" ? data.url : typeof args.url === "string" ? args.url : typeof args.fileName === "string" ? args.fileName : null;
  if (url) {
    const clean = url.split("?")[0]!.split("#")[0]!;
    const idx = clean.lastIndexOf("/");
    return idx >= 0 && clean.length > 48 ? clean.slice(idx + 1) : clean;
  }
  const iface = typeof args.interface_name === "string" ? args.interface_name : typeof data?.type === "string" ? data.type : null;
  return iface ?? undefined;
}

function classifyProcessRole(name: string, labels: readonly string[], threadNames: ReadonlySet<string>): StartupProcessRole {
  const lower = name.toLowerCase();
  const labelJoined = labels.join(" ").toLowerCase();
  if (lower === "browser" || threadNames.has("CrBrowserMain")) return "browser";
  if (lower === "renderer" || threadNames.has("CrRendererMain")) return "renderer";
  if (lower.includes("gpu") || threadNames.has("CrGpuMain")) return "gpu";
  if (labelJoined.includes("network") || lower.includes("network") || threadNames.has("NetworkService")) return "network";
  if (lower.includes("utility")) return "utility";
  return "other";
}

interface RawChunkNode {
  id: number;
  callFrame: CpuCallFrame;
  parent?: number;
  children?: number[];
}

interface ProfileAccumulator {
  pid: number;
  tid: number;
  startTime: number;
  endTime: number;
  nodesById: Map<number, CpuProfileNode>;
  samples: number[];
  timeDeltas: number[];
}

function reconstructEmbeddedCpuProfiles(events: readonly RawChromeTraceEvent[]): Map<string, CpuProfile> {
  const accs = new Map<string, ProfileAccumulator>();

  for (const ev of events) {
    if (ev.ph !== "P") continue;
    if (ev.name !== "Profile" && ev.name !== "ProfileChunk") continue;
    const key = `${ev.pid}:${ev.tid}:${String(ev.id ?? "0")}`;
    const data = (ev.args?.data as Record<string, unknown> | undefined) ?? undefined;
    if (!data) continue;

    let acc = accs.get(key);
    if (!acc) {
      const startTime = typeof data.startTime === "number" ? data.startTime : ev.ts;
      acc = { pid: ev.pid, tid: ev.tid, startTime, endTime: startTime, nodesById: new Map(), samples: [], timeDeltas: [] };
      accs.set(key, acc);
    }

    if (ev.name === "Profile" && typeof data.startTime === "number") {
      acc.startTime = data.startTime;
      if (acc.endTime < data.startTime) acc.endTime = data.startTime;
    }

    if (ev.name === "ProfileChunk") {
      const chunk = data.cpuProfile as { nodes?: RawChunkNode[]; samples?: number[] } | undefined;
      if (chunk?.nodes) {
        for (const n of chunk.nodes) {
          if (typeof n.id !== "number" || !n.callFrame) continue;
          const existing = acc.nodesById.get(n.id);
          if (!existing) {
            acc.nodesById.set(n.id, {
              id: n.id,
              callFrame: {
                functionName: n.callFrame.functionName ?? "",
                url: n.callFrame.url ?? "",
                lineNumber: typeof n.callFrame.lineNumber === "number" ? n.callFrame.lineNumber : -1,
                columnNumber: typeof n.callFrame.columnNumber === "number" ? n.callFrame.columnNumber : -1,
                ...(n.callFrame.scriptId !== undefined ? { scriptId: String(n.callFrame.scriptId) } : {}),
              },
              children: Array.isArray(n.children) ? [...n.children] : [],
            });
          } else if (Array.isArray(n.children)) {
            const set = new Set(existing.children ?? []);
            for (const c of n.children) set.add(c);
            existing.children = [...set];
          }
        }
        // Wire Chromium's `parent` pointers into CDP `children` arrays so `analyzeCpuProfile` builds inclusive stacks.
        for (const n of chunk.nodes) {
          if (typeof n.parent === "number") {
            const parent = acc.nodesById.get(n.parent);
            if (parent) {
              parent.children ??= [];
              if (!parent.children.includes(n.id)) parent.children.push(n.id);
            }
          }
        }
      }
      const chunkSamples = Array.isArray(chunk?.samples) ? chunk.samples : [];
      const chunkDeltas = Array.isArray(data.timeDeltas) ? (data.timeDeltas as number[]) : [];
      const count = Math.min(chunkSamples.length, chunkDeltas.length);
      for (let i = 0; i < count; i++) {
        acc.samples.push(chunkSamples[i]!);
        acc.timeDeltas.push(chunkDeltas[i]!);
      }
      if (ev.ts > acc.endTime) acc.endTime = ev.ts;
    }
  }

  // Keep the richest profile per `(pid, tid)`.
  const byThread = new Map<string, CpuProfile>();
  for (const acc of accs.values()) {
    if (acc.samples.length === 0 || acc.nodesById.size === 0) continue;
    let cursor = acc.startTime;
    for (const d of acc.timeDeltas) cursor += d;
    // Use the exact timestamp of the last sample (`cursor`) as `endTime`:
    // Chromium flushes `ProfileChunk` asynchronously (often seconds later at
    // trace stop), so using `ProfileChunk.ts` would falsely inflate the final
    // sample's duration.
    const endTime = Math.max(acc.startTime, cursor);
    const profile: CpuProfile = {
      nodes: [...acc.nodesById.values()],
      startTime: acc.startTime,
      endTime,
      samples: acc.samples,
      timeDeltas: acc.timeDeltas,
    };
    const tk = `${acc.pid}:${acc.tid}`;
    const prev = byThread.get(tk);
    if (!prev || (profile.samples?.length ?? 0) > (prev.samples?.length ?? 0)) {
      byThread.set(tk, profile);
    }
  }
  return byThread;
}

function analyzeThreadSpans(
  tid: number,
  name: string,
  spans: readonly TraceSpan[],
  traceOriginUs: number,
  cpuProfile: CpuWindowAnalysis | null,
  topN: number,
): StartupThreadAnalysis {
  const sorted = [...spans].sort((a, b) => a.startUs - b.startUs || b.endUs - a.endUs);
  const firstUs = sorted[0]?.startUs ?? traceOriginUs;
  let lastUs = firstUs;

  interface StackFrame {
    span: TraceSpan;
    childCoveredUntilUs: number;
    childBusyUs: number;
  }

  const stack: StackFrame[] = [];
  const catUs: Record<SliceCategory, number> = {
    v8Compile: 0,
    v8Execute: 0,
    ipcMojo: 0,
    blinkStyleLayout: 0,
    paintComposite: 0,
    gc: 0,
    networkLoading: 0,
    other: 0,
  };

  interface SliceAgg {
    name: string;
    cat: string;
    category: SliceCategory;
    count: number;
    selfUs: number;
    wallUs: number;
    maxWallUs: number;
    firstUs: number;
    detail?: string;
  }
  const bySliceKey = new Map<string, SliceAgg>();

  const finishFrame = (frame: StackFrame): void => {
    const wallUs = Math.max(0, frame.span.endUs - frame.span.startUs);
    const selfUs = Math.max(0, wallUs - frame.childBusyUs);
    const category = classifyTraceSlice(frame.span.name, frame.span.cat);
    catUs[category] += selfUs;

    const key = frame.span.detail ? `${frame.span.name}::${frame.span.detail}` : frame.span.name;
    let agg = bySliceKey.get(key);
    if (!agg) {
      agg = {
        name: frame.span.name,
        cat: frame.span.cat,
        category,
        count: 0,
        selfUs: 0,
        wallUs: 0,
        maxWallUs: 0,
        firstUs: frame.span.startUs,
        ...(frame.span.detail ? { detail: frame.span.detail } : {}),
      };
      bySliceKey.set(key, agg);
    }
    agg.count += 1;
    agg.selfUs += selfUs;
    agg.wallUs += wallUs;
    if (wallUs > agg.maxWallUs) agg.maxWallUs = wallUs;
    if (frame.span.startUs < agg.firstUs) agg.firstUs = frame.span.startUs;

    const parent = stack.at(-1);
    if (parent) {
      const s = Math.max(parent.span.startUs, frame.span.startUs);
      const e = Math.min(parent.span.endUs, frame.span.endUs);
      if (e > parent.childCoveredUntilUs) {
        parent.childBusyUs += e - Math.max(s, parent.childCoveredUntilUs);
        parent.childCoveredUntilUs = e;
      }
    }
  };

  for (const span of sorted) {
    if (span.endUs > lastUs) lastUs = span.endUs;
    while (stack.length > 0 && stack.at(-1)!.span.endUs <= span.startUs) {
      finishFrame(stack.pop()!);
    }
    stack.push({ span, childCoveredUntilUs: span.startUs, childBusyUs: 0 });
  }
  while (stack.length > 0) {
    finishFrame(stack.pop()!);
  }

  const totalBusyUs = Object.values(catUs).reduce((a, b) => a + b, 0);
  const toHotspot = (a: SliceAgg): TraceSliceHotspot => ({
    name: a.name,
    cat: a.cat,
    category: a.category,
    count: a.count,
    selfMs: round1(a.selfUs / 1000),
    wallMs: round1(a.wallUs / 1000),
    maxWallMs: round1(a.maxWallUs / 1000),
    firstAtMs: round1((a.firstUs - traceOriginUs) / 1000),
    ...(a.detail ? { detail: a.detail } : {}),
  });

  const allAggs = [...bySliceKey.values()];
  const topSelf = [...allAggs].sort((a, b) => b.selfUs - a.selfUs).slice(0, topN).map(toHotspot);
  const topWall = [...allAggs].sort((a, b) => b.wallUs - a.wallUs).slice(0, topN).map(toHotspot);

  return {
    tid,
    name,
    firstEventMs: round1((firstUs - traceOriginUs) / 1000),
    lastEventMs: round1((lastUs - traceOriginUs) / 1000),
    spanMs: round1((lastUs - firstUs) / 1000),
    sliceCount: sorted.length,
    breakdown: {
      v8CompileMs: round1(catUs.v8Compile / 1000),
      v8ExecuteMs: round1(catUs.v8Execute / 1000),
      ipcMojoMs: round1(catUs.ipcMojo / 1000),
      blinkStyleLayoutMs: round1(catUs.blinkStyleLayout / 1000),
      paintCompositeMs: round1(catUs.paintComposite / 1000),
      gcMs: round1(catUs.gc / 1000),
      networkLoadingMs: round1(catUs.networkLoading / 1000),
      otherMs: round1(catUs.other / 1000),
      totalBusyMs: round1(totalBusyUs / 1000),
    },
    topSelf,
    topWall,
    cpuProfile,
  };
}

export function extractChromeTraceEvents(parsed: unknown): RawChromeTraceEvent[] {
  if (Array.isArray(parsed)) return parsed as RawChromeTraceEvent[];
  if (parsed !== null && typeof parsed === "object" && Array.isArray((parsed as { traceEvents?: unknown }).traceEvents)) {
    return (parsed as { traceEvents: RawChromeTraceEvent[] }).traceEvents;
  }
  throw new Error("not a Chrome trace file (expected JSON array or { traceEvents: [...] })");
}

export function analyzeDesktopStartupTrace(
  rawEvents: readonly RawChromeTraceEvent[],
  options: { registry?: SourceMapRegistry | null; top?: number } = {},
): DesktopStartupTraceAnalysis {
  const topN = options.top ?? 12;
  const processNames = new Map<number, string>();
  const processLabels = new Map<number, Set<string>>();
  const threadNames = new Map<string, string>();
  const threadNamesByPid = new Map<number, Set<string>>();

  const spansByThread = new Map<string, TraceSpan[]>();
  const openBegins = new Map<string, Array<{ name: string; cat: string; ts: number; detail?: string }>>();
  const pidRange = new Map<number, { minUs: number; maxUs: number }>();

  const touchPid = (pid: number, startUs: number, endUs: number): void => {
    const cur = pidRange.get(pid);
    if (!cur) pidRange.set(pid, { minUs: startUs, maxUs: endUs });
    else {
      if (startUs < cur.minUs) cur.minUs = startUs;
      if (endUs > cur.maxUs) cur.maxUs = endUs;
    }
  };

  let traceOriginUs = Number.POSITIVE_INFINITY;
  let traceEndUs = 0;

  for (const ev of rawEvents) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.ph === "M") {
      const nameVal = typeof ev.args?.name === "string" ? ev.args.name : null;
      const labelsVal = typeof ev.args?.labels === "string" ? ev.args.labels : null;
      if (ev.name === "process_name" && nameVal) processNames.set(ev.pid, nameVal);
      if (ev.name === "process_labels" && labelsVal) {
        let set = processLabels.get(ev.pid);
        if (!set) {
          set = new Set();
          processLabels.set(ev.pid, set);
        }
        set.add(labelsVal);
      }
      if (ev.name === "thread_name" && nameVal) {
        threadNames.set(`${ev.pid}:${ev.tid}`, nameVal);
        let set = threadNamesByPid.get(ev.pid);
        if (!set) {
          set = new Set();
          threadNamesByPid.set(ev.pid, set);
        }
        set.add(nameVal);
      }
      continue;
    }

    if (typeof ev.ts !== "number" || !Number.isFinite(ev.ts) || ev.ts <= 0) continue;

    if (ev.ph === "X") {
      const dur = typeof ev.dur === "number" && Number.isFinite(ev.dur) && ev.dur >= 0 ? ev.dur : 0;
      const endUs = ev.ts + dur;
      if (ev.ts < traceOriginUs) traceOriginUs = ev.ts;
      if (endUs > traceEndUs) traceEndUs = endUs;
      touchPid(ev.pid, ev.ts, endUs);
      const tk = `${ev.pid}:${ev.tid}`;
      let list = spansByThread.get(tk);
      if (!list) {
        list = [];
        spansByThread.set(tk, list);
      }
      list.push({ name: ev.name, cat: ev.cat ?? "", startUs: ev.ts, endUs, detail: extractSliceDetail(ev.args) });
    } else if (ev.ph === "B") {
      if (ev.ts < traceOriginUs) traceOriginUs = ev.ts;
      if (ev.ts > traceEndUs) traceEndUs = ev.ts;
      touchPid(ev.pid, ev.ts, ev.ts);
      const tk = `${ev.pid}:${ev.tid}`;
      let stack = openBegins.get(tk);
      if (!stack) {
        stack = [];
        openBegins.set(tk, stack);
      }
      stack.push({ name: ev.name, cat: ev.cat ?? "", ts: ev.ts, detail: extractSliceDetail(ev.args) });
    } else if (ev.ph === "E") {
      if (ev.ts > traceEndUs) traceEndUs = ev.ts;
      touchPid(ev.pid, ev.ts, ev.ts);
      const tk = `${ev.pid}:${ev.tid}`;
      const stack = openBegins.get(tk);
      const opened = stack?.pop();
      if (opened && ev.ts >= opened.ts) {
        let list = spansByThread.get(tk);
        if (!list) {
          list = [];
          spansByThread.set(tk, list);
        }
        list.push({ name: opened.name, cat: opened.cat, startUs: opened.ts, endUs: ev.ts, detail: opened.detail });
      }
    } else if (ev.ph === "I" || ev.ph === "i" || ev.ph === "R") {
      if (ev.ts < traceOriginUs) traceOriginUs = ev.ts;
      if (ev.ts > traceEndUs) traceEndUs = ev.ts;
      touchPid(ev.pid, ev.ts, ev.ts);
    }
  }

  if (!Number.isFinite(traceOriginUs)) {
    return {
      eventCount: rawEvents.length,
      processCount: 0,
      totalTraceSpanMs: 0,
      browserToRendererSpawnMs: null,
      rendererSpawnToFirstV8Ms: null,
      marks: [],
      processes: [],
    };
  }

  const embeddedProfiles = reconstructEmbeddedCpuProfiles(rawEvents);
  const pids = new Set<number>([...pidRange.keys(), ...processNames.keys()]);
  const pidRoleMap = new Map<number, StartupProcessRole>();

  const processes: StartupProcessAnalysis[] = [];
  for (const pid of pids) {
    const range = pidRange.get(pid);
    if (!range) continue;
    const name = processNames.get(pid) ?? `pid:${pid}`;
    const labels = [...(processLabels.get(pid) ?? [])];
    const tNames = threadNamesByPid.get(pid) ?? new Set<string>();
    const role = classifyProcessRole(name, labels, tNames);
    pidRoleMap.set(pid, role);

    // Find main thread & IO thread for this pid
    const threadEntries: Array<{ tid: number; name: string; spans: TraceSpan[] }> = [];
    for (const [tk, spans] of spansByThread.entries()) {
      const [pStr, tStr] = tk.split(":");
      if (Number(pStr) !== pid) continue;
      const tid = Number(tStr);
      threadEntries.push({ tid, name: threadNames.get(tk) ?? `tid:${tid}`, spans });
    }

    const pickThread = (matcher: (n: string) => boolean, fallbackToLargest: boolean): StartupThreadAnalysis | null => {
      let chosen = threadEntries.find((t) => matcher(t.name)) ?? null;
      if (!chosen && fallbackToLargest && threadEntries.length > 0) {
        chosen = [...threadEntries].sort((a, b) => b.spans.length - a.spans.length)[0]!;
      }
      if (!chosen) return null;
      const rawProfile = embeddedProfiles.get(`${pid}:${chosen.tid}`) ?? null;
      const cpuAnalysis = rawProfile ? analyzeCpuProfile(rawProfile, { registry: options.registry, top: topN }) : null;
      return analyzeThreadSpans(chosen.tid, chosen.name, chosen.spans, traceOriginUs, cpuAnalysis, topN);
    };

    const mainThread = pickThread(
      (n) => n === "CrBrowserMain" || n === "CrRendererMain" || n === "CrGpuMain" || n === "CrUtilityMain",
      true,
    );
    const ioThread = pickThread((n) => n === "Chrome_IOThread" || n === "Chrome_ChildIOThread", false);

    processes.push({
      pid,
      role,
      name,
      labels,
      firstEventMs: round1((range.minUs - traceOriginUs) / 1000),
      lastEventMs: round1((range.maxUs - traceOriginUs) / 1000),
      spanMs: round1((range.maxUs - range.minUs) / 1000),
      mainThread,
      ioThread,
    });
  }

  const roleOrder: Record<StartupProcessRole, number> = { browser: 0, renderer: 1, gpu: 2, network: 3, utility: 4, other: 5 };
  processes.sort((a, b) => roleOrder[a.role] - roleOrder[b.role] || a.firstEventMs - b.firstEventMs);

  // Extract timeline marks (`blink.user_timing`, navigation/paint marks).
  const marks: StartupTraceMark[] = [];
  const seenMarks = new Set<string>();
  for (const ev of rawEvents) {
    if (!ev || (ev.ph !== "I" && ev.ph !== "i" && ev.ph !== "R") || typeof ev.ts !== "number" || ev.ts <= 0) continue;
    const isUserTiming = (ev.cat ?? "").includes("blink.user_timing");
    if (!isUserTiming && !INTERESTING_MARK_RE.test(ev.name)) continue;
    const dedupKey = `${ev.pid}:${ev.name}`;
    if (seenMarks.has(dedupKey)) continue;
    seenMarks.add(dedupKey);
    marks.push({
      name: ev.name,
      atMs: round1((ev.ts - traceOriginUs) / 1000),
      pid: ev.pid,
      role: pidRoleMap.get(ev.pid) ?? "other",
    });
  }
  marks.sort((a, b) => a.atMs - b.atMs);

  const browser = processes.find((p) => p.role === "browser") ?? null;
  const renderer = processes.find((p) => p.role === "renderer") ?? null;
  const browserToRendererSpawnMs =
    browser && renderer ? round1(Math.max(0, renderer.firstEventMs - browser.firstEventMs)) : null;

  let rendererSpawnToFirstV8Ms: number | null = null;
  if (renderer?.mainThread) {
    const firstV8 = [...renderer.mainThread.topWall, ...renderer.mainThread.topSelf]
      .filter((h) => h.category === "v8Compile" || h.category === "v8Execute")
      .sort((a, b) => a.firstAtMs - b.firstAtMs)[0];
    if (firstV8) {
      rendererSpawnToFirstV8Ms = round1(Math.max(0, firstV8.firstAtMs - renderer.firstEventMs));
    }
  }

  return {
    eventCount: rawEvents.length,
    processCount: processes.length,
    totalTraceSpanMs: round1((traceEndUs - traceOriginUs) / 1000),
    browserToRendererSpawnMs,
    rendererSpawnToFirstV8Ms,
    marks,
    processes,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// 3. macOS Unified Log Daemon Extractor (`log show --style compact | ndjson`)
// ────────────────────────────────────────────────────────────────────────────

export interface MacOsDaemonSummary {
  daemon: string;
  eventCount: number;
  errorCount: number;
  suspiciousHits: number;
  firstAt: string;
  lastAt: string;
  firstOffsetMs: number;
  lastOffsetMs: number;
  spanMs: number;
  samples: string[];
}

export interface MacOsLaunchLogAnalysis {
  format: "compact" | "ndjson" | "mixed" | "empty";
  totalLines: number;
  parsedEvents: number;
  anchorWallMs: number | null;
  windowSpanMs: number;
  daemons: MacOsDaemonSummary[];
  topSuspects: Array<{ daemon: string; spanMs: number; eventCount: number; suspiciousHits: number; firstOffsetMs: number; lastOffsetMs: number }>;
}

const COMPACT_LOG_RE =
  /^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3,6}(?:[+-]\d{2}:?\d{2}|Z)?)\s+([A-Za-z?]{1,3})\s+([^\s\[:]+)\[\d+:[0-9a-fA-Fx]+\]\s*(?:\[([^\]]+)\])?\s*(.*)$/;

const SUSPICIOUS_RE =
  /\b(?:quarantine|notariz\w*|gatekeeper|xprotect|scan(?:ning|ned)?|cdhash|codesign\w*|signature|trust|revocation|ocsp|launchservices|dyld|sandbox|deny|denied|timeout|blocked|verify|verification|assessment|evaluate|evaluating|ticket)\b/i;

function parseLogTimestampMs(raw: string): number | null {
  const trimmed = raw.trim();
  // Normalize `YYYY-MM-DD HH:MM:SS.ffffff+0000` or `YYYY-MM-DD HH:MM:SS.fff` -> ISO 8601
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(trimmed);
  if (!match) {
    const fallback = Date.parse(trimmed);
    return Number.isFinite(fallback) ? fallback : null;
  }
  const datePart = match[1]!;
  const timePart = match[2]!;
  const fracPart = match[3] ? `.${match[3].slice(1, 4).padEnd(3, "0")}` : ".000";
  let tzPart = match[4] ?? "Z";
  if (/^[+-]\d{4}$/.test(tzPart)) tzPart = `${tzPart.slice(0, 3)}:${tzPart.slice(3)}`;
  const ms = Date.parse(`${datePart}T${timePart}${fracPart}${tzPart}`);
  return Number.isFinite(ms) ? ms : null;
}

function daemonBaseName(processPathOrName: string): string {
  const trimmed = processPathOrName.trim();
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

export function parseMacOsLaunchLog(content: string, options: { openWallMs?: number | null; maxSamplesPerDaemon?: number } = {}): MacOsLaunchLogAnalysis {
  const maxSamples = options.maxSamplesPerDaemon ?? 5;
  const lines = content.split("\n");
  let sawCompact = false;
  let sawNdjson = false;

  interface ParsedEntry {
    tsMs: number;
    tsRaw: string;
    daemon: string;
    isError: boolean;
    suspicious: boolean;
    excerpt: string;
  }
  const entries: ParsedEntry[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("Filtering the log data") || line.startsWith("Timestamp")) continue;

    if (line.startsWith("{")) {
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const tsRaw = typeof obj.timestamp === "string" ? obj.timestamp : null;
        const tsMs = tsRaw ? parseLogTimestampMs(tsRaw) : null;
        if (tsMs !== null && tsRaw) {
          sawNdjson = true;
          const proc =
            typeof obj.processImagePath === "string" && obj.processImagePath
              ? daemonBaseName(obj.processImagePath)
              : typeof obj.senderImagePath === "string" && obj.senderImagePath
                ? daemonBaseName(obj.senderImagePath)
                : "unknown";
          const msg = typeof obj.eventMessage === "string" ? obj.eventMessage : "";
          const level = typeof obj.messageType === "string" ? obj.messageType : "";
          const isError = level === "Error" || level === "Fault";
          const suspicious = SUSPICIOUS_RE.test(msg);
          const excerpt = msg.length > 200 ? `${msg.slice(0, 197)}...` : msg;
          entries.push({ tsMs, tsRaw, daemon: proc, isError, suspicious, excerpt });
          continue;
        }
      } catch {
        // Fall through to compact parser
      }
    }

    const m = COMPACT_LOG_RE.exec(line);
    if (!m) continue;
    const tsRaw = m[1]!;
    const tsMs = parseLogTimestampMs(tsRaw);
    if (tsMs === null) continue;
    sawCompact = true;
    const typeFlag = m[2]!;
    const daemon = daemonBaseName(m[3]!);
    const msg = m[5] ?? "";
    const isError = typeFlag === "E" || typeFlag === "F" || typeFlag === "Er" || typeFlag === "Ft";
    const suspicious = SUSPICIOUS_RE.test(msg);
    const excerpt = msg.length > 200 ? `${msg.slice(0, 197)}...` : msg;
    entries.push({ tsMs, tsRaw, daemon, isError, suspicious, excerpt });
  }

  if (entries.length === 0) {
    return {
      format: "empty",
      totalLines: lines.length,
      parsedEvents: 0,
      anchorWallMs: options.openWallMs ?? null,
      windowSpanMs: 0,
      daemons: [],
      topSuspects: [],
    };
  }

  entries.sort((a, b) => a.tsMs - b.tsMs);
  const anchorWallMs = finiteNum(options.openWallMs) ?? entries[0]!.tsMs;
  const windowSpanMs = round1(entries.at(-1)!.tsMs - entries[0]!.tsMs);

  const byDaemon = new Map<
    string,
    {
      daemon: string;
      eventCount: number;
      errorCount: number;
      suspiciousHits: number;
      firstTsMs: number;
      lastTsMs: number;
      firstAt: string;
      lastAt: string;
      samples: string[];
    }
  >();

  for (const e of entries) {
    let agg = byDaemon.get(e.daemon);
    if (!agg) {
      agg = {
        daemon: e.daemon,
        eventCount: 0,
        errorCount: 0,
        suspiciousHits: 0,
        firstTsMs: e.tsMs,
        lastTsMs: e.tsMs,
        firstAt: e.tsRaw,
        lastAt: e.tsRaw,
        samples: [],
      };
      byDaemon.set(e.daemon, agg);
    }
    agg.eventCount += 1;
    if (e.isError) agg.errorCount += 1;
    if (e.suspicious) agg.suspiciousHits += 1;
    if (e.tsMs < agg.firstTsMs) {
      agg.firstTsMs = e.tsMs;
      agg.firstAt = e.tsRaw;
    }
    if (e.tsMs > agg.lastTsMs) {
      agg.lastTsMs = e.tsMs;
      agg.lastAt = e.tsRaw;
    }
    if (agg.samples.length < maxSamples && e.excerpt) {
      // Prioritize suspicious/error lines first; backfill with normal lines
      if (e.suspicious || e.isError || agg.samples.length < 2) {
        agg.samples.push(`+${round1(e.tsMs - anchorWallMs)}ms: ${e.excerpt}`);
      }
    }
  }

  const daemons: MacOsDaemonSummary[] = [...byDaemon.values()]
    .map((d) => ({
      daemon: d.daemon,
      eventCount: d.eventCount,
      errorCount: d.errorCount,
      suspiciousHits: d.suspiciousHits,
      firstAt: d.firstAt,
      lastAt: d.lastAt,
      firstOffsetMs: round1(d.firstTsMs - anchorWallMs),
      lastOffsetMs: round1(d.lastTsMs - anchorWallMs),
      spanMs: round1(d.lastTsMs - d.firstTsMs),
      samples: d.samples,
    }))
    .sort((a, b) => b.spanMs - a.spanMs || b.suspiciousHits - a.suspiciousHits || b.eventCount - a.eventCount);

  const topSuspects = [...daemons]
    .sort((a, b) => b.spanMs + b.suspiciousHits * 200 - (a.spanMs + a.suspiciousHits * 200))
    .slice(0, 5)
    .map((d) => ({
      daemon: d.daemon,
      spanMs: d.spanMs,
      eventCount: d.eventCount,
      suspiciousHits: d.suspiciousHits,
      firstOffsetMs: d.firstOffsetMs,
      lastOffsetMs: d.lastOffsetMs,
    }));

  return {
    format: sawCompact && sawNdjson ? "mixed" : sawNdjson ? "ndjson" : "compact",
    totalLines: lines.length,
    parsedEvents: entries.length,
    anchorWallMs,
    windowSpanMs,
    daemons,
    topSuspects,
  };
}
