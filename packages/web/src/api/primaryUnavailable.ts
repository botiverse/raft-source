import { parseRetryAfterMs } from "./retryAfter";

// The server's main database is down (#proj-deploy:#38 R5, #proj-deploy:#48):
// every route that needs it answers HTTP 503 with a JSON body
// `{ code: "primary_unavailable", error: "<human text>" }` and an integer
// `Retry-After` (seconds). This file is the one rule the web reads that by:
// the API client (api/client.ts) retries reads and drives the app notice
// with it, and a caller that shows a write's failure asks it which copy to use.
//
// Status AND code, never the text. A 503 without the code (a proxy, a
// RisingWave overload, a deploy) is not this.
//
// A 503 on a write does NOT prove the write failed: the commit can land and
// the answer be lost. So a write is never retried here, and its copy says the
// result is unconfirmed, not that it failed.

export const PRIMARY_UNAVAILABLE_CODE = "primary_unavailable";

type ResponseLike = { status?: unknown; data?: unknown; headers?: unknown };

function responseOf(error: unknown): ResponseLike | undefined {
  if (!error || typeof error !== "object") return undefined;
  const response = (error as { response?: unknown }).response;
  return response && typeof response === "object" ? response as ResponseLike : undefined;
}

/** True for an answer that is HTTP 503 with body `code: "primary_unavailable"`. */
export function isPrimaryUnavailableResponse(response: ResponseLike | null | undefined): boolean {
  if (response?.status !== 503) return false;
  const data = response.data;
  return !!data && typeof data === "object" && (data as { code?: unknown }).code === PRIMARY_UNAVAILABLE_CODE;
}

/** True for a failed request (axios error or anything with `.response`) answered `503 primary_unavailable`. */
export function isPrimaryUnavailableError(error: unknown): boolean {
  return isPrimaryUnavailableResponse(responseOf(error));
}

/**
 * `reason: "replica_conflict"` (#proj-deploy:#51): a read served by a replica
 * hit a replay conflict and was refused before any body byte (Retry-After 1).
 * The database is not down: the same request, sent again whole, normally
 * answers. So it is retried once only, and it raises no app notice.
 */
export const REPLICA_CONFLICT_REASON = "replica_conflict";

export function isReplicaConflictError(error: unknown): boolean {
  if (!isPrimaryUnavailableError(error)) return false;
  const data = responseOf(error)?.data as { reason?: unknown } | undefined;
  return data?.reason === REPLICA_CONFLICT_REASON;
}

// Reads: methods the client may send again on its own. A write's 503 may
// follow a commit whose receipt was lost, so only these are ever repeated.
const REPEATABLE_METHODS = new Set(["get", "head", "options"]);

export function isRepeatableMethod(method: string | undefined): boolean {
  return REPEATABLE_METHODS.has((method ?? "get").toLowerCase());
}

/** How the client retries a read answered `primary_unavailable` (api/client.ts). */
export const PRIMARY_READ_RETRY = {
  /** Retries after the first answer; the request is sent at most 1 + this times. */
  maxRetries: 3,
  /** For a `replica_conflict` answer: one full resend, and a second conflict goes to the caller. */
  replicaConflictMaxRetries: 1,
  /** The waits of one request together never go past this; a retry that would is not made. */
  maxTotalWaitMs: 20_000,
  /** Without a usable `Retry-After`. */
  defaultDelayMs: 3_000,
  /** A shorter `Retry-After` is raised to this, a longer one capped (before jitter). */
  minDelayMs: 1_000,
  maxDelayMs: 10_000,
  /** Up to this much random time is added to each wait, so open tabs do not come back in step. */
  maxJitterMs: 1_000,
} as const;

export type PrimaryReadRetryState = { retries: number; waitedMs: number };

/**
 * The wait before retrying a read that failed with `error`, or null when it
 * is not retried: not `primary_unavailable`, or the retry cap or total-wait
 * cap is reached (the caller then sees the error as any other).
 */
export function primaryReadRetryDelayMs(
  error: unknown,
  state: PrimaryReadRetryState,
  random: () => number = Math.random,
): number | null {
  if (!isPrimaryUnavailableError(error)) return null;
  const maxRetries = isReplicaConflictError(error) ? PRIMARY_READ_RETRY.replicaConflictMaxRetries : PRIMARY_READ_RETRY.maxRetries;
  if (state.retries >= maxRetries) return null;
  const hinted = parseRetryAfterMs(responseOf(error)?.headers) ?? PRIMARY_READ_RETRY.defaultDelayMs;
  const base = Math.min(PRIMARY_READ_RETRY.maxDelayMs, Math.max(PRIMARY_READ_RETRY.minDelayMs, hinted));
  const delayMs = base + Math.floor(random() * PRIMARY_READ_RETRY.maxJitterMs);
  if (state.waitedMs + delayMs > PRIMARY_READ_RETRY.maxTotalWaitMs) return null;
  return delayMs;
}

export type PrimaryUnavailableCopy = "write" | "revoke" | "signOut";

/**
 * What a write's failure says when it was `503 primary_unavailable`, as a
 * catalog id; null for any other failure (the caller's own copy stands).
 * Never "failed": the write may have landed. `revoke` for the destructive
 * security writes (revoke a key or a login, remove a member), `signOut` for
 * signing out (this session or another device's): never shown as done, and
 * the person checks once the service is back.
 */
export function primaryUnavailableMessageId(
  error: unknown,
  kind: PrimaryUnavailableCopy,
): "app.serviceNotice.writeUnconfirmed" | "app.serviceNotice.revokeUnconfirmed" | "app.serviceNotice.signOutUnconfirmed" | null {
  if (!isPrimaryUnavailableError(error)) return null;
  if (kind === "signOut") return "app.serviceNotice.signOutUnconfirmed";
  return kind === "revoke" ? "app.serviceNotice.revokeUnconfirmed" : "app.serviceNotice.writeUnconfirmed";
}
