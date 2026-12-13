/**
 * The pure half of `raft-perf desktop-update` (src/desktopUpdate.ts): what the
 * app's own log says about its updates and launches, and sample summaries.
 * The log is apps/desktop's shell log (one JSON record per line); the events
 * read here are written by apps/desktop/src/main/{patchUpdate,autoUpdater}.ts
 * and src/app/index.ts. An event or field an app version does not write is
 * absent here, never zero.
 */

import { buildDesktopStartupWaterfall, type DesktopStartupWaterfall, type ShipItRun } from "./desktopStartupTrace";

export const DESKTOP_UPDATE_SCHEMA = "raft-perf/desktop-update@1";
export const DESKTOP_STARTUP_SCHEMA = "raft-perf/desktop-startup@1";

export type DesktopLaunchAfterKind = "install" | "update" | "same_version";
export type DesktopSinceLastLaunchKind = "lt_1m" | "lt_1h" | "lt_1d" | "ge_1d" | "none";
export type DesktopLaunchBucketKind = "routine_cold" | "post_update_first" | "first_install";

export interface SampleSummary { n: number; median: number; min: number; max: number; samples: number[] }

export interface DistributionSummary {
  n: number;
  p50: number;
  p90: number;
  min: number;
  max: number;
  samples: number[];
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** Nearest-rank percentile on a non-empty sorted ascending array (`p` in `0..100`). */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) throw new Error("percentile requires at least one sample");
  if (p <= 0) return round1(sorted[0]!);
  if (p >= 100) return round1(sorted[sorted.length - 1]!);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return round1(sorted[Math.max(0, Math.min(sorted.length - 1, rank))]!);
}

/** Null without samples: a probe that did not run has no number. */
export function summarize(samples: readonly number[]): SampleSummary | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { n: sorted.length, median, min: sorted[0], max: sorted[sorted.length - 1], samples: [...samples] };
}

/** Distribution with p50, p90, min, max; null without finite samples. */
export function summarizeDistribution(samples: readonly number[]): DistributionSummary | null {
  const finite = samples.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const p50 = round1(sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2);
  return {
    n: sorted.length,
    p50,
    p90: percentile(sorted, 90),
    min: round1(sorted[0]!),
    max: round1(sorted[sorted.length - 1]!),
    samples: finite.map(round1),
  };
}

/** Share of samples strictly under `thresholdMs` (default 1000 ms), as 0–100%. Null without samples. */
export function underThresholdPct(samples: readonly number[], thresholdMs = 1000): number | null {
  const finite = samples.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return null;
  const passed = finite.filter((v) => v < thresholdMs).length;
  return round1((passed / finite.length) * 100);
}

export interface LoggedUpdate {
  at: string;
  from: string | null;
  to: string | null;
  /** Installed while quitting: no restart was asked for, so there is no restart time. */
  onQuit: boolean;
  /** From the old version's quit to the new version running; null when the app did not say. */
  quitToRelaunchMs: number | null;
  /** From clicking "Restart to update" to the new version running, when present in the log. */
  clickToRelaunchMs?: number | null;
}

export interface LoggedPatch { at: string; version: string | null; bytes: number; downloadMs: number; buildMs: number; initial: boolean }
export interface LoggedFallback { at: string; version: string | null; reason: string }
export interface LoggedPrestage { at: string; version: string | null; ok: boolean; ms: number }

export interface LoggedSwapResult {
  at: string;
  platform: string | null;
  attemptId: string | null;
  from: string | null;
  to: string | null;
  outcome: "swapped" | "rolled_back" | "failed" | string;
  reason: string | null;
  stageMs: number | null;
  verifyMs: number | null;
  exitWaitMs: number | null;
  swapMs: number | null;
  postVerifyMs: number | null;
  renameWaitMs: number | null;
  renameRetries: number | null;
  quitToNewMs: number | null;
  newReadyMs: number | null;
}

export interface LoggedSwapStage {
  at: string;
  platform: string | null;
  version: string | null;
  stageMs: number;
  extractMs: number | null;
  verifyMs: number | null;
  prewarmMs: number | null;
  bytes: number | null;
}

export interface LoggedLaunch {
  at: string;
  version: string | null;
  complete: boolean;
  marks: Record<string, number>;
  /** Wall-clock ms from `process.getCreationTime()`, when logged on `startup.summary`. */
  processCreatedWallMs?: number;
  /** Wall-clock ms when `startupProfile.ts` ran (`Date.now()` anchored with `t0`), when logged. */
  mainJsEntryWallMs?: number;
  /** Direct `mainJsEntryWallMs - processCreatedWallMs`, when logged on `startup.summary`. */
  preMainJsMs?: number;
  platform?: string;
  arch?: string;
  electron?: string;
  launchAfter?: DesktopLaunchAfterKind;
  sinceLastLaunch?: DesktopSinceLastLaunchKind;
  maxLongTaskMs?: number;
  longTaskCount?: number;
  totalBlockingTimeMs?: number;
}

export interface DesktopLogReport {
  records: number;
  /** Lines that are not a record (a torn last line); they are skipped. */
  unreadable: number;
  platform: string | null;
  arch: string | null;
  updates: LoggedUpdate[];
  patches: LoggedPatch[];
  patchFallbacks: LoggedFallback[];
  prestages: LoggedPrestage[];
  swapResults: LoggedSwapResult[];
  swapStages: LoggedSwapStage[];
  launches: LoggedLaunch[];
}

const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const MAX_STARTUP_CONTENT_MS = 60_000;
const launchAfterVal = (v: unknown): DesktopLaunchAfterKind | null =>
  v === "install" || v === "update" || v === "same_version" ? v : null;
