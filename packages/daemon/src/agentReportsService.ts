import type { AgentModelLimitsFrame, AgentRuntimeProfileReport } from "@botiverse/raft-shared";

/** One agent's runtime profile as sent (`agent:runtime_profile`): its facts and the launch they belong to. */
export interface AgentRuntimeProfileWireReport {
  agentId: string;
  facts: AgentRuntimeProfileReport;
  launchId: string | null;
}

/** A Pi session's limits report as kept on its process (the launch is added when sent). */
export type HeldModelLimitsReport = Omit<AgentModelLimitsFrame, "launchId">;

/** task #1357 item 1: a kept limits report as sent, with the launch its process carries now. */
export function modelLimitsFrame(report: HeldModelLimitsReport, launchId: string | null): AgentModelLimitsFrame {
  return { ...report, ...(launchId ? { launchId } : {}) };
}

/** What the reports read of one running process of the legacy host (`AgentReportsHost.processes`). */
export interface ReportedAgentProcess {
  agentId: string;
  /** Its config's runtime, as configured (unset: claude). */
  runtime: string | undefined;
  /** Whether its runtime runs one process per turn (no live session). */
  perTurn: boolean;
  /** Its runtime CLI version latched at its first turn, else its driver's launch version; null when neither is known. */
  cliVersion: string | null;
  /** The launch the process carries now. */
  launchId: string | null;
  /** task #1357 item 1: its Pi session's last limits report, if one was sent. */
  modelLimitsReport: HeldModelLimitsReport | undefined;
}

/** What the reports need from the legacy host (`bindHost`). Each is read when a report is built. */
export interface AgentReportsHost {
  /** Its running processes, in the order it started them. */
  processes: () => ReportedAgentProcess[];
  /** Whether it runs a process for the agent. */
  isRunning: (agentId: string) => boolean;
  /** Its restart snapshots (agents stopped at idle, kept to restart), in the order it took them. */
  restartSnapshots: () => Iterable<readonly [agentId: string, snapshot: { sessionId: string | null; launchId: string | null }]>;
  /** RFC 060: the agents of the sessions it holds for another host (the OAR host). */
  hostedAgentIds: () => Iterable<string>;
  /**
   * The runtime profile it reports for the agent: its running process, else
   * its restart snapshot, else the other host's session it holds; null when
   * it holds none.
   */
  runtimeProfileReport: (agentId: string) => AgentRuntimeProfileWireReport | null;
}

/**
 * The reports about the agents every agent host shares, sent on the ready
 * frame, a reconnect and a disconnect:
 * - the idle sessions (restart snapshots) a ready frame lists
 *   (getIdleAgentSessionIds);
 * - each held agent's runtime profile, on the ready frame
 *   (getAgentRuntimeProfileReports), the OAR host's sessions included;
 * - each live Pi session's last limits report, re-sent after a reconnect's
 *   ready (getModelLimitsReports);
 * - the runtime CLI version of each live long-lived process, for the CLI
 *   version drift trace (liveRuntimeCliVersions).
 *
 * core.ts creates one; a legacy host constructed on its own (tests) makes its
 * own. The legacy host binds its processes, restart snapshots and the other
 * host's sessions it holds (`bindHost`), so the reports read what they read
 * when they lived there, in the same order.
 *
 * Unbound: the idle-session and runtime-profile reads throw (a manager
 * without them did, and an empty list would claim no host holds an agent).
 * The limits re-send and the CLI versions answer [] as core did for a manager
 * without them (both are optional extras, never a claim about who holds an
 * agent: the ready frame does not carry them).
 */
export class AgentReportsService {
  private host: AgentReportsHost | null = null;

  /** The legacy host's processes, snapshots and held sessions, read at each report. */
  bindHost(host: AgentReportsHost): void {
    this.host = host;
  }

  private boundHost(): AgentReportsHost {
    if (!this.host) throw new Error("AgentReportsService: no agent host bound (bindHost)");
    return this.host;
  }

  /**
   * Reconciler step 15 (B12, measure only): the runtime CLI version of each
   * live long-lived process whose version is already known (latched at its
   * first turn, or its driver's launch). Reads only: a version not latched
   * yet stays unlatched, so a detection that just changed cannot be read as
   * the process's own. A per-turn runtime has no live session to drift.
   */
  liveRuntimeCliVersions(): Array<{ runtime: string; version: string }> {
    if (!this.host) return [];
    const live: Array<{ runtime: string; version: string }> = [];
    for (const process of this.host.processes()) {
      if (process.perTurn) continue;
      const version = process.cliVersion;
      if (version) live.push({ runtime: process.runtime || "claude", version });
    }
    return live;
  }

  /** The restart snapshots with a session, of agents with no running process. */
  getIdleAgentSessionIds(): Array<{ agentId: string; sessionId: string; launchId: string | null }> {
    const host = this.boundHost();
    const result: Array<{ agentId: string; sessionId: string; launchId: string | null }> = [];
    for (const [agentId, { sessionId, launchId }] of host.restartSnapshots()) {
      if (host.isRunning(agentId)) continue;
      if (sessionId) result.push({ agentId, sessionId, launchId });
    }
    return result;
  }

  /**
   * task #1357 item 1: each live Pi session's last limits report, for the
   * reconnect re-send. The same session result as first sent (same seq and
   * observation time), with the launch its process carries now.
   */
  getModelLimitsReports(): AgentModelLimitsFrame[] {
    if (!this.host) return [];
    const frames: AgentModelLimitsFrame[] = [];
    for (const process of this.host.processes()) {
      if (process.modelLimitsReport) frames.push(modelLimitsFrame(process.modelLimitsReport, process.launchId));
    }
    return frames;
  }

  /**
   * One runtime profile per agent the host holds: its running processes
   * first, then its restart snapshots, then the other host's sessions it holds.
   */
  getAgentRuntimeProfileReports(): AgentRuntimeProfileWireReport[] {
    const host = this.boundHost();
    const reports: AgentRuntimeProfileWireReport[] = [];
    const seen = new Set<string>();
    for (const { agentId } of host.processes()) {
      const report = host.runtimeProfileReport(agentId);
      if (report) {
        reports.push(report);
        seen.add(agentId);
      }
    }
    for (const [agentId] of host.restartSnapshots()) {
      if (seen.has(agentId)) continue;
      const report = host.runtimeProfileReport(agentId);
      if (report) {
        reports.push(report);
        seen.add(agentId);
      }
    }
    for (const agentId of host.hostedAgentIds()) {
      if (seen.has(agentId)) continue;
      const report = host.runtimeProfileReport(agentId);
      if (report) reports.push(report);
    }
    return reports;
  }
}
