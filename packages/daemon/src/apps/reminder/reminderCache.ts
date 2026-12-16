import { randomUUID } from "node:crypto";

import { errorClassOf, type ReminderJob } from "@botiverse/raft-shared";
import { appSourceTraceAttrs } from "@botiverse/raft-shared/src/appRuntimeTrace";
import type { Clock } from "../../connection";
import { systemClock } from "../../connection";
import { logger } from "../../logger";
import type { ScopedAppStorage } from "../../scopedAppStorage";

interface ReminderRecord {
  ownerAgentId: string;
  version: number;
  /** null means canceled/already-fired at this version; it must not re-arm. */
  job: ReminderJob | null;
  /** Historical due facts survive later lifecycle revisions until Server ack. */
  receipts: ReminderFireReceipt[];
  timer: unknown | null;
  /**
   * Wall-clock time a Server-requested fire retry (`rearmFireRequest`) is due.
   * Set only while `timer` is that retry timer, so a resync re-arm keeps the
   * Server's retry delay instead of firing on `fireAt`.
   */
  retryAt?: number;
}

interface PersistedReminderRecord {
  ownerAgentId: string;
  version: number;
  job: ReminderJob | null;
  receipts: ReminderFireReceipt[];
}

export const REMINDER_PERSISTED_REJECTION_CODES = [
  "invalid_json",
  "envelope_invalid",
  "records_invalid",
  "record_invalid",
  "record_shape_invalid",
  "job_invalid",
  "receipts_invalid",
  "receipt_invalid",
  "retry_terminal_identity_invalid",
  "owner_scope_invalid",
] as const;

type ReminderPersistedRejectionCode =
  typeof REMINDER_PERSISTED_REJECTION_CODES[number];

class ReminderPersistedRejection extends Error {
  constructor(readonly code: ReminderPersistedRejectionCode) {
    super(
      code === "owner_scope_invalid"
        ? "reminder pending receipt owner scope invalid"
        : `reminder persisted payload rejected: ${code}`,
    );
  }
}

function rejectPersistedPayload(code: ReminderPersistedRejectionCode): never {
  throw new ReminderPersistedRejection(code);
}

export interface ReminderFireReceipt {
  job: ReminderJob;
  /** Identity of one local attempt; late responses cannot affect a successor. */
  requestId: string;
  firedAtClient: string;
  catchup: boolean;
  /** Durable local-side completion; false is replayed until wake enqueue succeeds. */
  wakeEnqueued: boolean;
  /** Durable remote-side completion; true suppresses further Server receipt replay. */
  serverAcked: boolean;
  /** False when Server advanced an unsupported recurrence without firing it. */
  serverFired: boolean;
  /** Durable source-read handoff; suppresses Inbox rematerialization after restart. */
  itemConsumed: boolean;
  /** Durable count of delivery attempts begun for this exact due obligation. */
  retryAttempt: number;
  /** Durable earliest time at which another delivery attempt may begin. */
  retryNextAttemptAt: string | null;
  /** Durable wall-clock ceiling shared by process restarts. */
  retryDeadlineAt: string;
  /**
   * Durable retry exhaustion evidence.
   *
   * fire_request exhaustion means remote acceptance is unknown; the same
   * identity is reconciled at a slower cadence without clearing this record.
   * Exhaustion before any fire request (persistence-only) remains terminal.
   * For `inbox_materialization`, Server already
   * accepted that exact due fact and may have independently armed the next
   * recurrence. In that stage this field is an escalation marker, not
   * permission to bury the still-unmaterialized occurrence; replay continues
   * at the capped cadence until Inbox materialization plus wake acceptance.
   */
  retryTerminal: ReminderRetryExhaustion | null;
  /** Durable truth for every phase projected by the bounded delivery alert. */
  phaseTruth: ReminderBoundedAlertPhaseTruth;
}

export const REMINDER_BOUNDED_ALERT_PHASES = [
  "fired",
  "app_item_materialized",
  "wake_request_accepted",
] as const;

export type ReminderBoundedAlertPhase =
  typeof REMINDER_BOUNDED_ALERT_PHASES[number];

export const REMINDER_PHASE_TRANSITION_SOURCES = {
  fired: "on_occurrence_fired",
  app_item_materialized: "agent_inbox_mint",
  wake_request_accepted: "notify_inbox",
} as const satisfies Record<ReminderBoundedAlertPhase, string>;

export type ReminderPhaseTransitionEvidence =
  | { state: false; evidence: "not_reached"; transition: null }
  | { state: true; evidence: "transition_provenance_missing"; transition: null }
  | {
      state: true;
      evidence: "observed";
      transition: {
        occurrenceId: string;
        observedAt: string;
        source: typeof REMINDER_PHASE_TRANSITION_SOURCES[ReminderBoundedAlertPhase];
      };
    };

export type ReminderBoundedAlertPhaseTruth = Readonly<
  Record<ReminderBoundedAlertPhase, ReminderPhaseTransitionEvidence>
>;

function unobservedPhase(): ReminderPhaseTransitionEvidence {
  return { state: false, evidence: "not_reached", transition: null };
}

function missingPhase(state: boolean): ReminderPhaseTransitionEvidence {
  return state
    ? { state: true, evidence: "transition_provenance_missing", transition: null }
    : unobservedPhase();
}

export function createReminderPhaseTruth(input: {
  occurrenceId: string;
  firedAtClient: string;
}): ReminderBoundedAlertPhaseTruth {
  return {
    fired: {
      state: true,
      evidence: "observed",
      transition: {
        occurrenceId: input.occurrenceId,
        observedAt: input.firedAtClient,
        source: REMINDER_PHASE_TRANSITION_SOURCES.fired,
      },
    },
    app_item_materialized: unobservedPhase(),
    wake_request_accepted: unobservedPhase(),
  };
}

function createLegacyReminderPhaseTruth(receipt: Pick<
  ReminderFireReceipt,
  "requestId" | "wakeEnqueued"
>): ReminderBoundedAlertPhaseTruth {
  return {
    // v2-v5 predate phase provenance. firedAtClient is a delivery fact, not
    // proof that this exact transition observation was emitted.
    fired: missingPhase(true),
    app_item_materialized: missingPhase(receipt.wakeEnqueued),
    wake_request_accepted: missingPhase(receipt.wakeEnqueued),
  };
}

function isRetryablePostServerEscalation(receipt: ReminderFireReceipt): boolean {
  return receipt.retryTerminal !== null
    && receipt.serverAcked
    && receipt.serverFired
    && !receipt.wakeEnqueued;
}

function isAcceptanceUnknown(receipt: ReminderFireReceipt): boolean {
  return receipt.retryTerminal?.stage === "fire_request" && !receipt.serverAcked;
}

function isRetryableEscalation(receipt: ReminderFireReceipt): boolean {
  return isAcceptanceUnknown(receipt) || isRetryablePostServerEscalation(receipt);
}

function isRetryObligationTerminal(receipt: ReminderFireReceipt): boolean {
  return receipt.retryTerminal !== null
    && !isRetryableEscalation(receipt);
}

export type ReminderRetryStage = "persistence" | "fire_request" | "inbox_materialization";

export interface ReminderRetryExhaustion {
  code: "REMINDER_DELIVERY_RETRY_EXHAUSTED";
  stage: ReminderRetryStage;
  ownerAgentId: string;
  reminderId: string;
  version: number;
  requestId: string;
  attempts: number;
  deadlineAt: string;
  exhaustedAt: string;
}

declare const reminderDueIdentityBrand: unique symbol;

/** App-local identity for one owner's due fact. Never key a receipt by revision alone. */
export type ReminderDueIdentity = Readonly<{
  ownerAgentId: string;
  reminderId: string;
  version: number;
  [reminderDueIdentityBrand]: true;
}>;

export function createReminderDueIdentity(input: {
  ownerAgentId: string;
  reminderId: string;
  version: number;
}): ReminderDueIdentity {
  return input as ReminderDueIdentity;
}

export interface ReminderFireContext {
  /** True when the durable mirror recovered a deadline that already passed. */
  catchup: boolean;
  firedAtClient: string;
  requestId: string;
  /** Durable wall-clock bound for detecting a fired occurrence without an ack. */
  retryDeadlineAt: string;
  /** True after a prior attempt durably recorded successful local wake enqueue. */
  wakeEnqueued: boolean;
  /** True after the Server acknowledged lifecycle convergence for this due fact. */
  serverAcked: boolean;
  /** Server-authoritative answer for whether this occurrence should surface. */
  serverFired: boolean;
  /** True after the source command acknowledged the durable local Inbox item. */
  itemConsumed: boolean;
  /** Exact prior-attempt phase truth, including typed missing provenance. */
  phaseTruth: ReminderBoundedAlertPhaseTruth;
}