const sinceLastVal = (v: unknown): DesktopSinceLastLaunchKind | null =>
  v === "lt_1m" || v === "lt_1h" || v === "lt_1d" || v === "ge_1d" || v === "none" ? v : null;

/** `since`: records at or after this ISO time only. */
export function readDesktopLog(content: string, since?: string): DesktopLogReport {
  const report: DesktopLogReport = {
    records: 0,
    unreadable: 0,
    platform: null,
    arch: null,
    updates: [],
    patches: [],
    patchFallbacks: [],
    prestages: [],
    swapResults: [],
    swapStages: [],
    launches: [],
  };
  const from = since === undefined ? null : Date.parse(since);
  let running: string | null = null;
  let runningPlatform: string | null = null;
  let runningArch: string | null = null;
  let runningElectron: string | null = null;
  let runningLaunchAfter: DesktopLaunchAfterKind | null = null;
  let runningSinceLastLaunch: DesktopSinceLastLaunchKind | null = null;
  let latestLaunchForCurrentProcess: LoggedLaunch | null = null;

  interface PendingLaunch {
    at: string;
    startMs: number;
    version: string | null;
    platform: string | null;
    arch: string | null;
    electron: string | null;
    launchAfter: DesktopLaunchAfterKind | null;
    sinceLastLaunch: DesktopSinceLastLaunchKind | null;
    inWindow: boolean;
    hasSummary: boolean;
    marks: Record<string, number>;
    maxLongTaskMs: number | null;
    longTaskCount: number | null;
    totalBlockingTimeMs: number | null;
  }
  let pending: PendingLaunch | null = null;
  const flushPending = (): void => {
    if (!pending || pending.hasSummary || !pending.inWindow || Object.keys(pending.marks).length === 0) return;
    report.launches.push({
      at: pending.at,
      version: pending.version,
      complete: false,
      marks: pending.marks,
      ...(pending.platform ? { platform: pending.platform } : {}),
      ...(pending.arch ? { arch: pending.arch } : {}),
      ...(pending.electron ? { electron: pending.electron } : {}),
      ...(pending.launchAfter ? { launchAfter: pending.launchAfter } : {}),
      ...(pending.sinceLastLaunch ? { sinceLastLaunch: pending.sinceLastLaunch } : {}),
      ...(pending.maxLongTaskMs !== null ? { maxLongTaskMs: pending.maxLongTaskMs } : {}),
      ...(pending.longTaskCount !== null ? { longTaskCount: pending.longTaskCount } : {}),
      ...(pending.totalBlockingTimeMs !== null ? { totalBlockingTimeMs: pending.totalBlockingTimeMs } : {}),
    });
  };

  for (const line of content.split("\n")) {
    if (line.trim() === "") continue;
    let r: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not a record");
      r = parsed as Record<string, unknown>;
    } catch {
      report.unreadable++;
      continue;
    }
    const at = text(r.ts);
    const event = text(r.event);
    if (at === null || event === null) {
      report.unreadable++;
      continue;
    }
    const atMs = Date.parse(at);
    const inWindow = from === null || atMs >= from;
    // Which version and platform are running carries over into the window.
    if (event === "main.start") {
      flushPending();
      running = text(r.version);
      runningPlatform = text(r.platform) ?? runningPlatform;
      runningArch = text(r.arch) ?? runningArch;
      runningElectron = text(r.electron) ?? runningElectron;
      runningLaunchAfter = launchAfterVal(r.launchAfter);
      runningSinceLastLaunch = sinceLastVal(r.sinceLastLaunch);
      if (runningPlatform) report.platform = runningPlatform;
      if (runningArch) report.arch = runningArch;
      latestLaunchForCurrentProcess = null;
      pending = Number.isFinite(atMs)
        ? {
            at,
            startMs: atMs,
            version: running,
            platform: runningPlatform,
            arch: runningArch,
            electron: runningElectron,
            launchAfter: runningLaunchAfter,
            sinceLastLaunch: runningSinceLastLaunch,
            inWindow,
            hasSummary: false,
            marks: {},
            maxLongTaskMs: null,
            longTaskCount: null,
            totalBlockingTimeMs: null,
          }
        : null;
    }
    if (!inWindow) continue;
    report.records++;
    const version = text(r.version);
    switch (event) {
      case "app.ready":
      case "window.visible":
      case "window.did_finish_load": {
        if (pending && !pending.hasSummary && Number.isFinite(atMs)) {
          const delta = Math.round((atMs - pending.startMs) * 10) / 10;
          if (delta >= 0 && delta <= 60_000) {
            const key = event === "app.ready" ? "app-ready" : event === "window.visible" ? "window-visible" : "did-finish-load";
            if (pending.marks[key] === undefined) pending.marks[key] = delta;
            pending.inWindow = true;
          }
        }
        break;
      }
      case "startup.content": {
        const contentMs = num(r.ms) ?? (pending && Number.isFinite(atMs) ? Math.round((atMs - pending.startMs) * 10) / 10 : null);
        const withinBootWindow = contentMs !== null && contentMs >= 0 && contentMs <= MAX_STARTUP_CONTENT_MS;
        const maxLt = num(r.maxLongTaskMs);
        const ltCount = num(r.longTaskCount);
        const tbt = num(r.totalBlockingTimeMs);
        if (latestLaunchForCurrentProcess) {
          if (withinBootWindow && latestLaunchForCurrentProcess.marks["content-ready"] === undefined && latestLaunchForCurrentProcess.marks["content"] === undefined) {
            latestLaunchForCurrentProcess.marks["content-ready"] = contentMs;
          }
          if (withinBootWindow && maxLt !== null && latestLaunchForCurrentProcess.maxLongTaskMs === undefined) latestLaunchForCurrentProcess.maxLongTaskMs = maxLt;
          if (withinBootWindow && ltCount !== null && latestLaunchForCurrentProcess.longTaskCount === undefined) latestLaunchForCurrentProcess.longTaskCount = ltCount;
          if (withinBootWindow && tbt !== null && latestLaunchForCurrentProcess.totalBlockingTimeMs === undefined) latestLaunchForCurrentProcess.totalBlockingTimeMs = tbt;
        } else if (pending) {
          if (withinBootWindow && pending.marks["content-ready"] === undefined) {
            pending.marks["content-ready"] = contentMs;
            pending.inWindow = true;
          }
          if (withinBootWindow && maxLt !== null) pending.maxLongTaskMs = maxLt;
          if (withinBootWindow && ltCount !== null) pending.longTaskCount = ltCount;
          if (withinBootWindow && tbt !== null) pending.totalBlockingTimeMs = tbt;
        }
        break;
      }
      case "update.relaunched": {
        const clickToRelaunchMs = r.onQuit === true ? null : num(r.clickToRelaunchMs);
        report.updates.push({
          at,
          from: text(r.from),
          to: text(r.to),
          onQuit: r.onQuit === true,
          quitToRelaunchMs: r.onQuit === true ? null : num(r.quitToRelaunchMs),
          ...(clickToRelaunchMs !== null ? { clickToRelaunchMs } : {}),
        });
        break;
      }
      case "update.swap_result": {
        const outcome = text(r.outcome) ?? "unknown";
        const swapPlatform = text(r.platform) ?? runningPlatform;
        report.swapResults.push({
          at,
          platform: swapPlatform,
          attemptId: text(r.attempt_id),
          from: text(r.from),
          to: text(r.to),
          outcome,
          reason: text(r.reason),
          stageMs: num(r.stage_ms),
          verifyMs: num(r.verify_ms),
          exitWaitMs: num(r.exit_wait_ms),
          swapMs: num(r.swap_ms),
          postVerifyMs: num(r.post_verify_ms),
          renameWaitMs: num(r.rename_wait_ms),
          renameRetries: num(r.rename_retries),
          quitToNewMs: num(r.quit_to_new_ms),
          newReadyMs: num(r.new_ready_ms),
        });
        break;
      }
      case "update.mac_swap_staged":
      case "update.swap_staged": {
        const stageMs = num(r.stageMs);
        if (stageMs !== null) {
          report.swapStages.push({
            at,
            platform: event === "update.mac_swap_staged" ? "darwin" : (runningPlatform ?? "win32"),
            version,
            stageMs,
            extractMs: num(r.extractMs),
            verifyMs: num(r.verifyMs),
            prewarmMs: num(r.prewarmMs),
            bytes: num(r.bytes),
          });
        }
        break;
      }
      case "update.patch_built": {
        const bytes = num(r.bytes);
        const downloadMs = num(r.downloadMs);
        const buildMs = num(r.buildMs);
        if (bytes !== null && downloadMs !== null && buildMs !== null) report.patches.push({ at, version, bytes, downloadMs, buildMs, initial: r.initial === true });
        break;
      }
      case "update.patch_fallback":
        report.patchFallbacks.push({ at, version, reason: text(r.reason) ?? "unknown" });
        break;
      case "update.prestage_done": {
        const ms = num(r.ms);
        if (ms !== null) report.prestages.push({ at, version, ok: r.ok === true, ms });
        break;
      }
      case "startup.summary": {
        if (pending) pending.hasSummary = true;
        const marks: Record<string, number> = {};
        if (r.marks !== null && typeof r.marks === "object") {
          for (const [k, v] of Object.entries(r.marks)) {
            const ms = num(v);
            if (ms === null) continue;
            if ((k === "content-ready" || k === "content") && ms > MAX_STARTUP_CONTENT_MS) continue;
            marks[k] = ms;
          }
        }
        const processCreatedWallMs = num(r.processCreatedWallMs);
        const mainJsEntryWallMs = num(r.mainJsEntryWallMs);
        const preMainJsMs = num(r.preMainJsMs);
        const launchAfter = launchAfterVal(r.launchAfter) ?? runningLaunchAfter;
        const sinceLastLaunch = sinceLastVal(r.sinceLastLaunch) ?? runningSinceLastLaunch;
        const maxLongTaskMs = num(r.maxLongTaskMs);
        const longTaskCount = num(r.longTaskCount);
        const totalBlockingTimeMs = num(r.totalBlockingTimeMs);
        const entry: LoggedLaunch = {
          at,
          version: running,
          complete: r.complete === true,
          marks,
          ...(processCreatedWallMs !== null ? { processCreatedWallMs } : {}),
          ...(mainJsEntryWallMs !== null ? { mainJsEntryWallMs } : {}),
          ...(preMainJsMs !== null ? { preMainJsMs } : {}),
          ...(runningPlatform ? { platform: runningPlatform } : {}),
          ...(runningArch ? { arch: runningArch } : {}),
          ...(runningElectron ? { electron: runningElectron } : {}),
          ...(launchAfter ? { launchAfter } : {}),
          ...(sinceLastLaunch ? { sinceLastLaunch } : {}),
          ...(maxLongTaskMs !== null ? { maxLongTaskMs } : {}),
          ...(longTaskCount !== null ? { longTaskCount } : {}),
          ...(totalBlockingTimeMs !== null ? { totalBlockingTimeMs } : {}),
        };
        report.launches.push(entry);
        latestLaunchForCurrentProcess = entry;
        break;
      }
      default:
    }
  }
  flushPending();
  return report;
}

