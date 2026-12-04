import { describe, expect, it } from "vitest";
import {
  DESKTOP_WINDOW_RECOVERY_EVENT_KINDS,
  DESKTOP_WINDOW_RECOVERY_PROCESS_TYPES,
  DESKTOP_WINDOW_RECOVERY_REASONS,
  DESKTOP_WINDOW_RECOVERY_SURFACES,
  buildDesktopWindowRecoveryAttrs,
  parseDesktopWindowRecoveryQueue,
  serializeDesktopWindowRecoveryQueue,
} from "./desktopWindowRecoveryTrace";

const base = { appVersion: "1.43.0", platform: "darwin", arch: "arm64" };
const memory = {
  lastTotalWorkingSetMb: 3_100.6,
  lastPageWorkingSetMb: 1_200,
  lastGpuWorkingSetMb: 700,
  lastUtilityWorkingSetMb: 150,
  lastSampleUptimeMin: 240,
  uptimeMin: 246,
};

describe("desktop.window.recovery contract", () => {
  it("has the closed enums the desktop main process emits", () => {
    expect(DESKTOP_WINDOW_RECOVERY_EVENT_KINDS).toContain("child_process_gone");
    expect(DESKTOP_WINDOW_RECOVERY_REASONS).toContain("memory-eviction");
    expect(DESKTOP_WINDOW_RECOVERY_SURFACES).toEqual(["main_window", "server_view"]);
    expect(DESKTOP_WINDOW_RECOVERY_PROCESS_TYPES).toEqual(["gpu", "utility", "other"]);
  });

  it("puts surface on render_process_gone, process_type on child_process_gone, memory on both", () => {
    const render = buildDesktopWindowRecoveryAttrs({ ...base, eventKind: "render_process_gone", reason: "oom", exitCode: 1, surface: "server_view", memory });
    expect(render).toMatchObject({
      surface: "server_view",
      process_type: null,
      exit_code: 1,
      last_total_working_set_mb: 3101,
      last_page_working_set_mb: 1200,
      last_gpu_working_set_mb: 700,
      last_utility_working_set_mb: 150,
      last_sample_uptime_min: 240,
      uptime_min: 246,
    });
    const child = buildDesktopWindowRecoveryAttrs({ ...base, eventKind: "child_process_gone", reason: "crashed", exitCode: 139, processType: "gpu", surface: "server_view", memory });
    expect(child).toMatchObject({ surface: null, process_type: "gpu", reason: "crashed", exit_code: 139, last_gpu_working_set_mb: 700 });
    const freeze = buildDesktopWindowRecoveryAttrs({ ...base, eventKind: "window_unresponsive", exitCode: 1, processType: "gpu", memory });
    expect(freeze).toMatchObject({ surface: null, process_type: null, exit_code: null, last_total_working_set_mb: null, uptime_min: null });
  });

  it("collapses unknown values to closed fallbacks and never keeps strings it does not know", () => {
    const attrs = buildDesktopWindowRecoveryAttrs({
      ...base,
      eventKind: "child_process_gone",
      reason: "Network Service crashed at /Users/alice",
      processType: "network.mojom.NetworkService",
      memory: { lastTotalWorkingSetMb: "9000", lastPageWorkingSetMb: Number.NaN, lastGpuWorkingSetMb: -1, uptimeMin: Number.POSITIVE_INFINITY },
    });
    expect(attrs.reason).toBe("other");
    expect(attrs.process_type).toBe("other");
    expect(attrs.last_total_working_set_mb).toBeNull();
    expect(attrs.last_page_working_set_mb).toBeNull();
    expect(attrs.last_gpu_working_set_mb).toBeNull();
    expect(attrs.uptime_min).toBeNull();
    expect(JSON.stringify(attrs)).not.toMatch(/alice|Network/);
    // A render_process_gone without a surface is the main window (the only one reported before).
    expect(buildDesktopWindowRecoveryAttrs({ ...base, eventKind: "render_process_gone", surface: "devtools" }).surface).toBe("main_window");
  });

  it("round-trips the new fields through the persisted queue, and reads a queue written before them", () => {
    const nowMs = 1_800_000_000_000;
    const attrs = buildDesktopWindowRecoveryAttrs({ ...base, eventKind: "child_process_gone", reason: "killed", exitCode: 9, processType: "utility", memory });
    const parsed = parseDesktopWindowRecoveryQueue(serializeDesktopWindowRecoveryQueue([{ written_at_ms: nowMs, attrs }]), nowMs);
    expect(parsed).toEqual([{ written_at_ms: nowMs, attrs }]);

    const older = JSON.stringify({
      schemaVersion: 1,
      items: [{ written_at_ms: nowMs, attrs: { app_version: "1.42.0", platform: "darwin", arch: "arm64", event_kind: "render_process_gone", reason: "crashed", exit_code: 1, unresponsive_duration_ms: null, suppressed_count: 0 } }],
    });
    const [item] = parseDesktopWindowRecoveryQueue(older, nowMs);
    expect(item!.attrs).toMatchObject({ surface: "main_window", process_type: null, last_total_working_set_mb: null, uptime_min: null });
  });
});
