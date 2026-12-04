import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  analyzeDesktopStartupTrace,
  buildDesktopStartupWaterfall,
  buildElectronTraceStartupArgs,
  extractChromeTraceEvents,
  looksLikeJsonTrace,
  parseMacOsLaunchLog,
  type RawChromeTraceEvent,
} from "./desktopStartupTrace";

const BIN = fileURLToPath(new URL("../bin/raft-perf.mjs", import.meta.url));

describe("buildDesktopStartupWaterfall", () => {
  it("builds a time-conservative 6-stage waterfall with zero unattributed gap when full anchors exist", () => {
    const openWallMs = 1_700_000_000_000;
    const w = buildDesktopStartupWaterfall({
      openWallMs,
      processCreatedWallMs: openWallMs + 140,
      preMainJsMs: 260,
      launchReadyMs: 650,
      marks: {
        "app-ready": 250,
        "window-visible": 420,
        "did-finish-load": 590,
        "renderer-mounted": 830,
        "session-authenticated": 1100,
        "workspace-ready": 1520,
      },
    });

    expect(w.zeroAnchor).toBe("open");
    expect(w.terminalMilestone).toBe("workspace-ready");
    expect(w.totalMs).toBe(1920);
    expect(w.attributedMs).toBe(1920);
    expect(w.unattributedGapMs).toBe(0);
    expect(w.gapAlert).toBe(false);
    expect(w.blindSpots).toEqual([]);
    expect(w.summary).toEqual({
      clickToOldExitMs: null,
      oldExitToProcessCreatedMs: null,
      openToProcessCreatedMs: 140,
      processCreatedToMainJsMs: 260,
      mainJsToAppReadyMs: 250,
      appReadyToWindowVisibleMs: 170,
      windowVisibleToDidFinishLoadMs: 170,
      mainJsToWorkspaceReadyMs: 1520,
    });
    expect(w.largestStage?.id).toBe("session_authenticated_to_workspace_ready");
    expect(w.largestStage?.durationMs).toBe(420);
  });

  it("flags an unattributed pre-main-JS black box when relaunch log lacks process.getCreationTime()", () => {
    const w = buildDesktopStartupWaterfall({
      clickToRelaunchMs: 6200,
      quitToRelaunchMs: 6000,
      marks: {
        "app-ready": 300,
        "window-visible": 550,
        "workspace-ready": 1400,
      },
    });

    expect(w.zeroAnchor).toBe("click");
    expect(w.totalMs).toBe(7300); // 200 click->quit + 5700 quit->main_js + 1400 main_js->workspace-ready
    expect(w.unattributedGapMs).toBe(5700);
    expect(w.gapAlert).toBe(true);
    expect(w.largestStage).toMatchObject({ id: "old_exit_to_main_js", durationMs: 5700, attributed: false });
    expect(w.blindSpots.some((b) => b.includes("5700 ms"))).toBe(true);
  });

  it("handles non-monotonic milestone order (did-finish-load before window-visible) without negative durations", () => {
    const w = buildDesktopStartupWaterfall({
      marks: {
        "app-ready": 200,
        "did-finish-load": 380,
        "window-visible": 450,
        "workspace-ready": 900,
      },
    });

    expect(w.zeroAnchor).toBe("main_js_entry");
    expect(w.totalMs).toBe(900);
    expect(w.unattributedGapMs).toBe(0);
    expect(w.stages.map((s) => [s.id, s.durationMs])).toEqual([
      ["main_js_entry_to_app_ready", 200],
      ["app_ready_to_did_finish_load", 180],
      ["did_finish_load_to_window_visible", 70],
      ["window_visible_to_workspace_ready", 450],
    ]);
    expect(w.stages.every((s) => s.durationMs >= 0)).toBe(true);
  });
});

