// Worker v1, hand-back (moved from core.ts): what a parent's Workers took and
// did not finish reaches the parent through its host, in order and before
// anything newer of the same conversation. Three steps on the delivery path:
// `flush` issues what waits; `isDuplicate` drops a Server re-send of a message
// handed back already (or issued and not settled); `holdsBehind` holds a newer
// message of an object whose hand-back still waits, unacked, so the Server
// sends it again after them.

import type { AgentMessage } from "@botiverse/raft-shared";
import type { AgentDeliveryContext } from "../agentHost/agentLifecycleHost";
import { formatAgentMessageVisibleTarget } from "../agentVisibleDeliveryLedger";
import { logger } from "../logger";
import type { WorkerParentInbox } from "./workerParentInbox";

/** What the relay reads and calls of the daemon (core.ts): the parent inbox, its running agents and their hosts' delivery. */
export interface WorkerHandBackRelayDeps {
  /** The Workers' parent inbox; null without a Worker host. */
  inbox(): Pick<WorkerParentInbox, "pendingHandBack" | "withNote" | "handedBack" | "serverDelivery" | "pendingFor"> | null;
  runningAgentIds(): string[];
  deliverMessage(agentId: string, message: AgentMessage, context?: AgentDeliveryContext): boolean | Promise<boolean>;
  /** Its Workers' items go first: an end item says what comes back next. */
  flushItems(agentId: string): void;
}

export class WorkerHandBackRelay {
  /** Worker v1: hand-back deliveries issued to a parent's host and not settled yet, by message id. */
  private readonly inFlight = new Map<string, Set<string>>();

  constructor(private readonly deps: WorkerHandBackRelayDeps) {}

  /**
   * Worker v1, hand-back: what a parent's Workers took and did not finish
   * goes to the parent as ordinary deliveries of their object, in their
   * order, through its host (its ledgers, activity and wake as for any
   * delivery). Only while it runs: otherwise its next session takes them
   * (`onAgentCommitted`, the start path). Each is issued at once, in order,
   * so the host queues them in that order; one the host takes leaves the
   * queue and is remembered, so a Server re-send of it is dropped.
   */
  flush(agentId: string): void {
    // Its Workers' items first: an end item says what comes back next.
    this.deps.flushItems(agentId);
    const inbox = this.deps.inbox();
    if (!inbox || !this.deps.runningAgentIds().includes(agentId)) return;
    const inFlight = this.inFlight.get(agentId) ?? new Set<string>();
    this.inFlight.set(agentId, inFlight);
    for (const { message } of inbox.pendingHandBack(agentId)) {
      const id = message.message_id ?? "";
      if (inFlight.has(id)) continue;
      inFlight.add(id);
      const accepted = this.deps.deliverMessage(agentId, inbox.withNote(agentId, message), { deliveryId: `worker-handback:${id}` });
      if (accepted === false) {
        // Refused at once: this round stops here, so nothing after it overtakes it; the next round starts again with it.
        inFlight.delete(id);
        break;
      }
      void Promise.resolve(accepted).then((taken) => {
        if (taken) inbox.handedBack(agentId, message.message_id);
      }, (err: unknown) => {
        logger.warn(`[Agent ${agentId}] Worker hand-back delivery failed: ${err instanceof Error ? err.message : String(err)}`);
      }).finally(() => inFlight.delete(id));
    }
  }

  /** A Server delivery of a message handed back already: acked and dropped. One issued and not yet settled counts as handed back too. */
  isDuplicate(agentId: string, id: string | undefined): boolean {
    const inFlight = this.inFlight.get(agentId);
    return Boolean((id && inFlight?.has(id)) || this.deps.inbox()?.serverDelivery(agentId, id) === "drop");
  }

  /**
   * Older messages of this message's conversation still wait to be handed
   * back to the running parent: it is not taken (no ack), so the Server sends
   * it again once they reached it, and it never overtakes them. Only while it
   * runs: a parent that is not running is woken by it as usual (its start
   * hands back first).
   */
  holdsBehind(agentId: string, message: AgentMessage): boolean {
    return this.deps.runningAgentIds().includes(agentId)
      && this.deps.inbox()?.pendingFor(agentId, formatAgentMessageVisibleTarget(message), this.inFlight.get(agentId) ?? new Set()) === true;
  }
}
