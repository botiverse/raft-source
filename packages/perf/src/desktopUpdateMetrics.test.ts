import { describe, expect, it } from "vitest";
import { parseShipItLog } from "./desktopStartupTrace";
import {
  buildDesktopLogWaterfalls,
  cohortKey,
  parseSip,
  readDesktopLog,
  summarize,
  summarizeDesktopLog,
  summarizeShipItRuns,
  summarizeWaterfalls,
} from "./desktopUpdateMetrics";

const line = (ts: string, event: string, fields: Record<string, unknown> = {}): string => JSON.stringify({ ts, level: "info", event, ...fields });
const LOG = [
  line("2026-11-22T01:00:00Z", "main.start", { version: "1.0.0" }),
  line("2026-11-22T01:00:05Z", "update.patch_built", { version: "1.1.0", bytes: 400_000, downloadMs: 800, buildMs: 900, initial: false }),
  line("2026-11-22T01:00:06Z", "update.patch_built", { version: "1.1.0", bytes: 400_000 }),
  line("2026-11-22T01:00:09Z", "update.prestage_done", { version: "1.1.0", ok: true, ms: 3000 }),
  line("2026-11-22T01:00:10Z", "update.prestage_done", { version: "1.1.0", ok: false, ms: 10 }),
  line("2026-11-22T02:00:00Z", "main.start", { version: "1.1.0" }),
  line("2026-11-22T02:00:01Z", "update.relaunched", { from: "1.0.0", to: "1.1.0", quitToRelaunchMs: 4500 }),
  line("2026-11-22T02:00:02Z", "startup.summary", { complete: true, marks: { "app-ready": 300, "workspace-ready": 1900, odd: "x" } }),
  line("2026-11-22T03:00:01Z", "update.relaunched", { from: "1.1.0", to: "1.2.0" }),
  line("2026-11-22T04:00:01Z", "update.relaunched", { from: "1.2.0", to: "1.3.0", onQuit: true, quitToRelaunchMs: 9_000_000 }),
  line("2026-11-22T05:00:01Z", "update.patch_fallback", { version: "1.4.0", reason: "no_patch" }),
  "[]",
  '{"ts":"2026-11-22T05:0',
].join("\n");

describe("readDesktopLog", () => {
  it("reads updates, patches and launches, and skips what is not a record", () => {
    const log = readDesktopLog(LOG);
    expect(log.unreadable).toBe(2);
    expect(log.records).toBe(11);
    expect(log.patches).toHaveLength(1); // the one without its times is not a zero
    expect(log.launches).toEqual([{ at: "2026-11-22T02:00:02Z", version: "1.1.0", complete: true, marks: { "app-ready": 300, "workspace-ready": 1900 } }]);
    const s = summarizeDesktopLog(log);
    expect(s.patchBytes?.median).toBe(400_000);
    expect(s.prestageMs?.samples).toEqual([3000]);
    expect(s.prestageFailed).toBe(1);
    expect(s.patchFallbacks).toEqual({ no_patch: 1 });
  });

  it("never counts a quit install, or a restart without a time, as a restart time", () => {
    const s = summarizeDesktopLog(readDesktopLog(LOG));
    expect(s.quitToRelaunchMs?.samples).toEqual([4500]);
    expect(s.restartsWithoutTime).toBe(1);
    expect(s.installedOnQuit).toBe(1);
  });

  it("--since drops earlier records and still knows the running version", () => {
    const log = readDesktopLog(LOG, "2026-11-22T02:00:01Z");
    expect(log.patches).toEqual([]);
    expect(log.launches[0].version).toBe("1.1.0");
    expect(summarizeDesktopLog(log).patchBytes).toBeNull();
  });
});

describe("summarize", () => {
  it("takes the median, and gives nothing for no samples", () => {
    expect(summarize([3, 1, 10, 2])).toEqual({ n: 4, median: 2.5, min: 1, max: 10, samples: [3, 1, 10, 2] });
    expect(summarize([])).toBeNull();
  });
});

describe("cohort", () => {
  it("believes only plain SIP answers", () => {
    expect(parseSip("System Integrity Protection status: enabled.\n")).toBe("on");
    expect(parseSip("System Integrity Protection status: disabled.")).toBe("off");
    expect(parseSip("System Integrity Protection status: unknown (Custom Configuration).")).toBe("unknown");
    expect(parseSip(null)).toBe("unknown");
  });
  it("names machine, macOS major and SIP", () => {
    const host = { model: "Mac16,10", cpu: "Apple M4", cores: 10, memory_gb: 16, arch: "arm64", os_version: "15.7.9", sip: "on" as const };
    expect(cohortKey(host)).toBe("darwin|arm64|Mac16,10|15|sip:on");
  });
});