export interface DesktopLogSummary {
  patchBytes: SampleSummary | null;
  patchDownloadMs: SampleSummary | null;
  patchBuildMs: SampleSummary | null;
  /** Downloads that went back to the whole release, by reason. `no_patch` is a release without one, not a failure. */
  patchFallbacks: Record<string, number>;
  prestageMs: SampleSummary | null;
  prestageFailed: number;
  clickToRelaunchMs: SampleSummary | null;
  quitToRelaunchMs: SampleSummary | null;
  /** Restart updates whose log gave no time: not counted as fast, not counted at all. */
  restartsWithoutTime: number;
  installedOnQuit: number;
}

export function summarizeDesktopLog(log: DesktopLogReport): DesktopLogSummary {
  const restarts = log.updates.filter((u) => !u.onQuit);
  const patchFallbacks: Record<string, number> = {};
  for (const f of log.patchFallbacks) patchFallbacks[f.reason] = (patchFallbacks[f.reason] ?? 0) + 1;
  return {
    patchBytes: summarize(log.patches.map((p) => p.bytes)),
    patchDownloadMs: summarize(log.patches.map((p) => p.downloadMs)),
    patchBuildMs: summarize(log.patches.map((p) => p.buildMs)),
    patchFallbacks,
    prestageMs: summarize(log.prestages.filter((p) => p.ok).map((p) => p.ms)),
    prestageFailed: log.prestages.filter((p) => !p.ok).length,
    clickToRelaunchMs: summarize(restarts.flatMap((u) => (u.clickToRelaunchMs == null ? [] : [u.clickToRelaunchMs]))),
    quitToRelaunchMs: summarize(restarts.flatMap((u) => (u.quitToRelaunchMs === null ? [] : [u.quitToRelaunchMs]))),
    restartsWithoutTime: restarts.filter((u) => u.quitToRelaunchMs === null).length,
    installedOnQuit: log.updates.length - restarts.length,
  };
}

