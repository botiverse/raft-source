// Worker v1: a Worker's report or end wakes its parent. Each unread
// `worker:<name>` item is handed to the parent's running session as an input
// of its own, as `raft inbox read --target worker:<name>` prints it, behind
// what already waits (the host's ordinary delivery rules: a busy session gets
// it as other deliveries come). Once the runtime took it, it is read: no
// inbox row and no read shows it again. One not taken (the parent not
// running, or gone before its runtime took it) stays unread on disk, and the
// parent's next session takes it (core.ts calls `flush` on each commit). A
// progress line is no item and never comes here. The no-output notice
// (workerNoOutput.ts) is an item and wakes the parent the same way.

import { formatWorkerInboxReadEntry, isWorkerNoOutputSummary } from "@botiverse/raft-shared";
import type { WorkerParentInbox } from "./workerParentInbox";

export interface WorkerItemWakeDeps {
  inbox(): WorkerParentInbox | null;
  /** The parent runs here now (its host may take an input). */
  running(agentId: string): boolean;
  /** The OAR host's `deliverWorkerItem`: true once the runtime took it. */
  deliver(agentId: string, text: string): Promise<boolean>;
  recordEvent?(name: string, attrs: Record<string, unknown>): void;
  now?(): number;
}

export class WorkerItemWake {
  /** Items issued to a parent's host and not settled yet, by item id. */
  private readonly inFlight = new Map<string, Set<string>>();

  constructor(private readonly deps: WorkerItemWakeDeps) {}

  /** Hands each unread item of the parent's Workers to its session, oldest first. */
  flush(agentId: string): void {
    const inbox = this.deps.inbox();
    if (!inbox || !this.deps.running(agentId)) return;
    const now = this.deps.now ?? Date.now;
    const inFlight = this.inFlight.get(agentId) ?? new Set<string>();
    this.inFlight.set(agentId, inFlight);
    for (const item of inbox.unreadItems(agentId)) {
      if (inFlight.has(item.itemId)) continue;
      inFlight.add(item.itemId);
      void Promise.resolve(this.deps.deliver(agentId, formatWorkerInboxReadEntry(item))).then((taken) => {
        if (!taken) return;
        inbox.delivered(agentId, item.itemId);
        const report = item.summary.startsWith("reported ");
        this.deps.recordEvent?.("daemon.worker.parent_woken", {
          agentId,
          worker: item.worker,
          item: report ? "report" : isWorkerNoOutputSummary(item.summary) ? "no_output" : "end",
          ...(report ? { kind: item.summary.slice("reported ".length) } : {}),
          wait_ms: Math.max(0, now() - Date.parse(item.createdAt)),
        });
      }, () => undefined).finally(() => inFlight.delete(item.itemId));
    }
  }
}
