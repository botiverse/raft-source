#!/usr/bin/env node
/**
 * raft-perf desktop-update: what an update and launch cost on a Mac after the
 * download (desktop.ts measures download size), plus cross-platform offline
 * attribution for Electron `--trace-startup` traces, V8 `.cpuprofile` files,
 * and macOS unified-log daemon timelines (`log show`).
 *
 *   raft-perf desktop-update --app "/Applications/Raft Desktop Canary.app" --runs 5 [--launch] [--trace-startup] [--capture-os-log] [--out f.json]
 *   raft-perf desktop-update --log desktop.log [--since 2026-11-22T00:00:00Z] [--trace startup.json] [--os-log launch.log] [--cpu-prof main.cpuprofile] [--sourcemap-dir apps/desktop/dist]
 *
 * JSON on stdout, summary on stderr. Exit 0 = measured, 2 = usage or run error.
 * The app is only read (and, with --launch, opened and quit): copies in a
 * temporary folder are verified and swapped, never the installed one.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { cpus, homedir, tmpdir, totalmem } from "node:os";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { cliArgs } from "./args";
import { analyzeCpuProfile, type CpuProfile, type CpuWindowAnalysis } from "./cpuProfile";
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
  DESKTOP_UPDATE_SCHEMA,
  buildDesktopLogWaterfalls,
  cohortKey,
  parseSip,
  readDesktopLog,
  summarize,
  summarizeDesktopLog,
  summarizeShipItRuns,
  summarizeWaterfalls,
  type DesktopLogReport,
  type DesktopWaterfallMultiRunSummary,
  type LoggedLaunchWaterfall,
  type SampleSummary,
  type UpdateHost,
} from "./desktopUpdateMetrics";
import { SourceMapRegistry } from "./sourceMap";

const HELP = `raft-perf desktop-update (--app <path.app> | --log <desktop.log> | --trace <file> | --os-log <file> | --shipit-log <file> | --cpu-prof <file>) [options]

Measures Desktop update install & end-to-end launch cost, and attributes multi-process startup profiles:
  - macOS update micro-probes (\`bench\`): clone_ms, verify_cold_ms, read_ms, verify_after_read_ms, swap_ms
  - Live launch (\`--launch\`): launch_process_ms, launch_ready_ms, launch_summary_ms, 6-stage conservative waterfall
    with \`unattributedGapMs\`, optional Electron \`--trace-startup\` capture & macOS \`log show\` daemon timeline
  - Offline analysis (any OS): \`--log\` (6-stage waterfalls + multi-run stage medians + update history),
    \`--shipit-log\` (Squirrel.Mac ShipIt_stderr.log swap/relaunch split), \`--trace\` (multi-process Chromium
    startup trace + embedded V8 CPU profile attribution), \`--cpu-prof\` (V8 CPU profile + SourceMap v3 hotspots),
    and \`--os-log\` (macOS ShipIt/syspolicyd/amfid/XProtect/lsd/launchservicesd/runningboardd/trustd/kernel timeline)

Options:
  --app <path.app>               Installed app to measure (macOS only). Its log is read too unless --log is given
  --log <desktop.log>            Desktop shell log to read (default with --app: ~/Library/Logs/<app name>/desktop.log)
  --since <iso time>             Only log records from this time on
  --runs <n>                     Runs of each probe (default 5)
  --launch                       Also open and quit the app once per run; it must not be running
  --trace-startup                With --launch: pass --trace-startup to Electron and analyze each launch's trace
  --trace-duration <sec>         With --trace-startup: trace capture duration in seconds (default ${DEFAULT_STARTUP_TRACE_DURATION_SEC})
  --trace-categories <csv>       With --trace-startup: override Chromium trace categories
  --capture-os-log               With --launch: run macOS \`log show\` over each launch window (works with SIP ON)
  --save-artifacts <dir>         With --launch: keep captured startup trace JSON & OS logs under <dir> for Perfetto
  --trace <file.json[.gz]>       Offline: analyze an existing Electron/Chromium --trace-startup file
  --cpu-prof <file>              Offline: analyze a V8 .cpuprofile file (Electron main or renderer)
  --sourcemap-dir <dir>          Optional .map directory to resolve --cpu-prof and embedded --trace V8 samples
  --os-log <file>                Offline: parse a macOS \`log show --style compact\` or \`ndjson\` file
  --shipit-log <file>            Offline: parse Squirrel.Mac ShipIt_stderr.log and split swap/relaunch in --log waterfalls
  --renderer-content-delta <ms>  Optional renderer content_ms delta after did-finish-load (when startup.summary omits content)
  --open-wall-ms <epochMs>       Optional wall-clock epoch ms of \`open\` to anchor --os-log and --log waterfalls
  --jsonl <file>                 Append the report to this file as one line
  --out <file.json>              Write the JSON there too
  --help                         Show this help

Compare only runs with the same cohort_key and app version. "Not in memory" is a fresh copy-on-write
copy (cold_method: fresh_copy), not a purged disk cache.
`;

type Samples = Record<string, number[]>;

export interface LaunchRunProfile {
  run: number;
  open_wall_ms: number;
  launch_process_ms: number;
  launch_ready_ms: number;
  launch_summary_ms: number | null;
  waterfall: DesktopStartupWaterfall;
  startup_trace: DesktopStartupTraceAnalysis | null;
  os_launch_log: MacOsLaunchLogAnalysis | null;
  artifacts?: { traceFile?: string; osLogFile?: string };
}

function run(cmd: string, args: string[]): string {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} exited ${String(r.status)}: ${r.stderr.trim().split("\n").at(-1) ?? ""}`);
  return r.stdout.trim();
}

/** For facts about the machine: null when the tool is missing or refuses. */
function fact(cmd: string, args: string[]): string | null {
  try {
    return run(cmd, args);
  } catch {
    return null;
  }
}

