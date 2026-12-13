import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { defaultDesktopLogPath, inferAppName, inferChannel, resolveWatermarkPath } from "./desktopStartup";
import { analyzeDesktopStartupTrace, type RawChromeTraceEvent } from "./desktopStartupTrace";
import {
  DESKTOP_STARTUP_SCHEMA,
  buildDesktopLogWaterfalls,
  cohortKey,
  readDesktopLog,
  summarizeDesktopStartupMetrics,
  summarizeDistribution,
  underThresholdPct,
} from "./desktopUpdateMetrics";
import { parseWatermarkFile } from "./watermarks";

const PERF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(PERF_ROOT, "bin", "raft-perf.mjs");

const rec = (ts: string, event: string, fields: Record<string, unknown> = {}): string =>
  JSON.stringify({ ts, level: "info", event, ...fields });

describe("desktopStartup helpers", () => {
  it("computes p50, p90, min, max and <1s pass rate accurately", () => {
    const dist = summarizeDistribution([820, 910, 950, 990, 1050, 1100, 1200, 1300, 1450, 2200]);
    expect(dist).toEqual({
      n: 10,
      p50: 1075,
      p90: 1450,
      min: 820,
      max: 2200,
      samples: [820, 910, 950, 990, 1050, 1100, 1200, 1300, 1450, 2200],
    });
    expect(underThresholdPct([820, 910, 999.9, 1000, 1250], 1000)).toBe(60);
    expect(summarizeDistribution([])).toBeNull();
    expect(underThresholdPct([])).toBeNull();
  });

  it("resolves default desktop.log paths and cohort keys across macOS, Windows, and Linux", () => {
    expect(inferAppName("/Applications/Raft Desktop Canary.app", "darwin")).toBe("Raft Desktop Canary");
    expect(inferAppName("C:\\Users\\qa\\AppData\\Local\\Programs\\Raft Desktop Canary\\Raft Desktop Canary.exe", "win32")).toBe(
      "Raft Desktop Canary",
    );
    expect(defaultDesktopLogPath("Raft Desktop Canary", "darwin", {}, "/Users/qa")).toBe(
      "/Users/qa/Library/Logs/Raft Desktop Canary/desktop.log",
    );
    expect(defaultDesktopLogPath("Raft Desktop", "win32", { APPDATA: "C:\\Users\\qa\\AppData\\Roaming" }, "C:\\Users\\qa")).toBe(
      "C:\\Users\\qa\\AppData\\Roaming\\@botiverse\\raft-desktop-electron\\logs\\desktop.log",
    );
    expect(defaultDesktopLogPath("Raft Desktop Canary", "win32", { APPDATA: "C:\\Users\\qa\\AppData\\Roaming" }, "C:\\Users\\qa")).toBe(
      "C:\\Users\\qa\\AppData\\Roaming\\raft-desktop-canary\\logs\\desktop.log",
    );
    expect(defaultDesktopLogPath("Raft Desktop Preview", "win32", { APPDATA: "C:\\Users\\qa\\AppData\\Roaming" }, "C:\\Users\\qa")).toBe(
      "C:\\Users\\qa\\AppData\\Roaming\\raft-desktop-preview\\logs\\desktop.log",
    );
    expect(defaultDesktopLogPath("Raft Desktop", "linux", {}, "/home/qa")).toBe(
      "/home/qa/.config/@botiverse/raft-desktop-electron/logs/desktop.log",
    );
    expect(inferChannel("1.50.0-canary.1052", "Raft Desktop Canary")).toBe("canary");
    expect(inferChannel("1.50.0", "Raft Desktop")).toBe("stable");
    expect(
      cohortKey({
        platform: "win32",
        model: "Surface Laptop",
        cpu: "AMD Ryzen",
        cores: 16,
        memory_gb: 32,
        arch: "x64",
        os_version: "10.0.22631",
        sip: "n/a",
      }),
    ).toBe("win32|x64|Surface Laptop|10.0.22631");
  });

  it("ships valid starter Desktop watermark files for macOS and Windows and resolves relative paths from either package or repo root", () => {
    for (const file of ["raft-desktop-darwin.json", "raft-desktop-darwin-update.json", "raft-desktop-win32.json"]) {
      const fullPath = path.join(PERF_ROOT, "watermarks", file);
      const parsed = parseWatermarkFile(JSON.parse(readFileSync(fullPath, "utf8")), file);
      expect(parsed.page?.project).toBe("raft-desktop");
      expect(Object.keys(parsed.marks).length).toBeGreaterThan(0);
      expect(resolveWatermarkPath(`watermarks/${file}`)).toBe(fullPath);
      expect(resolveWatermarkPath(`packages/perf/watermarks/${file}`)).toBe(fullPath);
    }
  });
});

