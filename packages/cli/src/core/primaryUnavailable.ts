// R5 1d (#proj-deploy:#49): the CLI's side of the Server's `503
// primary_unavailable` (shared primaryUnavailable.ts). A request safe to
// repeat is sent again after the Server's wait plus jitter, a few times within
// a budget, so a short outage passes without the agent retrying in a tight
// loop; then one plain sentence. A write that is not safe to repeat is never
// sent again: its result is unknown, and that is what is said.

import {
  PRIMARY_UNAVAILABLE_CODE,
  PRIMARY_UNAVAILABLE_MAX_RETRIES,
  PRIMARY_UNAVAILABLE_RETRY_BUDGET_MS,
  primaryUnavailableRetryDelayMs,
} from "@botiverse/raft-shared/src/primaryUnavailable";

import { CliError, serverRefusalCode } from "./errors";

type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

const realSleep: Sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) {
    reject(signal.reason);
    return;
  }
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

let sleep: Sleep = realSleep;
let random: () => number = Math.random;

/** Test-only: replace the wait (and the jitter's randomness); returns a restore. */
export function setPrimaryUnavailableWaitForTests(next: { sleep?: Sleep; random?: () => number }): () => void {
  const before = { sleep, random };
  if (next.sleep) sleep = next.sleep;
  if (next.random) random = next.random;
  return () => {
    sleep = before.sleep;
    random = before.random;
  };
}

/** The retries of one request: how many were made and how long was waited. */
export class PrimaryUnavailableRetry {
  retries = 0;
  waitedMs = 0;

  /**
   * Waits before the next send and says whether to send: false once
   * PRIMARY_UNAVAILABLE_MAX_RETRIES were made or the next wait would pass
   * PRIMARY_UNAVAILABLE_RETRY_BUDGET_MS.
   */
  async waitBeforeNext(retryAfter: string | null, signal?: AbortSignal): Promise<boolean> {
    if (this.retries >= PRIMARY_UNAVAILABLE_MAX_RETRIES) return false;
    const delay = primaryUnavailableRetryDelayMs(retryAfter, random);
    if (this.waitedMs + delay > PRIMARY_UNAVAILABLE_RETRY_BUDGET_MS) return false;
    await sleep(delay, signal);
    this.retries += 1;
    this.waitedMs += delay;
    return true;
  }
}

/** Whether a non-JSON-path answer's body is the `primary_unavailable` one (read from a clone). */
export async function primaryUnavailableBody(res: { json(): Promise<unknown> }): Promise<boolean> {
  const body = await res.json().catch(() => null) as { code?: unknown; errorCode?: unknown } | null;
  return (body?.code ?? body?.errorCode) === PRIMARY_UNAVAILABLE_CODE;
}

/** The sentence for a write the CLI did not send again: what it did is unknown. */
export const PRIMARY_UNAVAILABLE_WRITE_UNKNOWN_SENTENCE =
  "Raft's database became unavailable while this ran, so whether it took effect is unknown.";
export const PRIMARY_UNAVAILABLE_WRITE_UNKNOWN_NEXT =
  "Check whether it took effect (read the conversation, task or list it changes) before running it again; running it again blindly may do it twice.";

/**
 * A read that moves the read position (`--unread`, `inbox read`, the events
 * read) is never sent again either, but it changed nothing anyone else sees:
 * what may have moved is only where the agent's unread starts.
 */
export function isPrimaryUnavailableConsumingRead(method: string, target: URL): boolean {
  const upper = method.toUpperCase();
  if (upper === "GET" || upper === "HEAD") return true;
  return upper === "POST" && target.pathname === "/internal/agent-api/inbox/read";
}

/** The sentence for a read that moves the read position and was not sent again. */
export const PRIMARY_UNAVAILABLE_CONSUMING_READ_SENTENCE =
  "Raft's database became unavailable while this read ran, so your read position may already have moved past messages you did not see.";
export const PRIMARY_UNAVAILABLE_CONSUMING_READ_NEXT =
  "Read the conversation again without --unread (raft message read --target <target>, or raft task read for a task) to see what you may have missed before relying on what is unread.";

/**
 * A read still refused after its retries (or with none left in the budget):
 * nothing was changed, and running it again later is safe.
 */
export function primaryUnavailableCliError(retry: PrimaryUnavailableRetry): CliError {
  const tried = retry.retries === 0
    ? ""
    : ` (tried ${retry.retries + 1} times over ${Math.round(retry.waitedMs / 1000)} seconds)`;
  return new CliError({
    code: serverRefusalCode(PRIMARY_UNAVAILABLE_CODE),
    message: `Raft's database is temporarily unavailable${tried}.`,
    retryable: true,
    suggestedNextAction: "Wait a minute, then run the same command again; nothing was changed.",
  });
}
