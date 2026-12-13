import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_OS_LOG_DAEMONS,
  DEFAULT_OS_LOG_PREDICATE,
  analyzeDesktopStartupTrace,
  buildDesktopStartupWaterfall,
  buildElectronTraceStartupArgs,
  extractChromeTraceEvents,
  looksLikeJsonTrace,
  parseMacOsLaunchLog,
  parseShipItLog,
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

  it("does not inflate open->workspace_ready with external log-polling lag when exact OS/Electron wall anchors exist", () => {
    // Reproduces real TestBed Win Server 2025 Run 3 (#proj-desktop:#65 msg=48f2b7bb):
    // open->process_created = 5 ms, preMainJsMs = 77 ms, app-ready = 39.7 ms (true open->ready = 121.7 ms),
    // while external disk polling did not observe `app.ready` until 212.47 ms (+90.8 ms poll lag).
    const w = buildDesktopStartupWaterfall({
      openWallMs: 1_796_281_105_485,
      processCreatedWallMs: 1_796_281_105_490,
      preMainJsMs: 77,
      launchReadyMs: 212.47,
      marks: {
        "app-ready": 39.7,
        "window-visible": 248.6,
        "did-finish-load": 380.3,
        "workspace-ready": 551,
      },
    });
    expect(w.stages.some((s) => s.id === "pre_main_js_clock_gap")).toBe(false);
    expect(w.unattributedGapMs).toBe(0);
    expect(w.gapAlert).toBe(false);
    expect(w.milestones.openToWindowVisibleMs).toBe(330.6); // 5 + 77 + 248.6
    expect(w.milestones.openToWorkspaceReadyMs).toBe(633); // 5 + 77 + 551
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

  it("includes ShipIt and Squirrel in DEFAULT_OS_LOG_PREDICATE and parses ShipIt compact lines", () => {
    expect(DEFAULT_OS_LOG_DAEMONS).toContain("ShipIt");
    expect(DEFAULT_OS_LOG_PREDICATE).toContain('"ShipIt"');
    expect(DEFAULT_OS_LOG_PREDICATE).toContain("Squirrel");

    const openWallMs = Date.parse("2026-12-02T10:15:00.000Z");
    const log = [
      "2026-12-02 10:15:00.100 Df ShipIt[401:1a] [com.github.Squirrel:default] Beginning installation",
      "2026-12-02 10:15:02.500 Df ShipIt[401:1a] [com.github.Squirrel:default] Installation completed successfully",
      "2026-12-02 10:15:02.620 Df launchservicesd[91:2b] [com.apple.launchservices:default] Launching Raft Desktop Canary",
      "2026-12-02 10:15:03.900 Df runningboardd[88:3c] [com.apple.runningboard:process] Acquiring assertion for Raft Desktop Canary",
    ].join("\n");

    const parsed = parseMacOsLaunchLog(log, { openWallMs });
    const shipit = parsed.daemons.find((d) => d.daemon === "ShipIt");
    expect(shipit).toBeDefined();
    expect(shipit?.spanMs).toBe(2400);
    expect(shipit?.suspiciousHits).toBe(2);
    expect(parsed.daemons.some((d) => d.daemon === "launchservicesd")).toBe(true);
    expect(parsed.daemons.some((d) => d.daemon === "runningboardd")).toBe(true);
  });
});

