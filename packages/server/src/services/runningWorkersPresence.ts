// An agent whose Worker is working shows as busy (docs/contracts/worker-snapshot.md
// "Presence"). This is the memory of the replica holding a Computer's
// connection: the running-Worker counts of its last Workers snapshot, when it
// was received, and the count (and Computer) each agent's pushes last carried.
//
// - The count a push carries (`countForPush`) is the agent's rows in the
//   snapshot of its CURRENT Computer, starting or running, received at most
//   RUNNING_WORKERS_FRESH_MS ago, while that Computer is connected here; else 0.
// - A re-send is due only when that count differs from the one last pushed
//   (`isDue`): a row that changed anything else (progress, a title) sends
//   nothing. It is checked on every snapshot and on every heartbeat (pong) of
//   a Computer, for that Computer's agents only (`agentsPushedOn` plus the
//   snapshot's own), so a snapshot that stopped arriving drops the agent to 0
//   within a heartbeat of going stale, without a timer per agent.
// - A disconnect forgets the Computer (`forgetMachine`): the offline push that
//   follows carries no Workers. Another replica that takes the Computer starts
//   from nothing and sends what its first snapshot says.
import {
  RUNNING_WORKERS_FRESH_MS,
  runningWorkersByAgent,
  type WorkersSnapshotOmitted,
  type WorkersSnapshotRow,
} from "@botiverse/raft-shared";

interface MachineEntry {
  /** Running Workers per agent, counted once when the snapshot is recorded. */
  counts: Map<string, number>;
  receivedAtMs: number;
}

/** What an agent's last push carried: a count above 0, and the Computer it was read from. */
export interface PushedRunningWorkers {
  count: number;
  machineId: string;
}

export class RunningWorkersPresence {
  private readonly machines = new Map<string, MachineEntry>();
  /** The agents whose last push carried Workers (absent: 0). */
  private readonly pushed = new Map<string, PushedRunningWorkers>();

  constructor(private readonly now: () => number) {}

  /** A snapshot of `machineId` was stored (its rows already capped and filtered). */
  /** `omitted`: the rows the snapshot's caps dropped, per agent (they run too). */
  record(machineId: string, rows: readonly Pick<WorkersSnapshotRow, "agentId" | "state">[], receivedAtMs: number, omitted?: Readonly<WorkersSnapshotOmitted>): void {
    this.machines.set(machineId, { counts: runningWorkersByAgent(rows, omitted), receivedAtMs });
  }

  /** The Computer disconnected from this replica: nothing of its snapshot counts any more. */
  forgetMachine(machineId: string): void {
    this.machines.delete(machineId);
  }

  forgetAgent(agentId: string): void {
    this.pushed.delete(agentId);
  }

  /**
   * The agent's count now, without recording it (`agentRunningWorkersCount`
   * of shared, on the counts kept per snapshot).
   */
  count(agentId: string, machineId: string | null | undefined, machineConnected: boolean): number {
    if (!machineId || !machineConnected) return 0;
    const entry = this.machines.get(machineId);
    if (!entry || !Number.isFinite(entry.receivedAtMs)) return 0;
    if (this.now() - entry.receivedAtMs > RUNNING_WORKERS_FRESH_MS) return 0;
    return entry.counts.get(agentId) ?? 0;
  }

  /** The count a push about to be sent carries; recorded as the one last pushed. */
  countForPush(agentId: string, machineId: string | null | undefined, machineConnected: boolean): number {
    const count = this.count(agentId, machineId, machineConnected);
    if (count > 0 && machineId) this.pushed.set(agentId, { count, machineId });
    else this.pushed.delete(agentId);
    return count;
  }

  /** What the agent's last push carried (undefined: none). */
  lastPushed(agentId: string): PushedRunningWorkers | undefined {
    return this.pushed.get(agentId);
  }

  /** Whether the agent's count now (on `machineId`) differs from the one its last push carried. */
  isDue(agentId: string, machineId: string | null | undefined, machineConnected: boolean): boolean {
    return this.count(agentId, machineId, machineConnected) !== (this.pushed.get(agentId)?.count ?? 0);
  }

  /** Agents whose last push carried Workers read from `machineId`: its heartbeat checks whether they went stale. */
  agentsPushedOn(machineId: string): string[] {
    const ids: string[] = [];
    for (const [agentId, pushed] of this.pushed) if (pushed.machineId === machineId) ids.push(agentId);
    return ids;
  }

  /** Agents with Workers running in the snapshot of `machineId`. */
  agentsOf(machineId: string): string[] {
    return [...(this.machines.get(machineId)?.counts.keys() ?? [])];
  }
}
