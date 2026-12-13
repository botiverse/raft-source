#!/usr/bin/env node
/**
 * raft-perf desktop-startup: cross-platform (macOS + Windows + Linux) Desktop
 * cold-start & update-relaunch benchmark, log analyzer, and watermark gate.
 *
 * Measures and separates:
 *   1. Routine cold start (`cold_routine`):
 *        - process -> window visible (`process_to_window_ms` p50 / p90)
 *        - open app -> messages/content visible (`open_to_content_ms` p50 / p90,
 *          `under_1s_pct`, plus `open_to_ready_ms` fallback labeled with milestone)
 *        - startup main-thread longest blocking task (`main_thread_max_block_ms`)
 *   2. Post-update first launch (`cold_post_update`): isolated so Windows Defender
 *      & macOS Gatekeeper first-boot penalties never pollute routine cold starts.
 *   3. Update relaunch (`update_relaunch`):
 *        - click "Restart to update" -> new version messages visible (`click_to_content_ms`)
 *        - intermediate milestones: `click_to_window_ms`, `click_to_relaunch_ms`,
 *          Mac self-swap (`swap_ms`, `post_verify_ms`, `exit_wait_ms`),
 *          Windows swap (`rename_wait_ms`), and ShipIt (`--shipit-log`).
 *
 * Outputs schema `raft-perf/desktop-startup@1` with top-level `page` and flat
 * `metrics` directly compatible with `raft-perf check --values <report.json> --watermarks <file.json>`.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cpus, homedir, hostname, release, tmpdir, totalmem } from "node:os";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { cliArgs } from "./args";
import {
  DEFAULT_OS_LOG_PREDICATE,
  DEFAULT_STARTUP_TRACE_CATEGORIES,
  DEFAULT_STARTUP_TRACE_DURATION_SEC,
  analyzeDesktopStartupTrace,
  buildDesktopStartupWaterfall,
  buildElectronTraceStartupArgs,
  extractChromeTraceEvents,
  looksLikeJsonTrace,
  parseMacOsLaunchLog,
  parseShipItLog,
  type DesktopStartupTraceAnalysis,
  type DesktopStartupWaterfall,
  type MacOsLaunchLogAnalysis,
  type RawChromeTraceEvent,
  type ShipItLogAnalysis,
} from "./desktopStartupTrace";
import {
  DESKTOP_STARTUP_SCHEMA,
  buildDesktopLogWaterfalls,
  cohortKey,
  parseSip,
  readDesktopLog,
  summarizeDesktopLog,
  summarizeDesktopStartupMetrics,
  summarizeShipItRuns,
  summarizeWaterfalls,
  type DesktopColdBucketSummary,
  type DesktopLogReport,
  type DesktopUpdateRelaunchBucketSummary,
  type DistributionSummary,
  type LoggedLaunchWaterfall,
  type UpdateHost,
} from "./desktopUpdateMetrics";
import { SourceMapRegistry } from "./sourceMap";
import { checkWatermarks, parseWatermarkFile, type CheckResult } from "./watermarks";

const HELP = `raft-perf desktop-startup (--app <path> | --log <desktop.log>) [options]

Cross-platform (macOS + Windows + Linux) Desktop cold-start & update-relaunch profiler and watermark gate.
Produces schema \`${DESKTOP_STARTUP_SCHEMA}\` with flat \`metrics\` ready for \`raft-perf check\`.

Modes:
  - Live cold-start runs (\`--app\`): launches & cleanly quits the installed app \`--runs\` times
    on macOS (\`.app\`), Windows (\`.exe\`), or Linux without macOS-only bundle-clone overhead.
  - Offline log analysis (\`--log\`): works on any OS over any Mac or Windows \`desktop.log\`,
    separating routine cold starts, post-update first launches, first installs, and update relaunches.

Options:
  --app <path>                   Installed Desktop app (\`.app\` on macOS, \`.exe\` on Windows, binary on Linux)
  --app-name <name>              Override app product name used to resolve default \`desktop.log\` path
  --log <desktop.log>            Desktop shell log path (auto-resolved with --app when omitted)
  --since <iso time>             Only log records at or after this ISO timestamp
  --runs <n>                     Live cold-start runs with --app (default 5)
  --cooldown-ms <ms>             Pause between live runs in ms (default 1500)
  --trace-startup                With --app: capture Electron --trace-startup JSON per run (adds renderer maxTaskMs)
  --trace-duration <sec>         With --trace-startup: capture duration in seconds (default ${DEFAULT_STARTUP_TRACE_DURATION_SEC})
  --trace-categories <csv>       With --trace-startup: override Chromium trace categories
  --capture-os-log               With --app (macOS): capture \`log show\` daemon timeline per run
  --save-artifacts <dir>         With --app: save captured trace JSON & OS logs under <dir>
  --trace <file.json[.gz]>       Offline: attach an Electron --trace-startup trace file
  --sourcemap-dir <dir>          Optional .map directory for V8 CPU profile resolution
  --shipit-log <file>            Offline: parse Squirrel.Mac ShipIt_stderr.log for update relaunches
  --renderer-content-delta <ms>  Optional renderer content_ms delta after did-finish-load (for older builds)
  --update-path <all|swap|shipit> Filter update_relaunch bucket by installer path (default all; swap & shipit buckets are always emitted separately)
  --channel <name>               Build channel label (canary | stable | preview; auto-inferred when omitted)
  --watermarks <file.json>       Optional watermark file to gate this report immediately (resolves cwd, packages/perf, or repo root; exit 1 on breach)
  --jsonl <file>                 Append one-line JSON report to this file
  --out <file.json>              Write formatted JSON report to this file
  --help                         Show this help
`;

export interface LiveDesktopRun {
  run: number;
  open_wall_ms: number;
  launch_process_ms: number;
  launch_ready_ms: number;
  launch_summary_ms: number | null;
  renderer_max_task_ms: number | null;
  waterfall: DesktopStartupWaterfall;
  startup_trace: DesktopStartupTraceAnalysis | null;
  os_launch_log: MacOsLaunchLogAnalysis | null;
  artifacts?: { traceFile?: string; osLogFile?: string };
}

function runCmd(cmd: string, args: string[]): string {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} exited ${String(r.status)}: ${r.stderr.trim().split("\n").at(-1) ?? ""}`);
  return r.stdout.trim();
}

function fact(cmd: string, args: string[]): string | null {
  try {
    return runCmd(cmd, args);
  } catch {
    return null;
  }
}

const elapsedMs = (from: bigint): number => Math.round(Number(process.hrtime.bigint() - from) / 1e4) / 100;
const sleep = (time: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, time));

export function inferAppName(appPath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return path.posix.basename(appPath, ".app");
  if (platform === "win32") return path.win32.basename(appPath, path.win32.extname(appPath));
  return path.posix.basename(appPath);
}

export function electronLogPackageSegments(appName: string): string[] {
  if (/canary/i.test(appName)) return ["raft-desktop-canary"];
  if (/preview/i.test(appName)) return ["raft-desktop-preview"];
  if (/^raft(?:\s+desktop)?$/i.test(appName.trim()) || /raft-desktop-electron/i.test(appName)) {
    return ["@botiverse", "raft-desktop-electron"];
  }
  return [appName];
}

export function defaultDesktopLogCandidates(
  appName: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  if (platform === "darwin") return [path.posix.join(home, "Library", "Logs", appName, "desktop.log")];
  const pkgSegs = electronLogPackageSegments(appName);
  if (platform === "win32") {
    const appData = env.APPDATA || path.win32.join(home, "AppData", "Roaming");
    const primary = path.win32.join(appData, ...pkgSegs, "logs", "desktop.log");
    const fallback = path.win32.join(appData, appName, "logs", "desktop.log");
    return primary === fallback ? [primary] : [primary, fallback];
  }
  const configHome = env.XDG_CONFIG_HOME || path.posix.join(home, ".config");
  const primary = path.posix.join(configHome, ...pkgSegs, "logs", "desktop.log");
  const fallback = path.posix.join(configHome, appName, "logs", "desktop.log");
  return primary === fallback ? [primary] : [primary, fallback];
}

export function defaultDesktopLogPath(
  appName: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const candidates = defaultDesktopLogCandidates(appName, platform, env, home);
  return candidates.find((p) => existsSync(p)) ?? candidates[0]!;
}

export function inferChannel(version: string | null, appName: string | null): "canary" | "preview" | "stable" {
  const hay = `${version ?? ""} ${appName ?? ""}`.toLowerCase();
  if (hay.includes("canary")) return "canary";
  if (hay.includes("preview")) return "preview";
  return "stable";
}

function readCombinedLog(log: string): string {
  const rotated = log.replace(/\.log$/, ".1.log");
  return [rotated, log]
    .filter((f, i) => (i === 1 ? existsSync(f) : f !== log && existsSync(f)))
    .map((f) => readFileSync(f, "utf8"))
    .join("\n");
}

function eventCount(log: string, eventName: string): number {
  const text = readCombinedLog(log);
  return text ? text.split(`"event":"${eventName}"`).length - 1 : 0;
}

function readTraceEventsFromFile(filePath: string): RawChromeTraceEvent[] {
  const raw = readFileSync(filePath);
  const payload = filePath.endsWith(".gz") || (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) ? gunzipSync(raw) : raw;
  if (looksLikeJsonTrace(payload)) {
    return extractChromeTraceEvents(JSON.parse(payload.toString("utf8")) as unknown);
  }
  const convDir = mkdtempSync(path.join(tmpdir(), "raft-perf-traceconv-"));
  try {
    const outJson = path.join(convDir, "trace.json");
    const r = spawnSync("traceconv", ["json", filePath, outJson], { encoding: "utf8" });
    if (r.status === 0 && existsSync(outJson)) {
      return extractChromeTraceEvents(JSON.parse(readFileSync(outJson, "utf8")) as unknown);
    }
  } finally {
    rmSync(convDir, { recursive: true, force: true });
  }
  throw new Error(
    `${filePath}: appears to be a binary Perfetto protobuf trace. Re-capture with --trace-startup-format=json or convert with traceconv.`,
  );
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function isAppRunning(appPath: string, platform: NodeJS.Platform): boolean {
  if (platform === "darwin") {
    return spawnSync("/usr/bin/pgrep", ["-f", `${appPath}/Contents/MacOS/`]).status === 0;
  }
  if (platform === "win32") {
    const exeName = path.win32.basename(appPath);
    const r = spawnSync("tasklist", ["/FI", `IMAGENAME eq ${exeName}`, "/NH", "/FO", "CSV"], { encoding: "utf8" });
    if (r.status !== 0) return false;
    return r.stdout.toLowerCase().includes(`"${exeName.toLowerCase()}"`);
  }
  return spawnSync("pgrep", ["-f", appPath]).status === 0;
}

async function stopApp(appPath: string, platform: NodeJS.Platform, launchedPid: number | null = null): Promise<void> {
  if (platform === "darwin") {
    spawnSync("/usr/bin/pkill", ["-TERM", "-f", `${appPath}/Contents/MacOS/`]);
    for (let i = 0; i < 100 && isAppRunning(appPath, platform); i++) await sleep(100);
  } else if (platform === "win32") {
    // Plain `taskkill /IM` sends WM_CLOSE which minimizes Raft Desktop to the tray instead of exiting;
    // force-terminate the launched process tree immediately to avoid a 5 s stall per run.
    const exeName = path.win32.basename(appPath);
    if (launchedPid !== null) {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(launchedPid)], { encoding: "utf8" });
    }
    spawnSync("taskkill", ["/F", "/T", "/IM", exeName], { encoding: "utf8" });
    for (let i = 0; i < 50 && isAppRunning(appPath, platform); i++) await sleep(100);
  } else {
    if (launchedPid !== null && isPidAlive(launchedPid)) {
      try {
        process.kill(launchedPid, "SIGTERM");
      } catch { /* fall back to pkill */ }
    }
    spawnSync("pkill", ["-TERM", "-f", appPath]);
    for (let i = 0; i < 100 && isAppRunning(appPath, platform); i++) await sleep(100);
  }
  if (isAppRunning(appPath, platform)) throw new Error("the app did not quit");
}

