import { createHash } from "node:crypto";
import os from "node:os";
import { performance } from "node:perf_hooks";
import pprof from "@datadog/pprof";
import type { Tracer } from "@botiverse/raft-shared";
import { registerBackgroundCpuProfiler } from "../lib/cpuProfileCapture";
import {
  cpuProfileCutDurationSeconds,
  cpuProfileUploadsTotal,
  observeMetricSafely,
  serviceVersionLabel,
} from "../metrics";
import { getOpsProfileStorage, type StorageBackend } from "../services/storageService";
import { readBuildIdentityStatus } from "../version";
import type { CpuProfileFunctionShare, CpuProfileSummary } from "./cpuProfileSummary";

export const CONTINUOUS_CPU_PROFILE_WINDOW_MS = 60_000;
export const CONTINUOUS_CPU_PROFILE_SAMPLING_INTERVAL_US = 10_000;
export const CONTINUOUS_CPU_PROFILE_TOP_N = 30;

const LOCATION_MAX_LENGTH = 80;
const GC_FUNCTION_NAMES = new Set<string>([
  "(garbage collector)",
  pprof.time.constants.GARBAGE_COLLECTION_FUNCTION_NAME,
]);

export interface PprofProfileLine {
  functionId?: number | bigint;
  line?: number | bigint;
}

export interface PprofProfileLocation {
  id?: number | bigint;
  line?: readonly PprofProfileLine[];
}

export interface PprofProfileFunction {
  id?: number | bigint;
  name?: number | bigint;
  systemName?: number | bigint;
  filename?: number | bigint;
}

export interface PprofProfileSample {
  locationId?: readonly (number | bigint)[];
  value?: readonly (number | bigint)[];
}

/**
 * Structural shape of a `@datadog/pprof` time `Profile` so exported declarations
 * stay portable without referencing transitive `pprof-format` types directly.
 */
export interface PprofProfileLike {
  stringTable?: { strings: readonly string[] };
  function?: readonly PprofProfileFunction[];
  location?: readonly PprofProfileLocation[];
  sample?: readonly PprofProfileSample[];
  durationNanos?: number | bigint;
  period?: number | bigint;
}

export type ContinuousCpuProfileUploadOutcome = "ok" | "skipped" | "error";

export interface ContinuousCpuProfileBackend<TProfile extends PprofProfileLike = PprofProfileLike> {
  start(options: { durationMillis: number; intervalMicros: number }): void;
  stop(restart: boolean): TProfile;
  isStarted(): boolean;
  encode(profile: TProfile): Promise<Buffer>;
}

type NativePprofProfile = ReturnType<typeof pprof.time.stop>;

const defaultBackend: ContinuousCpuProfileBackend<NativePprofProfile> = {
  start: (options) => pprof.time.start(options),
  stop: (restart) => pprof.time.stop(restart),
  isStarted: () => pprof.time.isStarted(),
  encode: (profile) => pprof.encode(profile),
};

/**
 * Parse `CONTINUOUS_CPU_PROFILE_PERCENT` as an integer `0..100`.
 * Unset, empty, non-integer, or out-of-range values default to `0` (disabled).
 */
export function parseContinuousCpuProfilePercent(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CONTINUOUS_CPU_PROFILE_PERCENT?.trim();
  if (!raw || !/^\d+$/.test(raw)) return 0;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > 100) return 0;
  return value;
}

/** Deterministic `0..99` SHA-256 hash bucket for `serviceInstanceId`. */
export function continuousCpuProfileBucket(serviceInstanceId: string): number {
  return createHash("sha256").update(serviceInstanceId).digest().readUInt32BE(0) % 100;
}

/**
 * Whether `serviceInstanceId` is selected by `CONTINUOUS_CPU_PROFILE_PERCENT`.
 * `0` is always off; `100` is always on; `1..99` selects `bucket < percent`.
 */
export function isContinuousCpuProfileSelected(
  env: NodeJS.ProcessEnv,
  serviceInstanceId: string,
): boolean {
  const percent = parseContinuousCpuProfilePercent(env);
  if (percent <= 0) return false;
  if (percent >= 100) return true;
  return continuousCpuProfileBucket(serviceInstanceId) < percent;
}