export interface ReminderFireDeliveryResult {
  /** Persist only after the local runtime accepted/enqueued the wake. */
  wakeEnqueued: boolean;
  /** Closed failure stage used only when wakeEnqueued is false. */
  retryStage?: Exclude<ReminderRetryStage, "persistence">;
  /** Updated phase truth produced by the same choke points as observations. */
  phaseTruth?: ReminderBoundedAlertPhaseTruth;
}

export interface ReminderCacheOptions {
  clock?: Clock;
  /** Called only after the due occurrence has a durable scoped receipt. */
  onFire: (
    job: ReminderJob,
    context: ReminderFireContext,
  ) => void | ReminderFireDeliveryResult | Promise<void | ReminderFireDeliveryResult>;
  /** Observation-only seam called exactly when a new local due receipt is created. */
  onOccurrenceFired?: (input: {
    job: ReminderJob;
    requestId: string;
    firedAtClient: string;
    retryDeadlineAt: string;
  }) => ReminderPhaseTransitionEvidence | void;
  /**
   * Longest single wait before the wall clock is rechecked. Timers run on the
   * monotonic clock, which stops while the machine sleeps, so a long wait
   * fires late by the sleep time; short waits that re-arm against `now()`
   * bound that lateness.
   */
  maxDelayMs?: number;
  /** Server/App/Agent-scoped carriers for pending-fire receipts only. */
  storageForAgent?: (agentId: string) => ScopedAppStorage;
  /** Crash-injection seam: durable pending-fire committed, app item not minted yet. */
  afterFireCommitForTesting?: () => void;
  /** Retry cadence for a local Inbox wake that could not yet be enqueued. */
  fireRetryDelayMs?: number;
  /** Maximum delay between attempts after exponential backoff. */
  fireRetryMaxDelayMs?: number;
  /** Maximum delivery attempts for one exact due obligation. */
  fireRetryMaxAttempts?: number;
  /** Wall-clock retry ceiling, persisted across process restarts. */
  fireRetryDeadlineMs?: number;
  /**
   * Ceiling of the backoff once the budget is spent and the Server already
   * accepted the fire but the agent could not be woken (#proj-deploy:#39).
   */
  fireRetryEscalationMaxDelayMs?: number;
  /**
   * How long a sent fire request waits for the Server's result before it is
   * sent again. Longer than the Server's own query limit (15 s), so a slow
   * Server is not sent the same request again while it still works on it
   * (#proj-o11y:#69).
   */
  fireRequestResponseTimeoutMs?: number;
  /** Reconciliation after unknown remote acceptance; does not renew the retry budget. */
  fireReconcileDelayMs?: number;
  /** Test seam; production jitters the persisted reconciliation cadence and fire-request resends across owners. */
  reconciliationRandom?: () => number;
  /** Typed fail-closed signal for observability; receives no reminder payload. */
  onRetryExhausted?: (exhaustion: ReminderRetryExhaustion) => void;
  onReconciliationAttempt?: (exhaustion: ReminderRetryExhaustion) => void;
  /**
   * Optional trace sink for the existing daemon.app_source fire-receipt event
   * family. Wired to the runtime trace in production; absent (tests) keeps
   * the historical logger-only behavior.
   */
  trace?: (name: string, attrs: Record<string, unknown>, status?: "ok" | "error") => void;
  /** Test seam for persistence failures; production uses scoped atomic replace. */
  persistForTesting?: (storage: ScopedAppStorage, payload: string) => void;
}

const DEFAULT_MAX_DELAY_MS = 60_000;
/** Ceiling for a Server-requested fire retry delay; independent of the wall-clock recheck. */
const MAX_FIRE_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
const DEFAULT_FIRE_RETRY_DELAY_MS = 1_000;
const DEFAULT_FIRE_RETRY_MAX_DELAY_MS = 60_000;
const DEFAULT_FIRE_RETRY_MAX_ATTEMPTS = 8;
const DEFAULT_FIRE_RETRY_DEADLINE_MS = 15 * 60 * 1_000;
/**
 * #proj-deploy:#39: an accepted fire whose agent can't be woken was retried
 * every minute for as long as the agent stayed unwakeable (603 tries in 4 h
 * on one Computer). Past the budget it now doubles from fireRetryMaxDelayMs
 * up to this, and the agent's next Working -> Idle edge retries at once
 * (retryAgentWakeNow), so the backoff never makes a reminder later than the
 * agent's own return.
 */
const DEFAULT_FIRE_RETRY_ESCALATION_MAX_DELAY_MS = 30 * 60 * 1_000;
const DEFAULT_FIRE_RECONCILE_DELAY_MS = 5 * 60 * 1_000;
/** Above the Server's 15 s statement timeout, so an unanswered request has ended there before it is sent again. */
const DEFAULT_FIRE_REQUEST_RESPONSE_TIMEOUT_MS = 20_000;
/** Fire-request resends wait up to this fraction longer, so Computers that lost the same reply do not resend in step. */
const FIRE_REQUEST_RETRY_JITTER = 0.2;

/**
 * Server-authoritative Reminder cache with a scoped pending-receipt outbox.
 *
 * Schedules and lifecycle tombstones are process-local and remain inert until
 * the first authoritative snapshot for their owner. Only committed due
 * receipts survive restart, via Server/App/Agent-scoped storage.
 */
export class ReminderCache {
  private readonly records = new Map<string, ReminderRecord>();
  private readonly clock: Clock;
  private readonly onFire: ReminderCacheOptions["onFire"];
  private readonly onOccurrenceFired: NonNullable<ReminderCacheOptions["onOccurrenceFired"]> | null;
  private readonly maxDelayMs: number;
  private readonly afterFireCommitForTesting: (() => void) | null;
  private readonly fireRetryDelayMs: number;
  private readonly fireRetryMaxDelayMs: number;
  private readonly fireRetryMaxAttempts: number;
  private readonly fireRetryDeadlineMs: number;
  private readonly fireRetryEscalationMaxDelayMs: number;
  private readonly fireReconcileDelayMs: number;
  private readonly fireRequestResponseTimeoutMs: number;
  private readonly reconciliationRandom: () => number;
  private readonly onRetryExhausted: ((exhaustion: ReminderRetryExhaustion) => void) | null;
  private readonly onReconciliationAttempt: ReminderCacheOptions["onReconciliationAttempt"];
  private readonly trace: ReminderCacheOptions["trace"];
  private readonly persistForTesting: ReminderCacheOptions["persistForTesting"] | null;
  private readonly fireRetryTimers = new Map<string, unknown>();
  private readonly dispatchingReceipts = new Set<string>();
  private readonly synchronizedAgents = new Set<string>();
  private readonly restoredStorageAgents = new Set<string>();
  private readonly knownStorageAgents = new Set<string>();
  private storageForAgent: ((agentId: string) => ScopedAppStorage) | null;
  private started = false;

  constructor(opts: ReminderCacheOptions) {
    this.clock = opts.clock ?? systemClock;
    this.onFire = opts.onFire;
    this.onOccurrenceFired = opts.onOccurrenceFired ?? null;
    this.maxDelayMs = opts.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.storageForAgent = opts.storageForAgent ?? null;
    this.afterFireCommitForTesting = opts.afterFireCommitForTesting ?? null;
    this.fireRetryDelayMs = opts.fireRetryDelayMs ?? DEFAULT_FIRE_RETRY_DELAY_MS;
    this.fireRetryMaxDelayMs = opts.fireRetryMaxDelayMs ?? DEFAULT_FIRE_RETRY_MAX_DELAY_MS;
    this.fireRetryMaxAttempts = opts.fireRetryMaxAttempts ?? DEFAULT_FIRE_RETRY_MAX_ATTEMPTS;
    this.fireRetryDeadlineMs = opts.fireRetryDeadlineMs ?? DEFAULT_FIRE_RETRY_DEADLINE_MS;
    this.fireRetryEscalationMaxDelayMs = opts.fireRetryEscalationMaxDelayMs ?? DEFAULT_FIRE_RETRY_ESCALATION_MAX_DELAY_MS;
    this.fireReconcileDelayMs = opts.fireReconcileDelayMs ?? DEFAULT_FIRE_RECONCILE_DELAY_MS;
    this.fireRequestResponseTimeoutMs = opts.fireRequestResponseTimeoutMs ?? DEFAULT_FIRE_REQUEST_RESPONSE_TIMEOUT_MS;
    this.reconciliationRandom = opts.reconciliationRandom ?? Math.random;
    this.onRetryExhausted = opts.onRetryExhausted ?? null;
    this.onReconciliationAttempt = opts.onReconciliationAttempt;
    this.trace = opts.trace;
    this.persistForTesting = opts.persistForTesting ?? null;
    if (
      this.fireRetryDelayMs <= 0
      || this.fireRetryMaxDelayMs < this.fireRetryDelayMs
      || !Number.isSafeInteger(this.fireRetryMaxAttempts)
      || this.fireRetryMaxAttempts < 1
      || this.fireRetryDeadlineMs <= 0
      || !(this.fireRetryEscalationMaxDelayMs >= this.fireRetryMaxDelayMs)
      || !Number.isFinite(this.fireReconcileDelayMs)
      || this.fireReconcileDelayMs <= 0
      || !Number.isFinite(this.fireRequestResponseTimeoutMs)
      || this.fireRequestResponseTimeoutMs < 0
    ) {
      throw new Error("reminder retry policy invalid");
    }
  }