describe("desktopStartup cross-platform log parsing & bucket separation", () => {
  it("separates macOS routine cold starts, post-update self-swap relaunches, and first installs with exact milestones", () => {
    const macLog = [
      // 1) First install launch
      rec("2026-12-03T01:00:00.000Z", "main.start", { version: "1.50.0-canary.1050", platform: "darwin", arch: "arm64", launchAfter: "install", sinceLastLaunch: "none" }),
      rec("2026-12-03T01:00:02.000Z", "startup.summary", {
        complete: true,
        preMainJsMs: 420,
        launchAfter: "install",
        marks: { "app-ready": 80, "window-visible": 520, "did-finish-load": 600, "workspace-ready": 1100, "content-ready": 1480 },
        maxLongTaskMs: 185,
      }),
      // 2) Routine cold start #1 (< 1s!)
      rec("2026-12-03T02:00:00.000Z", "main.start", { version: "1.50.0-canary.1050", platform: "darwin", arch: "arm64", launchAfter: "same_version", sinceLastLaunch: "lt_1h" }),
      rec("2026-12-03T02:00:01.000Z", "startup.summary", {
        complete: true,
        preMainJsMs: 240,
        launchAfter: "same_version",
        marks: { "app-ready": 60, "window-visible": 380, "did-finish-load": 430, "workspace-ready": 620, "content-ready": 720 },
        maxLongTaskMs: 112,
      }),
      // 3) Routine cold start #2 (>= 1s)
      rec("2026-12-03T03:00:00.000Z", "main.start", { version: "1.50.0-canary.1050", platform: "darwin", arch: "arm64", launchAfter: "same_version", sinceLastLaunch: "lt_1h" }),
      rec("2026-12-03T03:00:01.500Z", "startup.summary", {
        complete: true,
        preMainJsMs: 260,
        launchAfter: "same_version",
        marks: { "app-ready": 70, "window-visible": 440, "did-finish-load": 500, "workspace-ready": 790, "content-ready": 940 },
        maxLongTaskMs: 140,
      }),
      // 4) Mac self-swap update relaunch (1050 -> 1052)
      rec("2026-12-03T04:00:00.000Z", "main.start", { version: "1.50.0-canary.1052", platform: "darwin", arch: "arm64", launchAfter: "update", sinceLastLaunch: "lt_1m" }),
      rec("2026-12-03T04:00:00.100Z", "update.relaunched", { from: "1.50.0-canary.1050", to: "1.50.0-canary.1052", clickToRelaunchMs: 1850, quitToRelaunchMs: 1700 }),
      rec("2026-12-03T04:00:00.120Z", "update.swap_result", {
        platform: "darwin",
        attempt_id: "0123456789abcdef",
        from: "1.50.0-canary.1050",
        to: "1.50.0-canary.1052",
        outcome: "swapped",
        verify_ms: 120,
        exit_wait_ms: 90,
        swap_ms: 210,
        post_verify_ms: 480,
        quit_to_new_ms: 1200,
        new_ready_ms: 420,
      }),
      rec("2026-12-03T04:00:02.000Z", "startup.summary", {
        complete: true,
        preMainJsMs: 280,
        launchAfter: "update",
        marks: { "app-ready": 75, "window-visible": 425, "did-finish-load": 490, "workspace-ready": 760, "content-ready": 960 },
        maxLongTaskMs: 160,
      }),
    ].join("\n");

    const parsed = readDesktopLog(macLog);
    expect(parsed.platform).toBe("darwin");
    expect(parsed.arch).toBe("arm64");
    expect(parsed.swapResults).toHaveLength(1);

    const waterfalls = buildDesktopLogWaterfalls(parsed);
    expect(waterfalls).toHaveLength(4);
    expect(waterfalls.map((w) => w.launchKind)).toEqual(["first_install", "routine_cold", "routine_cold", "post_update_first"]);

    // Verify Mac self-swap stages attributed inside the update relaunch waterfall
    const updateWf = waterfalls[3]!.waterfall;
    expect(updateWf.stages.find((s) => s.id === "swap_exit_wait")?.durationMs).toBe(90);
    expect(updateWf.stages.find((s) => s.id === "old_exit_to_swap")?.durationMs).toBe(210);
    expect(updateWf.stages.find((s) => s.id === "swap_post_verify")?.durationMs).toBe(480);
    expect(updateWf.milestones.clickToWindowVisibleMs).toBe(2200); // 1850 - 75 + 425 = 2200
    expect(updateWf.milestones.clickToContentMs).toBe(2735); // 1850 - 75 + 960 = 2735

    const summary = summarizeDesktopStartupMetrics(waterfalls);
    expect(summary.buckets.cold_first_install.runs).toBe(1);
    expect(summary.buckets.cold_routine.runs).toBe(2);
    // Routine #1: 240+720 = 960 ms (<1s); Routine #2: 260+940 = 1200 ms (>=1s) -> 50% under 1s!
    expect(summary.buckets.cold_routine.open_to_content_ms?.p50).toBe(1080);
    expect(summary.buckets.cold_routine.open_to_content_ms?.p90).toBe(1200);
    expect(summary.buckets.cold_routine.under_1s_pct).toBe(50);
    expect(summary.buckets.cold_routine.process_to_window_ms?.p50).toBe(660); // (620 + 700)/2
    expect(summary.buckets.cold_routine.main_thread_max_block_ms?.p50).toBe(126); // (112 + 140)/2

    // Post-update bucket is completely isolated from routine cold starts
    expect(summary.buckets.cold_post_update.runs).toBe(1);
    expect(summary.buckets.update_relaunch.runs).toBe(1);
    expect(summary.buckets.update_relaunch.click_to_content_ms?.p50).toBe(2735);
    expect(summary.buckets.update_relaunch.click_to_window_ms?.p50).toBe(2200);
    expect(summary.buckets.update_relaunch.swap_ms?.p50).toBe(210);
    expect(summary.buckets.update_relaunch.post_verify_ms?.p50).toBe(480);
    expect(summary.metrics["cold_routine.under_1s_pct"]).toBe(50);
    expect(summary.metrics["update_relaunch.click_to_content_p50_ms"]).toBe(2735);
  });

  it("parses Windows swap logs, separates Defender post-update overhead, and enriches trailing startup.content", () => {
    const winLog = [
      // Post-update first launch slowed by Windows Defender
      rec("2026-12-03T05:00:00.000Z", "main.start", { version: "1.50.0", platform: "win32", arch: "x64", launchAfter: "update" }),
      rec("2026-12-03T05:00:00.300Z", "update.relaunched", { from: "1.47.0", to: "1.50.0", clickToRelaunchMs: 2600, quitToRelaunchMs: 2400 }),
      rec("2026-12-03T05:00:00.310Z", "update.swap_result", {
        attempt_id: "fedcba9876543210",
        from: "1.47.0",
        to: "1.50.0",
        outcome: "swapped",
        rename_wait_ms: 340,
        rename_retries: 2,
        quit_to_new_ms: 950,
        new_ready_ms: 820,
      }),
      rec("2026-12-03T05:00:03.000Z", "startup.summary", {
        complete: true,
        preMainJsMs: 1120,
        marks: { "app-ready": 210, "window-visible": 1150, "did-finish-load": 1320, "workspace-ready": 2100 },
      }),
      // Trailing startup.content emitted right after startup.summary
      rec("2026-12-03T05:00:03.400Z", "startup.content", { ms: 2480, maxLongTaskMs: 310, longTaskCount: 3, totalBlockingTimeMs: 420 }),
      // Routine cold start on Windows (Defender already scanned)
      rec("2026-12-03T05:05:00.000Z", "main.start", { version: "1.50.0", platform: "win32", arch: "x64", launchAfter: "same_version" }),
      rec("2026-12-03T05:05:02.000Z", "startup.summary", {
        complete: true,
        preMainJsMs: 450,
        marks: { "app-ready": 150, "window-visible": 720, "did-finish-load": 860, "workspace-ready": 1250 },
      }),
      rec("2026-12-03T05:05:02.300Z", "startup.content", { ms: 1520, maxLongTaskMs: 195 }),
    ].join("\n");

    const parsed = readDesktopLog(winLog);
    expect(parsed.platform).toBe("win32");
    expect(parsed.arch).toBe("x64");
    expect(parsed.launches[0]?.marks["content-ready"]).toBe(2480);
    expect(parsed.launches[0]?.maxLongTaskMs).toBe(310);

    const waterfalls = buildDesktopLogWaterfalls(parsed);
    const summary = summarizeDesktopStartupMetrics(waterfalls);

    expect(summary.buckets.cold_post_update.runs).toBe(1);
    expect(summary.buckets.cold_post_update.open_to_content_ms?.p50).toBe(3600); // 1120 + 2480
    expect(summary.buckets.cold_routine.runs).toBe(1);
    expect(summary.buckets.cold_routine.process_to_window_ms?.p50).toBe(1170); // 450 + 720
    expect(summary.buckets.cold_routine.open_to_content_ms?.p50).toBe(1970); // 450 + 1520
    expect(summary.buckets.cold_routine.main_thread_max_block_ms?.p50).toBe(195);
    expect(summary.buckets.update_relaunch.rename_wait_ms?.p50).toBe(340);
    expect(waterfalls[0]!.waterfall.stages.find((s) => s.id === "swap_rename_wait")?.durationMs).toBe(340);
  });

  it("separates self-swap vs ShipIt in mixed 5v5 logs and ignores content-ready past the 60 s boot window", () => {
    const mixedLog = [
      // Swap round
      rec("2026-12-03T06:00:00.000Z", "main.start", { version: "1.50.0-canary.1052", platform: "darwin", arch: "arm64", launchAfter: "update" }),
      rec("2026-12-03T06:00:00.100Z", "update.relaunched", { from: "1.50.0-canary.1050", to: "1.50.0-canary.1052", clickToRelaunchMs: 2722, quitToRelaunchMs: 2650 }),
      rec("2026-12-03T06:00:00.110Z", "update.swap_result", { platform: "darwin", attempt_id: "aaaaaaaaaaaaaaaa", from: "1.50.0-canary.1050", to: "1.50.0-canary.1052", outcome: "swapped", exit_wait_ms: 80, swap_ms: 0, post_verify_ms: 598 }),
      rec("2026-12-03T06:00:02.000Z", "startup.summary", { complete: false, preMainJsMs: 1300, marks: { "app-ready": 70, "window-visible": 460 } }),
      // ShipIt round (no swap_result)
      rec("2026-12-03T06:03:00.000Z", "main.start", { version: "1.50.0-canary.1052", platform: "darwin", arch: "arm64", launchAfter: "update" }),
      rec("2026-12-03T06:03:00.100Z", "update.relaunched", { from: "1.50.0-canary.1050", to: "1.50.0-canary.1052", clickToRelaunchMs: 5200, quitToRelaunchMs: 5150 }),
      rec("2026-12-03T06:03:02.000Z", "startup.summary", { complete: false, preMainJsMs: 1400, marks: { "app-ready": 70, "window-visible": 555 } }),
      // Signed-out routine launch where user signs in 5 minutes later (300_000 ms) — must NOT skew open_to_content_ms p90
      rec("2026-12-03T06:10:00.000Z", "main.start", { version: "1.50.0-canary.1052", platform: "darwin", arch: "arm64", launchAfter: "same_version" }),
      rec("2026-12-03T06:11:00.000Z", "startup.summary", { complete: false, preMainJsMs: 120, marks: { "app-ready": 60, "window-visible": 420 } }),
      rec("2026-12-03T06:15:00.000Z", "startup.content", { ms: 300_000, maxLongTaskMs: 900 }),
    ].join("\n");

    const parsed = readDesktopLog(mixedLog);
    const waterfalls = buildDesktopLogWaterfalls(parsed);
    const summary = summarizeDesktopStartupMetrics(waterfalls);

    expect(summary.buckets.update_relaunch_swap.runs).toBe(1);
    expect(summary.buckets.update_relaunch_swap.click_to_window_ms?.p50).toBe(3112); // 2722 - 70 + 460
    expect(summary.buckets.update_relaunch_shipit.runs).toBe(1);
    expect(summary.buckets.update_relaunch_shipit.click_to_window_ms?.p50).toBe(5685); // 5200 - 70 + 555
    expect(summary.metrics["update_relaunch_swap.click_to_window_p50_ms"]).toBe(3112);
    expect(summary.metrics["update_relaunch_shipit.click_to_window_p50_ms"]).toBe(5685);

    const swapOnly = summarizeDesktopStartupMetrics(waterfalls, { updatePath: "swap" });
    expect(swapOnly.buckets.update_relaunch.runs).toBe(1);
    expect(swapOnly.buckets.update_relaunch.click_to_window_ms?.p50).toBe(3112);

    // Late 300_000 ms content-ready after 60 s boot window must be ignored
    expect(summary.buckets.cold_routine.runs).toBe(1);
    expect(summary.buckets.cold_routine.open_to_content_ms).toBeNull();
    expect(summary.buckets.cold_routine.main_thread_max_block_ms).toBeNull();
  });

  it("extracts main-thread maxTaskMs and longTaskCount from Chromium --trace-startup for older builds", () => {
    const traceEvents: RawChromeTraceEvent[] = [
      { ph: "M", pid: 20, tid: 1, ts: 0, name: "process_name", args: { name: "Renderer" } },
      { ph: "M", pid: 20, tid: 1, ts: 0, name: "thread_name", args: { name: "CrRendererMain" } },
      { ph: "X", pid: 20, tid: 1, ts: 100_000, dur: 180_000, cat: "toplevel", name: "ThreadControllerImpl::RunTask" },
      { ph: "X", pid: 20, tid: 1, ts: 110_000, dur: 150_000, cat: "v8.execute", name: "V8.Execute" },
      { ph: "X", pid: 20, tid: 1, ts: 350_000, dur: 80_000, cat: "toplevel", name: "ThreadControllerImpl::RunTask" },
      { ph: "X", pid: 20, tid: 1, ts: 500_000, dur: 20_000, cat: "toplevel", name: "ThreadControllerImpl::RunTask" },
    ];
    const analysis = analyzeDesktopStartupTrace(traceEvents);
    const renderer = analysis.processes.find((p) => p.role === "renderer");
    expect(renderer?.mainThread?.maxTaskMs).toBe(180);
    expect(renderer?.mainThread?.longTaskCount).toBe(2);
    expect(renderer?.mainThread?.totalBlockingTimeMs).toBe(160); // (180-50) + (80-50)
  });

  it("does not let a 0 renderer maxLongTaskMs shadow positive Chromium --trace-startup long tasks", () => {
    const log = [
      rec("2026-12-03T07:36:00.000Z", "main.start", { version: "1.50.0-canary.1054", platform: "darwin", arch: "arm64", launchAfter: "same_version" }),
      rec("2026-12-03T07:36:00.800Z", "startup.summary", {
        complete: true,
        preMainJsMs: 210,
        marks: { "app-ready": 60, "window-visible": 400, "did-finish-load": 460, "workspace-ready": 520, "content-ready": 530 },
      }),
      rec("2026-12-03T07:36:00.810Z", "startup.content", { ms: 530, maxLongTaskMs: 0, longTaskCount: 0, totalBlockingTimeMs: 0 }),
      rec("2026-12-03T07:37:00.000Z", "main.start", { version: "1.50.0-canary.1054", platform: "darwin", arch: "arm64", launchAfter: "same_version" }),
      rec("2026-12-03T07:37:00.800Z", "startup.summary", {
        complete: true,
        preMainJsMs: 215,
        marks: { "app-ready": 62, "window-visible": 405, "did-finish-load": 465, "workspace-ready": 525, "content-ready": 535 },
      }),
      rec("2026-12-03T07:37:00.810Z", "startup.content", { ms: 535, maxLongTaskMs: 210, longTaskCount: 2, totalBlockingTimeMs: 220 }),
    ].join("\n");

    const waterfalls = buildDesktopLogWaterfalls(readDesktopLog(log));
    const summary = summarizeDesktopStartupMetrics(waterfalls, { traceMaxTaskByRun: [179.3, 184.6] });

    expect(summary.buckets.cold_routine.main_thread_max_block_ms?.min).toBe(179.3);
    expect(summary.buckets.cold_routine.main_thread_max_block_ms?.max).toBe(210);
    expect(summary.metrics["cold_routine.main_thread_max_block_p50_ms"]).toBe(194.7);
  });
});

