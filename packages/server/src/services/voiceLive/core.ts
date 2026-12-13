/**
 * Raft runtime wiring for `@holtjs/live/server/core` (#wg-live:#67).
 *
 * Bridges Raft's configuration (`config.ts`), Redis+PostgreSQL `LiveStore` (`store.ts`),
 * Node worker-thread libopus pool (`@holtjs/live/server/node`), outbound `ws` dialer,
 * Prometheus metrics (`metrics.ts`), and privacy-pinned OTel telemetry (`summary.ts`).
 */
import {
  createLiveCore,
  openAiCompatibleRefiner,
  type LiveCore,
  type LiveCoreOptions,
  type LiveEvent,
  type LiveLimits,
  type LiveStore,
  type LiveTimings,
  type OpusDecodePool,
  type Refiner,
  type WsDialer,
} from "@holtjs/live/server/core";
import { createOpusWorkerPool, wsDialer } from "@holtjs/live/server/node";
import { noopTracer, type Tracer } from "@botiverse/raft-shared";

type SonioxEnv = LiveCoreOptions["keys"];
import WebSocket from "ws";
import { setVoiceLiveStatsProvider, voiceLiveEventsTotal } from "../../metrics";
import {
  resolveVoiceLiveCapacityConfig,
  resolveVoiceLivePermitKey,
  resolveVoiceLiveRefineConfig,
  resolveVoiceLiveSonioxConfig,
} from "./config";
import { createVoiceLiveStore } from "./store";
import { emitVoiceDictationSummaryFromLiveSummary } from "./summary";

export const DEFAULT_VOICE_LIVE_PROJECT = "raft";
export const DEFAULT_VOICE_LIVE_APP = "raft";
export const DEFAULT_VOICE_LIVE_PERMIT_KID = "r1";
export const DEFAULT_VOICE_LIVE_OPUS_WORKERS = 2;
export const DEFAULT_VOICE_LIVE_STREAMS_PER_SUB = 3;
export const DEFAULT_VOICE_LIVE_DRAIN_GRACE_MS = 30_000;

const KID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const CLOSED_TOKEN_RE = /^[a-z0-9_.-]{1,32}$/;

function parseOpusWorkerPoolSize(env: NodeJS.ProcessEnv): number {
  const raw = env.VOICE_DICTATION_OPUS_WORKERS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_VOICE_LIVE_OPUS_WORKERS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return DEFAULT_VOICE_LIVE_OPUS_WORKERS;
  return Math.min(8, n);
}

function buildSonioxEnv(env: NodeJS.ProcessEnv): SonioxEnv {
  const soniox = resolveVoiceLiveSonioxConfig(env);
  return {
    ...(soniox ? { SONIOX_API_KEY: soniox.apiKey, SONIOX_REGION: soniox.region } : {}),
    ...(env.SONIOX_API_KEY_US?.trim() ? { SONIOX_API_KEY_US: env.SONIOX_API_KEY_US.trim() } : {}),
    ...(env.SONIOX_API_KEY_JP?.trim() ? { SONIOX_API_KEY_JP: env.SONIOX_API_KEY_JP.trim() } : {}),
    ...(env.SONIOX_API_KEY_EU?.trim() ? { SONIOX_API_KEY_EU: env.SONIOX_API_KEY_EU.trim() } : {}),
    ...(env.SONIOX_API_KEY_IN?.trim() ? { SONIOX_API_KEY_IN: env.SONIOX_API_KEY_IN.trim() } : {}),
  };
}

function hasAnySonioxKey(keys: SonioxEnv): boolean {
  return Boolean(
    keys.SONIOX_API_KEY
    || keys.SONIOX_API_KEY_US
    || keys.SONIOX_API_KEY_JP
    || keys.SONIOX_API_KEY_EU
    || keys.SONIOX_API_KEY_IN,
  );
}

function closedLabel(raw: string | null | undefined, fallback = "other"): string {
  if (typeof raw !== "string") return fallback;
  const lower = raw.trim().toLowerCase();
  return CLOSED_TOKEN_RE.test(lower) ? lower : fallback;
}

function recordVoiceLiveEventMetric(event: string, reason: string): void {
  try {
    voiceLiveEventsTotal.labels(event, closedLabel(reason)).inc();
  } catch {
    // Telemetry must never disrupt live audio sessions.
  }
}

