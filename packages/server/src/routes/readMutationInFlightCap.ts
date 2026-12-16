/**
 * Per-person cap on in-flight read mutations (#triage:#824).
 *
 * Every read mutation of one principal (Mark as Read, read-all, Done, Mark as
 * Unread) serializes on that principal's `read_mutation_authorities` row
 * (`lockAuthority`, services/readMutationSequencer.ts), and the compatibility
 * path keeps re-taking that lock while it waits for its own mutation. So a
 * burst from one browser session (2026-12-11: 628 requests in 115 s, up to 115
 * in flight) cannot go faster than one at a time, but each waiting request held
 * a primary connection, and 100+ blocked connections slowed everyone.
 *
 * This middleware counts the caller's read-mutation requests in flight on this
 * process and refuses one past the cap with 429 `read_mutation_busy` and
 * Retry-After, before the handler runs: before any database connection or
 * transaction is taken. Nothing is admitted for a refused request, which is why
 * this is a 429 and not the existing 202 (`READ_MUTATION_PENDING` means "admitted
 * durably, the worker will apply it"; a 202 here would tell the client a read or
 * Done was kept when it was dropped). The web client sends a 429
 * `read_mutation_busy` again after Retry-After, a few times
 * (packages/web/src/api/readMutationBusy.ts, #proj-deploy:#100); only once those
 * run out does the caller treat it as a failed write (a Done row comes back, a
 * held read is released, and the list is read again).
 *
 * Per process, in memory: the thing to protect is each task's own pool (a
 * waiting request holds a connection of that pool), and one principal's
 * requests cannot run in parallel anyway. With N tasks a person holds at most
 * N x cap primary connections for read mutations, never more. No Redis round
 * trip, nothing to leak when a task dies.
 *
 * READ_MUTATION_IN_FLIGHT_CAP sets the cap. The default is 0 (off): today's
 * web and desktop clients (1.63.x) send a bulk clear as one Done + read-all per
 * row, all at once (2026-12-11: ~290 distinct rows), so a cap would refuse
 * most of a real clear. Production sets the recommended cap (4: a Done and its
 * read-all twice over) once #triage:#823 (batched bulk clear) has shipped to
 * web and desktop (Tenny, #triage:#824). While on, during a real database
 * stall requests hold their slots for the whole wait, so a person's fifth read
 * is refused where it would otherwise be admitted with a 202: accepted load
 * shedding.
 */
import type { NextFunction, Request, Response } from "express";
import { readMutationInFlightRefusedTotal } from "../metrics";
import { safeAddTraceEvent } from "../tracing/semanticTrace";
import { refuse } from "../lib/refusal";

export const READ_MUTATION_IN_FLIGHT_CAP_ENV = "READ_MUTATION_IN_FLIGHT_CAP";
export const DEFAULT_READ_MUTATION_IN_FLIGHT_CAP = 0;
/** The value production turns on once #triage:#823 has shipped. */
export const RECOMMENDED_READ_MUTATION_IN_FLIGHT_CAP = 4;
export const READ_MUTATION_BUSY_CODE = "read_mutation_busy";
export const READ_MUTATION_BUSY_RETRY_AFTER_SECONDS = 1;

/** The routes the cap guards: the `route` label of the refusal metric. Closed list, so the series stay bounded. */
export type ReadMutationCapRoute =
  | "channel_read"
  | "channel_read_all"
  | "conversation_read_all"
  | "channel_unread"
  | "inbox_read_all"
  | "inbox_done"
  | "thread_done";

export const READ_MUTATION_CAP_ROUTES: readonly ReadMutationCapRoute[] = [
  "channel_read",
  "channel_read_all",
  "conversation_read_all",
  "channel_unread",
  "inbox_read_all",
  "inbox_done",
  "thread_done",
];

for (const route of READ_MUTATION_CAP_ROUTES) readMutationInFlightRefusedTotal.inc({ route }, 0);