describe("analyzeDesktopStartupTrace", () => {
  it("attributes Browser + Renderer + GPU spans with exact self-time, B/E pairing, marks, and embedded V8 CPU profiles", () => {
    const t0 = 1_000_000; // 1.0 s in us
    const events: RawChromeTraceEvent[] = [
      // Process & thread metadata
      { ph: "M", name: "process_name", pid: 100, tid: 0, ts: 0, args: { name: "Browser" } },
      { ph: "M", name: "thread_name", pid: 100, tid: 1, ts: 0, args: { name: "CrBrowserMain" } },
      { ph: "M", name: "process_name", pid: 200, tid: 0, ts: 0, args: { name: "Renderer" } },
      { ph: "M", name: "thread_name", pid: 200, tid: 2, ts: 0, args: { name: "CrRendererMain" } },
      { ph: "M", name: "process_name", pid: 300, tid: 0, ts: 0, args: { name: "GPU Process" } },
      { ph: "M", name: "thread_name", pid: 300, tid: 3, ts: 0, args: { name: "CrGpuMain" } },

      // Browser main thread: RunTask (200 ms) wrapping V8.Execute (120 ms) + Mojo IPC (50 ms)
      { ph: "X", name: "ThreadControllerImpl::RunTask", cat: "toplevel", pid: 100, tid: 1, ts: t0, dur: 200_000 },
      { ph: "X", name: "V8.Execute", cat: "v8", pid: 100, tid: 1, ts: t0 + 10_000, dur: 120_000, args: { fileName: "main-app.js" } },
      { ph: "B", name: "Connector::DispatchMessage", cat: "mojom", pid: 100, tid: 1, ts: t0 + 140_000, args: { interface_name: "blink.mojom.Frame" } },
      { ph: "E", name: "Connector::DispatchMessage", cat: "mojom", pid: 100, tid: 1, ts: t0 + 190_000 },

      // Renderer starts 350 ms after Browser: compile (80 ms), execute (160 ms) containing Layout (40 ms) + GC (20 ms)
      { ph: "I", name: "navigationStart", cat: "blink.user_timing", pid: 200, tid: 2, ts: t0 + 350_000 },
      { ph: "X", name: "v8.compileModule", cat: "v8", pid: 200, tid: 2, ts: t0 + 400_000, dur: 80_000, args: { data: { url: "app://raft/assets/index-abc123.js" } } },
      { ph: "X", name: "EvaluateModule", cat: "v8.execute", pid: 200, tid: 2, ts: t0 + 490_000, dur: 160_000, args: { data: { url: "app://raft/assets/index-abc123.js" } } },
      { ph: "X", name: "Layout", cat: "blink", pid: 200, tid: 2, ts: t0 + 520_000, dur: 40_000 },
      { ph: "X", name: "MinorGC", cat: "v8", pid: 200, tid: 2, ts: t0 + 570_000, dur: 20_000 },
      { ph: "I", name: "firstContentfulPaint", cat: "loading", pid: 200, tid: 2, ts: t0 + 680_000 },

      // GPU process
      { ph: "X", name: "GpuInit", cat: "gpu", pid: 300, tid: 3, ts: t0 + 100_000, dur: 60_000 },

      // Embedded V8 CPU profile on Renderer main thread using Chromium `parent` links
      { ph: "P", name: "Profile", cat: "disabled-by-default-v8.cpu_profiler", id: "0x1", pid: 200, tid: 2, ts: t0 + 400_000, args: { data: { startTime: t0 + 400_000 } } },
      {
        ph: "P",
        name: "ProfileChunk",
        cat: "disabled-by-default-v8.cpu_profiler",
        id: "0x1",
        pid: 200,
        tid: 2,
        ts: t0 + 650_000,
        args: {
          data: {
            cpuProfile: {
              nodes: [
                { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1, columnNumber: -1 } },
                { id: 2, parent: 1, callFrame: { functionName: "bootApp", url: "app://raft/assets/index-abc123.js", lineNumber: 10, columnNumber: 2 } },
                { id: 3, parent: 2, callFrame: { functionName: "hydrateStores", url: "app://raft/assets/index-abc123.js", lineNumber: 42, columnNumber: 4 } },
              ],
              samples: [2, 3, 3],
            },
            timeDeltas: [10_000, 30_000, 50_000],
          },
        },
      },
    ];

    const res = analyzeDesktopStartupTrace(events);
    expect(res.processCount).toBe(3);
    expect(res.browserToRendererSpawnMs).toBe(350);
    expect(res.rendererSpawnToFirstV8Ms).toBe(50);
    expect(res.marks.map((m) => [m.name, m.atMs])).toEqual([
      ["navigationStart", 350],
      ["firstContentfulPaint", 680],
    ]);

    const browser = res.processes.find((p) => p.role === "browser")!;
    expect(browser.mainThread?.breakdown).toEqual({
      v8CompileMs: 0,
      v8ExecuteMs: 120,
      ipcMojoMs: 50,
      blinkStyleLayoutMs: 0,
      paintCompositeMs: 0,
      gcMs: 0,
      networkLoadingMs: 0,
      otherMs: 30, // 200 - 120 - 50
      totalBusyMs: 200,
    });

    const renderer = res.processes.find((p) => p.role === "renderer")!;
    expect(renderer.mainThread?.breakdown).toEqual({
      v8CompileMs: 80,
      v8ExecuteMs: 100, // 160 - 40 Layout - 20 GC
      ipcMojoMs: 0,
      blinkStyleLayoutMs: 40,
      paintCompositeMs: 0,
      gcMs: 20,
      networkLoadingMs: 0,
      otherMs: 0,
      totalBusyMs: 240,
    });

    // Embedded CPU profile must reconstruct inclusive parent -> child stacks
    const cpu = renderer.mainThread?.cpuProfile;
    expect(cpu).not.toBeNull();
    expect(cpu!.activeMs).toBe(80); // sample spans: [410k..440k]=30ms (bootApp) + [440k..490k]=50ms (hydrateStores)
    expect(cpu!.topSelf[0]?.functionName).toBe("hydrateStores");
    expect(cpu!.topTotal.find((h) => h.functionName === "bootApp")?.totalMs).toBe(80);
  });

  it("validates Chrome trace envelope shape and builds Chromium --trace-startup=<categories> --trace-startup-format=json flags", () => {
    expect(extractChromeTraceEvents({ traceEvents: [] })).toEqual([]);
    expect(extractChromeTraceEvents([])).toEqual([]);
    expect(() => extractChromeTraceEvents({ notTrace: true })).toThrow(/not a Chrome trace file/);
    expect(buildElectronTraceStartupArgs("/tmp/t.json", 12, "toplevel,v8")).toEqual([
      "--trace-startup=toplevel,v8",
      "--trace-startup-file=/tmp/t.json",
      "--trace-startup-duration=12",
      "--trace-startup-format=json",
    ]);
    expect(looksLikeJsonTrace(Buffer.from('  {"traceEvents":[]}'))).toBe(true);
    expect(looksLikeJsonTrace(Buffer.from([0x0a, 0x24, 0x08, 0x90, 0x01]))).toBe(false);
  });
});