export interface UpdateHost {
  platform?: string;
  model: string | null;
  cpu: string | null;
  cores: number;
  memory_gb: number;
  arch: string;
  os_version: string | null;
  sip: "on" | "off" | "unknown" | "n/a";
}

/** `csrutil status`: only its plain enabled / disabled answers are believed (a custom configuration is neither). */
export function parseSip(status: string | null): "on" | "off" | "unknown" {
  const m = /status: (enabled|disabled)\.?\s*$/m.exec(status ?? "");
  return m ? (m[1] === "enabled" ? "on" : "off") : "unknown";
}

/** Numbers with different keys are not compared. */
export function cohortKey(host: UpdateHost): string {
  const platform = host.platform ?? "darwin";
  const osPart = platform === "darwin" ? (host.os_version?.split(".")[0] ?? "unknown") : (host.os_version ?? "unknown");
  const base = [platform, host.arch, host.model ?? "unknown", osPart];
  if (platform === "darwin") base.push(`sip:${host.sip}`);
  return base.join("|");
}

export interface LoggedLaunchWaterfall {
  at: string;
  version: string | null;
  complete: boolean;
  /** Matched `update.relaunched` record within 90 s before this launch's summary, when this launch followed an update restart. */
  isUpdateRelaunch: boolean;
  /** Explicit launch classification separating routine cold starts from post-update first boots (Defender / Gatekeeper) and first installs. */
  launchKind: DesktopLaunchBucketKind;
  platform?: string;
  arch?: string;
  launchAfter?: DesktopLaunchAfterKind;
  sinceLastLaunch?: DesktopSinceLastLaunchKind;
  maxLongTaskMs?: number;
  longTaskCount?: number;
  totalBlockingTimeMs?: number;
  swapResult?: LoggedSwapResult;
  clickToRelaunchMs?: number;
  quitToRelaunchMs?: number;
  waterfall: DesktopStartupWaterfall;
}

export interface ShipItRunsSummary {
  detectToInstallMs: SampleSummary | null;
  installMs: SampleSummary | null;
  waitForLaunchShipItMs: SampleSummary | null;
  launchMs: SampleSummary | null;
  relaunchMs: SampleSummary | null;
  totalMs: SampleSummary | null;
}

export function summarizeShipItRuns(runs: readonly ShipItRun[]): ShipItRunsSummary {
  const succeeded = runs.filter((r) => r.succeeded);
  return {
    detectToInstallMs: summarize(succeeded.flatMap((r) => (r.detectToInstallMs === null ? [] : [r.detectToInstallMs]))),
    installMs: summarize(succeeded.flatMap((r) => (r.installMs === null ? [] : [r.installMs]))),
    waitForLaunchShipItMs: summarize(succeeded.flatMap((r) => (r.waitForLaunchShipItMs === null ? [] : [r.waitForLaunchShipItMs]))),
    launchMs: summarize(succeeded.flatMap((r) => (r.launchMs === null ? [] : [r.launchMs]))),
    relaunchMs: summarize(succeeded.flatMap((r) => (r.relaunchMs === null ? [] : [r.relaunchMs]))),
    totalMs: summarize(succeeded.map((r) => r.totalMs)),
  };
}

export interface DesktopWaterfallMultiRunSummary {
  scope: "update_relaunches" | "all_launches";
  runs: number;
  totalMs: SampleSummary | null;
  unattributedGapMs: SampleSummary | null;
  stages: Record<string, SampleSummary>;
}

/**
 * Aggregate per-stage medians across multiple logged launches. When any update
 * relaunches are present, aggregates those so 5-run update captures report pure
 * update-relaunch medians rather than mixing in ordinary launches.
 */