function launchAppProcess(appPath: string, platform: NodeJS.Platform, extraArgs: string[]): number | null {
  if (platform === "darwin") {
    const openArgs = extraArgs.length > 0 ? [appPath, "--args", ...extraArgs] : [appPath];
    runCmd("/usr/bin/open", openArgs);
    return null;
  }
  const child = spawn(appPath, extraArgs, { detached: true, stdio: "ignore", windowsHide: false });
  child.unref();
  return child.pid ?? null;
}

function collectHostInfo(platform: NodeJS.Platform): UpdateHost {
  const base = {
    platform,
    cpu: cpus()[0]?.model ?? null,
    cores: cpus().length,
    memory_gb: Math.round(totalmem() / 2 ** 30),
    arch: process.arch,
  };
  if (platform === "darwin") {
    return {
      ...base,
      model: fact("/usr/sbin/sysctl", ["-n", "hw.model"]),
      os_version: fact("/usr/bin/sw_vers", ["-productVersion"]),
      sip: parseSip(fact("/usr/bin/csrutil", ["status"])),
    };
  }
  if (platform === "win32") {
    const winModel = fact("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_ComputerSystem).Model"]);
    return {
      ...base,
      model: winModel || hostname(),
      os_version: release(),
      sip: "n/a",
    };
  }
  return {
    ...base,
    model: hostname(),
    os_version: release(),
    sip: "n/a",
  };
}