describe("parseMacOsLaunchLog", () => {
  it("parses compact log show lines and ranks Gatekeeper / XProtect / amfid suspects", () => {
    const openWallMs = Date.parse("2026-11-22T12:15:00.000Z");
    const log = [
      "Filtering the log data using \"process IN {...}\"",
      "Timestamp               Ty Process[PID:TID]",
      "2026-11-22 12:15:00.120 Df launchservicesd[91:1a2] [com.apple.launchservices:default] Launching Raft Desktop Canary",
      "2026-11-22 12:15:00.250 Df syspolicyd[142:4b2a] [com.apple.syspolicy:default] Evaluating bundle quarantine ticket /Applications/Raft Desktop Canary.app",
      "2026-11-22 12:15:04.450 Df syspolicyd[142:4b2a] [com.apple.syspolicy:default] Gatekeeper assessment complete: notarized",
      "2026-11-22 12:15:04.500 Df amfid[98:1a2b] [com.apple.MobileFileIntegrity:amfid] verifying cdhash signature for Raft",
      "2026-11-22 12:15:05.100 E  XProtectService[210:9c1] [com.apple.xprotect:scan] XProtect scan completed",
    ].join("\n");

    const parsed = parseMacOsLaunchLog(log, { openWallMs });
    expect(parsed.format).toBe("compact");
    expect(parsed.parsedEvents).toBe(5);
    expect(parsed.topSuspects[0]?.daemon).toBe("syspolicyd");
    expect(parsed.topSuspects[0]?.spanMs).toBe(4200);
    expect(parsed.topSuspects[0]?.suspiciousHits).toBe(2);
    expect(parsed.daemons.find((d) => d.daemon === "XProtectService")?.errorCount).toBe(1);
    expect(parsed.daemons.find((d) => d.daemon === "syspolicyd")?.firstOffsetMs).toBe(250);
  });

  it("parses ndjson log show output with timezone offsets", () => {
    const ndjson = [
      JSON.stringify({
        timestamp: "2026-11-22 04:15:01.100000-0800",
        processImagePath: "/usr/libexec/syspolicyd",
        messageType: "Default",
        eventMessage: "codesign verification started",
      }),
      JSON.stringify({
        timestamp: "2026-11-22 04:15:02.600000-0800",
        processImagePath: "/usr/libexec/syspolicyd",
        messageType: "Default",
        eventMessage: "notarization ticket accepted",
      }),
    ].join("\n");

    const parsed = parseMacOsLaunchLog(ndjson, { openWallMs: Date.parse("2026-11-22T12:15:00.000Z") });
    expect(parsed.format).toBe("ndjson");
    expect(parsed.parsedEvents).toBe(2);
    expect(parsed.daemons[0]?.daemon).toBe("syspolicyd");
    expect(parsed.daemons[0]?.firstOffsetMs).toBe(1100);
    expect(parsed.daemons[0]?.spanMs).toBe(1500);
  });
});