export function summarizeWaterfalls(waterfalls: readonly LoggedLaunchWaterfall[]): DesktopWaterfallMultiRunSummary | null {
  if (waterfalls.length === 0) return null;
  const updateOnly = waterfalls.filter((w) => w.isUpdateRelaunch);
  const pool = updateOnly.length > 0 ? updateOnly : waterfalls;
  const stageBuckets = new Map<string, number[]>();
  const totals: number[] = [];
  const gaps: number[] = [];

  for (const item of pool) {
    if (item.waterfall.totalMs !== null) totals.push(item.waterfall.totalMs);
    gaps.push(item.waterfall.unattributedGapMs);
    for (const s of item.waterfall.stages) {
      let arr = stageBuckets.get(s.id);
      if (!arr) {
        arr = [];
        stageBuckets.set(s.id, arr);
      }
      arr.push(s.durationMs);
    }
  }

  const stages: Record<string, SampleSummary> = {};
  for (const [id, vals] of stageBuckets.entries()) {
    const s = summarize(vals);
    if (s) stages[id] = s;
  }

  return {
    scope: updateOnly.length > 0 ? "update_relaunches" : "all_launches",
    runs: pool.length,
    totalMs: summarize(totals),
    unattributedGapMs: summarize(gaps),
    stages,
  };
}

/**
 * Pair each `startup.summary` launch in `log` with its preceding `update.relaunched`
 * event (if within 90 s and matching version), any matching `update.swap_result`
 * (macOS self-swap or Windows folder swap), and optional succeeded ShipIt runs,
 * building a conservative 6-stage waterfall for each run.
 */
export function buildDesktopLogWaterfalls(
  log: DesktopLogReport,
  options: {
    openWallMs?: number | null;
    rendererContentDeltaMs?: number | null;
    shipItRuns?: readonly ShipItRun[] | null;
  } = {},
): LoggedLaunchWaterfall[] {
  const restarts = log.updates.filter((u) => !u.onQuit);
  const usedUpdates = new Set<number>();
  const swappedResults = log.swapResults.filter((s) => s.outcome === "swapped");
  const usedSwaps = new Set<number>();

  // First pass: pair each launch with its matching update.relaunched and update.swap_result records.
  const paired = log.launches.map((launch) => {
    const launchTs = Date.parse(launch.at);
    let matchedUpdateIdx = -1;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (let i = 0; i < restarts.length; i++) {
      if (usedUpdates.has(i)) continue;
      const u = restarts[i]!;
      const uTs = Date.parse(u.at);
      if (!Number.isFinite(launchTs) || !Number.isFinite(uTs)) continue;
      const delta = launchTs - uTs;
      if (delta >= -2000 && delta <= 90_000 && (u.to === null || launch.version === null || u.to === launch.version)) {
        if (Math.abs(delta) < bestDelta) {
          bestDelta = Math.abs(delta);
          matchedUpdateIdx = i;
        }
      }
    }
    const matchedUpdate = matchedUpdateIdx >= 0 ? restarts[matchedUpdateIdx]! : null;
    if (matchedUpdateIdx >= 0) usedUpdates.add(matchedUpdateIdx);

    let matchedSwapIdx = -1;
    let bestSwapDelta = Number.POSITIVE_INFINITY;
    for (let i = 0; i < swappedResults.length; i++) {
      if (usedSwaps.has(i)) continue;
      const s = swappedResults[i]!;
      const sTs = Date.parse(s.at);
      if (!Number.isFinite(launchTs) || !Number.isFinite(sTs)) continue;
      const delta = launchTs - sTs;
      if (delta >= -5000 && delta <= 90_000 && (s.to === null || launch.version === null || s.to === launch.version)) {
        if (Math.abs(delta) < bestSwapDelta) {
          bestSwapDelta = Math.abs(delta);
          matchedSwapIdx = i;
        }
      }
    }
    const matchedSwap = matchedSwapIdx >= 0 ? swappedResults[matchedSwapIdx]! : null;
    if (matchedSwapIdx >= 0) usedSwaps.add(matchedSwapIdx);

    return { launch, matchedUpdate, matchedSwap };
  });

  // Pair succeeded ShipIt runs with update relaunches in chronological order (tail-aligned
  // when ShipIt log contains older runs before `--since`). Skip launches already paired with self-swap.
  const succeededShipIt = (options.shipItRuns ?? []).filter((r) => r.succeeded);
  const updateLaunchIndices = paired.flatMap((p, idx) => (p.matchedUpdate !== null && p.matchedSwap === null ? [idx] : []));
  const shipItByLaunchIdx = new Map<number, ShipItRun>();
  if (succeededShipIt.length > 0 && updateLaunchIndices.length > 0) {
    const count = Math.min(succeededShipIt.length, updateLaunchIndices.length);
    const shipStart = succeededShipIt.length - count;
    const launchStart = updateLaunchIndices.length - count;
    for (let i = 0; i < count; i++) {
      shipItByLaunchIdx.set(updateLaunchIndices[launchStart + i]!, succeededShipIt[shipStart + i]!);
    }
  }

  return paired.map(({ launch, matchedUpdate, matchedSwap }, idx) => {
    const openWallMs = idx === log.launches.length - 1 ? (options.openWallMs ?? null) : null;
    const shipItRun = shipItByLaunchIdx.get(idx) ?? null;
    const isUpdateRelaunch = matchedUpdate !== null || matchedSwap !== null;
    const quitToRelaunchMs = matchedUpdate?.quitToRelaunchMs ?? matchedSwap?.quitToNewMs ?? null;
    const clickToRelaunchMs = matchedUpdate?.clickToRelaunchMs ?? null;
    const waterfall = buildDesktopStartupWaterfall({
      openWallMs,
      processCreatedWallMs: launch.processCreatedWallMs ?? null,
      mainJsEntryWallMs: launch.mainJsEntryWallMs ?? null,
      preMainJsMs: launch.preMainJsMs ?? null,
      clickToRelaunchMs,
      quitToRelaunchMs,
      swapMs: matchedSwap?.swapMs ?? shipItRun?.installMs ?? null,
      swapVerifyMs: matchedSwap?.verifyMs ?? null,
      swapExitWaitMs: matchedSwap?.exitWaitMs ?? null,
      swapPostVerifyMs: matchedSwap?.postVerifyMs ?? null,
      winRenameWaitMs: matchedSwap?.renameWaitMs ?? null,
      shipitWaitForLaunchMs: shipItRun?.waitForLaunchShipItMs ?? null,
      shipitLaunchMs: shipItRun?.launchMs ?? null,
      shipitRelaunchMs: shipItRun?.relaunchMs ?? null,
      marks: launch.marks,
      rendererContentDeltaMs: options.rendererContentDeltaMs ?? null,
    });

    const launchKind: DesktopLaunchBucketKind =
      launch.launchAfter === "update" || isUpdateRelaunch
        ? "post_update_first"
        : launch.launchAfter === "install"
          ? "first_install"
          : "routine_cold";

    return {
      at: launch.at,
      version: launch.version,
      complete: launch.complete,
      isUpdateRelaunch,
      launchKind,
      ...(launch.platform ? { platform: launch.platform } : {}),
      ...(launch.arch ? { arch: launch.arch } : {}),
      ...(launch.launchAfter ? { launchAfter: launch.launchAfter } : {}),
      ...(launch.sinceLastLaunch ? { sinceLastLaunch: launch.sinceLastLaunch } : {}),
      ...(launch.maxLongTaskMs !== undefined ? { maxLongTaskMs: launch.maxLongTaskMs } : {}),
      ...(launch.longTaskCount !== undefined ? { longTaskCount: launch.longTaskCount } : {}),
      ...(launch.totalBlockingTimeMs !== undefined ? { totalBlockingTimeMs: launch.totalBlockingTimeMs } : {}),
      ...(matchedSwap ? { swapResult: matchedSwap } : {}),
      ...(clickToRelaunchMs !== null ? { clickToRelaunchMs } : {}),
      ...(quitToRelaunchMs !== null ? { quitToRelaunchMs } : {}),
      waterfall,
    };
  });
}