function formatMacLogUtc(epochMs: number): string {
  return new Date(epochMs).toISOString().replace("T", " ").slice(0, 19);
}

function rendererMainThreadFromTrace(
  trace: DesktopStartupTraceAnalysis | null,
): { maxTaskMs: number; longTaskCount: number; totalBlockingTimeMs: number } | null {
  if (!trace) return null;
  const renderer = trace.processes.find((p) => p.role === "renderer" && p.mainThread !== null);
  if (renderer?.mainThread) return renderer.mainThread;
  const browser = trace.processes.find((p) => p.role === "browser" && p.mainThread !== null);
  return browser?.mainThread ?? null;
}

async function probeLiveRun(
  appPath: string,
  logPath: string,
  platform: NodeJS.Platform,
  opts: {
    runIndex: number;
    cooldownMs: number;
    traceStartup: boolean;
    traceDurationSec: number;
    traceCategories: string;
    captureOsLog: boolean;
    saveArtifactsDir: string | null;
    registry: SourceMapRegistry | null;
    rendererContentDeltaMs: number | null;
  },
): Promise<{ profile: LiveDesktopRun; launchWaterfall: LoggedLaunchWaterfall }> {
  const beforeReady = eventCount(logPath, "app.ready");
  const beforeSummary = eventCount(logPath, "startup.summary");
  const beforeContent = eventCount(logPath, "startup.content");
  const workDir = opts.traceStartup ? mkdtempSync(path.join(tmpdir(), "raft-perf-desktop-trace-")) : null;
  const tracePath = workDir ? path.join(workDir, `startup-run-${opts.runIndex}.json`) : null;
  const launchArgs = tracePath ? buildElectronTraceStartupArgs(tracePath, opts.traceDurationSec, opts.traceCategories) : [];

  const openWallMs = Date.now();
  const t = process.hrtime.bigint();
  const launchedPid = launchAppProcess(appPath, platform, launchArgs);

  let processAt: number | null = launchedPid !== null && isPidAlive(launchedPid) ? elapsedMs(t) : null;
  let readyAt: number | null = null;
  while (readyAt === null && elapsedMs(t) < 60_000) {
    if (processAt === null) {
      const alive = launchedPid !== null ? isPidAlive(launchedPid) : isAppRunning(appPath, platform);
      if (alive) processAt = elapsedMs(t);
    }
    if (eventCount(logPath, "app.ready") > beforeReady) readyAt = elapsedMs(t);
    else await sleep(25);
  }

  let summaryAt: number | null = null;
  let contentGraceUntil: number | null = null;
  let parsedTraceEvents: RawChromeTraceEvent[] | null = null;
  const postReadyWaitUntil = Math.max((readyAt ?? elapsedMs(t)) + 12_000, opts.traceStartup ? opts.traceDurationSec * 1000 + 8_000 : 0);

  while (elapsedMs(t) < postReadyWaitUntil) {
    const nowElapsed = elapsedMs(t);
    if (summaryAt === null && eventCount(logPath, "startup.summary") > beforeSummary) {
      summaryAt = nowElapsed;
      // Allow up to 2.5 s for a trailing `startup.content` event if the summary did not already include content-ready.
      contentGraceUntil = nowElapsed + 2_500;
    }
    const contentArrived =
      eventCount(logPath, "startup.content") > beforeContent ||
      (summaryAt !== null && readCombinedLog(logPath).slice(-4096).includes('"content-ready"'));
    if (summaryAt !== null && !opts.traceStartup && (contentArrived || (contentGraceUntil !== null && nowElapsed >= contentGraceUntil))) {
      break;
    }
    if (tracePath && parsedTraceEvents === null && existsSync(tracePath) && statSync(tracePath).size > 2 && nowElapsed >= opts.traceDurationSec * 1000) {
      try {
        parsedTraceEvents = readTraceEventsFromFile(tracePath);
      } catch {
        // Trace file still flushing; retry on next poll.
      }
    }
    if (opts.traceStartup && parsedTraceEvents !== null && summaryAt !== null && (contentArrived || (contentGraceUntil !== null && nowElapsed >= contentGraceUntil))) {
      break;
    }
    await sleep(100);
  }

  const captureEndWallMs = Date.now();
  await stopApp(appPath, platform, launchedPid);
  if (processAt === null || readyAt === null) {
    throw new Error(`the app was not ready within 60 s (no app.ready in ${logPath})`);
  }

  const parsedLog = readDesktopLog(readCombinedLog(logPath), new Date(openWallMs - 2_000).toISOString());
  const latestLaunch = parsedLog.launches.at(-1) ?? null;

  const savedArtifacts: { traceFile?: string; osLogFile?: string } = {};
  let startupTrace: DesktopStartupTraceAnalysis | null = null;
  try {
    if (tracePath && existsSync(tracePath) && statSync(tracePath).size > 2) {
      const events = parsedTraceEvents ?? readTraceEventsFromFile(tracePath);
      startupTrace = analyzeDesktopStartupTrace(events, { registry: opts.registry });
      if (opts.saveArtifactsDir) {
        mkdirSync(opts.saveArtifactsDir, { recursive: true });
        const dest = path.join(opts.saveArtifactsDir, `startup-trace-run-${opts.runIndex}.json`);
        copyFileSync(tracePath, dest);
        savedArtifacts.traceFile = dest;
      }
    }
  } finally {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }

  let osLaunchLog: MacOsLaunchLogAnalysis | null = null;
  if (opts.captureOsLog && platform === "darwin") {
    const logOut = fact("/usr/bin/log", [
      "show",
      "--timezone",
      "UTC",
      "--start",
      formatMacLogUtc(openWallMs - 1_000),
      "--end",
      formatMacLogUtc(captureEndWallMs + 1_000),
      "--style",
      "compact",
      "--predicate",
      DEFAULT_OS_LOG_PREDICATE,
    ]);
    if (logOut !== null) {
      osLaunchLog = parseMacOsLaunchLog(logOut, { openWallMs });
      if (opts.saveArtifactsDir) {
        mkdirSync(opts.saveArtifactsDir, { recursive: true });
        const dest = path.join(opts.saveArtifactsDir, `os-launch-log-run-${opts.runIndex}.txt`);
        writeFileSync(dest, `${logOut}\n`);
        savedArtifacts.osLogFile = dest;
      }
    }
  }

  const waterfall = buildDesktopStartupWaterfall({
    openWallMs,
    processCreatedWallMs: latestLaunch?.processCreatedWallMs ?? null,
    mainJsEntryWallMs: latestLaunch?.mainJsEntryWallMs ?? null,
    preMainJsMs: latestLaunch?.preMainJsMs ?? null,
    launchProcessPollMs: processAt,
    launchReadyMs: readyAt,
    marks: latestLaunch?.marks ?? null,
    rendererContentDeltaMs: opts.rendererContentDeltaMs,
  });

  const traceMainThread = rendererMainThreadFromTrace(startupTrace);
  const rendererMaxTaskMs = traceMainThread?.maxTaskMs ?? null;
  const maxLongTaskMs =
    traceMainThread !== null
      ? Math.max(traceMainThread.maxTaskMs, latestLaunch?.maxLongTaskMs ?? 0)
      : latestLaunch?.maxLongTaskMs;
  const longTaskCount =
    traceMainThread !== null
      ? Math.max(traceMainThread.longTaskCount, latestLaunch?.longTaskCount ?? 0)
      : latestLaunch?.longTaskCount;
  const totalBlockingTimeMs =
    traceMainThread !== null
      ? Math.max(traceMainThread.totalBlockingTimeMs, latestLaunch?.totalBlockingTimeMs ?? 0)
      : latestLaunch?.totalBlockingTimeMs;
  const launchKind =
    latestLaunch?.launchAfter === "update"
      ? "post_update_first"
      : latestLaunch?.launchAfter === "install"
        ? "first_install"
        : "routine_cold";

  const launchWaterfall: LoggedLaunchWaterfall = {
    at: latestLaunch?.at ?? new Date(openWallMs).toISOString(),
    version: latestLaunch?.version ?? null,
    complete: latestLaunch?.complete ?? false,
    isUpdateRelaunch: false,
    launchKind,
    platform: latestLaunch?.platform ?? platform,
    arch: latestLaunch?.arch ?? process.arch,
    ...(latestLaunch?.launchAfter ? { launchAfter: latestLaunch.launchAfter } : {}),
    ...(latestLaunch?.sinceLastLaunch ? { sinceLastLaunch: latestLaunch.sinceLastLaunch } : {}),
    ...(maxLongTaskMs !== undefined ? { maxLongTaskMs } : {}),
    ...(longTaskCount !== undefined ? { longTaskCount } : {}),
    ...(totalBlockingTimeMs !== undefined ? { totalBlockingTimeMs } : {}),
    waterfall,
  };

  if (opts.cooldownMs > 0) await sleep(opts.cooldownMs);

  return {
    profile: {
      run: opts.runIndex,
      open_wall_ms: openWallMs,
      launch_process_ms: processAt,
      launch_ready_ms: readyAt,
      launch_summary_ms: summaryAt,
      renderer_max_task_ms: rendererMaxTaskMs,
      waterfall,
      startup_trace: startupTrace,
      os_launch_log: osLaunchLog,
      ...(savedArtifacts.traceFile || savedArtifacts.osLogFile ? { artifacts: savedArtifacts } : {}),
    },
    launchWaterfall,
  };
}

