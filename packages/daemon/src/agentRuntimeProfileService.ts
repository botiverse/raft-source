import path from "node:path";
import { formatTraceparent, type AgentConfig, type MachineToServerMessage, type RuntimeProfileReportSource, type Tracer } from "@botiverse/raft-shared";
import { getActiveTraceContext } from "@botiverse/raft-trace-client";
import type { HostedAgentSession } from "./agentHost/agentLifecycleHost";
import type { AgentRuntimeProfileWireReport } from "./agentReportsService";
import { resolveRuntimeHomeDir, resolveRuntimeSessionRef, runtimeTranscriptHomesForConfig } from "./drivers/index";
import { logger } from "./logger";

/**
 * The session the legacy host reports for an agent (`AgentRuntimeProfileHost.heldProfile`):
 * its running process (the config it runs, with its observed runtime home),
 * else its restart snapshot, else the other host's session it holds.
 */
export interface HeldRuntimeProfile {
  config: AgentConfig;
  sessionId: string | null;
  launchId: string | null;
  /** The runtime home the running process observed, if any; otherwise it is resolved from the config. */
  runtimeHomeDir: string | null | undefined;
  /** The process instance the session belongs to, when the source carries one. */
  processInstanceId: string | undefined;
}

/** What the runtime profiles need from the legacy host (`bindHost`). Each is read when a profile is built or sent. */
export interface AgentRuntimeProfileHost {
  /** The session it reports for the agent (see HeldRuntimeProfile); null when it holds none. */
  heldProfile: (agentId: string) => HeldRuntimeProfile | null;
  /** The process instance of the agent's running process, the fallback when a profile's source carries none. */
  runningProcessInstanceId: (agentId: string) => string | undefined;
  /** The home the runtimes' own session directories resolve from. */
  runtimeSessionHomeDir: () => string;
  /** Sends a frame to the server. */
  sendToServer: (frame: MachineToServerMessage) => void;
  /** Its current tracer (a later `setTracer` applies). */
  tracer: () => Tracer;
}

/**
 * The runtime profile (`agent:runtime_profile`) every agent host shares: how
 * one is built for an agent (runtime, model, effort, workspace, session ref),
 * read by the ready frame's reports (agentReportsService.ts), and how one is
 * sent:
 * - `send`: what the legacy host holds for the agent now (session_init,
 *   turn_end); nothing when it holds none;
 * - `sendFor`: a process the legacy host just stopped (stop);
 * - `sendHosted`: RFC 060, a session another host runs (the OAR host's
 *   session_init and stop), built as the legacy host builds its own.
 *
 * core.ts creates one; a legacy host constructed on its own (tests) makes its
 * own. The legacy host binds what it holds, its runtime session home, its
 * server connection and its tracer (`bindHost`).
 *
 * Unbound: `report` throws (it feeds the ready frame, where null would claim
 * no host holds the agent). A send is dropped with a warning: it is a
 * best-effort push with no answer, and there is no server connection to send
 * it on.
 */
export class AgentRuntimeProfileService {
  private readonly dataDir: string;
  private readonly slockHome: string;
  private host: AgentRuntimeProfileHost | null = null;

  constructor(opts: { dataDir: string; slockHome: string }) {
    this.dataDir = opts.dataDir;
    this.slockHome = opts.slockHome;
  }

  /** The legacy host's sessions, settings, server connection and tracer, read at each profile. */
  bindHost(host: AgentRuntimeProfileHost): void {
    this.host = host;
  }

  /** The runtime profile of what the legacy host holds for the agent; null when it holds none. */
  report(agentId: string): AgentRuntimeProfileWireReport | null {
    if (!this.host) throw new Error("AgentRuntimeProfileService: no agent host bound (bindHost)");
    const held = this.host.heldProfile(agentId);
    if (!held) return null;
    return this.build(this.host, agentId, held.config, held.sessionId, held.launchId, held.runtimeHomeDir, held.processInstanceId);
  }