  /**
   * Extend the existing daemon.app_source fire-receipt trace events with the
   * bounded identity of the exception that put a receipt on its retry path.
   * Same event family and attr vocabulary as the runtime-side retry events;
   * observability only — never changes retry scheduling or delivery.
   */
  private fireReceiptFailureTrace(
    name: string,
    receipt: Pick<ReminderFireReceipt, "job" | "requestId">,
    outcome: string,
    error: unknown,
    attrs?: Record<string, unknown>,
  ): void {
    this.trace?.(name, {
      ...appSourceTraceAttrs({
        appId: "system.reminder",
        ownerAgentId: receipt.job.ownerAgentId,
        notificationClass: "due",
        sourceRef: { kind: "reminder", id: receipt.job.reminderId, revision: String(receipt.job.version) },
      }),
      request_id: receipt.requestId,
      outcome,
      error_class: errorClassOf(error),
      ...attrs,
    }, "error");
  }

  /** Bind the authenticated Server/App-scoped receipt carrier exactly once. */
  bindStorageProvider(storageForAgent: (agentId: string) => ScopedAppStorage): void {
    if (this.storageForAgent && this.storageForAgent !== storageForAgent) {
      throw new Error("reminder pending receipt storage already bound");
    }
    this.storageForAgent = storageForAgent;
  }

  /** Startup is intentionally empty; schedules wait for a Server snapshot. */
  start(): void {
    if (this.started) return;
    this.started = true;
  }

  upsert(job: ReminderJob): "applied" | "stale" {
    const existing = this.records.get(job.reminderId);
    if (existing && !canApplyJob(existing, job)) {
      logger.info(`[ReminderCache] Stale upsert for ${job.reminderId} (incoming v${job.version} <= cached v${existing.version}) — ignored`);
      return "stale";
    }
    if (existing) this.clearJobTimer(job.reminderId, existing, "upsert");
    const record: ReminderRecord = {
      ownerAgentId: job.ownerAgentId,
      version: job.version,
      job,
      receipts: existing?.receipts ?? [],
      timer: null,
    };
    this.records.set(job.reminderId, record);
    if (this.started && this.synchronizedAgents.has(job.ownerAgentId)) {
      record.timer = this.scheduleTimer(job, job.reminderId);
    }
    return "applied";
  }

  cancel(reminderId: string, version: number, ownerAgentId?: string): "applied" | "stale" {
    const existing = this.records.get(reminderId);
    if (
      existing
      && (
        existing.version > version
        || (ownerAgentId !== undefined && existing.ownerAgentId !== ownerAgentId)
      )
    ) {
      logger.info(
        `[ReminderCache] Stale cancel for ${reminderId} (incoming ${ownerAgentId ?? "unknown-owner"}@v${version}, cached ${existing.ownerAgentId}@v${existing.version}) — ignored`,
      );
      return "stale";
    }
    if (existing) this.clearJobTimer(reminderId, existing, "cancel");
    if (!existing && !ownerAgentId) return "stale";
    this.records.set(reminderId, {
      ownerAgentId: existing?.ownerAgentId ?? ownerAgentId!,
      version,
      job: null,
      receipts: existing?.receipts ?? [],
      timer: null,
    });
    return "applied";
  }

  snapshot(agentId: string, jobs: ReminderJob[]): ReadonlyMap<string, "applied" | "stale" | "rejected"> {
    this.restorePendingReceipts(agentId);
    const firstAuthoritativeSnapshot = !this.synchronizedAgents.has(agentId);
    const firstSnapshotResetIds = new Set<string>();
    if (firstAuthoritativeSnapshot) {
      for (const [reminderId, record] of this.records) {
        if (record.ownerAgentId !== agentId) continue;
        this.clearJobTimer(reminderId, record, "first_snapshot_reset");
        if (record.receipts.length === 0) {
          // Pre-snapshot pushes and tombstones are not authoritative across the
          // initial sync boundary. Keep an omission fence, but let a matching
          // snapshot entry replace this placeholder and arm below.
          record.job = null;
          record.timer = null;
          firstSnapshotResetIds.add(reminderId);
          continue;
        }
        record.job = null;
        record.timer = null;
        record.version = Math.max(...record.receipts.map((receipt) => receipt.job.version));
      }
    }
    this.synchronizedAgents.add(agentId);
    const incoming = new Map<string, ReminderJob>();
    const outcomes = new Map<string, "applied" | "stale" | "rejected">();
    for (const job of jobs) {
      if (job.ownerAgentId !== agentId) {
        logger.warn(`[ReminderCache] snapshot for agent ${agentId} carried job ${job.reminderId} owned by ${job.ownerAgentId} — skipping`);
        outcomes.set(job.reminderId, "rejected");
        continue;
      }
      incoming.set(job.reminderId, job);
      outcomes.set(job.reminderId, "rejected");
    }
    for (const [reminderId, record] of this.records) {
      if (record.ownerAgentId !== agentId) continue;
      const job = incoming.get(reminderId);
      if (job && firstSnapshotResetIds.has(reminderId)) {
        this.records.delete(reminderId);
        continue;
      }
      if (job && !canApplyJob(record, job)) {
        // A snapshot can race a newer lifecycle push or a locally committed
        // fire/cancel tombstone. Never roll the mirror backward or resurrect
        // the same revision.
        incoming.delete(reminderId);
        outcomes.set(
          reminderId,
          record.ownerAgentId === job.ownerAgentId && record.version === job.version
            ? "stale"
            : "rejected",
        );
        if (record.job !== null && record.ownerAgentId === job.ownerAgentId && record.version === job.version) {
          // Same revision, still scheduled: the snapshot carries nothing new,
          // but it arrives on every (re)connect, which is how a machine
          // waking from sleep resyncs. The armed timer ran on the monotonic
          // clock, which stopped during sleep, so re-arm from the wall clock:
          // a reminder that came due while asleep fires now.
          this.rearmFromWallClock(reminderId, record);
        }
        if (record.job === null) {
          // The only shape that leaves a scheduled reminder silently unarmed:
          // a same-revision tombstone makes every later snapshot entry stale.
          logger.warn(
            `[ReminderCache] snapshot entry ${reminderId} v${job.version} ignored: cached v${record.version} has no job, so it stays unarmed`,
          );
        }
        continue;
      }
      this.clearJobTimer(reminderId, record, job ? "snapshot_replace" : "snapshot_omission");
      if (!job) {
        // Authoritative omission is a lifecycle tombstone, not permission to
        // forget the revision fence. Otherwise a same/older replay can re-arm
        // a reminder that the snapshot explicitly removed.
        record.job = null;
        record.timer = null;
        continue;
      }
      // Keep the record until the incoming replacement is installed below.
      // Deleting it here drops restored historical receipts whenever the
      // authoritative snapshot already carries the independently advanced
      // recurring revision while its predecessor is still undelivered.
    }
    for (const job of incoming.values()) {
      const existing = this.records.get(job.reminderId);
      if (existing && !canApplyJob(existing, job)) {
        // In particular, a stale snapshot for the prior owner must not
        // overwrite a newer owner rebind for this stable reminder id.
        outcomes.set(
          job.reminderId,
          existing.ownerAgentId === job.ownerAgentId && existing.version === job.version
            ? "stale"
            : "rejected",
        );
        continue;
      }
      if (existing) this.clearJobTimer(job.reminderId, existing, "snapshot_install");
      const record: ReminderRecord = {
        ownerAgentId: job.ownerAgentId,
        version: job.version,
        job,
        // A later owner/revision does not erase an already-committed due fact
        // from the prior revision. It remains until both local wake and Server
        // convergence have completed.
        receipts: existing?.receipts ?? [],
        timer: null,
      };
      this.records.set(job.reminderId, record);
      if (this.started) record.timer = this.scheduleTimer(job, job.reminderId);
      outcomes.set(job.reminderId, "applied");
    }
    let scheduled = 0;
    let armed = 0;
    for (const record of this.records.values()) {
      if (record.ownerAgentId !== agentId || !record.job) continue;
      scheduled += 1;
      if (record.timer) armed += 1;
    }
    logger.info(`[ReminderCache] snapshot applied for agent ${agentId}: ${scheduled} scheduled, ${armed} armed`);
    this.persist();
    for (const record of this.records.values()) {
      for (const receipt of record.receipts) {
        if (
          receipt.job.ownerAgentId === agentId
          && !isRetryObligationTerminal(receipt)
          && (!receipt.serverAcked || !receipt.wakeEnqueued)
        ) {
          this.scheduleOrDispatchRestoredReceipt(receipt);
        }
      }
    }
    return outcomes;
  }

