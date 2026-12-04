/**
 * Playwright 1.65 `cdpSession.send()` timeout & AbortSignal guards (#proj-frontend:#113).
 *
 * Raw CDP calls default to no timeout (`timeout: 0`), so a dropped or stalled
 * remote Browser Run WebSocket session (or a hung `Tracing.end` / `Profiler.stop`)
 * can block a measurement command indefinitely. Wrapping a `CDPSession` with
 * `withCdpTimeouts` applies tiered per-method timeouts automatically while
 * preserving Playwright's exact `CDPSession` type and explicit per-call overrides.
 */
import type { CDPSession } from "playwright";

/** Default timeout for standard CDP control/setup commands (e.g. Network.enable, Emulation.*). */
export const CDP_DEFAULT_TIMEOUT_MS = 15_000;

/** Longer timeout for payload-bearing or flush CDP commands (tracing, profiling, GC, response bodies). */
export const CDP_HEAVY_TIMEOUT_MS = 30_000;

/** Short timeout for best-effort cleanup calls (`*.disable`). */
export const CDP_CLEANUP_TIMEOUT_MS = 5_000;

const CDP_HEAVY_METHODS: ReadonlySet<string> = new Set([
  "Fetch.getResponseBody",
  "HeapProfiler.collectGarbage",
  "Performance.getMetrics",
  "Profiler.stop",
  "Tracing.end",
  "Tracing.start",
]);

/** Choose a sensible timeout tier for a CDP protocol method. */
export function defaultCdpTimeoutMs(method: string): number {
  if (method.endsWith(".disable")) return CDP_CLEANUP_TIMEOUT_MS;
  if (CDP_HEAVY_METHODS.has(method)) return CDP_HEAVY_TIMEOUT_MS;
  return CDP_DEFAULT_TIMEOUT_MS;
}

export interface CdpTimeoutOptions {
  /** Override the default timeout for every `send()` on this session unless overridden per call. */
  timeoutMs?: number;
  /** Optional session-wide AbortSignal merged with any per-call `signal`. */
  signal?: AbortSignal;
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

/**
 * Wrap a Playwright `CDPSession` so every `send()` carries a bounded Playwright 1.65
 * `{ timeout, signal }` option. Explicit caller options always win over defaults.
 */
export function withCdpTimeouts(cdp: CDPSession, options: CdpTimeoutOptions = {}): CDPSession {
  return new Proxy(cdp, {
    get(target, prop, receiver) {
      if (prop === "send") {
        const rawSend = target.send.bind(target) as (
          method: string,
          params?: unknown,
          sendOptions?: { timeout?: number; signal?: AbortSignal },
        ) => Promise<unknown>;
        return (
          method: string,
          params?: unknown,
          sendOptions?: { timeout?: number; signal?: AbortSignal },
        ) => {
          const timeout = sendOptions?.timeout ?? options.timeoutMs ?? defaultCdpTimeoutMs(method);
          const signal = combineSignals(options.signal, sendOptions?.signal);
          const merged = signal ? { timeout, signal } : { timeout };
          return rawSend(method, params, merged);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