/**
 * Parse `CONTINUOUS_CPU_PROFILE_UPLOAD_R2` (default `true`).
 * `false`, `0`, `no`, and `off` disable R2 uploads while keeping ScopeDB summaries.
 */
export function continuousCpuProfileUploadR2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CONTINUOUS_CPU_PROFILE_UPLOAD_R2?.trim().toLowerCase();
  if (!raw) return true;
  return raw !== "false" && raw !== "0" && raw !== "no" && raw !== "off";
}

function keySegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function buildContinuousCpuProfileR2Key(params: {
  deploymentEnv: string;
  serviceVersion: string;
  serviceInstanceId: string;
  at: Date;
}): string {
  const iso = params.at.toISOString();
  const datePart = iso.slice(0, 10);
  const hourPart = iso.slice(11, 13);
  const isoMinute = `${iso.slice(0, 16).replace(/:/g, "-")}Z`;
  const envSeg = keySegment(params.deploymentEnv.trim() || "unknown");
  const versionSeg = keySegment(params.serviceVersion.trim() || "unknown");
  const instanceSeg = keySegment(params.serviceInstanceId.trim() || "unknown");
  return `ops/cpu-profiles-continuous/${envSeg}/${datePart}/${hourPart}/${versionSeg}_${instanceSeg}_${isoMinute}.pb.gz`;
}

/**
 * Strip absolute workspace / host prefixes so only `node:*`, `node_modules` package
 * paths, or repo-relative paths appear, bounded to `LOCATION_MAX_LENGTH`.
 */
