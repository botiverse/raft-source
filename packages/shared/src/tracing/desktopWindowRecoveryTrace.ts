/**
 * Closed-enum telemetry contract and bounded persisted-queue schema for Raft
 * Desktop renderer freeze & crash recovery (`desktop.window.recovery`).
 *
 * Main-process `windowRecovery.ts` observes `window.on("unresponsive")`,
 * `window.on("responsive")`, and `webContents.on("render-process-gone")` of the
 * main window's page (`surface = main_window`) and of the per-server pages
 * (`serverViewHost.ts`, `surface = server_view`), plus Electron's
 * `app.on("child-process-gone")` for GPU / utility / other helper processes
 * (`child_process_gone`). It records sanitized attributes in
 * `windowRecoveryTrace.ts`, and forwards them
 * to a live signed-in renderer window (`emitWebEvent`, `service = 'slock-web'`,
 * `clientPlatform = 'desktop_app'`).
 *
 * Privacy & cardinality invariants:
 *   - Zero URLs, route paths, query tokens, DOM text, user IDs, machine IDs,
 *     or raw OS/Chromium error messages.
 *   - `event_kind`, `platform`, `arch`, `reason`, `surface` and `process_type`
 *     are strict closed enums; Electron's `serviceName` / `name` are never kept.
 *   - The `last_*` memory fields and `uptime_min` are rounded non-negative
 *     numbers (MB / minutes) or `null`, on the two `*_process_gone` kinds only.
 *   - `app_version` accepts only compact semver-like tokens.
 */

import {
  sanitizeDesktopUpdateArch,
  sanitizeDesktopUpdateOs,
  sanitizeDesktopUpdateVersion,
} from "./desktopUpdateTrace";
import type { DesktopUpdateArch, DesktopUpdateOs } from "./desktopUpdateTrace";

export const DESKTOP_WINDOW_RECOVERY_FAMILY = "desktop.window.recovery" as const;

export const DESKTOP_WINDOW_RECOVERY_EVENT_KINDS = [
  "window_unresponsive",
  "window_responsive",
  "render_process_gone",
  "child_process_gone",
] as const;

export type DesktopWindowRecoveryEventKind = (typeof DESKTOP_WINDOW_RECOVERY_EVENT_KINDS)[number];

export const DESKTOP_WINDOW_RECOVERY_REASONS = [
  "unresponsive",
  "recovered",
  "crashed",
  "oom",
  "killed",
  "abnormal-exit",
  "launch-failed",
  "integrity-failure",
  "gpu-dead",
  "memory-eviction",
  "other",
] as const;

export type DesktopWindowRecoveryReason = (typeof DESKTOP_WINDOW_RECOVERY_REASONS)[number];

/** Which page's renderer went away, on `render_process_gone`. */
export const DESKTOP_WINDOW_RECOVERY_SURFACES = ["main_window", "server_view"] as const;

export type DesktopWindowRecoverySurface = (typeof DESKTOP_WINDOW_RECOVERY_SURFACES)[number];

/** Electron's child process `type` collapsed, on `child_process_gone` (`GPU` → gpu, `Utility` → utility, anything else → other). */
export const DESKTOP_WINDOW_RECOVERY_PROCESS_TYPES = ["gpu", "utility", "other"] as const;

export type DesktopWindowRecoveryProcessType = (typeof DESKTOP_WINDOW_RECOVERY_PROCESS_TYPES)[number];

/** The last `desktop.memory` sample and the app's uptime at the moment a process went away (all MB / minutes). */
export interface DesktopWindowRecoveryMemoryContext {
  lastTotalWorkingSetMb?: unknown;
  lastPageWorkingSetMb?: unknown;
  lastGpuWorkingSetMb?: unknown;
  lastUtilityWorkingSetMb?: unknown;
  lastSampleUptimeMin?: unknown;
  uptimeMin?: unknown;
}

export const DESKTOP_WINDOW_RECOVERY_QUEUE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DESKTOP_WINDOW_RECOVERY_QUEUE_MAX_RECORDS = 20;

const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const MAX_EXIT_CODE = 2_147_483_647;
const MIN_EXIT_CODE = -2_147_483_648;
const MAX_SUPPRESSED_COUNT = 1_000_000;
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000;
/** 1 TiB in MB: anything above is not a real reading. */
const MAX_MEMORY_MB = 1_048_576;
/** About ten years in minutes. */
const MAX_UPTIME_MIN = 5_256_000;

