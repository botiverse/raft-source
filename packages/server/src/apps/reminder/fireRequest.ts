import type { MachineToServerMessage } from "@botiverse/raft-shared";
import { appSourceTraceAttrs } from "@botiverse/raft-shared/src/appRuntimeTrace";
import { REMINDER_FIRE_REQUEST_CAPABILITY } from "@botiverse/raft-shared/src/apps/reminder/protocol";
import type { BuiltInMachineMessageContext, BuiltInMachineMessageRejectedOwnerContext } from "../../registry.manifest";
import * as reminderService from "./service";
import { notifyReminderFired } from "./firedNotification";
import { isReminderCatchup } from "./fireTiming";
import { errorClassOf } from "../../tracing/semanticTrace";

type FireRequest = Extract<MachineToServerMessage, { type: "reminder.fire_request" }>;

function traceAttrs(message: FireRequest) {
  return appSourceTraceAttrs({
    ownerAgentId: message.agentId,
    sourceRef: {
      kind: "reminder",
      id: message.reminderId,
      revision: String(message.version),
    },
  });
}

async function sendAccepted(
  message: FireRequest,
  context: BuiltInMachineMessageContext,
  result: { fired: boolean; catchup: boolean },
): Promise<boolean> {
  return context.send({
    type: "reminder.fire_request.result",
    agentId: message.agentId,
    reminderId: message.reminderId,
    version: message.version,
    requestId: message.requestId,
    outcome: "accepted",
    fired: result.fired,
    catchup: result.catchup,
  });
}

async function replayAuthorizedFire(
  message: FireRequest,
  context: BuiltInMachineMessageContext,
): Promise<boolean> {
  const replay = await reminderService.findAuthorizedReminderFire(
    message.reminderId,
    context.agent.serverId,
    message.agentId,
    message.version,
  );
  if (!replay) return false;
  await sendAccepted(message, context, replay);
  return true;
}

/**
 * Terminal reply when authoritative ownership checks confirm the sending
 * Computer does not hold `message.agentId` (moved away, deleted, or belongs to
 * another server). Always replies with the uniform non-oracle reason
 * `server_mismatch_or_missing` so an old Computer stops its retry/reconcile
 * loop without disclosing whether the agent exists elsewhere.
 */
export async function handleRejectedReminderFireRequest(
  message: FireRequest,
  context: BuiltInMachineMessageRejectedOwnerContext,
): Promise<void> {
  const attrs = traceAttrs(message);
  if (!context.capabilities.has(REMINDER_FIRE_REQUEST_CAPABILITY)) {
    context.setReceiptOutcome({
      ...attrs,
      machine_id: context.machineId,
      receipt_type: message.type,
      request_id: message.requestId,
      outcome: "rejected",
      reason: "protocol_unknown",
    }, "error");
    return;
  }

  const sent = await context.send({
    type: "reminder.fire_request.result",
    agentId: message.agentId,
    reminderId: message.reminderId,
    version: message.version,
    requestId: message.requestId,
    outcome: "obsolete",
    reason: "server_mismatch_or_missing",
  });
  context.setReceiptOutcome({
    ...attrs,
    machine_id: context.machineId,
    receipt_type: message.type,
    request_id: message.requestId,
    outcome: sent ? "obsolete" : "obsolete_transport_incomplete",
    reason: "server_mismatch_or_missing",
  }, sent ? "ok" : "error");
}