export interface DesktopColdBucketSummary {
  runs: number;
  /** Cold start: OS process creation (or live `open`) -> window visible. */
  process_to_window_ms: DistributionSummary | null;
  /** End-to-end startup: open/process -> landed page content/messages visible. */
  open_to_content_ms: DistributionSummary | null;
  /** Open/process -> workspace-ready (intermediate milestone / fallback for builds predating `content-ready`). */
  open_to_workspace_ms: DistributionSummary | null;
  /** Best available ready milestone per run (`content` if present, else `workspace-ready`), with `ready_milestone` stating which. */
  open_to_ready_ms: DistributionSummary | null;
  ready_milestone: "content" | "workspace-ready" | "mixed" | null;
  /** Percentage of `open_to_content_ms` samples < 1000 ms (or `open_to_ready_ms` when `open_to_content_ms` is absent). */
  under_1s_pct: number | null;
  content_under_1s_pct: number | null;
  workspace_under_1s_pct: number | null;
  /** Longest main-thread blocking task during startup (ms), from renderer log or `--trace-startup`. */
  main_thread_max_block_ms: DistributionSummary | null;
}

export interface DesktopUpdateRelaunchBucketSummary {
  runs: number;
  /** Primary upgraded metric: click "Restart to update" -> new version messages/content visible. */
  click_to_content_ms: DistributionSummary | null;
  /** Intermediate milestone: click "Restart to update" -> new version window visible. */
  click_to_window_ms: DistributionSummary | null;
  /** Intermediate milestone: click "Restart to update" -> new version workspace-ready. */
  click_to_workspace_ms: DistributionSummary | null;
  /** Best available end-to-end click -> ready metric (`content`, else `workspace-ready`, else `window-visible`), explicitly labeled. */
  click_to_ready_ms: DistributionSummary | null;
  ready_milestone: "content" | "workspace-ready" | "window-visible" | "mixed" | null;
  /** Click -> new version `app.ready` (`update.relaunched.clickToRelaunchMs`). */
  click_to_relaunch_ms: DistributionSummary | null;
  quit_to_relaunch_ms: DistributionSummary | null;
  swap_ms: DistributionSummary | null;
  post_verify_ms: DistributionSummary | null;
  exit_wait_ms: DistributionSummary | null;
  rename_wait_ms: DistributionSummary | null;
  /** Share of update relaunches finishing under 2500 ms (matching the ~2 s Mac self-swap target). */
  under_2500ms_pct: number | null;
}

export interface DesktopStartupMetricsReport {
  buckets: {
    cold_routine: DesktopColdBucketSummary;
    cold_post_update: DesktopColdBucketSummary;
    cold_first_install: DesktopColdBucketSummary;
    update_relaunch: DesktopUpdateRelaunchBucketSummary;
    update_relaunch_swap: DesktopUpdateRelaunchBucketSummary;
    update_relaunch_shipit: DesktopUpdateRelaunchBucketSummary;
  };
  /** Flat metric map consumed directly by `raft-perf check --values <report.json> --watermarks <watermarks.json>`. */
  metrics: Record<string, number | null>;
}

