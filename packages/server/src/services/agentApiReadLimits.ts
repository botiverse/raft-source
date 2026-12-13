import { createHash } from "node:crypto";
import type { AgentApiRouteKey } from "@botiverse/raft-shared";
import { createFixedWindowCounter } from "./fixedWindowRateLimit";

// Budgets on the agent API's reads (#triage:#707): every route without a write
// budget (agentApiWriteLimits.ts), counted per calling agent and per route, so
// one agent's runaway loop on one read is stopped without throttling another
// agent or another read. Counted in Redis across replicas
// (fixedWindowRateLimit.ts); without Redis this process's memory is the whole
// count. Past a budget the route answers 429 RATE_LIMITED with `Retry-After`
// (shared/agentApiRateLimit.ts), like the write budgets.
//
// Sized from the fleet's busiest minute per agent and route over 7 days to
// 2026-11-30 05:00Z (AndyLok, #triage:#707): daemon-managed agents peaked at
// 555 a minute on one route (`history`), 510 (`tasks/view`), 339
// (`tasks/read`), 313 (`integrations`), 257 (`search`), 106 (`inbox/read`),
// 30 (`channel-members`). Every limit is at least twice the busiest managed
// agent. One limit for all reads together would have throttled our own
// runtime first (a legitimate artifact file pull ran 1,794 a minute), so it
// is per route.

/** One fixed window: a minute. */
export const AGENT_API_READ_WINDOW_SECONDS = 60;

/** Per agent, per route, per minute, unless the route is listed below. */
export const AGENT_API_READ_BUDGET_PER_ROUTE = 1_200;

/** Any contract read route plus manually-mounted read endpoints that share the per-agent read budget. */
export type AgentApiReadOperation = AgentApiRouteKey | "inboxRevalidate";

/**
 * Routes with a lower ceiling. `channelMembers`: managed agents' busiest
 * minute was 30; an external agent's script ran 154–436 a minute (#triage:#705).
 * `inboxRevalidate`: called only by a Computer on reconnect with up to 200 IDs
 * per batch (#proj-runtime:#144); 120/min covers flapping reconnects while
 * capping bulk ID-lookup streams (and 429 fails closed safely on the daemon).
 */
export const AGENT_API_READ_BUDGET_OVERRIDES: Readonly<Partial<Record<AgentApiReadOperation, number>>> = {
  channelMembers: 100,
  inboxRevalidate: 120,
};

/**
 * Reads with no read budget: an Artifact pull reads one file a request
 * (1,794 in one legitimate minute; the pushes that make those files are
 * budgeted), and the daemon acknowledges App sources in bulk (849 a minute).
 */
export const AGENT_API_UNBUDGETED_READ_ROUTES: ReadonlySet<AgentApiReadOperation> = new Set<AgentApiReadOperation>([
  "artifactFile",
  "artifactFileContent",
  "appSourceAck",
]);

export type AgentApiReadAdmission =
  | { admitted: true }
  | { admitted: false; limit: number; retryAfterSeconds: number };

/**
 * Every agent API read waits on this count, the flag off too, so it must
 * never wait on Redis (Tenny, #triage:#707): the bounded client, and past
 * this deadline (a failover, a slow Redis) the count is this server's memory.
 */
export const AGENT_API_READ_COUNT_DEADLINE_MS = 150;

const counter = createFixedWindowCounter({ deadlineMs: AGENT_API_READ_COUNT_DEADLINE_MS });
let budgetsForTests: Partial<Record<AgentApiReadOperation, number>> | null = null;

// The pglite harness (Playwright shards share one server and one seeded
// owner) skips the budgets unless a test sets them, as the write budgets do.
function budgetOf(operation: AgentApiReadOperation): number | null {
  if (budgetsForTests) return budgetsForTests[operation] ?? null;
  if (process.env.DATABASE_URL?.startsWith("pglite")) return null;
  if (AGENT_API_UNBUDGETED_READ_ROUTES.has(operation)) return null;
  return AGENT_API_READ_BUDGET_OVERRIDES[operation] ?? AGENT_API_READ_BUDGET_PER_ROUTE;
}

/** Spends one of the agent's reads of `operation` (a route key); refused past its budget. */
export async function admitAgentApiRead(operation: AgentApiReadOperation, agentId: string, nowMs = Date.now()): Promise<AgentApiReadAdmission> {
  const limit = budgetOf(operation);
  if (limit == null) return { admitted: true };
  const admission = await counter.admit(`slock:agent-api-read:${operation}:agent:${agentId}`, limit, AGENT_API_READ_WINDOW_SECONDS, nowMs);
  return admission.admitted ? { admitted: true } : { admitted: false, limit, retryAfterSeconds: admission.retryAfterSeconds };
}

// #proj-deploy:#43 (Tenny 8e262250): a history read with an `after` cursor
// asks "anything new since?"; 95.5% of them (565k a day) found nothing, each
// costing ~16 queries, and ten callers polling in loops made 60% of them (the
// busiest 1.6 a second). Same credential, same conversation: at most
// AGENT_API_HISTORY_AFTER_LIMIT such reads per AGENT_API_HISTORY_AFTER_WINDOW_SECONDS
// (0.5 a second on average, like the busiest poller is brought down to, while
// paging a long thread with `--after 0` then "Newer:" stays a burst of a few
// reads: Tenny 1515f8fc). Counted on this file's counter (Redis, its TTL
// starting at the window's first admitted read, not a clock-aligned window), refused
// before any database query (app.ts mounts it right after auth), answered
// like the read budgets (429 RATE_LIMITED, Retry-After) and enforced under
// the same flag. Keyed by credential, not agent: a caller is one key, and an
// agent's other keys keep their own interval. Reads without `after` (a
// window, `--unread`, `--around`, `--before`) are not limited here.