export interface DesktopWindowRecoveryAttrs {
  app_version: string;
  platform: DesktopUpdateOs;
  arch: DesktopUpdateArch;
  event_kind: DesktopWindowRecoveryEventKind;
  reason: DesktopWindowRecoveryReason;
  exit_code: number | null;
  unresponsive_duration_ms: number | null;
  suppressed_count: number;
  /** `render_process_gone` only (else null). */
  surface: DesktopWindowRecoverySurface | null;
  /** `child_process_gone` only (else null). */
  process_type: DesktopWindowRecoveryProcessType | null;
  /** The two `*_process_gone` kinds only (else null): the last desktop.memory sample, null when none was taken yet. */
  last_total_working_set_mb: number | null;
  last_page_working_set_mb: number | null;
  last_gpu_working_set_mb: number | null;
  last_utility_working_set_mb: number | null;
  last_sample_uptime_min: number | null;
  /** The two `*_process_gone` kinds only (else null): the app's uptime when the process went away. */
  uptime_min: number | null;
}

export interface PersistedDesktopWindowRecoveryItem {
  written_at_ms: number;
  attrs: DesktopWindowRecoveryAttrs;
}

function pickClosed<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function sanitizeDesktopWindowRecoveryEventKind(value: unknown): DesktopWindowRecoveryEventKind {
  return pickClosed(value, DESKTOP_WINDOW_RECOVERY_EVENT_KINDS, "render_process_gone");
}

export function sanitizeDesktopWindowRecoveryReason(
  value: unknown,
  eventKind: DesktopWindowRecoveryEventKind,
): DesktopWindowRecoveryReason {
  if (eventKind === "window_unresponsive") return "unresponsive";
  if (eventKind === "window_responsive") return "recovered";
  if (typeof value === "string" && (DESKTOP_WINDOW_RECOVERY_REASONS as readonly string[]).includes(value)) {
    const candidate = value as DesktopWindowRecoveryReason;
    if (candidate !== "unresponsive" && candidate !== "recovered") return candidate;
  }
  return "other";
}

function sanitizeNullableExitCode(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(MAX_EXIT_CODE, Math.max(MIN_EXIT_CODE, Math.trunc(value)));
}

function sanitizeNullableDurationMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.min(MAX_DURATION_MS, Math.round(value));
}

function sanitizeNullableBoundedNumber(value: unknown, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.min(max, Math.round(value));
}

export function isDesktopWindowRecoveryProcessGone(eventKind: DesktopWindowRecoveryEventKind): boolean {
  return eventKind === "render_process_gone" || eventKind === "child_process_gone";
}

function sanitizeSuppressedCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(MAX_SUPPRESSED_COUNT, Math.round(value));
}

export function buildDesktopWindowRecoveryAttrs(input: {
  appVersion: unknown;
  platform: unknown;
  arch: unknown;
  eventKind: DesktopWindowRecoveryEventKind;
  reason?: unknown;
  exitCode?: unknown;
  unresponsiveDurationMs?: unknown;
  suppressedCount?: unknown;
  /** Absent on render_process_gone means the main window (the only surface reported before server views). */
  surface?: unknown;
  processType?: unknown;
  memory?: DesktopWindowRecoveryMemoryContext | null;
}): DesktopWindowRecoveryAttrs {
  const eventKind = sanitizeDesktopWindowRecoveryEventKind(input.eventKind);
  const gone = isDesktopWindowRecoveryProcessGone(eventKind);
  const memory = gone ? (input.memory ?? {}) : {};
  const mb = (value: unknown): number | null => (gone ? sanitizeNullableBoundedNumber(value, MAX_MEMORY_MB) : null);
  const minutes = (value: unknown): number | null => (gone ? sanitizeNullableBoundedNumber(value, MAX_UPTIME_MIN) : null);
  return {
    app_version: sanitizeDesktopUpdateVersion(input.appVersion) ?? "unknown",
    platform: sanitizeDesktopUpdateOs(input.platform),
    arch: sanitizeDesktopUpdateArch(input.arch),
    event_kind: eventKind,
    reason: sanitizeDesktopWindowRecoveryReason(input.reason, eventKind),
    exit_code: gone ? sanitizeNullableExitCode(input.exitCode) : null,
    unresponsive_duration_ms:
      eventKind === "window_responsive" ? sanitizeNullableDurationMs(input.unresponsiveDurationMs) : null,
    suppressed_count: sanitizeSuppressedCount(input.suppressedCount),
    surface:
      eventKind === "render_process_gone"
        ? pickClosed(input.surface ?? "main_window", DESKTOP_WINDOW_RECOVERY_SURFACES, "main_window")
        : null,
    process_type:
      eventKind === "child_process_gone" ? pickClosed(input.processType, DESKTOP_WINDOW_RECOVERY_PROCESS_TYPES, "other") : null,
    last_total_working_set_mb: mb(memory.lastTotalWorkingSetMb),
    last_page_working_set_mb: mb(memory.lastPageWorkingSetMb),
    last_gpu_working_set_mb: mb(memory.lastGpuWorkingSetMb),
    last_utility_working_set_mb: mb(memory.lastUtilityWorkingSetMb),
    last_sample_uptime_min: minutes(memory.lastSampleUptimeMin),
    uptime_min: minutes(memory.uptimeMin),
  };
}