describe("raft-perf desktop-update offline CLI", () => {
  it("analyzes --log + gzipped --trace + --os-log + --cpu-prof offline on any OS", () => {
    const dir = mkdtempSync(join(tmpdir(), "raft-perf-desktop-offline-"));
    try {
      const logPath = join(dir, "desktop.log");
      const tracePath = join(dir, "startup.json.gz");
      const osLogPath = join(dir, "os.txt");
      const cpuProfPath = join(dir, "main.cpuprofile");

      const openWallMs = Date.parse("2026-11-22T12:00:00.000Z");
      writeFileSync(
        logPath,
        [
          JSON.stringify({ ts: "2026-11-22T12:00:00.500Z", level: "info", event: "main.start", version: "1.36.0" }),
          JSON.stringify({
            ts: "2026-11-22T12:00:02.000Z",
            level: "info",
            event: "startup.summary",
            complete: true,
            processCreatedWallMs: openWallMs + 120,
            preMainJsMs: 180,
            marks: { "app-ready": 220, "window-visible": 400, "workspace-ready": 1100 },
          }),
        ].join("\n"),
      );

      writeFileSync(
        tracePath,
        gzipSync(
          JSON.stringify({
            traceEvents: [
              { ph: "M", name: "process_name", pid: 10, tid: 0, ts: 0, args: { name: "Browser" } },
              { ph: "M", name: "thread_name", pid: 10, tid: 1, ts: 0, args: { name: "CrBrowserMain" } },
              { ph: "X", name: "V8.Execute", cat: "v8", pid: 10, tid: 1, ts: 100_000, dur: 75_000 },
            ],
          }),
        ),
      );

      writeFileSync(
        osLogPath,
        "2026-11-22 12:00:00.050 Df syspolicyd[10:1] [com.apple.syspolicy:default] Evaluating quarantine signature\n",
      );

      writeFileSync(
        cpuProfPath,
        JSON.stringify({
          nodes: [
            { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1, columnNumber: -1 }, children: [2] },
            { id: 2, callFrame: { functionName: "initMain", url: "file:///app/dist/main-app.js", lineNumber: 5, columnNumber: 0 }, children: [] },
          ],
          startTime: 0,
          endTime: 100_000,
          samples: [2, 2],
          timeDeltas: [40_000, 60_000],
        }),
      );

      const stdout = execFileSync(
        process.execPath,
        [
          BIN,
          "desktop-update",
          "--log",
          logPath,
          "--trace",
          tracePath,
          "--os-log",
          osLogPath,
          "--cpu-prof",
          cpuProfPath,
          "--open-wall-ms",
          String(openWallMs),
        ],
        { encoding: "utf8" },
      );

      const report = JSON.parse(stdout) as {
        recent_log_update: { waterfalls: Array<{ waterfall: { totalMs: number; unattributedGapMs: number } }> };
        startup_trace: { processCount: number; processes: Array<{ mainThread: { breakdown: { v8ExecuteMs: number } } }> };
        os_launch_log: { parsedEvents: number; topSuspects: Array<{ daemon: string }> };
        cpu_profile: { activeMs: number; topSelf: Array<{ functionName: string }> };
      };

      expect(report.recent_log_update.waterfalls[0]?.waterfall.totalMs).toBe(1400);
      expect(report.recent_log_update.waterfalls[0]?.waterfall.unattributedGapMs).toBe(0);
      expect(report.startup_trace.processCount).toBe(1);
      expect(report.startup_trace.processes[0]?.mainThread.breakdown.v8ExecuteMs).toBe(75);
      expect(report.os_launch_log.parsedEvents).toBe(1);
      expect(report.os_launch_log.topSuspects[0]?.daemon).toBe("syspolicyd");
      expect(report.cpu_profile.activeMs).toBe(60);
      expect(report.cpu_profile.topSelf[0]?.functionName).toBe("initMain");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
