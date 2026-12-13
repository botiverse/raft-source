// What a retried request needs from an answer and from the clock, shared by the
// RisingWave overload retry (api/overloadRetry.ts) and the client's
// `primary_unavailable` read retry (api/client.ts). No import of the client,
// so the client itself can use it.

/** A response header, from axios' AxiosHeaders or a plain (test) object; names are lower case. */
export function readHeader(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== "object") return null;
  const getter = (headers as { get?: unknown }).get;
  const value = typeof getter === "function"
    ? (getter as (key: string) => unknown).call(headers, name)
    : (headers as Record<string, unknown>)[name];
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return null;
}

/** `Retry-After` in ms (delta-seconds or an HTTP date), uncapped; null when missing or invalid. */
export function parseRetryAfterMs(headers: unknown, nowMs = Date.now()): number | null {
  const raw = readHeader(headers, "retry-after")?.trim();
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1_000 : null;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : null;
}

/** Resolves after `ms`; rejects with the signal's reason if it aborts first. */
export function waitUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