export function formatPprofLocation(
  filename: string,
  line: number,
  workspaceRoot: string = process.cwd(),
): string {
  if (!filename) return "";
  let cleaned = filename.replace(/^file:\/\//, "").replace(/\\/g, "/");
  if (!cleaned.startsWith("node:")) {
    const nmIndex = cleaned.lastIndexOf("node_modules/");
    if (nmIndex >= 0) {
      cleaned = cleaned.slice(nmIndex + "node_modules/".length);
    } else {
      const repoMatch = /(?:^|\/)((?:packages|apps|scripts)\/.*)$/.exec(cleaned);
      const normalizedRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
      if (repoMatch?.[1]) {
        cleaned = repoMatch[1];
      } else if (normalizedRoot && cleaned.startsWith(`${normalizedRoot}/`)) {
        cleaned = cleaned.slice(normalizedRoot.length + 1);
      } else if (cleaned.startsWith("/")) {
        cleaned = cleaned.replace(/^\/+/, "").split("/").slice(-3).join("/");
      }
    }
  }
  const safeLine = Number.isFinite(line) && line > 0 ? Math.trunc(line) : 0;
  return `${cleaned.slice(-LOCATION_MAX_LENGTH)}:${safeLine}`;
}

/**
 * Summarize a `@datadog/pprof` time `Profile` into self-sample shares and Top-N
 * functions. `@datadog/pprof` omits unlabelled `(idle)` samples from `profile.sample`
 * and records window `durationNanos` and sample `period`, so omitted window ticks
 * are accounted back into `idle_share` when no explicit `(idle)` sample is present.
 */
export function summarizePprofProfile(
  profile: PprofProfileLike,
  topN: number = CONTINUOUS_CPU_PROFILE_TOP_N,
): CpuProfileSummary {
  const round = (n: number) => Math.round(n * 1000) / 1000;
  const strings = profile.stringTable?.strings ?? [];

  const functionById = new Map<number, PprofProfileFunction>();
  for (const fn of profile.function ?? []) {
    functionById.set(Number(fn.id), fn);
  }
  const locationById = new Map<number, PprofProfileLocation>();
  for (const loc of profile.location ?? []) {
    locationById.set(Number(loc.id), loc);
  }

  let recordedHits = 0;
  let explicitIdleHits = 0;
  let gcHits = 0;
  let programHits = 0;
  const byFunction = new Map<string, { fn: string; at: string; hits: number }>();

  for (const sample of profile.sample ?? []) {
    const hits = Number(sample.value?.[0] ?? 0);
    if (!Number.isFinite(hits) || hits <= 0) continue;
    recordedHits += hits;

    const leafLocationId = Number(sample.locationId?.[0] ?? 0);
    const loc = locationById.get(leafLocationId);
    const lineEntry = loc?.line?.[0];
    const fnEntry = lineEntry ? functionById.get(Number(lineEntry.functionId)) : undefined;
    const rawFnName = fnEntry ? (strings[Number(fnEntry.name)] ?? "") : "";
    const rawFilename = fnEntry ? (strings[Number(fnEntry.filename)] ?? "") : "";
    const lineNo = Number(lineEntry?.line ?? 0);

    if (rawFnName === "(idle)") {
      explicitIdleHits += hits;
    } else if (GC_FUNCTION_NAMES.has(rawFnName)) {
      gcHits += hits;
    } else if (rawFnName === "(program)") {
      programHits += hits;
    } else if (rawFnName === pprof.time.constants.NON_JS_THREADS_FUNCTION_NAME) {
      // Non-JS thread CPU synthetic nodes carry hitCount 0; ignore if ever non-zero.
      recordedHits -= hits;
    } else {
      const fn = (rawFnName || "(anonymous)").slice(0, LOCATION_MAX_LENGTH);
      const at = formatPprofLocation(rawFilename, lineNo);
      const key = `${fn}\0${at}`;
      const existing = byFunction.get(key);
      if (existing) existing.hits += hits;
      else byFunction.set(key, { fn, at, hits });
    }
  }

  const durationNs = Number(profile.durationNanos ?? 0);
  const periodNs = Number(profile.period ?? 0);
  const estimatedWindowHits =
    explicitIdleHits === 0 && durationNs > 0 && periodNs > 0
      ? Math.round(durationNs / periodNs)
      : 0;
  const totalHits = Math.max(recordedHits, estimatedWindowHits);
  const idleHits = explicitIdleHits + Math.max(0, totalHits - recordedHits);

  const sorted = [...byFunction.values()].sort(
    (a, b) => b.hits - a.hits || a.fn.localeCompare(b.fn) || a.at.localeCompare(b.at),
  );
  const top = sorted.slice(0, topN);
  const omittedHits = sorted.slice(topN).reduce((sum, entry) => sum + entry.hits, 0);
  const share = (hits: number) => (totalHits > 0 ? round(hits / totalHits) : 0);
  const functions: CpuProfileFunctionShare[] = top.map(({ fn, at, hits }) => ({
    fn,
    at,
    share: share(hits),
  }));

  return {
    node_count: profile.location?.length ?? 0,
    sample_count: totalHits,
    idle_share: share(idleHits),
    gc_share: share(gcHits),
    program_share: share(programHits),
    omitted_share: share(omittedHits),
    top_functions: JSON.stringify(functions),
  };
}

export interface ContinuousCpuProfilerOptions {
  env?: NodeJS.ProcessEnv;
  serviceInstanceId: string;
  serviceVersion?: string;
  windowMs?: number;
  samplingIntervalUs?: number;
  getStorage?: () => StorageBackend | null;
  backend?: ContinuousCpuProfileBackend;
  now?: () => Date;
}

export interface ContinuousCpuProfilerController {
  isActive(): boolean;
  pause(): () => void;
  stop(): void;
  /** Wait for any in-flight asynchronous window summarization/encode/upload work. */
  flushPending(): Promise<void>;
}

let activeController: ContinuousCpuProfilerController | null = null;

/** True while continuous `@datadog/pprof` sampling is started and not paused/stopped. */
export function isContinuousCpuProfilerActive(): boolean {
  return activeController?.isActive() ?? false;
}

/**
 * Temporarily pause continuous `pprof.time` sampling (e.g. around an on-demand
 * 1ms `node:inspector` capture) and return an idempotent resume callback.
 */
export function pauseContinuousCpuProfiler(): () => void {
  return activeController?.pause() ?? (() => {});
}

/** Stop continuous `pprof.time` sampling (`stop(false)`) and clear its cut timer. */
export function stopContinuousCpuProfiler(): void {
  const current = activeController;
  activeController = null;
  current?.stop();
}

/**
 * Start continuous 10ms CPU profiling unconditionally and register it as the
 * process-wide controller. Use `startContinuousCpuProfilerFromEnv` at bootstrap
 * to gate startup on `CONTINUOUS_CPU_PROFILE_PERCENT`.
 */
export function startContinuousCpuProfiler(
  tracer: Tracer,
  options: ContinuousCpuProfilerOptions,
): ContinuousCpuProfilerController | null {
  if (activeController) {
    stopContinuousCpuProfiler();
  }

  const env = options.env ?? process.env;
  const windowMs = options.windowMs ?? CONTINUOUS_CPU_PROFILE_WINDOW_MS;
  const samplingIntervalUs = options.samplingIntervalUs ?? CONTINUOUS_CPU_PROFILE_SAMPLING_INTERVAL_US;
  const serviceVersion = options.serviceVersion ?? serviceVersionLabel(readBuildIdentityStatus(env));
  const getStorage = options.getStorage ?? getOpsProfileStorage;
  const backend: ContinuousCpuProfileBackend = options.backend ?? (defaultBackend as unknown as ContinuousCpuProfileBackend);
  const now = options.now ?? (() => new Date());
  const cpuModel = os.cpus()[0]?.model ?? "unknown";
  const roundMs = (ms: number) => Math.round(ms * 10) / 10;

  try {
    backend.start({ durationMillis: windowMs, intervalMicros: samplingIntervalUs });
  } catch (err) {
    console.warn(
      "[tracing.continuous_cpu_profile] failed to start pprof time profiler:",
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }

  let stopped = false;
  let pauseDepth = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  const pendingWindows = new Set<Promise<void>>();

  const processCapturedWindow = async (
    rawProfile: PprofProfileLike,
    cutMs: number,
    cutAt: Date,
  ): Promise<void> => {
    try {
      // Yield off the synchronous timer tick before walking and encoding the profile.
      await new Promise<void>((resolve) => setImmediate(resolve));

      const summarizeStartedAt = performance.now();
      const summary = summarizePprofProfile(rawProfile);
      const summarizeMs = performance.now() - summarizeStartedAt;

      let encodeMs = 0;
      let pprofBytes = 0;
      let encoded: Buffer | null = null;
      let encodeFailed = false;
      const encodeStartedAt = performance.now();
      try {
        encoded = await backend.encode(rawProfile);
        encodeMs = performance.now() - encodeStartedAt;
        pprofBytes = encoded.byteLength;
      } catch (err) {
        encodeMs = performance.now() - encodeStartedAt;
        encodeFailed = true;
        console.warn(
          "[tracing.continuous_cpu_profile] failed to encode pprof profile:",
          err instanceof Error ? err.message : String(err),
        );
      }

      let uploadOutcome: ContinuousCpuProfileUploadOutcome = encodeFailed ? "error" : "skipped";
      let r2Key = "";

      if (encoded) {
        const uploadEnabled = continuousCpuProfileUploadR2Enabled(env);
        const bucketConfigured = Boolean(env.S3_OPS_PROFILE_BUCKET?.trim());
        const storage = uploadEnabled && bucketConfigured ? getStorage() : null;
        if (storage) {
          const candidateKey = buildContinuousCpuProfileR2Key({
            deploymentEnv: env.DEPLOYMENT_ENV ?? "unknown",
            serviceVersion,
            serviceInstanceId: options.serviceInstanceId,
            at: cutAt,
          });
          try {
            await storage.put(candidateKey, encoded, "application/gzip");
            uploadOutcome = "ok";
            r2Key = candidateKey;
          } catch (err) {
            uploadOutcome = "error";
            r2Key = candidateKey;
            console.warn(
              "[tracing.continuous_cpu_profile] failed to upload pprof profile:",
              err instanceof Error ? err.message : String(err),
            );
          }
        }
      }

      observeMetricSafely(() => cpuProfileUploadsTotal.inc({ outcome: uploadOutcome }));

      tracer.emitEvent("server.cpu_profile.summary", {
        surface: "server",
        attrs: {
          mode: "continuous_pprof",
          service_version: serviceVersion,
          window_ms: windowMs,
          sampling_interval_us: samplingIntervalUs,
          "host.cpu.model.name": cpuModel,
          ...summary,
          cut_ms: roundMs(cutMs),
          summarize_ms: roundMs(summarizeMs),
          encode_ms: roundMs(encodeMs),
          pprof_bytes: pprofBytes,
          r2_key: r2Key,
          upload_outcome: uploadOutcome,
        },
      });
    } catch {
      // Background profiling must never affect the server process.
    }
  };

  const cutWindow = () => {
    if (stopped || pauseDepth > 0 || !backend.isStarted()) return;
    const cutAt = now();
    let rawProfile: PprofProfileLike;
    let cutMs: number;
    const cutStartedAt = performance.now();
    try {
      rawProfile = backend.stop(true);
      cutMs = performance.now() - cutStartedAt;
    } catch (err) {
      console.warn(
        "[tracing.continuous_cpu_profile] window cut failed:",
        err instanceof Error ? err.message : String(err),
      );
      return;
    }
    observeMetricSafely(() => cpuProfileCutDurationSeconds.observe(cutMs / 1000));

    const task = processCapturedWindow(rawProfile, cutMs, cutAt);
    pendingWindows.add(task);
    void task.finally(() => {
      pendingWindows.delete(task);
    });
  };

  const armTimer = () => {
    if (timer) clearInterval(timer);
    timer = setInterval(cutWindow, windowMs);
    timer.unref?.();
  };

  const clearCutTimer = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  };

  armTimer();

  let unregisterBackgroundHook = () => {};

  const controller: ContinuousCpuProfilerController = {
    isActive: () => !stopped && pauseDepth === 0 && backend.isStarted(),
    pause: () => {
      if (stopped) return () => {};
      pauseDepth += 1;
      if (pauseDepth === 1) {
        clearCutTimer();
        try {
          if (backend.isStarted()) {
            backend.stop(false);
          }
        } catch (err) {
          console.warn(
            "[tracing.continuous_cpu_profile] failed to pause pprof profiler:",
            err instanceof Error ? err.message : String(err),
          );
        }
      }
      let resumed = false;
      return () => {
        if (resumed) return;
        resumed = true;
        pauseDepth = Math.max(0, pauseDepth - 1);
        if (pauseDepth === 0 && !stopped) {
          try {
            if (!backend.isStarted()) {
              backend.start({ durationMillis: windowMs, intervalMicros: samplingIntervalUs });
            }
            armTimer();
          } catch (err) {
            console.warn(
              "[tracing.continuous_cpu_profile] failed to resume pprof profiler:",
              err instanceof Error ? err.message : String(err),
            );
          }
        }
      };
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearCutTimer();
      unregisterBackgroundHook();
      try {
        if (backend.isStarted()) {
          backend.stop(false);
        }
      } catch {
        // Ignore teardown errors during shutdown.
      }
      if (activeController === controller) {
        activeController = null;
      }
    },
    flushPending: async () => {
      await Promise.allSettled([...pendingWindows]);
    },
  };

  unregisterBackgroundHook = registerBackgroundCpuProfiler(() => controller.pause());
  activeController = controller;
  return controller;
}

/**
 * Start continuous CPU profiling when `serviceInstanceId` falls inside
 * `CONTINUOUS_CPU_PROFILE_PERCENT` (default `0`, disabled).
 */
export function startContinuousCpuProfilerFromEnv(
  tracer: Tracer,
  options: ContinuousCpuProfilerOptions,
): ContinuousCpuProfilerController | null {
  const env = options.env ?? process.env;
  if (!isContinuousCpuProfileSelected(env, options.serviceInstanceId)) {
    return null;
  }
  return startContinuousCpuProfiler(tracer, options);
}