function memoryFromAttrs(attrs: Record<string, unknown>): DesktopWindowRecoveryMemoryContext {
  return {
    lastTotalWorkingSetMb: attrs.last_total_working_set_mb,
    lastPageWorkingSetMb: attrs.last_page_working_set_mb,
    lastGpuWorkingSetMb: attrs.last_gpu_working_set_mb,
    lastUtilityWorkingSetMb: attrs.last_utility_working_set_mb,
    lastSampleUptimeMin: attrs.last_sample_uptime_min,
    uptimeMin: attrs.uptime_min,
  };
}

export function serializeDesktopWindowRecoveryQueue(items: readonly PersistedDesktopWindowRecoveryItem[]): string {
  const bounded = items.slice(-DESKTOP_WINDOW_RECOVERY_QUEUE_MAX_RECORDS).map((item) => ({
    written_at_ms: Math.round(item.written_at_ms),
    attrs: buildDesktopWindowRecoveryAttrs({
      appVersion: item.attrs.app_version,
      platform: item.attrs.platform,
      arch: item.attrs.arch,
      eventKind: item.attrs.event_kind,
      reason: item.attrs.reason,
      exitCode: item.attrs.exit_code,
      unresponsiveDurationMs: item.attrs.unresponsive_duration_ms,
      suppressedCount: item.attrs.suppressed_count,
      surface: item.attrs.surface,
      processType: item.attrs.process_type,
      memory: memoryFromAttrs(item.attrs as unknown as Record<string, unknown>),
    }),
  }));
  return `${JSON.stringify({ schemaVersion: 1, items: bounded })}\n`;
}

export function parseDesktopWindowRecoveryQueue(
  raw: string,
  nowMs = Date.now(),
): PersistedDesktopWindowRecoveryItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const obj = parsed as { schemaVersion?: unknown; items?: unknown };
  if (obj.schemaVersion !== 1 || !Array.isArray(obj.items)) return [];

  const valid: PersistedDesktopWindowRecoveryItem[] = [];
  for (const rawItem of obj.items) {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
    const item = rawItem as { written_at_ms?: unknown; attrs?: unknown };
    if (typeof item.written_at_ms !== "number" || !Number.isFinite(item.written_at_ms) || item.written_at_ms <= 0) {
      continue;
    }
    const ageMs = nowMs - item.written_at_ms;
    if (ageMs > DESKTOP_WINDOW_RECOVERY_QUEUE_MAX_AGE_MS || ageMs < -MAX_FUTURE_CLOCK_SKEW_MS) continue;
    if (!item.attrs || typeof item.attrs !== "object" || Array.isArray(item.attrs)) continue;
    const rawAttrs = item.attrs as Record<string, unknown>;
    if (
      typeof rawAttrs.event_kind !== "string" ||
      !(DESKTOP_WINDOW_RECOVERY_EVENT_KINDS as readonly string[]).includes(rawAttrs.event_kind)
    ) {
      continue;
    }
    valid.push({
      written_at_ms: Math.round(item.written_at_ms),
      attrs: buildDesktopWindowRecoveryAttrs({
        appVersion: rawAttrs.app_version,
        platform: rawAttrs.platform,
        arch: rawAttrs.arch,
        eventKind: rawAttrs.event_kind as DesktopWindowRecoveryEventKind,
        reason: rawAttrs.reason,
        exitCode: rawAttrs.exit_code,
        unresponsiveDurationMs: rawAttrs.unresponsive_duration_ms,
        suppressedCount: rawAttrs.suppressed_count,
        surface: rawAttrs.surface,
        processType: rawAttrs.process_type,
        memory: memoryFromAttrs(rawAttrs),
      }),
    });
  }
  return valid.slice(-DESKTOP_WINDOW_RECOVERY_QUEUE_MAX_RECORDS);
}