  /**
   * #triage:#778: a fire the Server accepted that the agent has not
   * acknowledged, re-sent in its snapshot. Without a local receipt for that
   * revision (the agent moved here, or its copy is gone), it becomes one
   * already accepted and fired, and goes the same way as any accepted fire:
   * dispatchFire presents it and, if the agent can't be woken, the same
   * retries and backoff. No fire request, so the Server row is untouched.
   *
   * "receipt_present" when this Computer already holds the revision (a fire
   * still retrying here, or woken and waiting for its read): nothing changes.
   * Call only when the agent's Inbox has no item for it either.
   */
  adoptUnseenFire(job: ReminderJob, input: { firedAt: string; catchup: boolean }): "adopted" | "receipt_present" | "not_synchronized" | "persist_failed" {
    if (!this.synchronizedAgents.has(job.ownerAgentId)) return "not_synchronized";
    const identity = createReminderDueIdentity({
      ownerAgentId: job.ownerAgentId,
      reminderId: job.reminderId,
      version: job.version,
    });
    let record = this.records.get(job.reminderId);
    if (record && findReceipt(record, identity)) return "receipt_present";
    if (!record) {
      record = { ownerAgentId: job.ownerAgentId, version: job.version, job: null, receipts: [], timer: null };
      this.records.set(job.reminderId, record);
    }
    const receipt: ReminderFireReceipt = {
      job,
      requestId: randomUUID(),
      firedAtClient: input.firedAt,
      catchup: input.catchup,
      wakeEnqueued: false,
      serverAcked: true,
      serverFired: true,
      itemConsumed: false,
      retryAttempt: 0,
      retryNextAttemptAt: null,
      retryDeadlineAt: new Date(this.clock.now() + this.fireRetryDeadlineMs).toISOString(),
      retryTerminal: null,
      phaseTruth: {
        fired: missingPhase(true),
        app_item_materialized: unobservedPhase(),
        wake_request_accepted: unobservedPhase(),
      },
    };
    record.receipts.push(receipt);
    try {
      this.persist();
    } catch (error) {
      // Not durable, so not started: the next snapshot offers it again.
      record.receipts.splice(record.receipts.indexOf(receipt), 1);
      logger.error(`[ReminderCache] unseen fire persistence failed for ${job.reminderId}`, error);
      return "persist_failed";
    }
    if (this.started) this.dispatchFire(receipt);
    return "adopted";
  }

  clear(): void {
    this.stop();
    this.records.clear();
    this.persist();
  }

  /** Stop process-local timers without deleting the scoped pending outbox. */
  stop(): void {
    this.started = false;
    for (const [reminderId, record] of this.records) this.clearJobTimer(reminderId, record, "stop");
    for (const timer of this.fireRetryTimers.values()) this.clock.clearTimeout(timer);
    this.fireRetryTimers.clear();
    this.dispatchingReceipts.clear();
  }

  size(): number {
    let count = 0;
    for (const record of this.records.values()) if (record.job) count += 1;
    return count;
  }

  /** True after this owner supplied its first authoritative schedule set. */
  isSynchronized(agentId: string): boolean {
    return this.synchronizedAgents.has(agentId);
  }

  getJob(reminderId: string): ReminderJob | null {
    return this.records.get(reminderId)?.job ?? null;
  }

  /** True only when this exact revision has an installed timer/fire intent. */
  isArmed(identity: ReminderDueIdentity): boolean {
    const record = this.records.get(identity.reminderId);
    const receipt = record ? findReceipt(record, identity) : undefined;
    return record?.ownerAgentId === identity.ownerAgentId
      && record.version === identity.version
      && (
        record.timer !== null
        || (receipt !== undefined && !isRetryObligationTerminal(receipt))
      );
  }

  pendingFireReceipts(): readonly ReminderFireReceipt[] {
    return [...this.records.values()].flatMap((record) =>
      record.receipts.filter((receipt) => !receipt.serverAcked && !receipt.retryTerminal)
    );
  }

  /** Re-enter the same budgeted path after transport reconnect. */
  replayPendingFireReceipts(): void {
    for (const receipt of [...this.records.values()].flatMap((record) => record.receipts)) {
      if (receipt.serverAcked || isRetryObligationTerminal(receipt)) continue;
      if (this.synchronizedAgents.has(receipt.job.ownerAgentId)) {
        this.scheduleOrDispatchRestoredReceipt(receipt);
      }
    }
  }

  acceptFireRequest(
    identity: ReminderDueIdentity,
    requestId: string,
    result: { fired: boolean; catchup: boolean },
  ): boolean {
    const record = this.records.get(identity.reminderId);
    const receipt = record ? findReceipt(record, identity) : undefined;
    if (!record || !receipt || receipt.requestId !== requestId) return false;
    receipt.serverAcked = true;
    receipt.serverFired = result.fired;
    receipt.catchup = result.catchup;
    this.persist();
    if (!result.fired) {
      record.receipts.splice(record.receipts.indexOf(receipt), 1);
      this.clearFireRetry(identity);
      this.persist();
      return true;
    }
    this.dispatchFire(receipt);
    return true;
  }

  rearmFireRequest(
    identity: ReminderDueIdentity,
    requestId: string,
    retryAfterMs: number,
  ): boolean {
    if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return false;
    const record = this.records.get(identity.reminderId);
    const receipt = record ? findReceipt(record, identity) : undefined;
    if (!record || !receipt || receipt.requestId !== requestId) return false;
    record.receipts.splice(record.receipts.indexOf(receipt), 1);
    this.clearFireRetry(identity);
    if (record.version === identity.version && record.job === null) {
      record.job = receipt.job;
      const retryDelayMs = Math.max(1, Math.min(MAX_FIRE_RETRY_AFTER_MS, retryAfterMs));
      record.timer = this.started
        ? this.scheduleTimer(receipt.job, receipt.job.reminderId, retryDelayMs)
        : null;
      record.retryAt = record.timer ? this.clock.now() + retryDelayMs : undefined;
    }
    this.persist();
    return true;
  }

  discardFireRequest(identity: ReminderDueIdentity, requestId: string): boolean {
    const record = this.records.get(identity.reminderId);
    const receipt = record ? findReceipt(record, identity) : undefined;
    if (!record || !receipt || receipt.requestId !== requestId) return false;
    record.receipts.splice(record.receipts.indexOf(receipt), 1);
    this.clearFireRetry(identity);
    this.persist();
    return true;
  }

  /** Persist the local source-read before the Inbox store removes its item. */
  ackLocalItem(identity: ReminderDueIdentity): boolean {
    const record = this.records.get(identity.reminderId);
    const receipt = record ? findReceipt(record, identity) : undefined;
    if (!receipt) {
      return record?.ownerAgentId === identity.ownerAgentId
        && record.version === identity.version;
    }
    receipt.itemConsumed = true;
    if (receipt.serverAcked && receipt.wakeEnqueued) {
      record!.receipts.splice(record!.receipts.indexOf(receipt), 1);
      this.clearFireRetry(identity);
    }
    this.persist();
    return true;
  }

  /**
   * Replace a live schedule timer with one computed from the wall clock now.
   * Only one timer exists before and after, and the fire path's version check
   * is unchanged, so this cannot double-fire. A Server-requested retry keeps
   * its own wall-clock due time; a fired reminder (job null) is never re-armed.
   */
  private rearmFromWallClock(reminderId: string, record: ReminderRecord): void {
    if (!this.started || !record.job) return;
    const retryAt = record.retryAt;
    // A live job with no timer (armed while stopped, or an upsert before the
    // owner synced) is armed here too: the snapshot is authoritative.
    if (record.timer) this.clock.clearTimeout(record.timer);
    record.timer = retryAt === undefined
      ? this.scheduleTimer(record.job, reminderId)
      : this.scheduleTimer(record.job, reminderId, Math.max(1, retryAt - this.clock.now()));
  }