function createVoiceLiveEventLogger(
  tracer: Pick<Tracer, "emitEvent">,
  onEvent?: (event: LiveEvent) => void,
): (event: LiveEvent) => void {
  return (event) => {
    try {
      switch (event.event) {
        case "voice_summary": {
          emitVoiceDictationSummaryFromLiveSummary(tracer, event);
          recordVoiceLiveEventMetric("voice_summary", event.end_reason);
          break;
        }
        case "refused": {
          recordVoiceLiveEventMetric("refused", event.why);
          tracer.emitEvent("slock.voice.dictation_refused", {
            surface: "server",
            attrs: {
              transport: event.transport,
              why: event.why,
              ...(event.country && /^[A-Z]{2}$/.test(event.country) ? { country: event.country } : {}),
              ...(event.ingress && CLOSED_TOKEN_RE.test(event.ingress) ? { ingress: event.ingress } : {}),
            },
          });
          break;
        }
        case "rate_limited": {
          recordVoiceLiveEventMetric("rate_limited", event.provider);
          tracer.emitEvent("slock.voice.dictation_rate_limited", {
            surface: "server",
            attrs: { provider: closedLabel(event.provider) },
          });
          break;
        }
        case "quota_degraded": {
          recordVoiceLiveEventMetric("quota_degraded", "store_error");
          tracer.emitEvent("slock.voice.dictation_quota_degraded", {
            surface: "server",
            attrs: { grant_s: event.grant_s, degraded_used_s: event.degraded_used_s },
          });
          break;
        }
        case "quota_refused": {
          recordVoiceLiveEventMetric("quota_refused", event.transport);
          tracer.emitEvent("slock.voice.dictation_quota_refused", {
            surface: "server",
            attrs: { transport: event.transport },
          });
          break;
        }
        case "upstream_retry": {
          recordVoiceLiveEventMetric("upstream_retry", event.why);
          tracer.emitEvent("slock.voice.dictation_upstream_retry", {
            surface: "server",
            attrs: { provider: closedLabel(event.provider), why: event.why },
          });
          break;
        }
        case "store_error": {
          recordVoiceLiveEventMetric("store_error", event.op);
          break;
        }
        case "refine_disabled": {
          recordVoiceLiveEventMetric("refine_disabled", event.why);
          break;
        }
      }
    } catch {
      // Never let telemetry handlers throw into active streams.
    }
    try {
      onEvent?.(event);
    } catch {
      // Test/observer hooks must not disrupt stream execution.
    }
  };
}

export interface CreateRaftVoiceLiveCoreOptions {
  env?: NodeJS.ProcessEnv;
  store?: LiveStore;
  opusPool?: OpusDecodePool;
  dial?: WsDialer;
  refine?: Refiner | null;
  tracer?: Pick<Tracer, "emitEvent">;
  clock?: () => number;
  limits?: Partial<LiveLimits>;
  timings?: Partial<LiveTimings>;
  onEvent?: (event: LiveEvent) => void;
}

export interface RaftVoiceLiveRuntime {
  readonly core: LiveCore;
  readonly opusPool: OpusDecodePool;
  readonly configured: boolean;
  readonly refineConfigured: boolean;
  drain(opts?: { graceMs?: number }): Promise<void>;
  destroy(): Promise<void>;
}

/**
 * Instantiate Raft's internal voice dictation engine backed by `@holtjs/live/server/core`.
 * Returns `null` only when no permit signing secret (`VOICE_DICTATION_PERMIT_SECRET` or
 * `JWT_SECRET`) is available. When `SONIOX_API_KEY` is unset, returns a runtime whose
 * `health().ok` is `false` and whose stream/dictate entrypoints fail closed with 503.
 */