  /** Sends the runtime profile of what the legacy host holds for the agent; nothing when it holds none. */
  send(agentId: string, source: RuntimeProfileReportSource): void {
    const host = this.hostForSend(agentId, source);
    if (!host) return;
    const report = this.report(agentId);
    if (!report) return;
    this.sendWire(host, report, source);
  }

  /** Sends the runtime profile of a process the legacy host just stopped. */
  sendFor(agentId: string, config: AgentConfig, sessionId: string | null, launchId: string | null, source: RuntimeProfileReportSource): void {
    const host = this.hostForSend(agentId, source);
    if (!host) return;
    this.sendWire(host, this.build(host, agentId, config, sessionId, launchId), source);
  }

  /** RFC 060: sends the runtime profile of a session another host runs (the OAR host), built as the legacy host builds its own. */
  sendHosted(agentId: string, hosted: HostedAgentSession, source: RuntimeProfileReportSource): void {
    const host = this.hostForSend(agentId, source);
    if (!host) return;
    this.sendWire(host, this.build(host, agentId, hosted.config, hosted.sessionId, hosted.launchId, null, hosted.processInstanceId), source);
  }

  private hostForSend(agentId: string, source: RuntimeProfileReportSource): AgentRuntimeProfileHost | null {
    if (this.host) return this.host;
    logger.warn(`[Agent ${agentId}] Runtime profile (${source}) not sent: no agent host bound`);
    return null;
  }

  private build(
    host: AgentRuntimeProfileHost,
    agentId: string,
    config: AgentConfig,
    sessionId: string | null,
    launchId: string | null,
    observedRuntimeHomeDir?: string | null,
    processInstanceId?: string,
  ): AgentRuntimeProfileWireReport {
    const workspacePath = path.join(this.dataDir, agentId);
    const runtimeSessionHomeDir = host.runtimeSessionHomeDir();
    const runtimeHomeDir = observedRuntimeHomeDir
      || resolveRuntimeHomeDir(config, runtimeSessionHomeDir, workspacePath, { agentId, slockHome: this.slockHome });
    return {
      agentId,
      launchId,
      facts: {
        runtime: config.runtime,
        model: config.model,
        reasoningEffort: config.reasoningEffort,
        executionMode: config.executionMode || "byoc",
        workspacePathRef: {
          label: "workspace",
          path: workspacePath,
          reachable: true,
        },
        sessionRef: sessionId ? resolveRuntimeSessionRef(config.runtime, sessionId, runtimeHomeDir, workspacePath, {
          ...runtimeTranscriptHomesForConfig(config, runtimeSessionHomeDir),
          agentId,
          workingDirectory: workspacePath,
          // Join keys come from the CALLER's context (running agent OR idle
          // restart snapshot) — reading only live state here left the
          // restart/adopt path writing launchId:null markers, exactly the
          // V3 class this exists to close (Leiysky review on #3863).
          launchId: launchId || undefined,
          processInstanceId: processInstanceId ?? host.runningProcessInstanceId(agentId),
        }) : null,
      },
    };
  }

  private sendWire(host: AgentRuntimeProfileHost, report: AgentRuntimeProfileWireReport, source: RuntimeProfileReportSource): void {
    const span = host.tracer().startSpan("daemon.runtime_profile.report.sent", {
      parent: getActiveTraceContext(),
      surface: "daemon",
      kind: "producer",
      attrs: {
        agentId: report.agentId,
        launchId: report.launchId || undefined,
        runtime: report.facts.runtime,
        report_source: source,
        model_present: Boolean(report.facts.model),
        session_ref_present: Boolean(report.facts.sessionRef),
        workspace_ref_present: Boolean(report.facts.workspaceRef || report.facts.workspacePathRef),
      },
    });
    host.sendToServer({
      type: "agent:runtime_profile",
      agentId: report.agentId,
      facts: report.facts,
      launchId: report.launchId || undefined,
      traceparent: formatTraceparent(span.context),
      source,
    });
    span.end("ok");
  }
}