export async function handleReminderFireRequest(
  message: FireRequest,
  context: BuiltInMachineMessageContext,
): Promise<void> {
  const attrs = traceAttrs(message);
  // Every supported Computer advertises fire-request-v2 at ready; an empty set
  // here means this replica holds no ready connection for the frame's machine.
  if (!context.capabilities.has(REMINDER_FIRE_REQUEST_CAPABILITY)) {
    context.setReceiptOutcome({
      ...attrs,
      machine_id: context.machineId,
      receipt_type: message.type,
      request_id: message.requestId,
      outcome: "rejected",
      reason: "protocol_unknown",
    }, "error");
    return;
  }

  try {
    if (await replayAuthorizedFire(message, context)) {
      context.setReceiptOutcome({
        ...attrs,
        machine_id: context.machineId,
        receipt_type: message.type,
        request_id: message.requestId,
        outcome: "accepted_replayed",
      });
      return;
    }

    const existing = await reminderService.getReminderById(message.reminderId);
    if (!existing || existing.serverId !== context.agent.serverId) {
      await context.send({
        type: "reminder.fire_request.result",
        agentId: message.agentId,
        reminderId: message.reminderId,
        version: message.version,
        requestId: message.requestId,
        outcome: "obsolete",
        reason: "server_mismatch_or_missing",
      });
      return;
    }
    if (existing.ownerAgentId !== message.agentId) {
      await context.send({
        type: "reminder.fire_request.result",
        agentId: message.agentId,
        reminderId: message.reminderId,
        version: message.version,
        requestId: message.requestId,
        outcome: "obsolete",
        reason: "owner_mismatch",
      });
      return;
    }

    const catchup = isReminderCatchup({
      // The time the Computer was told to fire at (a round time plus its
      // spread, #triage:#704), not the nominal one: a spread firing is on time.
      dueAtMs: reminderService.reminderDeliveryFireAt(existing).getTime(),
      firedAtClient: message.firedAtClient,
      serverObservedAtMs: context.nowMs,
      toleranceMs: reminderService.FIRE_DUE_TOLERANCE_MS,
    });
    const result = await reminderService.fireReminder(message.reminderId, message.version, {
      catchup,
      clock: { now: () => new Date(context.nowMs) },
    });
    if (!result.ok) {
      if (result.reason === "premature_fire") {
        const dueAt = result.fireAt ?? existing.fireAt;
        const retryAfterMs = Math.max(
          1,
          dueAt.getTime() - result.now.getTime() - reminderService.FIRE_DUE_TOLERANCE_MS,
        );
        await context.send({
          type: "reminder.fire_request.result",
          agentId: message.agentId,
          reminderId: message.reminderId,
          version: message.version,
          requestId: message.requestId,
          outcome: "premature",
          reason: "premature_fire",
          serverNow: result.now.toISOString(),
          dueAt: dueAt.toISOString(),
          retryAfterMs,
        });
        context.setReceiptOutcome({
          ...attrs,
          machine_id: context.machineId,
          receipt_type: message.type,
          request_id: message.requestId,
          outcome: "premature",
          retry_after_ms: retryAfterMs,
        });
        return;
      }
      if (await replayAuthorizedFire(message, context)) return;
      await context.send({
        type: "reminder.fire_request.result",
        agentId: message.agentId,
        reminderId: message.reminderId,
        version: message.version,
        requestId: message.requestId,
        outcome: "obsolete",
        reason: result.reason,
      });
      return;
    }

    if (result.fired) {
      context.emit("reminder:fired", {
        reminderId: result.row.id,
        ownerAgentId: result.row.ownerAgentId,
        firedAt: result.row.firedAt?.toISOString() ?? message.firedAtClient,
        catchup: result.catchup,
        nextFireAt: result.nextFireAt?.toISOString() ?? null,
      });
      // Notify the human who scheduled it (every device, through the outbox). Never blocks the receipt.
      void notifyReminderFired({ reminderId: result.row.id, firedAt: result.row.firedAt?.toISOString() ?? message.firedAtClient });
    }
    const transported = result.nextFireAt
      ? await context.host.pushReminderUpsert(result.row.ownerAgentId, result.row)
      : await context.host.pushReminderCancel(result.row.ownerAgentId, result.row.id, result.row.version);
    const sent = await sendAccepted(message, context, result);
    context.setReceiptOutcome({
      ...attrs,
      machine_id: context.machineId,
      receipt_type: message.type,
      request_id: message.requestId,
      outcome: sent && transported ? "accepted" : "accepted_transport_incomplete",
      fired: result.fired,
      catchup: result.catchup,
    }, sent && transported ? "ok" : "error");
  } catch (error) {
    context.setReceiptOutcome({
      ...attrs,
      machine_id: context.machineId,
      receipt_type: message.type,
      request_id: message.requestId,
      outcome: "convergence_failed",
      reason: "convergence_threw",
      error_class: errorClassOf(error),
    }, "error");
    console.error(`[Machine ${context.machineId}] Failed to converge due request ${message.reminderId}:`, error);
  }
}