const ms = (from: bigint): number => Math.round(Number(process.hrtime.bigint() - from) / 1e4) / 100;
const sleep = (time: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, time));

function readJsonOrGz(filePath: string): unknown {
  const raw = readFileSync(filePath);
  const text = filePath.endsWith(".gz") || (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b)
    ? gunzipSync(raw).toString("utf8")
    : raw.toString("utf8");
  return JSON.parse(text) as unknown;
}

function readTraceEventsFromFile(filePath: string): RawChromeTraceEvent[] {
  const raw = readFileSync(filePath);
  const payload = filePath.endsWith(".gz") || (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) ? gunzipSync(raw) : raw;
  if (looksLikeJsonTrace(payload)) {
    return extractChromeTraceEvents(JSON.parse(payload.toString("utf8")) as unknown);
  }
  // Electron 44+ / modern Chromium defaults `--trace-startup` to binary Perfetto protobuf unless
  // `--trace-startup-format=json` is passed. If `traceconv` is installed, convert automatically.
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
    `${filePath}: appears to be a binary Perfetto protobuf trace (Electron 44+ default). ` +
      `Re-capture with --trace-startup-format=json, or convert to JSON first (e.g. \`traceconv json ${filePath} out.json\`).`,
  );
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : e.isFile() ? [p] : [];
  });
}

async function readAll(dir: string): Promise<void> {
  const queue = files(dir);
  await Promise.all(Array.from({ length: 4 }, async () => {
    const chunk = Buffer.allocUnsafe(1 << 20);
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      const handle = await open(file, "r");
      try {
        while ((await handle.read(chunk, 0, chunk.length, null)).bytesRead > 0) { /* keep reading */ }
      } finally {
        await handle.close();
      }
    }
  }));
}

/** Copy-on-write, like the copy an update makes; keeps links and modes. */
const clone = (from: string, to: string): void => void run("/bin/cp", ["-Rc", from, to]);
const verify = (app: string): void => void run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);