/** The cap from the environment: a non-negative integer, else the default (0 = no cap). */
export function resolveReadMutationInFlightCap(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[READ_MUTATION_IN_FLIGHT_CAP_ENV];
  if (raw === undefined || raw.trim() === "") return DEFAULT_READ_MUTATION_IN_FLIGHT_CAP;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_READ_MUTATION_IN_FLIGHT_CAP;
}

const inFlightByPrincipal = new Map<string, number>();

/** How many read mutations `userId` has in flight on this process (tests, diagnostics). */
export function readMutationsInFlight(userId: string): number {
  return inFlightByPrincipal.get(userId) ?? 0;
}

/** Test hook: forget every count. */
export function resetReadMutationInFlightForTests(): void {
  inFlightByPrincipal.clear();
  lastRefusalLogAtMs.clear();
}

/**
 * Takes a slot for `userId`; null when the cap is reached. The returned
 * release gives the slot back once, however often it is called.
 */
export function tryTakeReadMutationSlot(userId: string, cap: number = resolveReadMutationInFlightCap()): (() => void) | null {
  if (cap <= 0) return () => {};
  const current = inFlightByPrincipal.get(userId) ?? 0;
  if (current >= cap) return null;
  inFlightByPrincipal.set(userId, current + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (inFlightByPrincipal.get(userId) ?? 1) - 1;
    if (left <= 0) inFlightByPrincipal.delete(userId);
    else inFlightByPrincipal.set(userId, left);
  };
}

/** One refusal log line per person per this interval; the metric counts every one. */
const REFUSAL_LOG_INTERVAL_MS = 10_000;
const lastRefusalLogAtMs = new Map<string, { atMs: number; suppressed: number }>();

function logRefusal(userId: string, route: ReadMutationCapRoute, cap: number): void {
  const nowMs = Date.now();
  const last = lastRefusalLogAtMs.get(userId);
  if (last && nowMs - last.atMs < REFUSAL_LOG_INTERVAL_MS) {
    last.suppressed += 1;
    return;
  }
  // Bounded: a person's entry is replaced, never added to, after the interval.
  if (lastRefusalLogAtMs.size > 10_000) lastRefusalLogAtMs.clear();
  lastRefusalLogAtMs.set(userId, { atMs: nowMs, suppressed: 0 });
  console.warn("[ReadMutationInFlightCap] refused: read mutations in flight at the cap", {
    userId,
    route,
    cap,
    suppressedSinceLastLine: last?.suppressed ?? 0,
  });
}

/**
 * The 429 `read_mutation_busy` answer: nothing was written, send it again
 * after Retry-After. Given by the cap below, and by a read route whose
 * admission timed out on a lock (ReadMutationBusyError, #proj-deploy:#100).
 */
export function refuseReadMutationBusy(res: Response): void {
  res.setHeader("Cache-Control", "no-store");
  refuse(res, 429, {
    code: READ_MUTATION_BUSY_CODE,
    error: "Too many read or Done changes are still in progress for you; send this one again in a moment.",
    retryAfterSeconds: READ_MUTATION_BUSY_RETRY_AFTER_SECONDS,
  });
}

/**
 * Express middleware for a read-mutation route. Put it first on the route,
 * after auth: a refused request never reaches the handler. The slot is given
 * back when the response finishes or the connection closes.
 */
export function capReadMutationInFlight(route: ReadMutationCapRoute) {
  return <P>(req: Request<P>, res: Response, next: NextFunction): void => {
    const userId = req.userId;
    if (!userId) {
      next();
      return;
    }
    const cap = resolveReadMutationInFlightCap();
    const release = tryTakeReadMutationSlot(userId, cap);
    if (!release) {
      readMutationInFlightRefusedTotal.inc({ route });
      safeAddTraceEvent("server.read_mutation.in_flight_cap_refused", () => ({ route, cap }));
      logRefusal(userId, route, cap);
      refuseReadMutationBusy(res);
      return;
    }
    res.once("finish", release);
    res.once("close", release);
    next();
  };
}