function resolveColdBucket(
  items: readonly { item: LoggedLaunchWaterfall; traceMaxTaskMs: number | null }[],
): DesktopColdBucketSummary {
  const procToWin: number[] = [];
  const openToContent: number[] = [];
  const openToWorkspace: number[] = [];
  const openToReady: number[] = [];
  const readySources = new Set<"content" | "workspace-ready">();
  const maxBlocks: number[] = [];

  for (const { item, traceMaxTaskMs } of items) {
    const m = item.waterfall.milestones;
    const winMs = m.openToWindowVisibleMs ?? m.processCreatedToWindowVisibleMs;
    if (winMs !== null) procToWin.push(winMs);

    const contentMs = m.openToContentMs ?? m.processCreatedToContentMs;
    if (contentMs !== null) openToContent.push(contentMs);

    const wsMs = m.openToWorkspaceReadyMs ?? m.processCreatedToWorkspaceReadyMs;
    if (wsMs !== null) openToWorkspace.push(wsMs);

    if (contentMs !== null) {
      openToReady.push(contentMs);
      readySources.add("content");
    } else if (wsMs !== null) {
      openToReady.push(wsMs);
      readySources.add("workspace-ready");
    }

    // Never let a 0 logged by an unbuffered renderer PerformanceObserver mask real
    // main-thread long tasks captured by Chromium `--trace-startup`.
    const blockMs =
      traceMaxTaskMs !== null && Number.isFinite(traceMaxTaskMs)
        ? Math.max(traceMaxTaskMs, item.maxLongTaskMs ?? 0)
        : (item.maxLongTaskMs ?? null);
    if (blockMs !== null && Number.isFinite(blockMs)) maxBlocks.push(blockMs);
  }

  const ready_milestone: DesktopColdBucketSummary["ready_milestone"] =
    readySources.size === 0 ? null : readySources.size === 1 ? [...readySources][0]! : "mixed";
  const contentUnder1s = underThresholdPct(openToContent, 1000);
  const workspaceUnder1s = underThresholdPct(openToWorkspace, 1000);
  const readyUnder1s = underThresholdPct(openToReady, 1000);

  return {
    runs: items.length,
    process_to_window_ms: summarizeDistribution(procToWin),
    open_to_content_ms: summarizeDistribution(openToContent),
    open_to_workspace_ms: summarizeDistribution(openToWorkspace),
    open_to_ready_ms: summarizeDistribution(openToReady),
    ready_milestone,
    under_1s_pct: contentUnder1s ?? readyUnder1s,
    content_under_1s_pct: contentUnder1s,
    workspace_under_1s_pct: workspaceUnder1s,
    main_thread_max_block_ms: summarizeDistribution(maxBlocks),
  };
}

function resolveUpdateBucket(items: readonly LoggedLaunchWaterfall[]): DesktopUpdateRelaunchBucketSummary {
  const clickToContent: number[] = [];
  const clickToWindow: number[] = [];
  const clickToWorkspace: number[] = [];
  const clickToReady: number[] = [];
  const readySources = new Set<"content" | "workspace-ready" | "window-visible">();
  const clickToRelaunch: number[] = [];
  const quitToRelaunch: number[] = [];
  const swapMs: number[] = [];
  const postVerifyMs: number[] = [];
  const exitWaitMs: number[] = [];
  const renameWaitMs: number[] = [];

  for (const item of items) {
    const m = item.waterfall.milestones;
    if (m.clickToContentMs !== null) clickToContent.push(m.clickToContentMs);
    if (m.clickToWindowVisibleMs !== null) clickToWindow.push(m.clickToWindowVisibleMs);
    if (m.clickToWorkspaceReadyMs !== null) clickToWorkspace.push(m.clickToWorkspaceReadyMs);
    if (m.clickToContentMs !== null) {
      clickToReady.push(m.clickToContentMs);
      readySources.add("content");
    } else if (m.clickToWorkspaceReadyMs !== null) {
      clickToReady.push(m.clickToWorkspaceReadyMs);
      readySources.add("workspace-ready");
    } else if (m.clickToWindowVisibleMs !== null) {
      clickToReady.push(m.clickToWindowVisibleMs);
      readySources.add("window-visible");
    }
    if (item.clickToRelaunchMs !== undefined) clickToRelaunch.push(item.clickToRelaunchMs);
    if (item.quitToRelaunchMs !== undefined) quitToRelaunch.push(item.quitToRelaunchMs);

    const swapStage = item.waterfall.stages.find((s) => s.id === "old_exit_to_swap" || s.id === "swap_rename_wait");
    if (item.swapResult?.swapMs != null) swapMs.push(item.swapResult.swapMs);
    else if (swapStage) swapMs.push(swapStage.durationMs);
    if (item.swapResult?.postVerifyMs != null) postVerifyMs.push(item.swapResult.postVerifyMs);
    if (item.swapResult?.exitWaitMs != null) exitWaitMs.push(item.swapResult.exitWaitMs);
    if (item.swapResult?.renameWaitMs != null) renameWaitMs.push(item.swapResult.renameWaitMs);
  }

  const ready_milestone: DesktopUpdateRelaunchBucketSummary["ready_milestone"] =
    readySources.size === 0 ? null : readySources.size === 1 ? [...readySources][0]! : "mixed";

  return {
    runs: items.length,
    click_to_content_ms: summarizeDistribution(clickToContent),
    click_to_window_ms: summarizeDistribution(clickToWindow),
    click_to_workspace_ms: summarizeDistribution(clickToWorkspace),
    click_to_ready_ms: summarizeDistribution(clickToReady),
    ready_milestone,
    click_to_relaunch_ms: summarizeDistribution(clickToRelaunch),
    quit_to_relaunch_ms: summarizeDistribution(quitToRelaunch),
    swap_ms: summarizeDistribution(swapMs),
    post_verify_ms: summarizeDistribution(postVerifyMs),
    exit_wait_ms: summarizeDistribution(exitWaitMs),
    rename_wait_ms: summarizeDistribution(renameWaitMs),
    under_2500ms_pct: underThresholdPct(clickToContent.length > 0 ? clickToContent : clickToReady, 2500),
  };
}