function fmtDist(label: string, d: DistributionSummary | null, suffix = "ms"): string {
  if (!d) return "";
  return `  ${label}: p50 ${d.p50} ${suffix}, p90 ${d.p90} ${suffix} (${d.min}-${d.max}, n=${d.n})\n`;
}

function formatColdBucketStderr(title: string, b: DesktopColdBucketSummary): string {
  if (b.runs === 0) return "";
  const lines = [`  [${title}] runs=${b.runs}\n`];
  lines.push(fmtDist("process -> window", b.process_to_window_ms));
  lines.push(fmtDist("open -> content (messages)", b.open_to_content_ms));
  if (!b.open_to_content_ms) {
    lines.push(fmtDist(`open -> ready (${b.ready_milestone ?? "unknown"})`, b.open_to_ready_ms));
  }
  if (b.under_1s_pct !== null) lines.push(`  < 1s pass rate: ${b.under_1s_pct}%\n`);
  lines.push(fmtDist("main-thread max block", b.main_thread_max_block_ms));
  return lines.join("");
}

function formatUpdateBucketStderr(title: string, b: DesktopUpdateRelaunchBucketSummary): string {
  if (b.runs === 0) return "";
  const lines = [`  [${title}] runs=${b.runs}\n`];
  lines.push(fmtDist("click -> content (messages)", b.click_to_content_ms));
  lines.push(fmtDist("click -> window", b.click_to_window_ms));
  if (!b.click_to_content_ms && b.click_to_ready_ms) {
    lines.push(fmtDist(`click -> ready (${b.ready_milestone ?? "unknown"})`, b.click_to_ready_ms));
  }
  lines.push(fmtDist("click -> new app.ready", b.click_to_relaunch_ms));
  lines.push(fmtDist("swap", b.swap_ms));
  lines.push(fmtDist("post-swap verify", b.post_verify_ms));
  lines.push(fmtDist("exit wait", b.exit_wait_ms));
  lines.push(fmtDist("win rename wait", b.rename_wait_ms));
  return lines.join("");
}

