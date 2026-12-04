import { logger } from "./logger";
import { filterProcJobsFromRuntimeRecords } from "./procJobs";
import { reapRecordedOrphans, RuntimeProcessLedger, type OrphanReapDeps, type RuntimeProcessLedgerDeps } from "./drivers/runtimeProcessLedger";

/** What the reap of a previous daemon's runtimes needs from the legacy host (`bindHost`). */
export interface RuntimeProcessLedgerHost {
  /** The orphan sweep's process access and its stop grace (the legacy host's `stopKill`). */
  orphanReap: OrphanReapDeps;
  /** The ledger's process access (tests). */
  ledger: RuntimeProcessLedgerDeps;
  recordEvent: (name: string, attrs: Record<string, unknown>, status: "ok" | "error") => void;
}

/**
 * Reconciler step 5, the orphan sweep, shared by every agent host (the
 * legacy `AgentProcessManager`, the OAR host and Workers): every runtime
 * process this runner spawns, recorded in its machine dir until its exit is
 * confirmed (`RuntimeProcessLedger`), and the reap of what a previous daemon
 * of this runner left running. core.ts creates one, starts it once the
 * machine dir is known and settles it at the daemon stop; a legacy host
 * constructed on its own (tests) makes its own.
 *
 * The legacy host binds its stop grace, its test deps and its trace
 * (`bindHost`), so the sweep reaps and reports as it did when it lived there.
 */
export class RuntimeProcessLedgerService {
  /** Null until the machine dir is known. */
  private ledger: RuntimeProcessLedger | null = null;
  /** `raft proc` jobs are this daemon's children too: never recorded (nor reaped) as runtimes. */
  private procJobOwnsPid: ((pid: number) => boolean) | null = null;
  /** The reap of what the previous daemon left running; every start waits for it. */
  private orphanSweep: Promise<void> | null = null;
  private orphanSweepPending = false;
  private host: RuntimeProcessLedgerHost = { orphanReap: {}, ledger: {}, recordEvent: () => {} };

  /** The legacy host's stop grace, test deps and trace, read when the ledger starts. */
  bindHost(host: RuntimeProcessLedgerHost): void {
    this.host = host;
  }

  /**
   * Reconciler step 5: the runner's machine dir is known (its lock is held):
   * open the ledger of spawned runtime processes and reap what a previous
   * daemon left in it. Independent of local tracing: runtimes spawn detached
   * whether or not traces are written. Once.
   */
  start(machineDir: string): void {
    if (!this.ledger) this.startOrphanSweep(machineDir);
  }

  /** `raft proc` (procJobs.ts): the agent's recorded runtime processes, as the runtime ledger has them. */
  runtimeProcessesForAgent(agentId: string): Array<{ pid: number; startIdentity: string; launchId: string | null }> {
    return (this.ledger?.recordsForAgent(agentId) ?? [])
      .map((record) => ({ pid: record.pid, startIdentity: record.startIdentity, launchId: record.launchId }));
  }

  /**
   * Every launch's runtime root the runtime ledger has, for the proxy's caller
   * check: the legacy host's runtimes, and OAR's and Workers' (recorded as the
   * daemon's unrecorded children when a session opens; a Worker's owner is its key).
   */
  proxyCallerLaunchRoots(): Array<{ pid: number; startIdentity: string; owner: string; launchId: string | null }> {
    return (this.ledger?.allRecords() ?? [])
      .map((record) => ({ pid: record.pid, startIdentity: record.startIdentity, owner: record.agentId, launchId: record.launchId }));
  }

  /** `raft proc` (procJobs.ts): which children of this daemon are jobs, not runtimes. */
  setProcJobPidFilter(ownsPid: ((pid: number) => boolean) | null): void {
    this.procJobOwnsPid = ownsPid;
  }

  /** The reap of what a previous daemon left running, while it runs: every start waits for it. */
  pendingOrphanSweep(): Promise<void> | null {
    return this.orphanSweepPending ? this.orphanSweep : null;
  }

  /** A legacy runtime spawned: recorded until its exit is confirmed. */
  recordLegacyRuntime(pid: number | undefined, entry: { agentId: string; launchId: string | null }): void {
    void this.ledger?.record(pid, { ...entry, host: "legacy" });
  }

  /** A runtime's exit was confirmed: its record goes. */
  forget(pid: number | undefined): void {
    this.ledger?.forget(pid);
  }

  /** Reconciler step 5: an OAR session (an agent's, or a Worker's) opened; its runtime (whose pid OAR keeps) is recorded. */
  noteOarRuntimeOpened(agentId: string, launchId: string | null): void {
    void this.ledger?.recordUnrecordedChildren({ agentId, launchId });
  }

  /** Reconciler step 5: an OAR session was disposed; its runtime's record goes once it is gone. */
  noteOarRuntimeClosed(agentId: string): void {
    void this.ledger?.pruneGone(agentId);
  }

  /**
   * Daemon stop, after every agent stopped: the orphan sweep and every
   * ledger update still reading process identities have written the ledger,
   * so nothing writes into the machine dir once the stop resolves.
   */
  async settle(): Promise<void> {
    await this.orphanSweep?.catch(() => {});
    await this.ledger?.settled();
  }

  /**
   * Reconciler step 5: reap the runtimes a previous daemon of this runner
   * left running (a crash, a SIGKILL): their groups outlive it. Runs in the
   * background from the moment the machine dir is known, before any start;
   * every start, on either host, waits for it (`runtimeExited`).
   */
  private startOrphanSweep(machineDir: string): void {
    const host = this.host;
    const ledger = RuntimeProcessLedger.inMachineDir(machineDir, {
      ...host.ledger,
      isForeignChild: (pid) => this.procJobOwnsPid?.(pid) ?? false,
    });
    this.ledger = ledger;
    // A `raft proc` job an older record names is adopted by the job manager, never reaped here.
    const leftover = filterProcJobsFromRuntimeRecords(machineDir, ledger.takeLeftover());
    if (leftover.length === 0) {
      ledger.keep([]);
      return;
    }
    this.orphanSweepPending = true;
    this.orphanSweep = reapRecordedOrphans(leftover, host.orphanReap).then((result) => {
      // What could not be confirmed gone stays recorded for the next daemon.
      ledger.keep(result.stillAlive);
      host.recordEvent("daemon.agent.orphan.reaped", {
        recorded_count: result.recorded,
        reaped_count: result.reaped.length,
        escalated_count: result.escalated.length,
        still_alive_count: result.stillAlive.length,
        skipped_count: result.skipped,
        pids: result.reaped.join(","),
        still_alive_pids: result.stillAlive.map((record) => record.pid).join(","),
        agent_count: new Set(leftover.map((record) => record.agentId)).size,
      }, result.stillAlive.length > 0 ? "error" : "ok");
      if (result.reaped.length > 0 || result.stillAlive.length > 0) {
        logger.warn(`[Slock Daemon] Reaped ${result.reaped.length} runtime process(es) a previous daemon left running`
          + `${result.stillAlive.length > 0 ? `; ${result.stillAlive.length} not seen to exit` : ""}`);
      }
    }).finally(() => {
      this.orphanSweepPending = false;
    });
  }
}
