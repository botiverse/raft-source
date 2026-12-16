import { parseRetryAfterMs } from "./retryAfter";

// A read write (Mark as Read, read-all, Done, Mark as Unread) answered HTTP 429
// `{ code: "read_mutation_busy" }` with `Retry-After`: the server wrote nothing.
// Either the person's in-flight cap refused it (#triage:#824) or its admission
// timed out on a lock (#proj-deploy:#100). The same request is safe to send
// again, so the API client (api/client.ts) resends it after Retry-After, a few
// times, and the caller only sees the 429 once those run out. No toast, no
// rollback for a refusal that a moment later goes through.
//
// Status AND code, never the text: another 429 (rate limits) is not this.

export const READ_MUTATION_BUSY_CODE = "read_mutation_busy";

export const READ_MUTATION_BUSY_RETRY = {
  /** Retries after the first answer; the request is sent at most 1 + this times. */
  maxRetries: 3,
  /** The waits of one request together never go past this; a retry that would is not made. */
  maxTotalWaitMs: 10_000,
  /** Without a usable `Retry-After`. */
  defaultDelayMs: 1_000,
  /** A shorter `Retry-After` is raised to this, a longer one capped (before jitter). */
  minDelayMs: 500,
  maxDelayMs: 5_000,
  /** Up to this much random time is added to each wait, so a burst does not come back in step. */
  maxJitterMs: 500,
} as const;

export type ReadMutationBusyRetryState = { retries: number; waitedMs: number };

type ResponseLike = { status?: unknown; data?: unknown; headers?: unknown };

function responseOf(error: unknown): ResponseLike | undefined {
  if (!error || typeof error !== "object") return undefined;
  const response = (error as { response?: unknown }).response;
  return response && typeof response === "object" ? response as ResponseLike : undefined;
}

/** True for a failed request answered `429` with body `code: "read_mutation_busy"`. */
export function isReadMutationBusyError(error: unknown): boolean {
  const response = responseOf(error);
  if (response?.status !== 429) return false;
  const data = response.data;
  return !!data && typeof data === "object" && (data as { code?: unknown }).code === READ_MUTATION_BUSY_CODE;
}

/**
 * The wait before resending a request that failed with `error`, or null when
 * it is not resent: not `read_mutation_busy`, or the retry or total-wait cap
 * is reached (the caller then sees the 429 as any other failure).
 */
export function readMutationBusyRetryDelayMs(
  error: unknown,
  state: ReadMutationBusyRetryState,
  random: () => number = Math.random,
): number | null {
  if (!isReadMutationBusyError(error)) return null;
  if (state.retries >= READ_MUTATION_BUSY_RETRY.maxRetries) return null;
  const hinted = parseRetryAfterMs(responseOf(error)?.headers) ?? READ_MUTATION_BUSY_RETRY.defaultDelayMs;
  const base = Math.min(READ_MUTATION_BUSY_RETRY.maxDelayMs, Math.max(READ_MUTATION_BUSY_RETRY.minDelayMs, hinted));
  const delayMs = base + Math.floor(random() * READ_MUTATION_BUSY_RETRY.maxJitterMs);
  if (state.waitedMs + delayMs > READ_MUTATION_BUSY_RETRY.maxTotalWaitMs) return null;
  return delayMs;
}
