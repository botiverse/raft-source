/**
 * The pure half of `raft-perf desktop-update` (src/desktopUpdate.ts): what the
 * app's own log says about its updates and launches, and sample summaries.
 * The log is apps/desktop's shell log (one JSON record per line); the events
 * read here are written by apps/desktop/src/main/{patchUpdate,autoUpdater}.ts
 * and src/app/index.ts. An event or field an app version does not write is
 * absent here, never zero.
 */

import { buildDesktopStartupWaterfall, type DesktopStartupWaterfall } from "./desktopStartupTrace";

export const DESKTOP_UPDATE_SCHEMA = "raft-perf/desktop-update@1";

export interface SampleSummary { n: number; median: number; min: number; max: number; samples: number[] }

/** Null without samples: a probe that did not run has no number. */
export function summarize(samples: readonly number[]): SampleSummary | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { n: sorted.length, median, min: sorted[0], max: sorted[sorted.length - 1], samples: [...samples] };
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
}

export interface DesktopLogReport {
  records: number;
  /** Lines that are not a record (a torn last line); they are skipped. */
  unreadable: number;
  updates: LoggedUpdate[];
  patches: LoggedPatch[];
  patchFallbacks: LoggedFallback[];
  prestages: LoggedPrestage[];
  launches: LoggedLaunch[];
}

const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** `since`: records at or after this ISO time only. */
export function readDesktopLog(content: string, since?: string): DesktopLogReport {
  const report: DesktopLogReport = { records: 0, unreadable: 0, updates: [], patches: [], patchFallbacks: [], prestages: [], launches: [] };
  const from = since === undefined ? null : Date.parse(since);
  let running: string | null = null;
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
    // Which version is running carries over into the window.
    if (event === "main.start") running = text(r.version);
    if (from !== null && !(Date.parse(at) >= from)) continue;
    report.records++;
    const version = text(r.version);
    switch (event) {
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
        const marks: Record<string, number> = {};
        if (r.marks !== null && typeof r.marks === "object") {
          for (const [k, v] of Object.entries(r.marks)) {
            const ms = num(v);
            if (ms !== null) marks[k] = ms;
          }
        }
        const processCreatedWallMs = num(r.processCreatedWallMs);
        const mainJsEntryWallMs = num(r.mainJsEntryWallMs);
        const preMainJsMs = num(r.preMainJsMs);
        report.launches.push({
          at,
          version: running,
          complete: r.complete === true,
          marks,
          ...(processCreatedWallMs !== null ? { processCreatedWallMs } : {}),
          ...(mainJsEntryWallMs !== null ? { mainJsEntryWallMs } : {}),
          ...(preMainJsMs !== null ? { preMainJsMs } : {}),
        });
        break;
      }
      default:
    }
  }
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
    quitToRelaunchMs: summarize(restarts.flatMap((u) => (u.quitToRelaunchMs === null ? [] : [u.quitToRelaunchMs]))),
    restartsWithoutTime: restarts.filter((u) => u.quitToRelaunchMs === null).length,
    installedOnQuit: log.updates.length - restarts.length,
  };
}

export interface UpdateHost { model: string | null; cpu: string | null; cores: number; memory_gb: number; arch: string; os_version: string | null; sip: "on" | "off" | "unknown" }

/** `csrutil status`: only its plain enabled / disabled answers are believed (a custom configuration is neither). */
export function parseSip(status: string | null): UpdateHost["sip"] {
  const m = /status: (enabled|disabled)\.?\s*$/m.exec(status ?? "");
  return m ? (m[1] === "enabled" ? "on" : "off") : "unknown";
}

/** Numbers with different keys are not compared. */
export function cohortKey(host: UpdateHost): string {
  return ["darwin", host.arch, host.model ?? "unknown", host.os_version?.split(".")[0] ?? "unknown", `sip:${host.sip}`].join("|");
}

export interface LoggedLaunchWaterfall {
  at: string;
  version: string | null;
  complete: boolean;
  /** Matched `update.relaunched` record within 90 s before this launch's summary, when this launch followed an update restart. */
  isUpdateRelaunch: boolean;
  waterfall: DesktopStartupWaterfall;
}

/**
 * Pair each `startup.summary` launch in `log` with its preceding `update.relaunched`
 * event (if within 90 s and matching version) and build a conservative 6-stage waterfall.
 */
export function buildDesktopLogWaterfalls(
  log: DesktopLogReport,
  options: { openWallMs?: number | null } = {},
): LoggedLaunchWaterfall[] {
  const restarts = log.updates.filter((u) => !u.onQuit);
  const usedUpdates = new Set<number>();

  return log.launches.map((launch, idx) => {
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

    const openWallMs = idx === log.launches.length - 1 ? (options.openWallMs ?? null) : null;
    const waterfall = buildDesktopStartupWaterfall({
      openWallMs,
      processCreatedWallMs: launch.processCreatedWallMs ?? null,
      mainJsEntryWallMs: launch.mainJsEntryWallMs ?? null,
      preMainJsMs: launch.preMainJsMs ?? null,
      clickToRelaunchMs: matchedUpdate?.clickToRelaunchMs ?? null,
      quitToRelaunchMs: matchedUpdate?.quitToRelaunchMs ?? null,
      marks: launch.marks,
    });

    return {
      at: launch.at,
      version: launch.version,
      complete: launch.complete,
      isUpdateRelaunch: matchedUpdate !== null,
      waterfall,
    };
  });
}