function emitUpdateMetrics(prefix: string, bucket: DesktopUpdateRelaunchBucketSummary): Record<string, number | null> {
  return {
    [`${prefix}.click_to_content_p50_ms`]: bucket.click_to_content_ms?.p50 ?? null,
    [`${prefix}.click_to_content_p90_ms`]: bucket.click_to_content_ms?.p90 ?? null,
    [`${prefix}.click_to_window_p50_ms`]: bucket.click_to_window_ms?.p50 ?? null,
    [`${prefix}.click_to_window_p90_ms`]: bucket.click_to_window_ms?.p90 ?? null,
    [`${prefix}.click_to_ready_p50_ms`]: bucket.click_to_ready_ms?.p50 ?? null,
    [`${prefix}.click_to_ready_p90_ms`]: bucket.click_to_ready_ms?.p90 ?? null,
    [`${prefix}.click_to_relaunch_p50_ms`]: bucket.click_to_relaunch_ms?.p50 ?? null,
    [`${prefix}.swap_p50_ms`]: bucket.swap_ms?.p50 ?? null,
    [`${prefix}.under_2500ms_pct`]: bucket.under_2500ms_pct,
  };
}

/**
 * Compute bucketed Desktop startup & update-relaunch distributions (p50, p90,
 * `< 1s %`, main-thread max block) and a flat `metrics` map directly consumable
 * by `raft-perf check`.
 */
export function summarizeDesktopStartupMetrics(
  waterfalls: readonly LoggedLaunchWaterfall[],
  options: { traceMaxTaskByRun?: readonly (number | null)[]; updatePath?: "all" | "swap" | "shipit" } = {},
): DesktopStartupMetricsReport {
  const routineItems: Array<{ item: LoggedLaunchWaterfall; traceMaxTaskMs: number | null }> = [];
  const postUpdateItems: Array<{ item: LoggedLaunchWaterfall; traceMaxTaskMs: number | null }> = [];
  const firstInstallItems: Array<{ item: LoggedLaunchWaterfall; traceMaxTaskMs: number | null }> = [];
  const updateRelaunchAll: LoggedLaunchWaterfall[] = [];
  const updateRelaunchSwap: LoggedLaunchWaterfall[] = [];
  const updateRelaunchShipit: LoggedLaunchWaterfall[] = [];

  for (let i = 0; i < waterfalls.length; i++) {
    const item = waterfalls[i]!;
    const traceMaxTaskMs = options.traceMaxTaskByRun?.[i] ?? null;
    if (item.isUpdateRelaunch) {
      updateRelaunchAll.push(item);
      if (item.swapResult?.outcome === "swapped") updateRelaunchSwap.push(item);
      else updateRelaunchShipit.push(item);
      postUpdateItems.push({ item, traceMaxTaskMs });
    } else if (item.launchKind === "post_update_first") {
      postUpdateItems.push({ item, traceMaxTaskMs });
    } else if (item.launchKind === "first_install") {
      firstInstallItems.push({ item, traceMaxTaskMs });
    } else {
      routineItems.push({ item, traceMaxTaskMs });
    }
  }

  const updatePath = options.updatePath ?? "all";
  const selectedUpdateItems =
    updatePath === "swap" ? updateRelaunchSwap : updatePath === "shipit" ? updateRelaunchShipit : updateRelaunchAll;

  const cold_routine = resolveColdBucket(routineItems);
  const cold_post_update = resolveColdBucket(postUpdateItems);
  const cold_first_install = resolveColdBucket(firstInstallItems);
  const update_relaunch = resolveUpdateBucket(selectedUpdateItems);
  const update_relaunch_swap = resolveUpdateBucket(updateRelaunchSwap);
  const update_relaunch_shipit = resolveUpdateBucket(updateRelaunchShipit);

  const metrics: Record<string, number | null> = {
    "cold_routine.process_to_window_p50_ms": cold_routine.process_to_window_ms?.p50 ?? null,
    "cold_routine.process_to_window_p90_ms": cold_routine.process_to_window_ms?.p90 ?? null,
    "cold_routine.open_to_content_p50_ms": cold_routine.open_to_content_ms?.p50 ?? null,
    "cold_routine.open_to_content_p90_ms": cold_routine.open_to_content_ms?.p90 ?? null,
    "cold_routine.open_to_workspace_p50_ms": cold_routine.open_to_workspace_ms?.p50 ?? null,
    "cold_routine.open_to_workspace_p90_ms": cold_routine.open_to_workspace_ms?.p90 ?? null,
    "cold_routine.open_to_ready_p50_ms": cold_routine.open_to_ready_ms?.p50 ?? null,
    "cold_routine.open_to_ready_p90_ms": cold_routine.open_to_ready_ms?.p90 ?? null,
    "cold_routine.under_1s_pct": cold_routine.under_1s_pct,
    "cold_routine.main_thread_max_block_p50_ms": cold_routine.main_thread_max_block_ms?.p50 ?? null,
    "cold_routine.main_thread_max_block_p90_ms": cold_routine.main_thread_max_block_ms?.p90 ?? null,
    "cold_post_update.process_to_window_p50_ms": cold_post_update.process_to_window_ms?.p50 ?? null,
    "cold_post_update.open_to_content_p50_ms": cold_post_update.open_to_content_ms?.p50 ?? null,
    "cold_post_update.open_to_ready_p50_ms": cold_post_update.open_to_ready_ms?.p50 ?? null,
    "cold_post_update.under_1s_pct": cold_post_update.under_1s_pct,
    ...emitUpdateMetrics("update_relaunch", update_relaunch),
    ...emitUpdateMetrics("update_relaunch_swap", update_relaunch_swap),
    ...emitUpdateMetrics("update_relaunch_shipit", update_relaunch_shipit),
  };

  return {
    buckets: {
      cold_routine,
      cold_post_update,
      cold_first_install,
      update_relaunch,
      update_relaunch_swap,
      update_relaunch_shipit,
    },
    metrics,
  };
}