describe("parseShipItLog & ShipIt waterfall split", () => {
  it("parses multi-run Squirrel.Mac ShipIt_stderr.log into timezone-invariant install and relaunch durations", () => {
    const shipItText = [
      "2026-12-02 18:01:00.100 ShipIt[5001:11a] Detected this as an install request",
      "2026-12-02 18:01:00.250 ShipIt[5001:11a] Beginning installation",
      "2026-12-02 18:01:02.350 ShipIt[5001:11a] Moved bundle from /tmp/a to /Applications/Raft Desktop Canary.app",
      "2026-12-02 18:01:02.650 ShipIt[5001:11a] Installation completed successfully",
      "2026-12-02 18:01:03.050 ShipIt[5001:11a] Application launched at file:///Applications/Raft%20Desktop%20Canary.app/",
      "2026-12-02 18:01:03.100 ShipIt[5001:11a] ShipIt quitting",
      "2026-12-02 18:05:00.000 ShipIt[5102:22b] Beginning installation",
      "2026-12-02 18:05:01.000 ShipIt[5102:22b] Installation error: Permission denied",
      "2026-12-02 18:05:01.050 ShipIt[5102:22b] ShipIt quitting",
    ].join("\n");

    const parsed = parseShipItLog(shipItText);
    expect(parsed.parsedEvents).toBe(9);
    expect(parsed.runs).toHaveLength(2);
    expect(parsed.succeededRuns).toBe(1);
    expect(parsed.failedRuns).toBe(1);

    expect(parsed.runs[0]).toMatchObject({
      pid: 5001,
      launchPid: null,
      detectToInstallMs: 150,
      installMs: 2400,
      waitForLaunchShipItMs: null,
      launchMs: null,
      relaunchMs: 400,
      totalMs: 2850,
      succeeded: true,
      errorCount: 0,
    });
    expect(parsed.runs[1]).toMatchObject({
      pid: 5102,
      succeeded: false,
      errorCount: 1,
    });
  });

  it("merges macOS 11+ two-process ShipIt install+launch handoffs and excludes pre-click prestaged wait from totalMs", () => {
    const shipItText = [
      // Round 1: prestaged 5m46s before click, then 2-process ShipIt handoff (71156 -> 72962 -> 71156)
      "2026-12-02 19:55:20.022 ShipIt[71156:1] Detected this as an install request",
      "2026-12-02 20:01:06.563 ShipIt[71156:2] Beginning installation",
      "2026-12-02 20:01:09.046 ShipIt[71156:3] Moved bundle contents from file:///tmp/new.app to file:///Applications/Raft%20Desktop%20Canary.app/",
      "2026-12-02 20:01:09.076 ShipIt[71156:4] Launching new ShipIt at /Applications/Raft Desktop Canary.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt",
      "2026-12-02 20:01:09.077 ShipIt[71156:3] Installation completed successfully",
      "2026-12-02 20:01:09.079 ShipIt[71156:4] New ShipIt pid: 72962",
      "2026-12-02 20:01:10.830 ShipIt[72962:5] Detected this as a launch request",
      "2026-12-02 20:01:10.915 ShipIt[72962:5] Successfully launched application at file:///Applications/Raft%20Desktop%20Canary.app/",
      "2026-12-02 20:01:10.915 ShipIt[72962:5] ShipIt quitting",
      "2026-12-02 20:01:10.917 ShipIt[71156:4] ShipIt status 0",
      "2026-12-02 20:01:10.917 ShipIt[71156:4] New ShipIt exited",
      "2026-12-02 20:01:10.917 ShipIt[71156:4] ShipIt quitting",
      // Round 2: 5.7 s pre-click wait, 2-process handoff (74024 -> 74118 -> 74024)
      "2026-12-02 20:02:50.447 ShipIt[74024:1] Detected this as an install request",
      "2026-12-02 20:02:56.134 ShipIt[74024:2] Beginning installation",
      "2026-12-02 20:02:58.472 ShipIt[74024:3] Installation completed successfully",
      "2026-12-02 20:02:58.474 ShipIt[74024:4] New ShipIt pid: 74118",
      "2026-12-02 20:03:00.484 ShipIt[74118:5] Detected this as a launch request",
      "2026-12-02 20:03:00.572 ShipIt[74118:5] Successfully launched application at file:///Applications/Raft%20Desktop%20Canary.app/",
      "2026-12-02 20:03:00.572 ShipIt[74118:5] ShipIt quitting",
      "2026-12-02 20:03:00.574 ShipIt[74024:4] ShipIt quitting",
    ].join("\n");

    const parsed = parseShipItLog(shipItText);
    expect(parsed.runs).toHaveLength(2);
    expect(parsed.succeededRuns).toBe(2);
    expect(parsed.failedRuns).toBe(0);
    expect(parsed.runs[0]).toMatchObject({
      pid: 71156,
      launchPid: 72962,
      detectToInstallMs: 346541,
      installMs: 2514,
      waitForLaunchShipItMs: 1753,
      launchMs: 85,
      relaunchMs: 1838,
      totalMs: 4354,
      succeeded: true,
    });
    expect(parsed.runs[1]).toMatchObject({
      pid: 74024,
      launchPid: 74118,
      detectToInstallMs: 5687,
      installMs: 2338,
      waitForLaunchShipItMs: 2012,
      launchMs: 88,
      relaunchMs: 2100,
      totalMs: 4440,
      succeeded: true,
    });
  });

  it("splits old_exit_to_process_created with swapMs + shipitRelaunchMs while conserving total time", () => {
    const w = buildDesktopStartupWaterfall({
      clickToRelaunchMs: 5600,
      quitToRelaunchMs: 5300,
      preMainJsMs: 300,
      swapMs: 2400,
      shipitRelaunchMs: 400,
      marks: {
        "app-ready": 400,
        "window-visible": 700,
        "did-finish-load": 900,
      },
      rendererContentDeltaMs: 1100,
    });

    expect(w.zeroAnchor).toBe("click");
    expect(w.terminalMilestone).toBe("content");
    expect(w.stages.map((s) => [s.id, s.durationMs, s.attributed])).toEqual([
      ["click_to_old_exit", 300, true],
      ["old_exit_to_swap", 2400, true],
      ["swap_to_relaunch_call", 400, true],
      ["relaunch_to_process_created", 1800, false],
      ["process_created_to_main_js", 300, true],
      ["main_js_entry_to_app_ready", 400, true],
      ["app_ready_to_window_visible", 300, true],
      ["window_visible_to_did_finish_load", 200, true],
      ["did_finish_load_to_content", 1100, true],
    ]);
    expect(w.totalMs).toBe(7200);
    expect(w.attributedMs).toBe(5400);
    expect(w.unattributedGapMs).toBe(1800);
    expect(w.gapAlert).toBe(true);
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

  it("wires --shipit-log and --renderer-content-delta into multi-run update waterfalls and summaries", () => {
    const dir = mkdtempSync(join(tmpdir(), "raft-perf-shipit-offline-"));
    try {
      const logPath = join(dir, "desktop.log");
      const shipItPath = join(dir, "ShipIt_stderr.log");

      writeFileSync(
        logPath,
        [
          JSON.stringify({ ts: "2026-12-02T10:00:00.000Z", level: "info", event: "main.start", version: "1.47.0-canary.1040" }),
          JSON.stringify({ ts: "2026-12-02T10:00:01.000Z", level: "info", event: "update.relaunched", from: "1.47.0-canary.1039", to: "1.47.0-canary.1040", clickToRelaunchMs: 5600, quitToRelaunchMs: 5300 }),
          JSON.stringify({ ts: "2026-12-02T10:00:03.000Z", level: "info", event: "startup.summary", complete: true, preMainJsMs: 300, marks: { "app-ready": 400, "window-visible": 700, "did-finish-load": 900 } }),
          JSON.stringify({ ts: "2026-12-02T10:10:00.000Z", level: "info", event: "main.start", version: "1.47.0-canary.1040" }),
          JSON.stringify({ ts: "2026-12-02T10:10:01.000Z", level: "info", event: "update.relaunched", from: "1.47.0-canary.1039", to: "1.47.0-canary.1040", clickToRelaunchMs: 6000, quitToRelaunchMs: 5600 }),
          JSON.stringify({ ts: "2026-12-02T10:10:03.000Z", level: "info", event: "startup.summary", complete: true, preMainJsMs: 320, marks: { "app-ready": 420, "window-visible": 720, "did-finish-load": 940 } }),
        ].join("\n"),
      );

      writeFileSync(
        shipItPath,
        [
          "2026-12-02 18:00:00.000 ShipIt[101:1] Beginning installation",
          "2026-12-02 18:00:02.400 ShipIt[101:1] Installation completed successfully",
          "2026-12-02 18:00:02.800 ShipIt[101:1] Application launched at file:///Applications/Raft%20Desktop%20Canary.app/",
          "2026-12-02 18:10:00.000 ShipIt[202:1] Beginning installation",
          "2026-12-02 18:10:02.600 ShipIt[202:1] Installation completed successfully",
          "2026-12-02 18:10:03.100 ShipIt[202:1] Application launched at file:///Applications/Raft%20Desktop%20Canary.app/",
        ].join("\n"),
      );

      const stdout = execFileSync(
        process.execPath,
        [
          BIN,
          "desktop-update",
          "--log",
          logPath,
          "--shipit-log",
          shipItPath,
          "--renderer-content-delta",
          "1150",
        ],
        { encoding: "utf8" },
      );

      const report = JSON.parse(stdout) as {
        recent_log_update: {
          summary: { clickToRelaunchMs: { median: number; n: number } };
          waterfall_summary: { scope: string; runs: number; stages: Record<string, { median: number }> };
        };
        shipit_log: { succeededRuns: number; summary: { installMs: { median: number }; relaunchMs: { median: number } } };
      };

      expect(report.recent_log_update.summary.clickToRelaunchMs).toMatchObject({ n: 2, median: 5800 });
      expect(report.shipit_log.succeededRuns).toBe(2);
      expect(report.shipit_log.summary.installMs.median).toBe(2500);
      expect(report.shipit_log.summary.relaunchMs.median).toBe(450);
      expect(report.recent_log_update.waterfall_summary.scope).toBe("update_relaunches");
      expect(report.recent_log_update.waterfall_summary.runs).toBe(2);
      expect(report.recent_log_update.waterfall_summary.stages.old_exit_to_swap?.median).toBe(2500);
      expect(report.recent_log_update.waterfall_summary.stages.swap_to_relaunch_call?.median).toBe(450);
      expect(report.recent_log_update.waterfall_summary.stages.did_finish_load_to_content?.median).toBe(1150);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
