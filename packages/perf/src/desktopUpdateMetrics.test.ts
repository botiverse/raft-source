import { describe, expect, it } from "vitest";
import { buildDesktopLogWaterfalls, cohortKey, parseSip, readDesktopLog, summarize, summarizeDesktopLog } from "./desktopUpdateMetrics";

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
});
