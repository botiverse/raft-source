// R5 1d (#proj-deploy:#49, design #proj-deploy:#38 "first step" item 6): the
// Server answers `503` with `code: "primary_unavailable"` and a `Retry-After`
// (whole seconds) when its primary database is unavailable (Cody,
// #proj-deploy:#48). Clients judge it by the status and the code, never the
// text. The same answer can come after a write whose commit acknowledgement
// was lost, so it never proves a write failed: only a request that is safe to
// repeat is sent again, a bounded number of times; any other write's result
// is unknown and is said to be.

export const PRIMARY_UNAVAILABLE_CODE = "primary_unavailable";

/** How many times a safe request is sent again after the first answer. */
export const PRIMARY_UNAVAILABLE_MAX_RETRIES = 3;
/** The longest single wait, whatever `Retry-After` says. */
export const PRIMARY_UNAVAILABLE_MAX_WAIT_MS = 30_000;
/** The wait when `Retry-After` is missing or unreadable. */
export const PRIMARY_UNAVAILABLE_DEFAULT_WAIT_MS = 2_000;
/** All waits of one request together stay within this. */
export const PRIMARY_UNAVAILABLE_RETRY_BUDGET_MS = 60_000;

/** Whether an answer is the Server's `503 primary_unavailable`. */
export function isPrimaryUnavailableAnswer(status: number, code: string | null | undefined): boolean {
  return status === 503 && code === PRIMARY_UNAVAILABLE_CODE;
}

/**
 * The wait before sending again: `Retry-After` (whole seconds, at least 1),
 * plus up to half of it at random so clients that were refused together don't
 * come back together; at most PRIMARY_UNAVAILABLE_MAX_WAIT_MS.
 */
export function primaryUnavailableRetryDelayMs(retryAfter: string | null | undefined, random: () => number = Math.random): number {
  const trimmed = retryAfter?.trim() ?? "";
  const seconds = /^\d{1,6}$/.test(trimmed) ? Number(trimmed) : null;
  const base = seconds === null ? PRIMARY_UNAVAILABLE_DEFAULT_WAIT_MS : Math.max(1, seconds) * 1000;
  const jittered = base + Math.floor(random() * (base / 2));
  return Math.min(PRIMARY_UNAVAILABLE_MAX_WAIT_MS, jittered);
}

/**
 * Agent API writes whose Server handler honours a body `idempotencyKey`: a
 * repeat with the same key replays the first answer and writes nothing, and a
 * unique index makes concurrent repeats land once (messages.agent_send_key,
 * message_card_revisions.idempotency_key, agent_api_idempotency_keys).
 * `POST /assistant/notify` took an `idempotency_key` the Server never used, so
 * it was never here.
 */
export const AGENT_API_IDEMPOTENCY_KEYED_WRITES: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: "POST", path: /^\/internal\/agent-api\/send$/ },
  { method: "POST", path: /^\/internal\/agent-api\/v2\/send$/ },
  { method: "POST", path: /^\/internal\/agent-api\/tasks\/reply$/ },
  { method: "POST", path: /^\/internal\/agent-api\/tasks$/ },
  { method: "POST", path: /^\/internal\/agent-api\/prepare-action$/ },
  { method: "PUT", path: /^\/internal\/agent-api\/messages\/[^/]+\/card$/ },
];

/** Only a small body already held in memory is sent again. */
export const AGENT_API_REPEAT_MAX_BODY_BYTES = 1024 * 1024;

/**
 * Whether sending this agent API request again cannot change its outcome: a
 * read that consumes nothing, or a keyed write that carries its key. A repeat
 * of anything else after a lost answer could do it twice, or (a consuming
 * read) hand over the next batch instead of failing visibly.
 */
export function isAgentApiRequestSafeToRepeat(method: string, target: URL, bodyText: string | null | undefined): boolean {
  const upper = method.toUpperCase();
  if (upper === "GET" || upper === "HEAD") {
    // GETs that consume on the Server: a repeat after a lost answer would
    // hand over the next batch (or nothing) instead of failing visibly.
    if (target.pathname === "/internal/agent-api/events") return false;
    // Any `unread=true` read (history, a task's conversation, the next route on
    // the shared history read) moves the read position: a repeat after a lost
    // answer would come back "no unread" and the agent would never see them.
    if (target.searchParams.get("unread") === "true") return false;
    return true;
  }
  if (!AGENT_API_IDEMPOTENCY_KEYED_WRITES.some((route) => route.method === upper && route.path.test(target.pathname))) return false;
  if (typeof bodyText !== "string") return false;
  if (new TextEncoder().encode(bodyText).byteLength > AGENT_API_REPEAT_MAX_BODY_BYTES) return false;
  try {
    const parsed = JSON.parse(bodyText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const key = (parsed as { idempotencyKey?: unknown }).idempotencyKey;
    return typeof key === "string" && key.trim().length > 0;
  } catch {
    return false;
  }
}