async function probeFiles(app: string, samples: Samples): Promise<void> {
  const work = mkdtempSync(path.join(tmpdir(), "raft-perf-update-"));
  try {
    const add = (name: string, value: number): void => void (samples[name] ??= []).push(value);
    const [a, b] = ["a.app", "b.app"].map((n) => path.join(work, n));
    let t = process.hrtime.bigint();
    clone(app, a);
    add("clone_ms", ms(t));
    t = process.hrtime.bigint();
    verify(a);
    add("verify_cold_ms", ms(t));

    clone(app, b);
    t = process.hrtime.bigint();
    await readAll(b);
    add("read_ms", ms(t));
    t = process.hrtime.bigint();
    verify(b);
    add("verify_after_read_ms", ms(t));

    t = process.hrtime.bigint();
    renameSync(a, path.join(work, "old.app"));
    renameSync(b, a);
    add("swap_ms", ms(t));
    verify(a);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const running = (app: string): boolean => spawnSync("/usr/bin/pgrep", ["-f", `${app}/Contents/MacOS/`]).status === 0;

function readCombinedLog(log: string): string {
  const rotated = log.replace(/\.log$/, ".1.log");
  return [rotated, log]
    .filter((f, i) => (i === 1 ? existsSync(f) : f !== log && existsSync(f)))
    .map((f) => readFileSync(f, "utf8"))
    .join("\n");
}

/** Count occurrences of an event token across the rotated and current log. */
const eventCount = (log: string, eventName: string): number => {
  const text = readCombinedLog(log);
  return text ? text.split(`"event":"${eventName}"`).length - 1 : 0;
};

/** Format epoch ms for macOS `log show --timezone UTC --start/--end` (`YYYY-MM-DD HH:MM:SS`). */
function formatMacLogUtc(epochMs: number): string {
  return new Date(epochMs).toISOString().replace("T", " ").slice(0, 19);
}

interface ProbeLaunchOptions {
  runIndex: number;
  traceStartup: boolean;
  traceDurationSec: number;
  traceCategories: string;
  captureOsLog: boolean;
  saveArtifactsDir: string | null;
  registry: SourceMapRegistry | null;
}

async function probeLaunch(
  app: string,
  log: string,
  samples: Samples,
  opts: ProbeLaunchOptions,
): Promise<LaunchRunProfile> {
  const beforeReady = eventCount(log, "app.ready");
  const beforeSummary = eventCount(log, "startup.summary");
  const workDir = opts.traceStartup ? mkdtempSync(path.join(tmpdir(), "raft-perf-trace-")) : null;
  const tracePath = workDir ? path.join(workDir, `startup-run-${opts.runIndex}.json`) : null;

  const openArgs = [app];
  if (tracePath) {
    openArgs.push("--args", ...buildElectronTraceStartupArgs(tracePath, opts.traceDurationSec, opts.traceCategories));
  }

  const openWallMs = Date.now();
  const t = process.hrtime.bigint();
  run("/usr/bin/open", openArgs);

  let processAt: number | null = null;
  let readyAt: number | null = null;
  while (readyAt === null && ms(t) < 60_000) {
    if (processAt === null && running(app)) processAt = ms(t);
    if (eventCount(log, "app.ready") > beforeReady) readyAt = ms(t);
    else await sleep(25);
  }

  // Wait for `startup.summary` (up to 6 s after ready) and, when `--trace-startup` is set,
  // wait until Chromium has finished flushing valid JSON to `tracePath` before sending SIGTERM.
  let summaryAt: number | null = null;
  let parsedTraceEvents: ReturnType<typeof extractChromeTraceEvents> | null = null;
  const postReadyWaitUntil = Math.max((readyAt ?? ms(t)) + 6_000, opts.traceStartup ? opts.traceDurationSec * 1000 + 8_000 : 0);
  while (ms(t) < postReadyWaitUntil) {
    if (summaryAt === null && eventCount(log, "startup.summary") > beforeSummary) {
      summaryAt = ms(t);
      if (!opts.traceStartup) break;
    }
    if (tracePath && parsedTraceEvents === null && existsSync(tracePath) && statSync(tracePath).size > 2 && ms(t) >= opts.traceDurationSec * 1000) {
      try {
        parsedTraceEvents = readTraceEventsFromFile(tracePath);
      } catch {
        // Chromium may still be flushing the trace file; retry on the next tick.
      }
    }
    if (opts.traceStartup && parsedTraceEvents !== null && (summaryAt !== null || ms(t) >= (readyAt ?? 0) + 6_000)) {
      break;
    }
    await sleep(100);
  }

  const captureEndWallMs = Date.now();
  spawnSync("/usr/bin/pkill", ["-TERM", "-f", `${app}/Contents/MacOS/`]);
  for (let i = 0; i < 100 && running(app); i++) await sleep(100);
  if (running(app)) throw new Error("the app did not quit");
  if (processAt === null || readyAt === null) throw new Error(`the app was not ready within 60 s (no app.ready in ${log})`);

  (samples.launch_process_ms ??= []).push(processAt);
  (samples.launch_ready_ms ??= []).push(readyAt);
  if (summaryAt !== null) (samples.launch_summary_ms ??= []).push(summaryAt);

  // Parse the launch's own `startup.summary` from `desktop.log`.
  const parsedLog = readDesktopLog(readCombinedLog(log), new Date(openWallMs - 2_000).toISOString());
  const latestLaunch = parsedLog.launches.at(-1) ?? null;
  const waterfall = buildDesktopStartupWaterfall({
    openWallMs,
    processCreatedWallMs: latestLaunch?.processCreatedWallMs ?? null,
    mainJsEntryWallMs: latestLaunch?.mainJsEntryWallMs ?? null,
    preMainJsMs: latestLaunch?.preMainJsMs ?? null,
    launchProcessPollMs: processAt,
    launchReadyMs: readyAt,
    marks: latestLaunch?.marks ?? null,
  });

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
  if (opts.captureOsLog) {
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

  await sleep(1000);
  return {
    run: opts.runIndex,
    open_wall_ms: openWallMs,
    launch_process_ms: processAt,
    launch_ready_ms: readyAt,
    launch_summary_ms: summaryAt,
    waterfall,
    startup_trace: startupTrace,
    os_launch_log: osLaunchLog,
    ...(savedArtifacts.traceFile || savedArtifacts.osLogFile ? { artifacts: savedArtifacts } : {}),
  };
}

function formatWaterfallStderr(label: string, w: DesktopStartupWaterfall): string {
  const lines: string[] = [];
  const gapTag = w.gapAlert ? ` [GAP ALERT: unattributed=${w.unattributedGapMs} ms]` : "";
  lines.push(`  waterfall (${label}): total=${w.totalMs ?? "n/a"} ms, attributed=${w.attributedMs} ms, gap=${w.unattributedGapMs} ms${gapTag}\n`);
  for (const s of w.stages) {
    const flag = s.attributed ? " " : "!";
    lines.push(`   ${flag} ${s.id}: ${s.durationMs} ms (${s.pctOfTotal}%)${s.note ? ` — ${s.note}` : ""}\n`);
  }
  for (const spot of w.blindSpots) {
    lines.push(`    blind-spot: ${spot}\n`);
  }
  return lines.join("");
}

function formatTraceStderr(trace: DesktopStartupTraceAnalysis): string {
  const lines: string[] = [];
  lines.push(
    `  startup_trace: ${trace.processCount} processes, span=${trace.totalTraceSpanMs} ms` +
      `${trace.browserToRendererSpawnMs !== null ? `, browser->renderer=${trace.browserToRendererSpawnMs} ms` : ""}` +
      `${trace.rendererSpawnToFirstV8Ms !== null ? `, renderer->v8=${trace.rendererSpawnToFirstV8Ms} ms` : ""}\n`,
  );
  for (const p of trace.processes.slice(0, 4)) {
    const mt = p.mainThread;
    if (!mt) continue;
    const b = mt.breakdown;
    const top = mt.topSelf[0];
    lines.push(
      `    ${p.role} (${p.name}, +${p.firstEventMs}ms): busy=${b.totalBusyMs} ms ` +
        `(v8_compile=${b.v8CompileMs}, v8_exec=${b.v8ExecuteMs}, ipc=${b.ipcMojoMs}, layout=${b.blinkStyleLayoutMs}, gc=${b.gcMs})` +
        `${top ? ` | top_self=${top.name} ${top.selfMs}ms` : ""}\n`,
    );
    if (mt.cpuProfile && mt.cpuProfile.topSelf.length > 0) {
      const h = mt.cpuProfile.topSelf[0]!;
      lines.push(`      cpu_profile: active=${mt.cpuProfile.activeMs} ms, top=${h.functionName} (${h.source}${h.line ? `:${h.line}` : ""}) ${h.selfMs}ms\n`);
    }
  }
  return lines.join("");
}

function formatOsLogStderr(osLog: MacOsLaunchLogAnalysis): string {
  const lines: string[] = [];
  lines.push(`  os_launch_log (${osLog.format}): ${osLog.parsedEvents} events across ${osLog.windowSpanMs} ms\n`);
  for (const s of osLog.topSuspects.slice(0, 4)) {
    lines.push(`    ${s.daemon}: span=${s.spanMs} ms (${s.eventCount} events, ${s.suspiciousHits} hits, +${s.firstOffsetMs}..+${s.lastOffsetMs}ms)\n`);
  }
  return lines.join("");
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: cliArgs(),
    options: {
      app: { type: "string" },
      log: { type: "string" },
      since: { type: "string" },
      runs: { type: "string", default: "5" },
      launch: { type: "boolean" },
      "trace-startup": { type: "boolean" },
      "trace-duration": { type: "string", default: String(DEFAULT_STARTUP_TRACE_DURATION_SEC) },
      "trace-categories": { type: "string" },
      "capture-os-log": { type: "boolean" },
      "save-artifacts": { type: "string" },
      trace: { type: "string" },
      "cpu-prof": { type: "string" },
      "sourcemap-dir": { type: "string" },
      "os-log": { type: "string" },
      "shipit-log": { type: "string" },
      "renderer-content-delta": { type: "string" },
      "open-wall-ms": { type: "string" },
      jsonl: { type: "string" },
      out: { type: "string" },
      help: { type: "boolean" },
    },
  });

  const hasInput = Boolean(values.app || values.log || values.trace || values["os-log"] || values["shipit-log"] || values["cpu-prof"]);
  if (values.help || !hasInput) {
    process.stdout.write(HELP);
    return values.help ? 0 : 2;
  }
  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs must be a positive integer");
  const traceDurationSec = Number(values["trace-duration"]);
  if (!Number.isFinite(traceDurationSec) || traceDurationSec < 1) throw new Error("--trace-duration must be >= 1");
  if (values.since !== undefined && Number.isNaN(Date.parse(values.since))) throw new Error("--since must be an ISO time");
  if (values.launch && !values.app) throw new Error("--launch needs --app");
  if ((values["trace-startup"] || values["capture-os-log"] || values["save-artifacts"]) && !values.launch) {
    throw new Error("--trace-startup, --capture-os-log, and --save-artifacts require --launch");
  }
  const openWallMs = values["open-wall-ms"] !== undefined ? Number(values["open-wall-ms"]) : null;
  if (openWallMs !== null && !Number.isFinite(openWallMs)) throw new Error("--open-wall-ms must be a finite epoch millisecond number");
  const rendererContentDeltaMs = values["renderer-content-delta"] !== undefined ? Number(values["renderer-content-delta"]) : null;
  if (rendererContentDeltaMs !== null && (!Number.isFinite(rendererContentDeltaMs) || rendererContentDeltaMs < 0)) {
    throw new Error("--renderer-content-delta must be a non-negative number of milliseconds");
  }

  const registry = values["sourcemap-dir"] ? SourceMapRegistry.fromDirectory(values["sourcemap-dir"]) : null;

  const samples: Samples = {};
  const launchProfiles: LaunchRunProfile[] = [];
  let appVersion: string | null = null;
  let bundleId: string | null = null;
  let host: UpdateHost | null = null;
  let log = values.log ?? null;

  if (values.app) {
    if (process.platform !== "darwin") throw new Error("--app is measured on macOS only (--log, --trace, --os-log, --cpu-prof work anywhere)");
    const app = realpathSync(values.app);
    if (!app.endsWith(".app") || !statSync(app).isDirectory()) throw new Error(`${values.app}: not an app`);
    log ??= path.join(homedir(), "Library/Logs", path.basename(app, ".app"), "desktop.log");
    if (values.launch && running(app)) throw new Error("the app is running: quit it first");
    const plist = (key: string): string => run("/usr/bin/defaults", ["read", path.join(app, "Contents/Info"), key]);
    const version = (): string => plist("CFBundleShortVersionString");
    appVersion = version();
    bundleId = plist("CFBundleIdentifier");
    host = {
      model: fact("/usr/sbin/sysctl", ["-n", "hw.model"]),
      cpu: cpus()[0]?.model ?? null,
      cores: cpus().length,
      memory_gb: Math.round(totalmem() / 2 ** 30),
      arch: process.arch,
      os_version: fact("/usr/bin/sw_vers", ["-productVersion"]),
      sip: parseSip(fact("/usr/bin/csrutil", ["status"])),
    };
    const saveArtifactsDir = values["save-artifacts"] ? path.resolve(values["save-artifacts"]) : null;
    const traceCategories = values["trace-categories"] ?? DEFAULT_STARTUP_TRACE_CATEGORIES;
    for (let i = 0; i < runs; i++) {
      await probeFiles(app, samples);
      if (values.launch) {
        const profile = await probeLaunch(app, log, samples, {
          runIndex: i + 1,
          traceStartup: Boolean(values["trace-startup"]),
          traceDurationSec,
          traceCategories,
          captureOsLog: Boolean(values["capture-os-log"]),
          saveArtifactsDir,
          registry,
        });
        launchProfiles.push(profile);
      }
    }
    if (version() !== appVersion) throw new Error("the app was updated during the run: run again");
  }

  let shipItLog: ShipItLogAnalysis | null = null;
  if (values["shipit-log"]) {
    if (!existsSync(values["shipit-log"])) throw new Error(`${values["shipit-log"]}: no such file`);
    shipItLog = parseShipItLog(readFileSync(values["shipit-log"], "utf8"));
  }

  let logReport: DesktopLogReport | null = null;
  let logWaterfalls: LoggedLaunchWaterfall[] = [];
  let waterfallSummary: DesktopWaterfallMultiRunSummary | null = null;
  if (log !== null && existsSync(log)) {
    logReport = readDesktopLog(readCombinedLog(log), values.since);
    logWaterfalls = buildDesktopLogWaterfalls(logReport, {
      openWallMs,
      rendererContentDeltaMs,
      shipItRuns: shipItLog?.runs ?? null,
    });
    waterfallSummary = summarizeWaterfalls(logWaterfalls);
  } else if (values.log) {
    throw new Error(`${values.log}: no such file`);
  }

  let startupTrace: DesktopStartupTraceAnalysis | null = null;
  if (values.trace) {
    if (!existsSync(values.trace)) throw new Error(`${values.trace}: no such file`);
    const events = readTraceEventsFromFile(values.trace);
    startupTrace = analyzeDesktopStartupTrace(events, { registry });
  }

  let osLaunchLog: MacOsLaunchLogAnalysis | null = null;
  if (values["os-log"]) {
    if (!existsSync(values["os-log"])) throw new Error(`${values["os-log"]}: no such file`);
    osLaunchLog = parseMacOsLaunchLog(readFileSync(values["os-log"], "utf8"), { openWallMs });
  }

  let cpuProfileAnalysis: CpuWindowAnalysis | null = null;
  if (values["cpu-prof"]) {
    if (!existsSync(values["cpu-prof"])) throw new Error(`${values["cpu-prof"]}: no such file`);
    const rawProfile = readJsonOrGz(values["cpu-prof"]) as CpuProfile;
    if (!rawProfile || !Array.isArray(rawProfile.nodes)) {
      throw new Error(`${values["cpu-prof"]}: not a V8 .cpuprofile (missing nodes array)`);
    }
    cpuProfileAnalysis = analyzeCpuProfile(rawProfile, { registry, top: 20 });
  }

  const metrics = Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, summarize(v)])) as Record<string, SampleSummary>;
  const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  const report = {
    tool: "raft-perf desktop-update",
    schema: DESKTOP_UPDATE_SCHEMA,
    tool_version: packageJson.version,
    taken_at: new Date().toISOString(),
    run_id: randomUUID(),
    cohort_key: host ? cohortKey(host) : null,
    host,
    app: values.app ? { name: path.basename(values.app, ".app"), version: appVersion, bundle_id: bundleId } : null,
    bench: values.app ? { runs, cold_method: "fresh_copy", metrics } : null,
    recent_log_update: logReport
      ? { summary: summarizeDesktopLog(logReport), waterfalls: logWaterfalls, ...(waterfallSummary ? { waterfall_summary: waterfallSummary } : {}), ...logReport }
      : null,
    ...(launchProfiles.length > 0 ? { launch_profiles: launchProfiles } : {}),
    ...(startupTrace ? { startup_trace: startupTrace } : {}),
    ...(osLaunchLog ? { os_launch_log: osLaunchLog } : {}),
    ...(shipItLog ? { shipit_log: { summary: summarizeShipItRuns(shipItLog.runs), ...shipItLog } } : {}),
    ...(cpuProfileAnalysis ? { cpu_profile: cpuProfileAnalysis } : {}),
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

  const show = (name: string, s: SampleSummary | null): string => (s ? `  ${name}: median ${s.median} (${s.min}–${s.max}, n=${s.n})\n` : "");
  const header = report.app ? `${report.app.name} ${String(appVersion)} on ${String(report.cohort_key)}` : "offline analysis";
  process.stderr.write(`raft-perf desktop-update: ${header}\n`);
  for (const [k, v] of Object.entries(metrics)) process.stderr.write(show(k, v));
  if (report.recent_log_update) {
    const s = report.recent_log_update.summary;
    process.stderr.write(
      show("patch bytes", s.patchBytes) +
        show("patch download ms", s.patchDownloadMs) +
        show("patch build ms", s.patchBuildMs) +
        show("staging ms", s.prestageMs) +
        show("click → new version ms", s.clickToRelaunchMs) +
        show("quit → new version ms", s.quitToRelaunchMs),
    );
    const latestW = logWaterfalls.at(-1);
    if (latestW) process.stderr.write(formatWaterfallStderr(latestW.isUpdateRelaunch ? "latest update relaunch" : "latest logged launch", latestW.waterfall));
    if (waterfallSummary && waterfallSummary.runs >= 2) {
      process.stderr.write(`  waterfall_summary (${waterfallSummary.scope}, n=${waterfallSummary.runs}):\n`);
      process.stderr.write(show("  total ms", waterfallSummary.totalMs));
      process.stderr.write(show("  unattributed gap ms", waterfallSummary.unattributedGapMs));
      for (const [stageId, stageSummary] of Object.entries(waterfallSummary.stages)) {
        process.stderr.write(show(`  ${stageId}`, stageSummary));
      }
    }
  }
  const latestLaunchProfile = launchProfiles.at(-1);
  if (latestLaunchProfile) {
    process.stderr.write(formatWaterfallStderr(`live launch #${latestLaunchProfile.run}`, latestLaunchProfile.waterfall));
    if (latestLaunchProfile.startup_trace) process.stderr.write(formatTraceStderr(latestLaunchProfile.startup_trace));
    if (latestLaunchProfile.os_launch_log) process.stderr.write(formatOsLogStderr(latestLaunchProfile.os_launch_log));
  }
  if (startupTrace) process.stderr.write(formatTraceStderr(startupTrace));
  if (osLaunchLog) process.stderr.write(formatOsLogStderr(osLaunchLog));
  if (shipItLog) {
    const ss = summarizeShipItRuns(shipItLog.runs);
    process.stderr.write(`  shipit_log: ${shipItLog.runs.length} runs (${shipItLog.succeededRuns} ok, ${shipItLog.failedRuns} failed)\n`);
    process.stderr.write(
      show("  shipit install ms", ss.installMs) +
        show("  shipit wait-for-launch ms", ss.waitForLaunchShipItMs) +
        show("  shipit launch ms", ss.launchMs) +
        show("  shipit relaunch ms", ss.relaunchMs) +
        show("  shipit total ms (active)", ss.totalMs) +
        show("  shipit pre-click wait ms", ss.detectToInstallMs),
    );
  }
  if (cpuProfileAnalysis) {
    const top = cpuProfileAnalysis.topSelf[0];
    process.stderr.write(
      `  cpu_profile: active=${cpuProfileAnalysis.activeMs} ms, gc=${cpuProfileAnalysis.gcMs} ms, idle=${cpuProfileAnalysis.idleMs} ms` +
        `${top ? ` | top_self=${top.functionName} (${top.source}${top.line ? `:${top.line}` : ""}) ${top.selfMs}ms` : ""}\n`,
    );
  }
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`raft-perf desktop-update: ${(error as Error).message}\n`);
    process.exitCode = 2;
  },
);
