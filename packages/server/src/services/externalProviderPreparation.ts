import type { DatabaseExecutor } from "../db/index";
import type { SlackReconciliationUnconfirmableReason } from "./slackReconciliationScan";

export const CONFIRMED_THREAD_ROOT_MISSING = "confirmed_thread_root_missing" as const;

/** The attempt row the worker inserted for this provider I/O, as its outcome transaction will find it. */
export interface ExternalProviderAttemptIdentity {
  attemptId: string;
  leaseGeneration: number;
}

/**
 * A provider's request record for the attempt being started, decided inside
 * the attempt-start transaction (after every authority check there): stored on
 * the attempt row before any provider I/O, or a reason the attempt must not
 * start (no provider I/O then).
 */
export type ExternalProviderRequestRecord =
  | { kind: "record"; providerRequest: Record<string, unknown> }
  | {
    kind: "blocked";
    reason: string;
    /**
     * The claim carries a person's retry decision and the provider refuses it for good (only a person can settle the
     * reason): the worker uses that decision up in the same transaction that hands the head back (releaseClaim).
     */
    refusesRetryDecision?: true;
  };

/** A confirmed unattempted orphan can be discarded without provider I/O. */
export type ExternalProviderPreparation<Outcome> =
  | {
    ready: false; reason: string; disposition?: never; retryAfterMs?: number;
    pairBlockedReason?: SlackReconciliationUnconfirmableReason | "slack_workspace_admin_required";
    /** As ExternalProviderRequestRecord's: the person's retry this claim carries is refused for good. */
    refusesRetryDecision?: true;
  }
  | { ready: false; reason: typeof CONFIRMED_THREAD_ROOT_MISSING; disposition: "discard"; retryAfterMs?: never }
  | {
    ready: true;
    /** `attempt`: the row the worker inserted (always passed by the worker; optional for direct callers). */
    dispatch(attempt?: ExternalProviderAttemptIdentity): Promise<Outcome>;
    receipt?: Extract<Outcome, { kind: "accepted" }>;
    dispose?(): Promise<void>;
    /** Feishu (design 5.4): the request shape, recorded with the attempt row in its start transaction. */
    requestRecord?(executor: DatabaseExecutor): Promise<ExternalProviderRequestRecord>;
  };

export function reconciledProviderReceipt<Outcome extends { kind: "accepted" }>(receipt: Outcome) {
  return { ready: true as const, receipt, dispatch: async () => receipt };
}