export function createRaftVoiceLiveCore(options: CreateRaftVoiceLiveCoreOptions = {}): RaftVoiceLiveRuntime | null {
  const env = options.env ?? process.env;
  const permitKey = resolveVoiceLivePermitKey(env);
  if (!permitKey) return null;

  const rawKid = env.VOICE_DICTATION_PERMIT_KEY_ID?.trim() ?? "";
  const kid = KID_RE.test(rawKid) ? rawKid : DEFAULT_VOICE_LIVE_PERMIT_KID;

  const keys = buildSonioxEnv(env);
  const configured = hasAnySonioxKey(keys);
  const capacity = resolveVoiceLiveCapacityConfig(env);
  const tracer = options.tracer ?? noopTracer;
  const log = createVoiceLiveEventLogger(tracer, options.onEvent);

  let refiner: Refiner | undefined;
  if (options.refine !== undefined) {
    refiner = options.refine ?? undefined;
  } else {
    const refineCfg = resolveVoiceLiveRefineConfig(env);
    if (refineCfg) {
      refiner = openAiCompatibleRefiner({
        apiKey: refineCfg.apiKey,
        baseUrl: refineCfg.baseUrl,
        model: refineCfg.model,
        ...(refineCfg.extraBody ? { extraBody: { ...refineCfg.extraBody } } : {}),
      });
    } else if (env.VOICE_DICTATION_REFINE_API_KEY?.trim() && env.VOICE_DICTATION_REFINE_BASE_URL?.trim() && !env.VOICE_DICTATION_REFINE_MODEL?.trim()) {
      log({ event: "refine_disabled", why: "custom_base_without_model" });
      console.warn("[voice-live] VOICE_DICTATION_REFINE_BASE_URL requires VOICE_DICTATION_REFINE_MODEL; refinement disabled");
    }
  }

  const opusPool = options.opusPool ?? createOpusWorkerPool({ size: parseOpusWorkerPoolSize(env) });
  const ownsOpusPool = options.opusPool === undefined;
  const store = options.store ?? createVoiceLiveStore();
  const dial = options.dial ?? wsDialer(
    WebSocket as unknown as Parameters<typeof wsDialer>[0],
  );

  const core = createLiveCore({
    keys,
    signing: { kid, secret: new Uint8Array(permitKey) },
    store,
    dial,
    log,
    ...(refiner ? { refine: refiner } : {}),
    opus: opusPool,
    project: DEFAULT_VOICE_LIVE_PROJECT,
    app: DEFAULT_VOICE_LIVE_APP,
    ...(options.clock ? { clock: options.clock } : {}),
    limits: {
      streamsPerReplica: capacity.maxActiveStreamsPerReplica,
      streamsPerSub: DEFAULT_VOICE_LIVE_STREAMS_PER_SUB,
      ...options.limits,
    },
    ...(options.timings ? { timings: options.timings } : {}),
  });

  let drainPromise: Promise<void> | null = null;
  let destroyed = false;

  return {
    core,
    opusPool,
    configured,
    refineConfigured: Boolean(refiner),
    drain(drainOpts?: { graceMs?: number }): Promise<void> {
      if (!drainPromise) {
        drainPromise = core.drain({ graceMs: drainOpts?.graceMs ?? DEFAULT_VOICE_LIVE_DRAIN_GRACE_MS });
      }
      return drainPromise;
    },
    async destroy(): Promise<void> {
      if (destroyed) return;
      destroyed = true;
      if (ownsOpusPool) {
        await opusPool.destroy();
      }
    },
  };
}

let activeRuntime: RaftVoiceLiveRuntime | null = null;

/** Initialize and register the process-wide Raft voice dictation runtime (called at server startup). */
export function initRaftVoiceLiveCore(options: CreateRaftVoiceLiveCoreOptions = {}): RaftVoiceLiveRuntime | null {
  if (activeRuntime) return activeRuntime;
  const runtime = createRaftVoiceLiveCore(options);
  activeRuntime = runtime;
  if (runtime) {
    setVoiceLiveStatsProvider(() => runtime.core.stats());
  } else {
    setVoiceLiveStatsProvider(null);
  }
  return runtime;
}

/** Return the initialized process-wide Raft voice dictation runtime, or `null` if not initialized/configured. */
export function getRaftVoiceLiveRuntime(): RaftVoiceLiveRuntime | null {
  return activeRuntime;
}

/** Return the initialized `LiveCore`, or `null` if not initialized/configured. */
export function getRaftVoiceLiveCore(): LiveCore | null {
  return activeRuntime?.core ?? null;
}

/**
 * Begin two-tier drain on the process-wide voice dictation engine:
 * idle warm v3 sockets close immediately with 1001, new streams/dictates refuse with 503,
 * and active speaking utterances finish cleanly up to `graceMs` (default 30 s).
 */
export function drainRaftVoiceLiveCore(opts?: { graceMs?: number }): Promise<void> {
  if (!activeRuntime) return Promise.resolve();
  return activeRuntime.drain(opts);
}

/** Destroy the process-wide voice dictation runtime (terminates Opus worker threads cleanly). */
export async function shutdownRaftVoiceLiveCore(): Promise<void> {
  const runtime = activeRuntime;
  activeRuntime = null;
  setVoiceLiveStatsProvider(null);
  if (runtime) {
    await runtime.destroy();
  }
}

/** Replace the process-wide runtime in tests; returns a restore function. */
export function setRaftVoiceLiveRuntimeForTests(runtime: RaftVoiceLiveRuntime | null): () => void {
  const previous = activeRuntime;
  activeRuntime = runtime;
  setVoiceLiveStatsProvider(runtime ? () => runtime.core.stats() : null);
  return () => {
    activeRuntime = previous;
    setVoiceLiveStatsProvider(previous ? () => previous.core.stats() : null);
  };
}