  /** Clear a record's schedule timer and say why, so an unarmed reminder can be attributed from runner.log. */
  private clearJobTimer(reminderId: string, record: ReminderRecord, reason: string): void {
    record.retryAt = undefined;
    if (!record.timer) return;
    this.clock.clearTimeout(record.timer);
    record.timer = null;
    logger.info(`[ReminderCache] timer cleared ${reminderId} v${record.version} (${reason})`);
  }

  private scheduleTimer(
    job: ReminderJob,
    reminderId: string,
    retryDelayMs?: number,
    /** Wall-clock recheck re-arm: runs every maxDelayMs, so it is not logged. */
    recheck = false,
  ): unknown {
    const fireAt = Date.parse(job.fireAt);
    if (Number.isNaN(fireAt)) {
      logger.warn(`[ReminderCache] Invalid fireAt for ${job.reminderId}: ${job.fireAt}`);
      return null;
    }
    const delay = retryDelayMs ?? Math.max(0, Math.min(this.maxDelayMs, fireAt - this.clock.now()));
    if (!recheck) {
      logger.info(
        `[ReminderCache] timer armed ${reminderId} v${job.version} fireAt=${job.fireAt} in ${delay}ms (${retryDelayMs === undefined ? "schedule" : "retry"})`,
      );
    }
    return this.clock.setTimeout(() => {
      const current = this.records.get(reminderId);
      if (!current?.job || current.version !== job.version) {
        logger.info(
          `[ReminderCache] timer for ${reminderId} v${job.version} ran but ${current?.job ? `cache is at v${current.version}` : "cache has no job"}; not firing`,
        );
        return;
      }
      if (retryDelayMs === undefined && fireAt > this.clock.now()) {
        current.timer = this.scheduleTimer(job, reminderId, undefined, true);
        return;
      }
      const firedAtClient = new Date(this.clock.now()).toISOString();
      const catchup = fireAt < this.clock.now();
      const requestId = randomUUID();
      logger.info(`[ReminderCache] timer fired ${reminderId} v${job.version} requestId=${requestId} catchup=${catchup}`);
      current.job = null;
      current.timer = null;
      current.retryAt = undefined;
      const receipt: ReminderFireReceipt = {
        job,
        requestId,
        firedAtClient,
        catchup,
        wakeEnqueued: false,
        serverAcked: false,
        serverFired: false,
        itemConsumed: false,
        retryAttempt: 0,
        retryNextAttemptAt: null,
        retryDeadlineAt: new Date(this.clock.now() + this.fireRetryDeadlineMs).toISOString(),
        retryTerminal: null,
        phaseTruth: {
          fired: missingPhase(true),
          app_item_materialized: unobservedPhase(),
          wake_request_accepted: unobservedPhase(),
        },
      };
      current.receipts.push(receipt);
      try {
        const firedEvidence = this.onOccurrenceFired?.({
          job,
          requestId: receipt.requestId,
          firedAtClient: receipt.firedAtClient,
          retryDeadlineAt: receipt.retryDeadlineAt,
        });
        if (firedEvidence?.state === true && firedEvidence.evidence === "observed") {
          receipt.phaseTruth = { ...receipt.phaseTruth, fired: firedEvidence };
        }
      } catch (error) {
        logger.error("[ReminderCache] occurrence observer failed", error);
        this.fireReceiptFailureTrace("daemon.app_source.fire", receipt, "observer_threw", error);
      }
      try {
        this.persist();
      } catch (error) {
        logger.error(`[ReminderCache] due receipt persistence failed for ${receipt.job.reminderId}`, error);
        this.fireReceiptFailureTrace("daemon.app_source.retry", receipt, "retry_scheduled", error, { stage: "persistence" });
        this.scheduleFireRetry(receipt, "persistence");
        return;
      }
      this.afterFireCommitForTesting?.();
      this.dispatchFire(receipt);
    }, delay);
  }

  private dispatchFire(receipt: ReminderFireReceipt): void {
    const identity = receiptIdentity(receipt);
    const key = receiptKey(identity);
    if (this.dispatchingReceipts.has(key) || isRetryObligationTerminal(receipt)) return;
    if (isAcceptanceUnknown(receipt)) {
      if (!this.started || !this.synchronizedAgents.has(receipt.job.ownerAgentId)) return;
      if (receipt.retryNextAttemptAt === null || Date.parse(receipt.retryNextAttemptAt) > this.clock.now()) {
        this.scheduleOrDispatchRestoredReceipt(receipt);
        return;
      }
    }
    if (
      this.retryBudgetExhausted(receipt)
      && !isRetryableEscalation(receipt)
    ) {
      this.exhaustRetry(receipt, this.defaultRetryStage(receipt));
      return;
    }
    this.clearFireRetry(identity);
    // The original attempt budget and exhaustion record are historical facts.
    // Reconciliation must not mutate them or manufacture another occurrence.
    if (!isAcceptanceUnknown(receipt)) receipt.retryAttempt += 1;
    if (isRetryablePostServerEscalation(receipt)) {
      // Keep the persisted escalation self-consistent while later recovery
      // attempts continue beyond the original bounded alert threshold.
      receipt.retryTerminal!.attempts = receipt.retryAttempt;
    }
    receipt.retryNextAttemptAt = null;
    try {
      // Write-ahead is the authority edge: no fire-request or Inbox side effect
      // may begin until this attempt is durable.
      this.persist();
    } catch (error) {
      logger.error(`[ReminderCache] retry write-ahead failed for ${receipt.job.reminderId}`, error);
      this.fireReceiptFailureTrace("daemon.app_source.retry", receipt, "retry_scheduled", error, { stage: "persistence" });
      this.scheduleFireRetry(receipt, "persistence");
      return;
    }
    this.dispatchingReceipts.add(key);
    if (isAcceptanceUnknown(receipt)) {
      try { this.onReconciliationAttempt?.(receipt.retryTerminal!); } catch { /* diagnostics cannot strand delivery */ }
    }
    let delivery: void | ReminderFireDeliveryResult | Promise<void | ReminderFireDeliveryResult>;
    try {
      delivery = this.onFire(receipt.job, {
        catchup: receipt.catchup,
        firedAtClient: receipt.firedAtClient,
        requestId: receipt.requestId,
        retryDeadlineAt: receipt.retryDeadlineAt,
        wakeEnqueued: receipt.wakeEnqueued,
        serverAcked: receipt.serverAcked,
        serverFired: receipt.serverFired,
        itemConsumed: receipt.itemConsumed,
        phaseTruth: receipt.phaseTruth,
      });
    } catch (error) {
      this.dispatchingReceipts.delete(key);
      logger.error(`[ReminderCache] onFire rejected for ${receipt.job.reminderId}`, error);
      this.fireReceiptFailureTrace("daemon.app_source.retry", receipt, "retry_scheduled", error, { stage: this.defaultRetryStage(receipt) });
      this.scheduleFireRetry(receipt, this.defaultRetryStage(receipt));
      return;
    }
    void Promise.resolve(delivery).then((result) => {
      this.dispatchingReceipts.delete(key);
      const current = this.records.get(receipt.job.reminderId);
      const pending = current ? findReceipt(current, identity) : undefined;
      if (!pending) return;
      const wakeEnqueued = result === undefined || result.wakeEnqueued;
      if (result?.phaseTruth !== undefined) pending.phaseTruth = result.phaseTruth;
      if (!wakeEnqueued) {
        this.persist();
        const stage = result?.retryStage ?? this.defaultRetryStage(pending);
        // The request went out and the Server has not answered yet: its result
        // (accepted, premature, obsolete) settles it. Send it again only after
        // the Server would have given up on it (#proj-o11y:#69).
        this.scheduleFireRetry(pending, stage, { awaitingResponse: stage === "fire_request" && !pending.serverAcked });
        return;
      }
      pending.phaseTruth = {
        ...pending.phaseTruth,
        app_item_materialized: pending.phaseTruth.app_item_materialized.state
          ? pending.phaseTruth.app_item_materialized
          : missingPhase(true),
        wake_request_accepted: pending.phaseTruth.wake_request_accepted.state
          ? pending.phaseTruth.wake_request_accepted
          : missingPhase(true),
      };
      pending.wakeEnqueued = true;
      // The durable obligation recovered. The alert already exists in trace;
      // the scoped outbox should now describe the live successful state.
      pending.retryTerminal = null;
      if (pending.serverAcked && pending.itemConsumed) {
        current!.receipts.splice(current!.receipts.indexOf(pending), 1);
        this.clearFireRetry(identity);
      }
      this.persist();
    }).catch((error) => {
      this.dispatchingReceipts.delete(key);
      logger.error(`[ReminderCache] onFire rejected for ${receipt.job.reminderId}`, error);
      this.fireReceiptFailureTrace("daemon.app_source.retry", receipt, "retry_scheduled", error, { stage: this.defaultRetryStage(receipt) });
      this.scheduleFireRetry(receipt, this.defaultRetryStage(receipt));
    });
  }