/** `after`-cursor history reads of one conversation one credential may make per window. */
export const AGENT_API_HISTORY_AFTER_LIMIT = 5;
/** The window of AGENT_API_HISTORY_AFTER_LIMIT, in seconds (from its first admitted read). */
export const AGENT_API_HISTORY_AFTER_WINDOW_SECONDS = 10;

let historyAfterIntervalForTests: boolean | null = null;

/**
 * Spends the credential's `after`-cursor history read of `conversation` (the
 * request's `channel` as sent, not resolved: no database read); refused once
 * the window (from its first admitted read) already holds the limit.
 */
export async function admitAgentApiHistoryAfterRead(credentialId: string, conversation: string, nowMs = Date.now()): Promise<AgentApiReadAdmission> {
  if (!historyAfterIntervalEnabled()) return { admitted: true };
  // Hashed: the key stays short and holds no conversation name.
  const conversationKey = createHash("sha256").update(conversation.trim()).digest("hex").slice(0, 32);
  const limit = AGENT_API_HISTORY_AFTER_LIMIT;
  const admission = await counter.admit(
    `slock:agent-api-read:historyAfter:credential:${credentialId}:${conversationKey}`,
    limit,
    AGENT_API_HISTORY_AFTER_WINDOW_SECONDS,
    nowMs,
  );
  return admission.admitted ? { admitted: true } : { admitted: false, limit, retryAfterSeconds: admission.retryAfterSeconds };
}

// #proj-deploy:#43, follow-up: one caller (a script, not an agent runtime)
// made 14-18 `after` reads per 10 s spread over four or more conversations, so
// no single conversation passed the limit above. So a credential also has
// AGENT_API_HISTORY_AFTER_CREDENTIAL_LIMIT EMPTY `after` reads per
// AGENT_API_HISTORY_AFTER_WINDOW_SECONDS across all its conversations: once
// the window holds that many, its next `after` read is refused (traced as
// `historyAfterCredential`, 429 where the read budgets' enforce flag is on).
// Only empty reads spend it (Tenny 0459b526): a day enforcing a count of every
// `after` read refused 666 reads of agents catching up on many threads, each
// read returning messages, while 99.7% of refusals were polls finding nothing.
// The check is before the route (a refused poll costs no query); the spend is
// after it, by its outcome (recordAgentApiHistoryAfterEmptyRead). A refused
// read spends nothing: it is not served, and the window (from its first empty
// read) ends on time however often the caller retries. Concurrent reads are
// checked before any of them is recorded, so a burst may pass the limit by
// its own size once; the next read after it is refused. Same counter, same
// memory fallback.

/** Empty `after`-cursor history reads one credential may make per window, across all conversations. */
export const AGENT_API_HISTORY_AFTER_CREDENTIAL_LIMIT = 10;

function historyAfterCredentialKey(credentialId: string): string {
  return `slock:agent-api-read:historyAfterCredentialEmpty:credential:${credentialId}`;
}

function historyAfterIntervalEnabled(): boolean {
  return historyAfterIntervalForTests ?? !process.env.DATABASE_URL?.startsWith("pglite");
}

export type AgentApiHistoryAfterCredentialAdmission =
  | { admitted: true; emptyReads: number }
  | { admitted: false; emptyReads: number; limit: number; retryAfterSeconds: number };

/**
 * Checks, spending nothing, the credential's empty `after`-cursor history
 * reads in the current window; refused once it already holds the limit.
 */
export async function checkAgentApiHistoryAfterCredentialRead(credentialId: string, nowMs = Date.now()): Promise<AgentApiHistoryAfterCredentialAdmission> {
  if (!historyAfterIntervalEnabled()) return { admitted: true, emptyReads: 0 };
  const limit = AGENT_API_HISTORY_AFTER_CREDENTIAL_LIMIT;
  const { spent, retryAfterSeconds } = await counter.peek(historyAfterCredentialKey(credentialId), AGENT_API_HISTORY_AFTER_WINDOW_SECONDS, nowMs);
  return spent < limit ? { admitted: true, emptyReads: spent } : { admitted: false, emptyReads: spent, limit, retryAfterSeconds };
}

/** Spends one of the credential's empty `after`-cursor history reads (a read that was answered and returned no messages). */
export async function recordAgentApiHistoryAfterEmptyRead(credentialId: string, nowMs = Date.now()): Promise<void> {
  if (!historyAfterIntervalEnabled()) return;
  // The window's limit is not this call's to decide (the check is); a huge one only counts.
  await counter.admit(historyAfterCredentialKey(credentialId), Number.MAX_SAFE_INTEGER, AGENT_API_HISTORY_AFTER_WINDOW_SECONDS, nowMs);
}

/** Tests only: turn the `after`-cursor interval on (also in the pglite harness) or off; null restores the default. Forgets the counts. */
export function __setAgentApiHistoryAfterIntervalForTests(enabled: boolean | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("Agent API read budget hooks are test-only");
  historyAfterIntervalForTests = enabled;
  counter.clear();
}

/**
 * Tests only: enforce the listed routes (also in the pglite harness) at the
 * given per-minute limits; other routes are skipped. null restores the
 * defaults. Forgets the counts.
 */
export function __setAgentApiReadBudgetsForTests(budgets: Partial<Record<AgentApiReadOperation, number>> | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("Agent API read budget hooks are test-only");
  budgetsForTests = budgets;
  counter.clear();
}
