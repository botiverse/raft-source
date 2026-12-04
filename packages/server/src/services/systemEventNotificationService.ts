import type { NotificationCategory } from "@botiverse/raft-shared";
import {
  SYSTEM_MESSAGE_BORN_READ_CLASSIFICATION,
  systemMessageNotificationEvent,
  type SystemMessageNotificationEvent,
} from "./systemMessageBornReadRegistry";

/**
 * Who a task / agent system notice notifies, and as what (design §3.4, D10).
 *
 * Pure: the unified enqueue (services/notifications/enqueue.ts) calls it in
 * the sending transaction with the notice's inbox-fact audience and its
 * personal-attention targets, and writes one outbox row per recipient. Every transport
 * (desktop, Web Push, mobile socket, APNs, FCM) then reaches the same people.
 *
 * Other system messages (renames, member changes, the task status line,
 * onboarding, ...) count in Activity and notify only the people they
 * @mention; `real-sender` producers are ordinary messages.
 */

export type SystemMessageNotificationClass =
  /** A task / agent event: recipients from systemEventRecipients(). */
  | { kind: "event"; event: Exclude<SystemMessageNotificationEvent, "none"> }
  /** Persisted with its real sender: notifies like any message. */
  | { kind: "message" }
  /** Counts in Activity; notifies only the people it @mentions (as a mention). */
  | { kind: "silent" };

/** D10: which system messages notify. `producer` null = an ordinary (non-system) message. */
export function classifySystemMessageNotification(producer: string | null | undefined): SystemMessageNotificationClass {
  if (!producer) return { kind: "silent" };
  const event = systemMessageNotificationEvent(producer);
  if (event !== "none") return { kind: "event", event };
  const classification = (SYSTEM_MESSAGE_BORN_READ_CLASSIFICATION as Record<string, string | undefined>)[producer];
  return classification === "real-sender" ? { kind: "message" } : { kind: "silent" };
}

export type SystemEventRecipient = {
  userId: string;
  category: NotificationCategory;
  /** Personally addressed (the assignee, the agent's human). */
  personal: boolean;
  /** Already in the notice's inbox-fact audience. */
  hasInboxFact: boolean;
};

export type SystemEventRecipientsInput = {
  event: Exclude<SystemMessageNotificationEvent, "none">;
  /** Human receivers of the notice's own unread inbox facts (born-read actor excluded). */
  factReceiverIds: readonly string[];
  /** Explicit personal-attention user targets of the notice (assignment receipt). */
  personalAttentionUserIds: readonly string[];
  /** agent_attention only: the notice is in a DM and caused by its agent. */
  agentDm?: boolean;
  actor?: { type: "user" | "agent"; id: string } | null;
};

/**
 * The recipients of one notice (design §3.4); the user actor never:
 * - task_assigned: the personal-attention targets: the assignee, and on a
 *   reassignment the assignee it was taken from (#wg-task-v2:#29);
 * - agent_action_required: the humans of the agent's DM.
 */
export function systemEventRecipients(input: SystemEventRecipientsInput): SystemEventRecipient[] {
  const actorUserId = input.actor?.type === "user" ? input.actor.id : null;
  const factIds = new Set(input.factReceiverIds);
  const byUser = new Map<string, SystemEventRecipient>();
  const add = (userId: string, category: NotificationCategory, personal: boolean) => {
    if (userId === actorUserId) return;
    const previous = byUser.get(userId);
    if (previous && (previous.personal || !personal)) return;
    byUser.set(userId, { userId, category, personal, hasInboxFact: factIds.has(userId) });
  };
  switch (input.event) {
    case "task_assigned":
      for (const userId of input.personalAttentionUserIds) add(userId, "task_assigned", true);
      break;
    case "agent_action_required":
      if (!input.agentDm) break;
      for (const userId of input.factReceiverIds) add(userId, "agent_attention", true);
      break;
  }
  return [...byUser.values()];
}