describe("raft-perf desktop-startup CLI & check integration", () => {
  it("runs offline over a macOS log, writes schema v1 JSON, gates via --watermarks and raft-perf check, and refuses cross-OS comparison", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "raft-perf-desktop-startup-cli-"));
    try {
      const logPath = path.join(dir, "desktop.log");
      const reportPath = path.join(dir, "report.json");
      writeFileSync(
        logPath,
        [
          rec("2026-12-03T06:00:00.000Z", "main.start", { version: "1.50.0-canary.1052", platform: "darwin", arch: "arm64", launchAfter: "same_version" }),
          rec("2026-12-03T06:00:01.000Z", "startup.summary", {
            complete: true,
            preMainJsMs: 240,
            marks: { "app-ready": 60, "window-visible": 420, "did-finish-load": 480, "workspace-ready": 680, "content-ready": 740 },
            maxLongTaskMs: 110,
          }),
          rec("2026-12-03T06:02:00.000Z", "main.start", { version: "1.50.0-canary.1052", platform: "darwin", arch: "arm64", launchAfter: "same_version" }),
          rec("2026-12-03T06:02:01.000Z", "startup.summary", {
            complete: true,
            preMainJsMs: 250,
            marks: { "app-ready": 65, "window-visible": 430, "did-finish-load": 490, "workspace-ready": 700, "content-ready": 740 },
            maxLongTaskMs: 120,
          }),
        ].join("\n"),
      );

      const macWatermarks = path.join(PERF_ROOT, "watermarks", "raft-desktop-darwin.json");
      const winWatermarks = path.join(PERF_ROOT, "watermarks", "raft-desktop-win32.json");

      const stdout = execFileSync(
        process.execPath,
        [BIN, "desktop-startup", "--log", logPath, "--watermarks", macWatermarks, "--out", reportPath],
        { encoding: "utf8" },
      );
      const report = JSON.parse(stdout) as {
        schema: string;
        page: { project: string; platform: string; arch: string };
        metrics: Record<string, number | null>;
        watermark_check: { ok: boolean; checked: number };
      };
      expect(report.schema).toBe(DESKTOP_STARTUP_SCHEMA);
      expect(report.page).toEqual({ project: "raft-desktop", platform: "darwin", arch: "arm64" });
      expect(report.metrics["cold_routine.open_to_content_p50_ms"]).toBe(985);
      expect(report.metrics["cold_routine.under_1s_pct"]).toBe(100);
      expect(report.watermark_check.ok).toBe(true);
      expect(report.watermark_check.checked).toBe(5);

      // Piping the report directly into `raft-perf check` passes on macOS watermarks
      const checkOut = execFileSync(process.execPath, [BIN, "check", "--values", reportPath, "--watermarks", macWatermarks], { encoding: "utf8" });
      expect(JSON.parse(checkOut).ok).toBe(true);

      // Cross-OS comparison (macOS report vs Windows watermarks) MUST fail with exit code 2
      let crossStatus = 0;
      try {
        execFileSync(process.execPath, [BIN, "check", "--values", reportPath, "--watermarks", winWatermarks], { encoding: "utf8", stdio: "pipe" });
      } catch (err) {
        crossStatus = (err as { status?: number }).status ?? 0;
      }
      expect(crossStatus).toBe(2);

      // Strict floor watermark (`under_1s_pct >= 100`) fails with exit code 1 when a launch breaches 1s
      const strictWf = path.join(dir, "strict.json");
      writeFileSync(
        strictWf,
        JSON.stringify({
          page: { project: "raft-desktop", platform: "darwin" },
          marks: {
            "cold_routine.open_to_content_p50_ms": { max: 900 },
            "cold_routine.under_1s_pct": { min: 100 },
          },
        }),
      );
      let breachStatus = 0;
      try {
        execFileSync(process.execPath, [BIN, "desktop-startup", "--log", logPath, "--watermarks", strictWf], { encoding: "utf8", stdio: "pipe" });
      } catch (err) {
        breachStatus = (err as { status?: number }).status ?? 0;
      }
      expect(breachStatus).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