  private scheduleFireRetry(
    receipt: ReminderFireReceipt,
    stage: ReminderRetryStage,
    opts: { awaitingResponse?: boolean } = {},
  ): void {
    if (
      !this.started
      || isRetryObligationTerminal(receipt)
      || (receipt.wakeEnqueued && receipt.serverAcked)
    ) return;
    const identity = receiptIdentity(receipt);
    const current = this.records.get(receipt.job.reminderId);
    const pending = current ? findReceipt(current, identity) : undefined;
    if (!pending) return;
    if (this.retryBudgetExhausted(pending)) {
      this.exhaustRetry(pending, stage);
      return;
    }
    const key = receiptKey(identity);
    if (this.fireRetryTimers.has(key)) return;
    const backoff = Math.min(
      this.fireRetryMaxDelayMs,
      this.fireRetryDelayMs * (2 ** Math.max(0, pending.retryAttempt - 1)),
    );
    // A resend reaches the Server, so it never overlaps a request still in
    // flight there and is spread across Computers. A local wake retry is
    // neither and keeps the plain backoff.
    const delay = Math.min(
      stage === "fire_request" ? this.fireRequestRetryDelayMs(backoff, opts.awaitingResponse === true) : backoff,
      Math.max(0, Date.parse(pending.retryDeadlineAt) - this.clock.now()),
    );
    pending.retryNextAttemptAt = new Date(this.clock.now() + delay).toISOString();
    try {
      this.persist();
    } catch (error) {
      // The already-durable deadline still bounds restart replay. In this
      // process the same per-obligation timer/cap continues fail-closed.
      logger.error(`[ReminderCache] retry schedule persistence failed for ${receipt.job.reminderId}`, error);
      this.fireReceiptFailureTrace("daemon.app_source.retry", receipt, "schedule_persist_failed", error, { stage });
    }
    const timer = this.clock.setTimeout(() => {
      this.fireRetryTimers.delete(key);
      this.dispatchFire(pending);
    }, delay);
    this.fireRetryTimers.set(key, timer);
  }

  private scheduleOrDispatchRestoredReceipt(receipt: ReminderFireReceipt): void {
    if (isAcceptanceUnknown(receipt) && receipt.retryNextAttemptAt === null) {
      receipt.retryNextAttemptAt = new Date(this.clock.now() + this.reconciliationDelayMs()).toISOString();
      this.persist();
    }
    const nextAttemptAt = receipt.retryNextAttemptAt === null
      ? this.clock.now()
      : Date.parse(receipt.retryNextAttemptAt);
    if (nextAttemptAt > this.clock.now()) {
      const identity = receiptIdentity(receipt);
      const key = receiptKey(identity);
      if (this.fireRetryTimers.has(key)) return;
      const timer = this.clock.setTimeout(() => {
        this.fireRetryTimers.delete(key);
        this.dispatchFire(receipt);
      }, isRetryableEscalation(receipt)
        ? nextAttemptAt - this.clock.now()
        : Math.min(
            nextAttemptAt - this.clock.now(),
            Math.max(0, Date.parse(receipt.retryDeadlineAt) - this.clock.now()),
          ));
      this.fireRetryTimers.set(key, timer);
      return;
    }
    this.dispatchFire(receipt);
  }

  private retryBudgetExhausted(receipt: ReminderFireReceipt): boolean {
    return receipt.retryAttempt >= this.fireRetryMaxAttempts
      || this.clock.now() >= Date.parse(receipt.retryDeadlineAt);
  }

  private defaultRetryStage(receipt: ReminderFireReceipt): Exclude<ReminderRetryStage, "persistence"> {
    return receipt.serverAcked ? "inbox_materialization" : "fire_request";
  }

  private exhaustRetry(receipt: ReminderFireReceipt, stage: ReminderRetryStage): void {
    if (isRetryObligationTerminal(receipt)) return;
    const exhaustion: ReminderRetryExhaustion = {
      code: "REMINDER_DELIVERY_RETRY_EXHAUSTED",
      stage,
      ownerAgentId: receipt.job.ownerAgentId,
      reminderId: receipt.job.reminderId,
      version: receipt.job.version,
      requestId: receipt.requestId,
      attempts: receipt.retryAttempt,
      deadlineAt: receipt.retryDeadlineAt,
      exhaustedAt: new Date(this.clock.now()).toISOString(),
    };
    const retryablePostServer = receipt.serverAcked
      && receipt.serverFired
      && !receipt.wakeEnqueued;
    const firstEscalation = receipt.retryTerminal === null;
    if (firstEscalation) receipt.retryTerminal = exhaustion;
    const reconcile = isAcceptanceUnknown(receipt);
    if (reconcile) {
      receipt.retryNextAttemptAt = new Date(this.clock.now() + this.reconciliationDelayMs()).toISOString();
    } else if (retryablePostServer) {
      // The Server may already have advanced the recurring source row. Keep
      // this older due identity as a durable, independently retryable outbox
      // obligation instead of converting a bounded alert into data loss.
      receipt.retryTerminal!.attempts = receipt.retryAttempt;
      receipt.retryNextAttemptAt = new Date(
        this.clock.now() + this.escalationDelayMs(receipt),
      ).toISOString();
    } else {
      receipt.retryTerminal = exhaustion;
      receipt.retryNextAttemptAt = null;
    }
    const identity = receiptIdentity(receipt);
    this.clearFireRetry(identity);
    try {
      this.persist();
    } catch (error) {
      logger.error(`[ReminderCache] retry exhaustion state persistence failed for ${receipt.job.reminderId}`, error);
      this.fireReceiptFailureTrace("daemon.app_source.retry", receipt, "terminal_persist_failed", error, { stage });
    }
    if (firstEscalation) this.onRetryExhausted?.(exhaustion);
    if ((retryablePostServer || reconcile) && this.started) {
      const key = receiptKey(identity);
      const timer = this.clock.setTimeout(() => {
        this.fireRetryTimers.delete(key);
        this.dispatchFire(receipt);
      }, Math.max(0, Date.parse(receipt.retryNextAttemptAt!) - this.clock.now()));
      this.fireRetryTimers.set(key, timer);
    }
  }

  /**
   * Delay before the next try of an accepted fire whose agent could not be
   * woken, once the budget is spent: fireRetryMaxDelayMs doubled per try past
   * the budget, up to fireRetryEscalationMaxDelayMs. Never given up.
   */
  private escalationDelayMs(receipt: ReminderFireReceipt): number {
    const past = Math.max(0, receipt.retryAttempt - this.fireRetryMaxAttempts);
    return Math.min(
      this.fireRetryEscalationMaxDelayMs,
      this.fireRetryMaxDelayMs * 2 ** Math.min(past, 30),
    );
  }

  /**
   * The agent can be woken now (its Working -> Idle edge): try each of its
   * accepted fires that has not woken it yet at once, instead of at the end of
   * its backoff. Same path and identity as a timed retry, so one that is
   * already in flight is left alone.
   */
  retryAgentWakeNow(agentId: string): number {
    if (!this.started) return 0;
    let retried = 0;
    for (const record of this.records.values()) {
      for (const receipt of [...record.receipts]) {
        if (
          receipt.job.ownerAgentId !== agentId
          || !receipt.serverAcked
          || !receipt.serverFired
          || receipt.wakeEnqueued
          || isRetryObligationTerminal(receipt)
        ) continue;
        const key = receiptKey(receiptIdentity(receipt));
        if (this.dispatchingReceipts.has(key) || !this.fireRetryTimers.has(key)) continue;
        this.clearFireRetry(receiptIdentity(receipt));
        this.dispatchFire(receipt);
        retried += 1;
      }
    }
    return retried;
  }

  /**
   * The agent was stopped by its owner, deleted, or moved off this Computer
   * (agent:stop reason): stop retrying to wake it.
   *
   * - Deleted or moved: its accepted fires that have not woken it are dropped.
   * - Stopped by its owner: one whose Inbox item exists is handed to the
   *   agent's next start, which shows the item (it is marked woken, so no
   *   timer is left; the receipt stays until the item is read, as any woken
   *   fire's does). One without its item yet keeps retrying with the backoff,
   *   so it is not lost.
   */
  endAgentWakeRetries(agentId: string, reason: "owner_stop" | "deleted" | "migrated"): number {
    let ended = 0;
    for (const record of this.records.values()) {
      for (const receipt of [...record.receipts]) {
        if (
          receipt.job.ownerAgentId !== agentId
          || !receipt.serverAcked
          || receipt.wakeEnqueued
        ) continue;
        if (reason === "owner_stop" && !receipt.itemConsumed) {
          if (!receipt.phaseTruth.app_item_materialized.state) continue;
          receipt.wakeEnqueued = true;
          receipt.retryTerminal = null;
          receipt.retryNextAttemptAt = null;
        } else {
          record.receipts.splice(record.receipts.indexOf(receipt), 1);
        }
        this.clearFireRetry(receiptIdentity(receipt));
        ended += 1;
      }
    }
    if (ended > 0) this.persist();
    return ended;
  }