const PERF_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Resolve watermark paths from cwd first, falling back to packages/perf root and repo root (so `pnpm --filter` works with both `watermarks/...` and `packages/perf/watermarks/...`). */
export function resolveWatermarkPath(inputPath: string): string {
  if (path.isAbsolute(inputPath) || existsSync(inputPath)) return path.resolve(inputPath);
  const fromPerfRoot = path.resolve(PERF_PACKAGE_ROOT, inputPath);
  if (existsSync(fromPerfRoot)) return fromPerfRoot;
  const fromRepoRoot = path.resolve(PERF_PACKAGE_ROOT, "..", "..", inputPath);
  if (existsSync(fromRepoRoot)) return fromRepoRoot;
  return inputPath;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: cliArgs(),
    options: {
      app: { type: "string" },
      "app-name": { type: "string" },
      log: { type: "string" },
      since: { type: "string" },
      runs: { type: "string", default: "5" },
      "cooldown-ms": { type: "string", default: "1500" },
      "trace-startup": { type: "boolean" },
      "trace-duration": { type: "string", default: String(DEFAULT_STARTUP_TRACE_DURATION_SEC) },
      "trace-categories": { type: "string" },
      "capture-os-log": { type: "boolean" },
      "save-artifacts": { type: "string" },
      trace: { type: "string" },
      "sourcemap-dir": { type: "string" },
      "shipit-log": { type: "string" },
      "renderer-content-delta": { type: "string" },
      "update-path": { type: "string", default: "all" },
      channel: { type: "string" },
      watermarks: { type: "string" },
      jsonl: { type: "string" },
      out: { type: "string" },
      help: { type: "boolean" },
    },
  });

  if (values.help || (!values.app && !values.log)) {
    process.stdout.write(HELP);
    return values.help ? 0 : 2;
  }

  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs must be a positive integer");
  const cooldownMs = Number(values["cooldown-ms"]);
  if (!Number.isFinite(cooldownMs) || cooldownMs < 0) throw new Error("--cooldown-ms must be a non-negative number");
  const traceDurationSec = Number(values["trace-duration"]);
  if (!Number.isFinite(traceDurationSec) || traceDurationSec < 1) throw new Error("--trace-duration must be >= 1");
  if (values.since !== undefined && Number.isNaN(Date.parse(values.since))) throw new Error("--since must be an ISO time");
  if ((values["trace-startup"] || values["capture-os-log"] || values["save-artifacts"]) && !values.app) {
    throw new Error("--trace-startup, --capture-os-log, and --save-artifacts require --app");
  }
  const rendererContentDeltaMs = values["renderer-content-delta"] !== undefined ? Number(values["renderer-content-delta"]) : null;
  if (rendererContentDeltaMs !== null && (!Number.isFinite(rendererContentDeltaMs) || rendererContentDeltaMs < 0)) {
    throw new Error("--renderer-content-delta must be a non-negative number of milliseconds");
  }
  const rawUpdatePath = values["update-path"] ?? "all";
  if (rawUpdatePath !== "all" && rawUpdatePath !== "swap" && rawUpdatePath !== "shipit") {
    throw new Error("--update-path must be one of: all, swap, shipit");
  }
  const updatePath: "all" | "swap" | "shipit" = rawUpdatePath;

  const registry = values["sourcemap-dir"] ? SourceMapRegistry.fromDirectory(values["sourcemap-dir"]) : null;
  const livePlatform = process.platform;
  let host: UpdateHost | null = null;
  let appInfo: { name: string; path: string; version: string | null; bundle_id: string | null; channel: string } | null = null;
  let logPath = values.log ?? null;
  const liveProfiles: LiveDesktopRun[] = [];
  const liveWaterfalls: LoggedLaunchWaterfall[] = [];

  if (values.app) {
    const resolvedApp = realpathSync(values.app);
    if (livePlatform === "darwin" && (!resolvedApp.endsWith(".app") || !statSync(resolvedApp).isDirectory())) {
      throw new Error(`${values.app}: expected a macOS .app bundle`);
    }
    const appName = values["app-name"] ?? inferAppName(resolvedApp, livePlatform);
    logPath ??= defaultDesktopLogPath(appName, livePlatform);
    if (isAppRunning(resolvedApp, livePlatform)) throw new Error("the app is running: quit it first");

    let appVersion: string | null = null;
    let bundleId: string | null = null;
    if (livePlatform === "darwin") {
      const plist = (key: string): string | null => fact("/usr/bin/defaults", ["read", path.join(resolvedApp, "Contents/Info"), key]);
      appVersion = plist("CFBundleShortVersionString");
      bundleId = plist("CFBundleIdentifier");
    }
    host = collectHostInfo(livePlatform);

    const saveArtifactsDir = values["save-artifacts"] ? path.resolve(values["save-artifacts"]) : null;
    const traceCategories = values["trace-categories"] ?? DEFAULT_STARTUP_TRACE_CATEGORIES;
    for (let i = 0; i < runs; i++) {
      const { profile, launchWaterfall } = await probeLiveRun(resolvedApp, logPath, livePlatform, {
        runIndex: i + 1,
        cooldownMs: i + 1 < runs ? cooldownMs : 0,
        traceStartup: Boolean(values["trace-startup"]),
        traceDurationSec,
        traceCategories,
        captureOsLog: Boolean(values["capture-os-log"]),
        saveArtifactsDir,
        registry,
        rendererContentDeltaMs,
      });
      liveProfiles.push(profile);
      liveWaterfalls.push(launchWaterfall);
      appVersion ??= launchWaterfall.version;
    }

    const channel = values.channel ?? inferChannel(appVersion, appName);
    appInfo = { name: appName, path: resolvedApp, version: appVersion, bundle_id: bundleId, channel };
  }

  let shipItLog: ShipItLogAnalysis | null = null;
  if (values["shipit-log"]) {
    if (!existsSync(values["shipit-log"])) throw new Error(`${values["shipit-log"]}: no such file`);
    shipItLog = parseShipItLog(readFileSync(values["shipit-log"], "utf8"));
  }

  let offlineTrace: DesktopStartupTraceAnalysis | null = null;
  if (values.trace) {
    if (!existsSync(values.trace)) throw new Error(`${values.trace}: no such file`);
    offlineTrace = analyzeDesktopStartupTrace(readTraceEventsFromFile(values.trace), { registry });
  }

  let logReport: DesktopLogReport | null = null;
  let logWaterfalls: LoggedLaunchWaterfall[] = [];
  if (logPath !== null && existsSync(logPath)) {
    logReport = readDesktopLog(readCombinedLog(logPath), values.since);
    logWaterfalls = buildDesktopLogWaterfalls(logReport, {
      rendererContentDeltaMs,
      shipItRuns: shipItLog?.runs ?? null,
    });
  } else if (values.log) {
    throw new Error(`${values.log}: no such file`);
  }

  const effectiveWaterfalls = liveWaterfalls.length > 0 ? liveWaterfalls : logWaterfalls;
  const traceMaxTaskByRun =
    liveProfiles.length > 0
      ? liveProfiles.map((p) => p.renderer_max_task_ms)
      : offlineTrace && effectiveWaterfalls.length > 0
        ? effectiveWaterfalls.map((_, idx) => (idx === effectiveWaterfalls.length - 1 ? (rendererMainThreadFromTrace(offlineTrace)?.maxTaskMs ?? null) : null))
        : undefined;

  const startupMetrics = summarizeDesktopStartupMetrics(effectiveWaterfalls, { traceMaxTaskByRun, updatePath });
  const waterfallSummary = summarizeWaterfalls(effectiveWaterfalls);

  const inferredPlatform = host?.platform ?? logReport?.platform ?? effectiveWaterfalls.at(-1)?.platform ?? null;
  const inferredArch = host?.arch ?? logReport?.arch ?? effectiveWaterfalls.at(-1)?.arch ?? null;
  const inferredVersion = appInfo?.version ?? effectiveWaterfalls.at(-1)?.version ?? null;
  const inferredChannel = values.channel ?? appInfo?.channel ?? inferChannel(inferredVersion, appInfo?.name ?? null);

  const page: Record<string, string> = {
    project: "raft-desktop",
    ...(inferredPlatform ? { platform: inferredPlatform } : {}),
    ...(inferredArch ? { arch: inferredArch } : {}),
  };

  let watermarkCheck: CheckResult | null = null;
  if (values.watermarks) {
    const resolvedWatermarks = resolveWatermarkPath(values.watermarks);
    const wf = parseWatermarkFile(JSON.parse(readFileSync(resolvedWatermarks, "utf8")), resolvedWatermarks);
    watermarkCheck = checkWatermarks(startupMetrics.metrics, wf, page);
  }

  const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  const report = {
    tool: "raft-perf desktop-startup",
    schema: DESKTOP_STARTUP_SCHEMA,
    tool_version: packageJson.version,
    taken_at: new Date().toISOString(),
    run_id: randomUUID(),
    mode: values.app ? "live" : "offline_log",
    channel: inferredChannel,
    cohort_key: host ? cohortKey(host) : null,
    host,
    app: appInfo ?? (inferredVersion ? { name: values["app-name"] ?? null, version: inferredVersion, channel: inferredChannel } : null),
    page,
    metrics: startupMetrics.metrics,
    buckets: startupMetrics.buckets,
    ...(waterfallSummary ? { waterfall_summary: waterfallSummary } : {}),
    waterfalls: effectiveWaterfalls,
    ...(liveProfiles.length > 0 ? { launch_profiles: liveProfiles } : {}),
    ...(logReport
      ? {
          log_summary: summarizeDesktopLog(logReport),
          swap_stages: logReport.swapStages,
          swap_results: logReport.swapResults,
        }
      : {}),
    ...(shipItLog ? { shipit_log: { summary: summarizeShipItRuns(shipItLog.runs), ...shipItLog } } : {}),
    ...(offlineTrace ? { startup_trace: offlineTrace } : {}),
    ...(watermarkCheck ? { watermark_check: watermarkCheck } : {}),
  };

  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out) {
    mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
    writeFileSync(path.resolve(values.out), json);
  }
  if (values.jsonl) {
    mkdirSync(path.dirname(path.resolve(values.jsonl)), { recursive: true });
    appendFileSync(path.resolve(values.jsonl), `${JSON.stringify(report)}\n`);
  }
  process.stdout.write(json);

  const label = `${inferredPlatform ?? "unknown"}/${inferredArch ?? "unknown"} ${inferredVersion ?? "(version unknown)"} (${report.mode})`;
  process.stderr.write(`raft-perf desktop-startup: ${label}\n`);
  process.stderr.write(formatColdBucketStderr("cold_routine", startupMetrics.buckets.cold_routine));
  process.stderr.write(formatColdBucketStderr("cold_post_update", startupMetrics.buckets.cold_post_update));
  process.stderr.write(formatColdBucketStderr("cold_first_install", startupMetrics.buckets.cold_first_install));
  if (startupMetrics.buckets.update_relaunch_swap.runs > 0 && startupMetrics.buckets.update_relaunch_shipit.runs > 0) {
    process.stderr.write(formatUpdateBucketStderr("update_relaunch_swap", startupMetrics.buckets.update_relaunch_swap));
    process.stderr.write(formatUpdateBucketStderr("update_relaunch_shipit", startupMetrics.buckets.update_relaunch_shipit));
  } else {
    process.stderr.write(formatUpdateBucketStderr("update_relaunch", startupMetrics.buckets.update_relaunch));
  }

  if (watermarkCheck) {
    if (watermarkCheck.pageMatch === "different") {
      process.stderr.write(
        `raft-perf desktop-startup: watermarks NOT COMPARABLE (${watermarkCheck.pageDiffers.map((d) => `${d.key}: expected ${JSON.stringify(d.lines)}, got ${JSON.stringify(d.values)}`).join("; ")})\n`,
      );
      return 2;
    }
    for (const b of watermarkCheck.breaches) {
      if (b.min !== undefined) process.stderr.write(`  under: ${b.metric} = ${b.value} (line >= ${b.min}, under by ${b.underBy})\n`);
      else process.stderr.write(`  over: ${b.metric} = ${b.value} (line <= ${b.max}, over by ${b.overBy})\n`);
    }
    for (const m of watermarkCheck.missing) process.stderr.write(`  not measured: ${m}\n`);
    process.stderr.write(
      `raft-perf desktop-startup: watermarks ${watermarkCheck.ok ? "OK" : "FAILED"} (${watermarkCheck.checked} checked, ${watermarkCheck.breaches.length} breached, ${watermarkCheck.missing.length} not measured)\n`,
    );
    return watermarkCheck.ok ? 0 : 1;
  }

  return 0;
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`raft-perf desktop-startup: ${(error as Error).message}\n`);
      process.exitCode = 2;
    },
  );
}
