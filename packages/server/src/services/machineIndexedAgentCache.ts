/**
 * A Map of agent id → cached agent state that also keeps the ids of each
 * machine's agents, so the heartbeat path (one `pong` per Computer every few
 * seconds) can visit a machine's agents without scanning every cached agent.
 *
 * The index follows `set` / `delete` / `clear`. An entry's `machineId` changed
 * in place must be followed by `set` again (AgentOrchestrator.updateCache
 * does); `agentsOnMachine` re-checks `machineId` so a stale index entry is
 * never reported for the wrong machine.
 */
export class MachineIndexedAgentCache<V extends { machineId: string | null }> extends Map<string, V> {
  private readonly idsByMachine = new Map<string, Set<string>>();
  private readonly indexedMachineOf = new Map<string, string>();

  override set(agentId: string, value: V): this {
    super.set(agentId, value);
    // Map's constructor calls set() before this subclass's fields exist.
    if (this.idsByMachine) this.index(agentId, value.machineId);
    return this;
  }

  override delete(agentId: string): boolean {
    this.index(agentId, null);
    return super.delete(agentId);
  }

  override clear(): void {
    this.idsByMachine.clear();
    this.indexedMachineOf.clear();
    super.clear();
  }

  /** This machine's cached agents, in the order they joined the machine. */
  *agentsOnMachine(machineId: string): IterableIterator<V> {
    const ids = this.idsByMachine.get(machineId);
    if (!ids) return;
    for (const id of ids) {
      const value = super.get(id);
      if (value && value.machineId === machineId) yield value;
    }
  }

  private index(agentId: string, machineId: string | null): void {
    const previous = this.indexedMachineOf.get(agentId);
    if (previous === (machineId ?? undefined)) return;
    if (previous !== undefined) {
      const ids = this.idsByMachine.get(previous);
      ids?.delete(agentId);
      if (ids?.size === 0) this.idsByMachine.delete(previous);
      this.indexedMachineOf.delete(agentId);
    }
    if (machineId) {
      let ids = this.idsByMachine.get(machineId);
      if (!ids) {
        ids = new Set();
        this.idsByMachine.set(machineId, ids);
      }
      ids.add(agentId);
      this.indexedMachineOf.set(agentId, machineId);
    }
  }
}