  /**
   * The agent left this Computer (moved away, or deleted): nothing of its
   * schedule may fire or retry here any more. Its schedule timers and records
   * go, and so does every fire that still waits on the Server or on a wake
   * (its fire request, its retries, its reconciliation), so none of them sends
   * again. The Server keeps the authority: a due reminder it did not accept is
   * still due there, and one it accepted is offered to the agent's next
   * Computer as an unseen fire (adoptUnseenFire). Only a fire that already
   * woke the agent and waits for its item to be read is kept; it has no timer
   * and sends nothing, and it lets that item still be read here if the agent
   * stays. The owner counts as not synchronized again, so the next
   * authoritative snapshot (if the agent stays, or comes back) re-arms it as
   * on a first sync.
   */
  forgetOwner(agentId: string): { schedules: number; receipts: number; requestIds: string[] } {
    let schedules = 0;
    const requestIds: string[] = [];
    for (const [reminderId, record] of [...this.records]) {
      if (record.ownerAgentId !== agentId && !record.receipts.some((receipt) => receipt.job.ownerAgentId === agentId)) continue;
      if (record.ownerAgentId === agentId) {
        if (record.job) schedules += 1;
        this.clearJobTimer(reminderId, record, "owner_departed");
        record.job = null;
      }
      for (const receipt of [...record.receipts]) {
        if (receipt.job.ownerAgentId !== agentId || (receipt.serverAcked && receipt.wakeEnqueued)) continue;
        record.receipts.splice(record.receipts.indexOf(receipt), 1);
        this.clearFireRetry(receiptIdentity(receipt));
        requestIds.push(receipt.requestId);
      }
      if (record.ownerAgentId === agentId && record.receipts.length === 0) this.records.delete(reminderId);
    }
    this.synchronizedAgents.delete(agentId);
    if (requestIds.length > 0) this.persist();
    return { schedules, receipts: requestIds.length, requestIds };
  }

  private fireRequestRetryDelayMs(backoff: number, awaitingResponse: boolean): number {
    const base = awaitingResponse ? Math.max(backoff, this.fireRequestResponseTimeoutMs) : backoff;
    const sample = this.reconciliationRandom();
    const bounded = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
    return Math.round(base * (1 + bounded * FIRE_REQUEST_RETRY_JITTER));
  }

  private reconciliationDelayMs(): number {
    const sample = this.reconciliationRandom();
    const bounded = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
    return Math.max(1, Math.round(this.fireReconcileDelayMs * (0.9 + bounded * 0.2)));
  }

  private clearFireRetry(identity: ReminderDueIdentity): void {
    const key = receiptKey(identity);
    const timer = this.fireRetryTimers.get(key);
    if (this.fireRetryTimers.has(key)) this.clock.clearTimeout(timer);
    this.fireRetryTimers.delete(key);
  }

  private restorePendingReceipts(agentId: string): void {
    if (this.restoredStorageAgents.has(agentId)) return;
    this.knownStorageAgents.add(agentId);
    if (!this.storageForAgent) {
      this.restoredStorageAgents.add(agentId);
      return;
    }
    const storage = this.storageForAgent(agentId);
    storage.assertActive();
    const payload = storage.readText();
    if (payload === null) {
      this.restoredStorageAgents.add(agentId);
      return;
    }
    try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        rejectPersistedPayload("invalid_json");
      }
      const envelopeVersion = parsed && typeof parsed === "object"
        ? (parsed as { version?: number }).version ?? 0
        : 0;
      if (
        !parsed
        || typeof parsed !== "object"
        || ![2, 3, 4, 5, 6].includes(envelopeVersion)
      ) {
        rejectPersistedPayload("envelope_invalid");
      }
      const records = (parsed as { records?: unknown }).records;
      if (!Array.isArray(records)) rejectPersistedPayload("records_invalid");
      const restoredRecords: Array<PersistedReminderRecord & { reminderId: string }> = [];
      for (const raw of records) {
        const restored = validatePersistedRecord(raw, envelopeVersion);
        for (const receipt of restored.receipts) this.normalizeRetryState(receipt);
        if (restored.receipts.length === 0) continue;
        if (
          restored.ownerAgentId !== agentId
          || restored.receipts.some((receipt) => receipt.job.ownerAgentId !== agentId)
        ) {
          rejectPersistedPayload("owner_scope_invalid");
        }
        restoredRecords.push(restored);
      }
      // Validate the complete scoped payload before installing any receipt. A
      // later invalid record must not leave a valid prefix partially restored.
      for (const restored of restoredRecords) {
        const existing = this.records.get(restored.reminderId);
        if (existing) {
          for (const receipt of restored.receipts) {
            if (!findReceipt(existing, receiptIdentity(receipt))) existing.receipts.push(receipt);
          }
          continue;
        }
        this.records.set(restored.reminderId, {
          ownerAgentId: restored.ownerAgentId,
          version: restored.version,
          // A persisted schedule is legacy/untrusted input. Only occurrence-
          // bound pending receipts survive; Server snapshot owns schedules.
          job: null,
          receipts: restored.receipts,
          timer: null,
        });
      }
      this.restoredStorageAgents.add(agentId);
    } catch (error) {
      storage.reportDataFailure(
        error instanceof ReminderPersistedRejection
          ? "invalid_payload"
          : "internal_error",
      );
      throw error;
    }
  }

  private persist(): void {
    if (!this.storageForAgent) return;
    for (const record of this.records.values()) {
      for (const receipt of record.receipts) {
        this.knownStorageAgents.add(receipt.job.ownerAgentId);
      }
    }
    for (const agentId of this.knownStorageAgents) {
      const records = [...this.records.entries()].flatMap(([reminderId, record]) => {
        const receipts = record.receipts.filter((receipt) => receipt.job.ownerAgentId === agentId);
        if (receipts.length === 0) return [];
        return [{
          reminderId,
          ownerAgentId: agentId,
          version: Math.max(...receipts.map((receipt) => receipt.job.version)),
          // Never persist a full schedule or lifecycle tombstone. The scoped
          // carrier is a pending-fire receipt/outbox only.
          job: null,
          receipts,
        }];
      });
      const payload = `${JSON.stringify({ version: 6, records })}\n`;
      const storage = this.storageForAgent(agentId);
      storage.assertActive();
      if (this.persistForTesting) {
        this.persistForTesting(storage, payload);
      } else {
        storage.writeTextAtomic(payload);
      }
    }
  }

  private normalizeRetryState(receipt: ReminderFireReceipt): void {
    if (!Number.isSafeInteger(receipt.retryAttempt) || receipt.retryAttempt < 0) {
      receipt.retryAttempt = 0;
    }
    if (
      receipt.retryNextAttemptAt !== null
      && (typeof receipt.retryNextAttemptAt !== "string" || Number.isNaN(Date.parse(receipt.retryNextAttemptAt)))
    ) {
      receipt.retryNextAttemptAt = null;
    }
    if (typeof receipt.retryDeadlineAt !== "string" || Number.isNaN(Date.parse(receipt.retryDeadlineAt))) {
      receipt.retryDeadlineAt = new Date(this.clock.now() + this.fireRetryDeadlineMs).toISOString();
    }
    if (!isReminderRetryExhaustion(receipt.retryTerminal)) receipt.retryTerminal = null;
  }
}