describe("buildDesktopLogWaterfalls", () => {
  it("pairs update.relaunched with the following startup.summary and preserves optional processCreatedWallMs/preMainJsMs", () => {
    const logText = [
      line("2026-11-22T02:00:00Z", "main.start", { version: "1.1.0" }),
      line("2026-11-22T02:00:01Z", "update.relaunched", { from: "1.0.0", to: "1.1.0", clickToRelaunchMs: 4800, quitToRelaunchMs: 4500 }),
      line("2026-11-22T02:00:03Z", "startup.summary", {
        complete: true,
        processCreatedWallMs: 1_700_000_000_000,
        preMainJsMs: 250,
        marks: { "app-ready": 300, "window-visible": 600, "workspace-ready": 1900 },
      }),
    ].join("\n");
    const parsed = readDesktopLog(logText);
    expect(parsed.updates[0]?.clickToRelaunchMs).toBe(4800);
    expect(parsed.launches[0]?.preMainJsMs).toBe(250);

    const waterfalls = buildDesktopLogWaterfalls(parsed);
    expect(waterfalls).toHaveLength(1);
    expect(waterfalls[0]?.isUpdateRelaunch).toBe(true);
    expect(waterfalls[0]?.waterfall.zeroAnchor).toBe("click");
    expect(waterfalls[0]?.waterfall.summary.clickToOldExitMs).toBe(300);
    expect(waterfalls[0]?.waterfall.summary.processCreatedToMainJsMs).toBe(250);
    expect(waterfalls[0]?.waterfall.summary.oldExitToProcessCreatedMs).toBe(3950);
    expect(waterfalls[0]?.waterfall.gapAlert).toBe(true); // 3950 ms old_exit->process_created unsplit
  });

  it("summarizes clickToRelaunchMs, pairs multi-run ShipIt logs, extends with rendererContentDeltaMs, and aggregates stage medians", () => {
    const logText = [
      line("2026-12-02T10:00:00Z", "main.start", { version: "1.47.0-canary.1040" }),
      line("2026-12-02T10:00:01Z", "update.relaunched", { from: "1.47.0-canary.1039", to: "1.47.0-canary.1040", clickToRelaunchMs: 5600, quitToRelaunchMs: 5300 }),
      line("2026-12-02T10:00:03Z", "startup.summary", {
        complete: true,
        processCreatedWallMs: 1_700_000_000_000,
        preMainJsMs: 300,
        marks: { "app-ready": 400, "window-visible": 700, "did-finish-load": 900 },
      }),
      line("2026-12-02T10:10:00Z", "main.start", { version: "1.47.0-canary.1040" }),
      line("2026-12-02T10:10:01Z", "update.relaunched", { from: "1.47.0-canary.1039", to: "1.47.0-canary.1040", clickToRelaunchMs: 6000, quitToRelaunchMs: 5600 }),
      line("2026-12-02T10:10:03Z", "startup.summary", {
        complete: true,
        processCreatedWallMs: 1_700_000_600_000,
        preMainJsMs: 320,
        marks: { "app-ready": 420, "window-visible": 720, "did-finish-load": 940 },
      }),
    ].join("\n");

    const shipItText = [
      // Run 1
      "2026-12-02 18:00:00.000 ShipIt[101:1] Beginning installation",
      "2026-12-02 18:00:02.400 ShipIt[101:1] Installation completed successfully",
      "2026-12-02 18:00:02.800 ShipIt[101:1] Application launched at file:///Applications/Raft%20Desktop%20Canary.app/",
      // Run 2
      "2026-12-02 18:10:00.000 ShipIt[202:1] Beginning installation",
      "2026-12-02 18:10:02.600 ShipIt[202:1] Installation completed successfully",
      "2026-12-02 18:10:03.100 ShipIt[202:1] Application launched at file:///Applications/Raft%20Desktop%20Canary.app/",
    ].join("\n");

    const parsed = readDesktopLog(logText);
    const summary = summarizeDesktopLog(parsed);
    expect(summary.clickToRelaunchMs).toEqual({ n: 2, median: 5800, min: 5600, max: 6000, samples: [5600, 6000] });
    expect(summary.quitToRelaunchMs).toEqual({ n: 2, median: 5450, min: 5300, max: 5600, samples: [5300, 5600] });

    const shipIt = parseShipItLog(shipItText);
    expect(summarizeShipItRuns(shipIt.runs).installMs?.median).toBe(2500);
    expect(summarizeShipItRuns(shipIt.runs).relaunchMs?.median).toBe(450);

    const waterfalls = buildDesktopLogWaterfalls(parsed, {
      shipItRuns: shipIt.runs,
      rendererContentDeltaMs: 1200,
    });
    expect(waterfalls).toHaveLength(2);
    expect(waterfalls[0]?.waterfall.terminalMilestone).toBe("content");
    expect(waterfalls[0]?.waterfall.stages.find((s) => s.id === "old_exit_to_swap")?.durationMs).toBe(2400);
    expect(waterfalls[0]?.waterfall.stages.find((s) => s.id === "swap_to_relaunch_call")?.durationMs).toBe(400);
    expect(waterfalls[1]?.waterfall.stages.find((s) => s.id === "old_exit_to_swap")?.durationMs).toBe(2600);

    const agg = summarizeWaterfalls(waterfalls);
    expect(agg?.scope).toBe("update_relaunches");
    expect(agg?.runs).toBe(2);
    expect(agg?.stages.old_exit_to_swap?.median).toBe(2500);
    expect(agg?.stages.swap_to_relaunch_call?.median).toBe(450);
    expect(agg?.stages.did_finish_load_to_content?.median).toBe(1200);
  });

  it("synthesizes short-lived launches without startup.summary and pairs all runs with 2-process ShipIt logs", () => {
    const logText = [
      // Round 1 stayed open long enough for startup.summary
      line("2026-12-02T12:01:12.292Z", "main.start", { version: "1.47.0-canary.1041" }),
      line("2026-12-02T12:01:12.388Z", "update.relaunched", { from: "1.47.0-canary.1039", to: "1.47.0-canary.1041", clickToRelaunchMs: 5915, quitToRelaunchMs: 5912 }),
      line("2026-12-02T12:02:12.387Z", "startup.summary", {
        complete: false,
        preMainJsMs: 1406,
        marks: { "app-ready": 67.7, "window-visible": 771.5, "did-finish-load": 772.4 },
      }),
      // Round 2 quit 5 s after did_finish_load (no startup.summary)
      line("2026-12-02T12:03:01.975Z", "main.start", { version: "1.47.0-canary.1041" }),
      line("2026-12-02T12:03:02.041Z", "app.ready"),
      line("2026-12-02T12:03:02.066Z", "update.relaunched", { from: "1.47.0-canary.1039", to: "1.47.0-canary.1041", clickToRelaunchMs: 6030, quitToRelaunchMs: 6026 }),
      line("2026-12-02T12:03:02.492Z", "window.visible"),
      line("2026-12-02T12:03:02.493Z", "window.did_finish_load"),
    ].join("\n");

    const shipItText = [
      "2026-12-02 20:01:06.563 ShipIt[71156:1] Beginning installation",
      "2026-12-02 20:01:09.077 ShipIt[71156:1] Installation completed successfully",
      "2026-12-02 20:01:09.079 ShipIt[71156:1] New ShipIt pid: 72962",
      "2026-12-02 20:01:10.830 ShipIt[72962:2] Detected this as a launch request",
      "2026-12-02 20:01:10.915 ShipIt[72962:2] Successfully launched application at file:///Applications/Raft.app/",
      "2026-12-02 20:01:10.917 ShipIt[71156:1] ShipIt quitting",
      "2026-12-02 20:02:56.134 ShipIt[74024:1] Beginning installation",
      "2026-12-02 20:02:58.472 ShipIt[74024:1] Installation completed successfully",
      "2026-12-02 20:02:58.474 ShipIt[74024:1] New ShipIt pid: 74118",
      "2026-12-02 20:03:00.484 ShipIt[74118:2] Detected this as a launch request",
      "2026-12-02 20:03:00.572 ShipIt[74118:2] Successfully launched application at file:///Applications/Raft.app/",
      "2026-12-02 20:03:00.574 ShipIt[74024:1] ShipIt quitting",
    ].join("\n");

    const parsed = readDesktopLog(logText);
    expect(parsed.launches).toHaveLength(2);
    const shipIt = parseShipItLog(shipItText);
    expect(shipIt.succeededRuns).toBe(2);
    expect(shipIt.failedRuns).toBe(0);

    const waterfalls = buildDesktopLogWaterfalls(parsed, { shipItRuns: shipIt.runs });
    expect(waterfalls).toHaveLength(2);
    expect(waterfalls.every((w) => w.isUpdateRelaunch)).toBe(true);
    expect(waterfalls[0]?.waterfall.stages.find((s) => s.id === "swap_to_launch_shipit")?.durationMs).toBe(1753);
    expect(waterfalls[0]?.waterfall.stages.find((s) => s.id === "launch_shipit_to_app_launched")?.durationMs).toBe(85);
    expect(waterfalls[1]?.waterfall.stages.find((s) => s.id === "swap_to_launch_shipit")?.durationMs).toBe(2012);
    expect(waterfalls[1]?.waterfall.stages.find((s) => s.id === "launch_shipit_to_app_launched")?.durationMs).toBe(88);
    expect(waterfalls[1]?.waterfall.stages.find((s) => s.id === "relaunch_to_main_js")?.durationMs).toBe(1522);

    const agg = summarizeWaterfalls(waterfalls);
    expect(agg?.scope).toBe("update_relaunches");
    expect(agg?.runs).toBe(2);
    expect(agg?.stages.old_exit_to_swap?.n).toBe(2);
    expect(agg?.stages.swap_to_launch_shipit?.n).toBe(2);
    expect(agg?.stages.launch_shipit_to_app_launched?.n).toBe(2);
  });
});
