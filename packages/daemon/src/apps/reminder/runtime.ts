import {
  currentDate,
  errorClassOf,
  formatTraceparent,
  type AgentInboxAppItem,
  type MachineToServerMessage,
  type ReminderJob,
  type ReminderUnseenFire,
  type ServerToMachineMessage,
  type TraceContext,
  type Tracer,
} from "@botiverse/raft-shared";
import {
  appSnapshotTraceAttrs,
  appSourceTraceAttrs,
} from "@botiverse/raft-shared/src/appRuntimeTrace";
import { getActiveTraceContext, runWithActiveSpan } from "@botiverse/raft-trace-client";

import type { AgentAppInboxStore } from "../../agentAppInbox";
import type { Clock } from "../../connection";
import { systemClock } from "../../connection";
import { logger } from "../../logger";
import type { ScopedAppStorage } from "../../scopedAppStorage";
import {
  isReminderDueInboxItem,
  projectReminderInboxTitle,
  reminderItemId,
} from "./inboxDefinition";
import {
  createReminderDueIdentity,
  createReminderPhaseTruth,
  REMINDER_BOUNDED_ALERT_PHASES,
  REMINDER_PHASE_TRANSITION_SOURCES,
  ReminderCache,
  type ReminderBoundedAlertPhase,
  type ReminderBoundedAlertPhaseTruth,
  type ReminderFireContext,
  type ReminderPhaseTransitionEvidence,
} from "./reminderCache";

type ReminderServerMessage = Extract<ServerToMachineMessage, { type: `reminder.${string}` }>;

export function reminderBoundedAlertPhaseAttrs(
  truth: ReminderBoundedAlertPhaseTruth,
): Record<string, unknown> {
  const attrs: Record<string, unknown> = {};
  for (const phase of REMINDER_BOUNDED_ALERT_PHASES) {
    const evidence = truth[phase];
    attrs[phase] = evidence.state;
    attrs[`${phase}_transition_evidence`] = evidence.evidence;
    attrs[`${phase}_transition_at`] = evidence.transition?.observedAt ?? null;
    attrs[`${phase}_transition_source`] = evidence.transition?.source ?? null;
  }
  return attrs;
}

function clonePhaseTruth(
  truth: ReminderBoundedAlertPhaseTruth,
): ReminderBoundedAlertPhaseTruth {
  return Object.fromEntries(
    REMINDER_BOUNDED_ALERT_PHASES.map((phase) => [
      phase,
      truth[phase].transition === null
        ? { ...truth[phase] }
        : { ...truth[phase], transition: { ...truth[phase].transition } },
    ]),
  ) as unknown as ReminderBoundedAlertPhaseTruth;
}

function reminderTraceAttrs(input: {
  ownerAgentId: string;
  reminderId: string;
  version: number;
  itemId?: string;
}) {
  return appSourceTraceAttrs({
    appId: "system.reminder",
    ownerAgentId: input.ownerAgentId,
    notificationClass: "due",
    sourceRef: {
      kind: "reminder",
      id: input.reminderId,
      revision: String(input.version),
    },
    ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
  });
}

/**
 * Closed inventory of every Server->Computer Reminder ingress that can mutate
 * owner-scoped state. A new protocol message cannot compile until its owner
 * fence mode and a matching contract scenario are added.
 */
export const REMINDER_OWNER_FENCE_KINDS = {
  "reminder.upsert": "payload-owner",
  "reminder.cancel": "cache-owner",
  "reminder.snapshot": "entry-owner",
  "reminder.fire_request.result": "request-owner",
} as const satisfies Record<ReminderServerMessage["type"], string>;

export interface ReminderRuntimeOptions {
  clock?: Clock;
  getInbox(agentId: string): AgentAppInboxStore;
  notifyInbox(agentId: string, item: AgentInboxAppItem): Promise<boolean>;
  /**
   * The connection's outcome: "dropped" means no socket took the frame. A
   * fire request that was dropped retries on the short backoff instead of
   * waiting for a result that cannot come (#proj-o11y:#69).
   */
  send(message: MachineToServerMessage): "sent" | "held" | "dropped" | void;
  /**
   * Single tracing entry point. Owns the `daemon.app_source.fire` span (the
   * fire body runs with that span active so the inbox mint and the wake notice
   * join its trace) and records every point fact this runtime emits. Required:
   * a silently substituted no-op tracer would drop the fire span and every
   * receipt/retry fact without any test noticing.
   */
  tracer: Tracer;
}