function validatePersistedRecord(
  raw: unknown,
  envelopeVersion: number,
): PersistedReminderRecord & { reminderId: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    rejectPersistedPayload("record_invalid");
  }
  const value = raw as Partial<PersistedReminderRecord> & { reminderId?: unknown };
  if (
    typeof value.reminderId !== "string"
    || typeof value.ownerAgentId !== "string"
    || !Number.isSafeInteger(value.version)
    || (value.version ?? 0) < 1
  ) {
    rejectPersistedPayload("record_shape_invalid");
  }
  if (value.job !== null) {
    const job = value.job as Partial<ReminderJob> | undefined;
    if (
      !job
      || job.reminderId !== value.reminderId
      || job.ownerAgentId !== value.ownerAgentId
      || job.version !== value.version
      || typeof job.fireAt !== "string"
      || Number.isNaN(Date.parse(job.fireAt))
    ) {
      rejectPersistedPayload("job_invalid");
    }
  }
  if (!Array.isArray(value.receipts)) {
    rejectPersistedPayload("receipts_invalid");
  }
  for (const rawReceipt of value.receipts) {
    const receipt = rawReceipt as Partial<ReminderFireReceipt> | undefined;
    const v5StateMissing = envelopeVersion >= 5 && (
      receipt?.requestId === undefined
      || receipt.serverFired === undefined
      || receipt.itemConsumed === undefined
      || receipt.retryAttempt === undefined
      || !("retryNextAttemptAt" in (receipt ?? {}))
      || receipt.retryDeadlineAt === undefined
      || !("retryTerminal" in (receipt ?? {}))
    );
    const v6StateMissing = envelopeVersion >= 6 && receipt?.phaseTruth === undefined;
    if (
      !receipt
      || v5StateMissing
      || v6StateMissing
      || receipt.job?.reminderId !== value.reminderId
      || typeof receipt.job.ownerAgentId !== "string"
      || receipt.job.ownerAgentId.length === 0
      || !Number.isSafeInteger(receipt.job.version)
      || receipt.job.version < 1
      || typeof receipt.firedAtClient !== "string"
      || Number.isNaN(Date.parse(receipt.firedAtClient))
      || typeof receipt.catchup !== "boolean"
      || typeof receipt.wakeEnqueued !== "boolean"
      || typeof receipt.serverAcked !== "boolean"
      || (receipt.requestId !== undefined && typeof receipt.requestId !== "string")
      || (receipt.serverFired !== undefined && typeof receipt.serverFired !== "boolean")
      || (receipt.itemConsumed !== undefined && typeof receipt.itemConsumed !== "boolean")
      || (receipt.retryAttempt !== undefined && (!Number.isSafeInteger(receipt.retryAttempt) || receipt.retryAttempt < 0))
      || (
        receipt.retryNextAttemptAt !== undefined
        && receipt.retryNextAttemptAt !== null
        && (typeof receipt.retryNextAttemptAt !== "string" || Number.isNaN(Date.parse(receipt.retryNextAttemptAt)))
      )
      || (
        receipt.retryDeadlineAt !== undefined
        && (typeof receipt.retryDeadlineAt !== "string" || Number.isNaN(Date.parse(receipt.retryDeadlineAt)))
      )
      || (receipt.retryTerminal !== undefined && receipt.retryTerminal !== null && !isReminderRetryExhaustion(receipt.retryTerminal))
      || (
        receipt.phaseTruth !== undefined
        && !isReminderPhaseTruthConsistentWithReceipt(
          receipt.phaseTruth,
          receipt.requestId,
          receipt.wakeEnqueued,
        )
      )
    ) {
      rejectPersistedPayload("receipt_invalid");
    }
    if (
      receipt.retryTerminal
      && (
        receipt.retryTerminal.ownerAgentId !== receipt.job.ownerAgentId
        || receipt.retryTerminal.reminderId !== receipt.job.reminderId
        || receipt.retryTerminal.version !== receipt.job.version
        || receipt.retryTerminal.requestId !== receipt.requestId
        || receipt.retryTerminal.attempts !== receipt.retryAttempt
        || receipt.retryTerminal.deadlineAt !== receipt.retryDeadlineAt
      )
    ) {
      rejectPersistedPayload("retry_terminal_identity_invalid");
    }
  }
  for (const receipt of value.receipts) {
    if ((receipt as Partial<ReminderFireReceipt>).requestId === undefined) {
      (receipt as ReminderFireReceipt).requestId = randomUUID();
    }
    if ((receipt as Partial<ReminderFireReceipt>).serverFired === undefined) {
      (receipt as ReminderFireReceipt).serverFired = (receipt as ReminderFireReceipt).serverAcked;
    }
    if ((receipt as Partial<ReminderFireReceipt>).itemConsumed === undefined) {
      (receipt as ReminderFireReceipt).itemConsumed = false;
    }
    if ((receipt as Partial<ReminderFireReceipt>).phaseTruth === undefined) {
      (receipt as ReminderFireReceipt).phaseTruth = createLegacyReminderPhaseTruth(
        receipt as ReminderFireReceipt,
      );
    }
  }
  return value as PersistedReminderRecord & { reminderId: string };
}

function isReminderBoundedAlertPhaseTruth(
  value: unknown,
  requestId: string | undefined,
): value is ReminderBoundedAlertPhaseTruth {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const expectedKeys = [...REMINDER_BOUNDED_ALERT_PHASES].sort();
  if (
    keys.length !== expectedKeys.length
    || keys.some((key, index) => key !== expectedKeys[index])
  ) {
    return false;
  }
  for (const phase of REMINDER_BOUNDED_ALERT_PHASES) {
    const evidence = record[phase];
    if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return false;
    const entry = evidence as Record<string, unknown>;
    if (entry.state === false) {
      if (entry.evidence !== "not_reached" || entry.transition !== null) return false;
      continue;
    }
    if (entry.state !== true) return false;
    if (entry.evidence === "transition_provenance_missing") {
      if (entry.transition !== null) return false;
      continue;
    }
    if (entry.evidence !== "observed") return false;
    const transition = entry.transition;
    if (!transition || typeof transition !== "object" || Array.isArray(transition)) return false;
    const observed = transition as Record<string, unknown>;
    if (
      observed.occurrenceId !== requestId
      || typeof observed.observedAt !== "string"
      || Number.isNaN(Date.parse(observed.observedAt))
      || observed.source !== REMINDER_PHASE_TRANSITION_SOURCES[phase]
    ) {
      return false;
    }
  }
  const fired = record.fired as ReminderPhaseTransitionEvidence;
  const appItem = record.app_item_materialized as ReminderPhaseTransitionEvidence;
  const wake = record.wake_request_accepted as ReminderPhaseTransitionEvidence;
  return fired.state && (!wake.state || appItem.state);
}

function isReminderPhaseTruthConsistentWithReceipt(
  value: unknown,
  requestId: string | undefined,
  wakeEnqueued: boolean | undefined,
): value is ReminderBoundedAlertPhaseTruth {
  return isReminderBoundedAlertPhaseTruth(value, requestId)
    && value.wake_request_accepted.state === wakeEnqueued;
}

function isReminderRetryExhaustion(value: unknown): value is ReminderRetryExhaustion {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const exhaustion = value as Partial<ReminderRetryExhaustion>;
  return exhaustion.code === "REMINDER_DELIVERY_RETRY_EXHAUSTED"
    && ["persistence", "fire_request", "inbox_materialization"].includes(exhaustion.stage ?? "")
    && typeof exhaustion.ownerAgentId === "string"
    && typeof exhaustion.reminderId === "string"
    && Number.isSafeInteger(exhaustion.version)
    && (exhaustion.version ?? 0) >= 1
    && typeof exhaustion.requestId === "string"
    && Number.isSafeInteger(exhaustion.attempts)
    && (exhaustion.attempts ?? -1) >= 0
    && typeof exhaustion.deadlineAt === "string"
    && !Number.isNaN(Date.parse(exhaustion.deadlineAt))
    && typeof exhaustion.exhaustedAt === "string"
    && !Number.isNaN(Date.parse(exhaustion.exhaustedAt));
}

function receiptKey(identity: ReminderDueIdentity): string {
  return JSON.stringify([
    identity.ownerAgentId,
    identity.reminderId,
    identity.version,
  ]);
}

function receiptIdentity(receipt: ReminderFireReceipt): ReminderDueIdentity {
  return createReminderDueIdentity({
    ownerAgentId: receipt.job.ownerAgentId,
    reminderId: receipt.job.reminderId,
    version: receipt.job.version,
  });
}

function sameDueIdentity(a: ReminderDueIdentity, b: ReminderDueIdentity): boolean {
  return a.ownerAgentId === b.ownerAgentId
    && a.reminderId === b.reminderId
    && a.version === b.version;
}

function findReceipt(
  record: ReminderRecord,
  identity: ReminderDueIdentity,
): ReminderFireReceipt | undefined {
  return record.receipts.find((receipt) =>
    sameDueIdentity(receiptIdentity(receipt), identity)
  );
}

/**
 * A stable Reminder id can transfer between owners without spending a second
 * revision for the two Computer deliveries. The old-owner cancel and the
 * new-owner upsert therefore share one revision. On a Computer hosting both
 * owners, accept the equal-version upsert only when it replaces the old
 * owner's tombstone; never let an equal-version snapshot overwrite a live
 * schedule.
 */
function canApplyJob(existing: ReminderRecord, incoming: ReminderJob): boolean {
  if (incoming.version > existing.version) return true;
  return incoming.version === existing.version
    && existing.job === null
    && existing.ownerAgentId !== incoming.ownerAgentId;
}