/** App-owned adapter between the generic daemon runtime and Reminder state. */
export function createReminderRuntime(options: ReminderRuntimeOptions) {
  const tracer = options.tracer;
  // Point facts nest under whatever span is active, the same way the daemon
  // core records its events; status rides in attrs so the row reads like a span.
  const trace = (
    name: string,
    attrs: Record<string, unknown>,
    status: "ok" | "error" = "ok",
  ) => {
    tracer.emitEvent(name, {
      parent: getActiveTraceContext(),
      surface: "daemon",
      attrs: { ...attrs, status },
    });
  };
  const clock = options.clock ?? systemClock;
  const pendingSnapshotRequests = new Set<string>();
  /**
   * Agents this Computer is moving away (between the move's stop and its
   * end): the Server still names this Computer as theirs until the cutover,
   * so its pushes (an upsert, the arm watchdog's re-push, a connect-time
   * snapshot) would arm their reminders here again. Those are ignored until
   * the move ends.
   */
  const departingOwners = new Set<string>();
  type OccurrencePhase =
    | "fired"
    | "app_item_materialized"
    | "wake_request_accepted"
    | "wake_request_error"
    | "acknowledged"
    | "retired"
    | "error";
  interface OccurrenceState {
    ownerAgentId: string;
    reminderId: string;
    version: number;
    occurrenceId: string;
    scheduledDue: string;
    fireDelayMs: number | null;
    phaseTruth: ReminderBoundedAlertPhaseTruth;
    acknowledged: boolean;
    observedPhases: Set<OccurrencePhase>;
    alertTimer: unknown | null;
  }
  const occurrencesByDue = new Map<string, OccurrenceState>();

  const dueKey = (input: { ownerAgentId: string; reminderId: string; version: number }) =>
    `${input.ownerAgentId}\u0000${input.reminderId}\u0000${input.version}`;

  const emitOccurrence = (
    state: OccurrenceState,
    phase: OccurrencePhase,
    reason?: string,
    observedAt = new Date(clock.now()).toISOString(),
  ) => {
    if (state.observedPhases.has(phase) && phase !== "error") return;
    trace(
      "daemon.app_schedule.occurrence",
      {
        ...reminderTraceAttrs(state),
        occurrence: state.occurrenceId,
        phase,
        outcome: "observed",
        observed_at: observedAt,
        ...(phase === "fired"
          ? {
            scheduled_due: state.scheduledDue,
            fire_delay_ms: state.fireDelayMs,
          }
          : {}),
        ...(reason === undefined ? {} : { reason }),
      },
      phase === "error" ? "error" : "ok",
    );
    state.observedPhases.add(phase);
  };

  const inheritBoundedPhase = (
    state: OccurrenceState,
    phase: ReminderBoundedAlertPhase,
    evidence: ReminderPhaseTransitionEvidence,
  ) => {
    const current = state.phaseTruth[phase];
    if (current.evidence === "observed") return;
    if (!evidence.state && current.state) return;
    state.phaseTruth = { ...state.phaseTruth, [phase]: evidence };
  };

  const observeBoundedPhase = (
    state: OccurrenceState,
    phase: ReminderBoundedAlertPhase,
    observedAt = new Date(clock.now()).toISOString(),
  ) => {
    if (state.phaseTruth[phase].evidence === "observed") return;
    const observed: ReminderPhaseTransitionEvidence = {
      state: true,
      evidence: "observed",
      transition: {
        occurrenceId: state.occurrenceId,
        observedAt,
        source: REMINDER_PHASE_TRANSITION_SOURCES[phase],
      },
    };
    emitOccurrence(state, phase, undefined, observedAt);
    state.phaseTruth = {
      ...state.phaseTruth,
      [phase]: observed,
    };
  };

  const getOccurrence = (
    job: ReminderJob,
    context: Pick<ReminderFireContext, "requestId" | "retryDeadlineAt" | "phaseTruth">,
  ) => {
    const key = dueKey({
      ownerAgentId: job.ownerAgentId,
      reminderId: job.reminderId,
      version: job.version,
    });
    const existing = occurrencesByDue.get(key);
    if (existing?.occurrenceId === context.requestId) return existing;
    if (existing?.alertTimer !== null && existing?.alertTimer !== undefined) {
      clock.clearTimeout(existing.alertTimer);
    }
    const state: OccurrenceState = {
      ownerAgentId: job.ownerAgentId,
      reminderId: job.reminderId,
      version: job.version,
      occurrenceId: context.requestId,
      scheduledDue: job.fireAt,
      fireDelayMs: null,
      phaseTruth: clonePhaseTruth(context.phaseTruth),
      acknowledged: false,
      observedPhases: new Set(),
      alertTimer: null,
    };
    const remainingMs = Math.max(0, Date.parse(context.retryDeadlineAt) - clock.now());
    state.alertTimer = clock.setTimeout(() => {
      state.alertTimer = null;
      if (state.acknowledged) return;
      trace(
        "daemon.app_schedule.delivery_alert",
        {
          ...reminderTraceAttrs(state),
          occurrence: state.occurrenceId,
          reason: "fired_but_unacknowledged",
          scheduled_due: state.scheduledDue,
          fire_delay_ms: state.fireDelayMs,
          ...reminderBoundedAlertPhaseAttrs(state.phaseTruth),
          turn_outcome: "unknown",
          acknowledged: state.acknowledged,
          observed_at: new Date(clock.now()).toISOString(),
        },
        "error",
      );
      if (occurrencesByDue.get(key)?.occurrenceId === state.occurrenceId) {
        occurrencesByDue.delete(key);
      }
    }, remainingMs);
    occurrencesByDue.set(key, state);
    return state;
  };

  /** Ends an occurrence that no longer waits for an ack, so its fired-but-unacknowledged alert doesn't go off. */
  const endOccurrence = (
    input: { ownerAgentId: string; reminderId: string; version: number },
    phase: "acknowledged" | "retired",
  ) => {
    const state = occurrencesByDue.get(dueKey(input));
    if (!state) return;
    state.acknowledged = true;
    if (state.alertTimer !== null) clock.clearTimeout(state.alertTimer);
    state.alertTimer = null;
    emitOccurrence(state, phase);
    occurrencesByDue.delete(dueKey(input));
  };
  const acknowledgeOccurrence = (input: { ownerAgentId: string; reminderId: string; version: number }) =>
    endOccurrence(input, "acknowledged");

  const cache = new ReminderCache({
    clock: options.clock,
    // Extends the existing fire-receipt trace events with error_class at the
    // retry origin; the no-op default keeps untraced runtimes logger-only.
    trace,
    onOccurrenceFired: ({ job, requestId, firedAtClient, retryDeadlineAt }) => {
      const initialTruth = createReminderPhaseTruth({ occurrenceId: requestId, firedAtClient });
      const occurrence = getOccurrence(job, {
        requestId,
        retryDeadlineAt,
        phaseTruth: {
          ...initialTruth,
          fired: {
            state: true,
            evidence: "transition_provenance_missing",
            transition: null,
          },
        },
      });
      occurrence.fireDelayMs = Date.parse(firedAtClient) - Date.parse(job.fireAt);
      observeBoundedPhase(occurrence, "fired", firedAtClient);
      return occurrence.phaseTruth.fired;
    },
    onFire: (job, context) => materializeFire(job, context),
    onReconciliationAttempt: (exhaustion) => {
      trace("daemon.app_source.retry", {
        ...reminderTraceAttrs(exhaustion),
        outcome: "reconciling",
        acceptance: "unknown",
        first_exhausted_at: exhaustion.exhaustedAt,
        request_id: exhaustion.requestId,
      });
    },
    onRetryExhausted: (exhaustion) => {
      logger.error(
        `[Daemon] Reminder ${exhaustion.reminderId} delivery retry exhausted at ${exhaustion.stage}`,
      );
      trace("daemon.app_source.retry", {
        ...reminderTraceAttrs({
          ownerAgentId: exhaustion.ownerAgentId,
          reminderId: exhaustion.reminderId,
          version: exhaustion.version,
        }),
        outcome: "exhausted",
        code: exhaustion.code,
        stage: exhaustion.stage,
        attempts: exhaustion.attempts,
        deadline_at: exhaustion.deadlineAt,
        exhausted_at: exhaustion.exhaustedAt,
        ...(exhaustion.stage === "fire_request" ? { acceptance: "unknown" } : {}),
      }, "error");
      const state = occurrencesByDue.get(dueKey(exhaustion));
      if (state?.occurrenceId === exhaustion.requestId) {
        emitOccurrence(state, "error", exhaustion.code);
      }
    },
  });

  const requestSnapshotOnce = (agentId: string, reason: "unsynchronized_upsert" | "agent_start" | "owner_stayed") => {
    if (departingOwners.has(agentId) || cache.isSynchronized(agentId) || pendingSnapshotRequests.has(agentId)) return false;
    pendingSnapshotRequests.add(agentId);
    options.send({ type: "reminder.snapshot.request", agentId });
    trace("daemon.app_source.snapshot_request", {
      ...appSnapshotTraceAttrs({
        appId: "system.reminder",
        ownerAgentId: agentId,
        snapshotKind: "reminder",
      }),
      outcome: "sent",
      reason,
    });
    return true;
  };

  const sendArmOutcome = (agentId: string, job: ReminderJob, applied: boolean) => {
    if (cache.isArmed(createReminderDueIdentity({
      ownerAgentId: job.ownerAgentId,
      reminderId: job.reminderId,
      version: job.version,
    }))) {
      options.send({
        type: "reminder.armed",
        agentId,
        reminderId: job.reminderId,
        version: job.version,
        armedAtClient: currentDate().toISOString(),
      });
      trace("daemon.app_source.arm", {
        ...reminderTraceAttrs({
          ownerAgentId: agentId,
          reminderId: job.reminderId,
          version: job.version,
        }),
        outcome: "armed",
      });
    } else if (applied && cache.isSynchronized(agentId)) {
      options.send({
        type: "reminder.arm_rejected",
        agentId,
        reminderId: job.reminderId,
        version: job.version,
        reason: "invalid_fire_at",
      });
      trace(
        "daemon.app_source.arm",
        {
          ...reminderTraceAttrs({
            ownerAgentId: agentId,
            reminderId: job.reminderId,
            version: job.version,
          }),
          outcome: "rejected",
          reason: "invalid_fire_at",
        },
        "error",
      );
    }
  };

  // Trace context of the first fire request sent for each occurrence, keyed by
  // request id (stable across retries of one occurrence). The Server receipt is
  // parented to it over the wire, and the fire span opened once the Server has
  // answered joins the same trace instead of starting a new root. Entries leave
  // when the occurrence fires or the Server declares the request obsolete.
  const fireRequestTraces = new Map<string, TraceContext>();

  const sendFireRequest = (job: ReminderJob, context: ReminderFireContext) => {
    const identity = reminderTraceAttrs({
      ownerAgentId: job.ownerAgentId,
      reminderId: job.reminderId,
      version: job.version,
    });
    const requestSpan = tracer.startSpan("daemon.app_source.fire_request", {
      // The first request roots the occurrence's trace; later attempts for the
      // same request id join it. Deliberately not the ambient active span: the
      // due timer that lands here may have been armed inside a previous
      // occurrence's fire scope, and that span must not become this parent.
      parent: fireRequestTraces.get(context.requestId) ?? null,
      surface: "daemon",
      kind: "producer",
      attrs: { ...identity, request_id: context.requestId, catchup: context.catchup },
    });
    if (!fireRequestTraces.has(context.requestId)) {
      fireRequestTraces.set(context.requestId, requestSpan.context);
    }
    try {
      const sent = options.send({
        type: "reminder.fire_request",
        agentId: job.ownerAgentId,
        reminderId: job.reminderId,
        version: job.version,
        requestId: context.requestId,
        firedAtClient: context.firedAtClient,
        traceparent: formatTraceparent(requestSpan.context),
      });
      if (sent === "dropped") throw new Error("fire request dropped: no connection");
      logger.info(`[Reminder] fire request sent ${job.reminderId} v${job.version} requestId=${context.requestId}`);
      runWithActiveSpan(requestSpan, () => {
        trace("daemon.app_source.receipt", {
          ...identity,
          outcome: "sent",
          request_id: context.requestId,
        });
      });
      requestSpan.end("ok", { attrs: { outcome: "sent" } });
    } catch (error) {
      requestSpan.end("error", { attrs: { outcome: "send_failed", error_class: errorClassOf(error) } });
      throw error;
    }
  };

  /** Status and end attrs of one `daemon.app_source.fire` span. */
  interface FireOutcome {
    status: "ok" | "error";
    attrs: Record<string, unknown>;
  }

  async function materializeFire(job: ReminderJob, context: ReminderFireContext) {
    // One fail-closed authority gate: a local timer may request a transition,
    // but cannot mint user-visible work until the Server has both accepted the
    // exact revision and confirmed that it represents a supported fire.
    if (!context.serverAcked || !context.serverFired) {
      if (!context.serverAcked) sendFireRequest(job, context);
      return { wakeEnqueued: false, retryStage: "fire_request" as const };
    }
    const fireSpan = tracer.startSpan("daemon.app_source.fire", {
      // Join the trace the fire request opened for this occurrence; the
      // Server receipt already hangs off it.
      parent: fireRequestTraces.get(context.requestId) ?? getActiveTraceContext(),
      surface: "daemon",
      kind: "internal",
      attrs: reminderTraceAttrs({
        ownerAgentId: job.ownerAgentId,
        reminderId: job.reminderId,
        version: job.version,
      }),
    });
    fireRequestTraces.delete(context.requestId);
    const fireOutcome: FireOutcome = { status: "error", attrs: { outcome: "error" } };
    try {
      return await runWithActiveSpan(fireSpan, () => presentFire(job, context, fireOutcome));
    } catch (error) {
      fireOutcome.status = "error";
      fireOutcome.attrs = { outcome: "error", error_class: errorClassOf(error) };
      throw error;
    } finally {
      fireSpan.end(fireOutcome.status, { attrs: fireOutcome.attrs });
    }
  }

  /**
   * Drops the owner's un-acked local items of one reminder that the Server no
   * longer lists, so `inbox check` doesn't show them as this Computer's copies:
   * every one of a canceled reminder's (RFC 081 D21), or the ones `before` the
   * revision a recurring reminder just fired at (D22). Nothing is acknowledged,
   * here or on the Server. The fire's receipt is marked consumed, so a retry of
   * that fire doesn't put the item back.
   */
  function retireLocalItems(ownerAgentId: string, reminderId: string, before?: number): void {
    const inbox = options.getInbox(ownerAgentId);
    const retired: number[] = [];
    for (const item of inbox.list()) {
      if (!isReminderDueInboxItem(item) || item.sourceRef.id !== reminderId) continue;
      const version = Number(item.sourceRef.revision);
      if (!Number.isSafeInteger(version) || version <= 0) continue;
      if (before !== undefined && version >= before) continue;
      if (inbox.findProtectingSeal(item)) continue;
      const identity = createReminderDueIdentity({ ownerAgentId, reminderId, version });
      cache.ackLocalItem(identity);
      if (!inbox.retire(item.itemId)) continue;
      endOccurrence(identity, "retired");
      retired.push(version);
    }
    if (retired.length > 0) {
      logger.info(
        `[Daemon] Reminder ${reminderId} un-acked local item(s) dropped (agent=${ownerAgentId}, ${before === undefined ? "canceled" : `fired again at v${before}`}): v${retired.join(", v")}`,
      );
    }
  }

  /**
   * #triage:#778: accepted fires the agent has not acknowledged, re-sent in its
   * snapshot. One this Computer already holds (its Inbox item, or a receipt
   * still retrying or waiting for the read) is skipped, so a reconnect never
   * makes a second item or an extra wake; any other becomes an accepted fire
   * here and takes the ordinary present-and-retry path.
   */
  function presentUnseenFires(agentId: string, fires: readonly ReminderUnseenFire[]): void {
    if (fires.length === 0) return;
    const inbox = options.getInbox(agentId);
    const held = new Set(inbox.list().map((item) => item.itemId));
    // Acked here but not yet on the Server: a daemon before
    // reminder-server-ack@1 acked only locally, and its backfill runs at the
    // agent's start, after this snapshot. This store's record is the answer.
    const acked = new Set(inbox.listAcknowledgedSources().map((entry) => entry.itemId));
    for (const fire of fires) {
      const job = fire.job;
      const attrs = reminderTraceAttrs({ ownerAgentId: agentId, reminderId: job.reminderId, version: job.version });
      if (job.ownerAgentId !== agentId) {
        trace("daemon.app_source.receive", { ...attrs, message_type: "reminder.snapshot", outcome: "unseen_fire_owner_mismatch" }, "error");
        continue;
      }
      const itemId = reminderItemId({ kind: "reminder", id: job.reminderId, revision: String(job.version) });
      if (itemId !== null && held.has(itemId)) {
        trace("daemon.app_source.receive", { ...attrs, message_type: "reminder.snapshot", outcome: "unseen_fire_item_present" });
        continue;
      }
      if (itemId !== null && acked.has(itemId)) {
        trace("daemon.app_source.receive", { ...attrs, message_type: "reminder.snapshot", outcome: "unseen_fire_acked_locally" });
        continue;
      }
      const outcome = cache.adoptUnseenFire(job, { firedAt: fire.firedAt, catchup: fire.catchup });
      trace("daemon.app_source.receive", { ...attrs, message_type: "reminder.snapshot", outcome: `unseen_fire_${outcome}` }, outcome === "persist_failed" ? "error" : "ok");
      if (outcome === "adopted") {
        logger.info(`[Daemon] Reminder ${job.reminderId} v${job.version} accepted but unseen: presenting it here (agent=${agentId})`);
      }
    }
  }

  async function presentFire(job: ReminderJob, context: ReminderFireContext, fireOutcome: FireOutcome) {
    logger.info(`[Daemon] Reminder ${job.reminderId} fired locally (agent=${job.ownerAgentId})`);
    const inbox = options.getInbox(job.ownerAgentId);
    if (context.itemConsumed) {
      // Complete a crash-interrupted cross-store acknowledgement without
      // rematerializing or re-waking the already-read source item.
      const itemId = reminderItemId({ kind: "reminder", id: job.reminderId, revision: String(job.version) });
      if (itemId) inbox.ack(itemId);
      fireOutcome.status = "ok";
      fireOutcome.attrs = {
        ...(itemId ? { item_id: itemId } : {}),
        outcome: "already_consumed",
        wake_enqueued: true,
      };
      return { wakeEnqueued: true };
    }

    const occurrence = getOccurrence(job, context);
    for (const phase of REMINDER_BOUNDED_ALERT_PHASES) {
      inheritBoundedPhase(occurrence, phase, context.phaseTruth[phase]);
    }

    const stableItemId = reminderItemId({
      kind: "reminder",
      id: job.reminderId,
      revision: String(job.version),
    });
    const itemAlreadyPresent = stableItemId !== null
      && inbox.list().some((item) => item.itemId === stableItemId);

    const projectedTitle = projectReminderInboxTitle(job.title);
    const mint = inbox.mint({
      appId: "system.reminder",
      notificationClass: "due",
      sourceRef: { kind: "reminder", id: job.reminderId, revision: String(job.version) },
      ...(projectedTitle ? { title: projectedTitle } : {}),
      summary: context.catchup ? "Overdue reminder recovered locally" : "Reminder due",
    });
    if (!mint.ok) {
      logger.error(`[Daemon] Reminder ${job.reminderId} Inbox mint failed: ${mint.code}: ${mint.message}`);
      fireOutcome.status = "error";
      fireOutcome.attrs = { outcome: "mint_rejected", reason: mint.code };
      emitOccurrence(occurrence, "error", "mint_rejected");
      return { wakeEnqueued: false, retryStage: "inbox_materialization" as const };
    }
    // A recurring reminder asks for its newest fire only (RFC 081 D22).
    if (job.recurrence) retireLocalItems(job.ownerAgentId, job.reminderId, job.version);
    if (!occurrence.phaseTruth.app_item_materialized.state) {
      if (itemAlreadyPresent) {
        occurrence.phaseTruth = {
          ...occurrence.phaseTruth,
          app_item_materialized: {
            state: true,
            evidence: "transition_provenance_missing",
            transition: null,
          },
        };
      } else {
        observeBoundedPhase(occurrence, "app_item_materialized");
      }
    }
    let wakeEnqueued = context.wakeEnqueued;
    if (!context.wakeEnqueued) {
      wakeEnqueued = await options.notifyInbox(job.ownerAgentId, mint.item);
      if (wakeEnqueued) {
        observeBoundedPhase(occurrence, "wake_request_accepted");
      } else {
        emitOccurrence(occurrence, "wake_request_error", "wake_not_enqueued");
      }
    }
    fireOutcome.status = wakeEnqueued ? "ok" : "error";
    fireOutcome.attrs = {
      item_id: mint.item.itemId,
      outcome: wakeEnqueued ? "presented" : "wake_not_enqueued",
      wake_enqueued: wakeEnqueued,
      catchup: context.catchup,
    };
    return {
      wakeEnqueued,
      phaseTruth: clonePhaseTruth(occurrence.phaseTruth),
      ...(wakeEnqueued ? {} : { retryStage: "inbox_materialization" as const }),
    };
  }

  /** The agent left this Computer: drop its schedule and every fire still retrying here (ReminderCache.forgetOwner). */
  const forgetOwner = (agentId: string, reason: "moving_away" | "deleted" | "migrated") => {
    pendingSnapshotRequests.delete(agentId);
    const dropped = cache.forgetOwner(agentId);
    for (const requestId of dropped.requestIds) fireRequestTraces.delete(requestId);
    for (const [key, occurrence] of [...occurrencesByDue]) {
      if (occurrence.ownerAgentId !== agentId) continue;
      if (occurrence.alertTimer !== null) clock.clearTimeout(occurrence.alertTimer);
      occurrencesByDue.delete(key);
    }
    logger.info(
      `[Reminder] agent ${agentId} left this Computer (${reason}): ${dropped.schedules} schedule(s) and ${dropped.receipts} pending fire(s) dropped`,
    );
    trace("daemon.app_source.owner_departed", {
      ...appSnapshotTraceAttrs({ appId: "system.reminder", ownerAgentId: agentId, snapshotKind: "reminder" }),
      outcome: "dropped",
      reason,
      schedules_dropped: dropped.schedules,
      receipts_dropped: dropped.receipts,
    });
  };

  /** True (and traced) when a Server push for an agent that is moving away is ignored. */
  const ignoredForDepartingOwner = (
    message: Extract<ReminderServerMessage, { type: "reminder.upsert" | "reminder.snapshot" }>,
  ): boolean => {
    if (!departingOwners.has(message.agentId)) return false;
    pendingSnapshotRequests.delete(message.agentId);
    trace("daemon.app_source.receive", {
      ...appSnapshotTraceAttrs({ appId: "system.reminder", ownerAgentId: message.agentId, snapshotKind: "reminder" }),
      message_type: message.type,
      outcome: "owner_moving_away",
    });
    return true;
  };

  return {
    bindStorageProvider(storageForAgent: (agentId: string) => ScopedAppStorage) {
      cache.bindStorageProvider(storageForAgent);
    },
    start: () => cache.start(),
    stop: () => {
      cache.stop();
      for (const occurrence of occurrencesByDue.values()) {
        if (occurrence.alertTimer !== null) clock.clearTimeout(occurrence.alertTimer);
      }
      occurrencesByDue.clear();
    },
    handleServerMessage(message: ServerToMachineMessage): boolean {
      switch (message.type) {
        case "reminder.upsert": {
          void REMINDER_OWNER_FENCE_KINDS[message.type];
          if (message.reminder.ownerAgentId !== message.agentId) {
            logger.warn(
              `[Daemon] Ignoring Reminder upsert for ${message.reminder.reminderId}: envelope agent ${message.agentId} does not own payload`,
            );
            trace(
              "daemon.app_source.receive",
              {
                ...reminderTraceAttrs({
                  ownerAgentId: message.agentId,
                  reminderId: message.reminder.reminderId,
                  version: message.reminder.version,
                }),
                message_type: message.type,
                outcome: "owner_mismatch",
              },
              "error",
            );
            return true;
          }
          if (ignoredForDepartingOwner(message)) return true;
          const outcome = cache.upsert(message.reminder);
          if (outcome === "applied" || outcome === "stale") {
            requestSnapshotOnce(message.agentId, "unsynchronized_upsert");
          }
          trace(
            "daemon.app_source.receive",
            {
              ...reminderTraceAttrs({
                ownerAgentId: message.agentId,
                reminderId: message.reminder.reminderId,
                version: message.reminder.version,
              }),
              message_type: message.type,
              outcome,
            },
            outcome === "applied" ? "ok" : "error",
          );
          sendArmOutcome(message.agentId, message.reminder, outcome === "applied");
          return true;
        }
        case "reminder.cancel":
          void REMINDER_OWNER_FENCE_KINDS[message.type];
          const outcome = cache.cancel(message.reminderId, message.version, message.agentId);
          // The message alone only disarms (a one-time reminder's last fire
          // sends it too); `canceled` says the reminder itself was canceled.
          if (outcome === "applied" && message.canceled) retireLocalItems(message.agentId, message.reminderId);
          trace(
            "daemon.app_source.receive",
            {
              ...reminderTraceAttrs({
                ownerAgentId: message.agentId,
                reminderId: message.reminderId,
                version: message.version,
              }),
              message_type: message.type,
              outcome,
            },
            outcome === "applied" ? "ok" : "error",
          );
          return true;
        case "reminder.snapshot":
          void REMINDER_OWNER_FENCE_KINDS[message.type];
          if (ignoredForDepartingOwner(message)) return true;
          pendingSnapshotRequests.delete(message.agentId);
          logger.info(`[Daemon] Reminder snapshot for agent ${message.agentId}: ${message.reminders.length} entries`);
          const ownedReminders: ReminderJob[] = [];
          for (const job of message.reminders) {
            if (job.ownerAgentId === message.agentId) {
              ownedReminders.push(job);
              continue;
            }
            trace(
              "daemon.app_source.receive",
              {
                ...reminderTraceAttrs({
                  ownerAgentId: message.agentId,
                  reminderId: job.reminderId,
                  version: job.version,
                }),
                message_type: message.type,
                outcome: "owner_mismatch",
              },
              "error",
            );
          }
          const outcomes = cache.snapshot(message.agentId, ownedReminders);
          presentUnseenFires(message.agentId, message.unseenFires ?? []);
          if (ownedReminders.length === 0) {
            trace("daemon.app_source.receive", {
              ...appSnapshotTraceAttrs({
                appId: "system.reminder",
                ownerAgentId: message.agentId,
                snapshotKind: "reminder",
              }),
              message_type: message.type,
              outcome: "applied_empty",
            });
          }
          for (const job of ownedReminders) {
            const outcome = outcomes.get(job.reminderId) ?? "rejected";
            trace(
              "daemon.app_source.receive",
              {
                ...reminderTraceAttrs({
                  ownerAgentId: message.agentId,
                  reminderId: job.reminderId,
                  version: job.version,
                }),
                message_type: message.type,
                outcome,
              },
              outcome === "applied" ? "ok" : "error",
            );
            sendArmOutcome(
              message.agentId,
              job,
              outcome === "applied",
            );
          }
          return true;
        case "reminder.fire_request.result": {
          void REMINDER_OWNER_FENCE_KINDS[message.type];
          const identity = createReminderDueIdentity({
            ownerAgentId: message.agentId,
            reminderId: message.reminderId,
            version: message.version,
          });
          const applied = message.outcome === "accepted"
            ? cache.acceptFireRequest(identity, message.requestId, {
                fired: message.fired,
                catchup: message.catchup,
              })
            : message.outcome === "premature"
              ? cache.rearmFireRequest(identity, message.requestId, message.retryAfterMs)
              : cache.discardFireRequest(identity, message.requestId);
          // An applied, fired acceptance is followed by the `fired locally`
          // line; every other result (including accepted but not fired) is logged so a refused or orphaned fire is visible
          // in runner.log without traces.
          if (!applied || message.outcome !== "accepted" || message.fired !== true) {
            const detail = message.outcome === "premature"
              ? ` retryAfterMs=${message.retryAfterMs}`
              : message.outcome === "obsolete"
                ? ` reason=${message.reason}`
                : ` fired=${String(message.fired)}`;
            logger.info(
              `[Reminder] fire request result ${message.reminderId} v${message.version} requestId=${message.requestId} outcome=${message.outcome}${detail}${applied ? "" : " (no pending request; ignored)"}`,
            );
          }
          if (message.outcome !== "accepted" && message.outcome !== "premature") {
            fireRequestTraces.delete(message.requestId);
          }
          trace(
            "daemon.app_source.receipt",
            {
              ...reminderTraceAttrs({
                ownerAgentId: message.agentId,
                reminderId: message.reminderId,
                version: message.version,
              }),
              request_id: message.requestId,
              outcome: applied ? message.outcome : "stale_result",
              ...(message.outcome === "accepted" ? { fired: message.fired } : {}),
              ...(message.outcome === "premature" ? { retry_after_ms: message.retryAfterMs } : {}),
              ...(message.outcome === "obsolete" ? { reason: message.reason } : {}),
            },
            applied ? "ok" : "error",
          );
          return true;
        }
        default:
          return false;
      }
    },
    beforeAck(agentId: string, item: AgentInboxAppItem) {
      if (!isReminderDueInboxItem(item)) return true;
      const version = Number(item.sourceRef.revision);
      if (Number.isSafeInteger(version) && version > 0) {
        const identity = createReminderDueIdentity({
          ownerAgentId: agentId,
          reminderId: item.sourceRef.id,
          version,
        });
        const acknowledged = cache.ackLocalItem(identity);
        if (acknowledged) acknowledgeOccurrence(identity);
        return acknowledged;
      }
      return false;
    },
    beforeServerAuthorizedAck(agentId: string, item: AgentInboxAppItem) {
      if (!isReminderDueInboxItem(item)) return false;
      const version = Number(item.sourceRef.revision);
      if (!Number.isSafeInteger(version) || version <= 0) return false;
      // Best-effort convergence for current local cache records. A missing or
      // older cache record is exactly why this path asks the Server to
      // adjudicate the world revision, so it must not veto a Server proof.
      const identity = createReminderDueIdentity({
        ownerAgentId: agentId,
        reminderId: item.sourceRef.id,
        version,
      });
      // The occurrence is acknowledged as on the local path, so its
      // fired-but-unacknowledged alert does not go off after a Server ack.
      if (cache.ackLocalItem(identity)) acknowledgeOccurrence(identity);
      return true;
    },
    replayPendingReceipts() {
      cache.replayPendingFireReceipts();
    },
    /** The agent's Working -> Idle edge: retry its unwoken accepted fires now, not at the end of their backoff. */
    onAgentWakeable(agentId: string) {
      cache.retryAgentWakeNow(agentId);
    },
    /**
     * agent:stop: an owner stop, a delete or a move ends the retries to wake
     * the agent (a lifecycle stop doesn't). A delete or a move also takes the
     * agent off this Computer: its schedule goes too (forgetOwner).
     */
    onAgentStopped(agentId: string, reason: unknown) {
      if (reason === "owner_stop" || reason === "deleted" || reason === "migrated") {
        cache.endAgentWakeRetries(agentId, reason);
      }
      if (reason === "deleted" || reason === "migrated") forgetOwner(agentId, reason);
    },
    /**
     * The agent-migration transport stopped this agent to move it to another
     * Computer: its reminders stop here at once, and the Server's pushes for
     * it are ignored until onAgentMoveEnded.
     */
    onAgentMovingAway(agentId: string) {
      departingOwners.add(agentId);
      forgetOwner(agentId, "moving_away");
    },
    /**
     * The move of an agent away from this Computer ended. `staysHere` (the
     * move was cancelled or failed, or the agent started here again): its
     * reminders are asked for again, as on a first sync. Otherwise (the
     * cutover wait ran out: it moved) nothing is asked; a push from the
     * Server, which names the agent's Computer, still arms them here if the
     * move did not happen after all.
     */
    onAgentMoveEnded(agentId: string, staysHere: boolean) {
      if (!departingOwners.delete(agentId)) return;
      trace("daemon.app_source.owner_departed", {
        ...appSnapshotTraceAttrs({ appId: "system.reminder", ownerAgentId: agentId, snapshotKind: "reminder" }),
        outcome: staysHere ? "stayed" : "move_ended",
      });
      if (staysHere) requestSnapshotOnce(agentId, "owner_stayed");
    },
    onConnect() {
      pendingSnapshotRequests.clear();
    },
    requestSnapshot(agentId: string) {
      if (departingOwners.has(agentId)) return;
      pendingSnapshotRequests.add(agentId);
      options.send({ type: "reminder.snapshot.request", agentId });
    },
    /**
     * agent:start fallback (task #2, #proj-reminder): an agent starting on
     * this machine may own reminders that were never loaded — e.g. it arrived
     * by migration after connect, so neither the connect-time snapshot set
     * nor the server's connect push covered it. Guarded: no-op when the owner
     * is already synchronized or a request is in flight.
     */
    requestSnapshotIfUnsynchronized(agentId: string): boolean {
      return requestSnapshotOnce(agentId, "agent_start");
    },
  };
}
