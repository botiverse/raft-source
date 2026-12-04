import { createHash } from "node:crypto";
import {
  formatTraceparent,
  type AgentInboxAppItem,
  type AgentStartNotSpawnedReason,
  type MachineToServerMessage,
  type ServerToMachineMessage,
} from "@botiverse/raft-shared";
import { getActiveTraceContext } from "@botiverse/raft-trace-client";
import { logger } from "./logger";
import {
  startFailureActivity,
  type SpawnFailureClassification,
  type StartFailureActivity,
} from "./spawnFailureClassification";

/** RFC 071: accepted launches waiting for a final result, per agent (candidate bound). */
const ACCEPTED_LAUNCHES_PER_AGENT_MAX = 32;

/** The final result of an accepted launch that `process_spawned` does not name. */
export type ServerStartResult = Extract<MachineToServerMessage, { type: "agent:start:outcome" }>["result"];

export interface PendingServerWake {
  wakeRequestId: string;
  /** Why the start is asked for (absent: an app-inbox item, the original reason). */
  reason?: "app_inbox_notice" | "runtime_installed";
  itemId: string;
  appId: string;
  sourceRef: { kind: string; id: string; revision?: string };
  pendingAppItems: number;
  requestedAtMs: number;
  // Captured when the wake is first parked, so an offline resend still joins
  // the trace of the flow that created it.
  traceparent?: string;
}

/**
 * Deterministic per (agent, inbox item): a duplicate fire, a resend after
 * reconnect, or a re-fire after a daemon restart all carry the same id, so the
 * Server can replay its outcome instead of dispatching twice.
 */
function serverWakeRequestId(agentId: string, itemId: string): string {
  return createHash("sha256").update(`${agentId}\n${itemId}`).digest("hex").slice(0, 32);
}

/** A failed start the owner should keep seeing until the agent starts or is stopped. */
export interface LastStartFailure extends StartFailureActivity {
  launchId: string | null;
}

/** What the start results and wake requests need from the legacy host (`bindHost`). */
export interface ServerStartLedgerHost {
  /** The host's server channel (read at each frame: tests swap it). */
  send: (msg: MachineToServerMessage) => void;
  /** Results are sent only with a daemon instance id (RFC 071 frames carry it). */
  daemonInstanceId: () => string | null;
  /** The agent's sequenced frame counter (shared with its status and activity). */
  nextClientSeq: (agentId: string) => number;
  /** The clock a parked wake is stamped by (the legacy host's, which tests fake). */
  now: () => number;
  /** Whether a wake request can go out now; while not, it stays parked for the next connect. */
  serverConnected: () => boolean;
  recordEvent: (name: string, attrs: Record<string, unknown>, status?: "ok" | "error") => void;
  /** A failed start's `inactive` on the agent's sequenced status channel (the legacy host's status frame and trace). */
  sendInactiveStatus: (agentId: string, launchId: string | null) => void;
}

/**
 * The server starts every agent host shares:
 * - RFC 071: launches accepted from server `agent:start`s that still owe their
 *   one final result (named in `process_spawned`, `rebound` onto a running
 *   process, or `not_spawned` with a reason), whichever host carries them;
 * - task #1103: the wake parked per agent to ask the Server for a start (an
 *   app-inbox item due for an agent with no process and no restart snapshot),
 *   resent once per connect edge and cleared by the Server's outcome or by any
 *   start of the agent;
 * - task #365: the server's id for the current connection, against which an
 *   automatic start's claim is checked (`isStaleClaim`);
 * - a failed start's report (`inactive` and its activity), kept until the
 *   agent starts or is stopped so a delivery that finds no process can show
 *   it again.
 *
 * core.ts creates one; a legacy host constructed on its own (tests) makes its
 * own. The legacy host binds its server channel, daemon instance id, frame
 * counter, clock, connection and trace (`bindHost`), so results and wake
 * requests go out exactly as they did when they lived there.
 */
export class ServerStartLedgerService {
  /**
   * RFC 071: launches accepted from server starts that have no final result
   * yet, in acceptance order. A spawn settles every launch waiting here
   * (folded starts become `supersededLaunchIds`); a spawn that fails or is
   * cancelled before a process exists settles them all `not_spawned`.
   */
  private readonly acceptedLaunches = new Map<string, string[]>();
  /**
   * task #1103 — one parked server wake per agent. An app-inbox item that is
   * due for an agent with no local process and no in-memory restart snapshot
   * is handed to the Server (which owns the config) instead of being retried
   * locally. The slot is resent once per connect edge and cleared by the
   * Server's outcome or by the agent starting for any reason.
   */
  private readonly pendingServerWakes = new Map<string, PendingServerWake>();
  private host: ServerStartLedgerHost = {
    send: () => {},
    daemonInstanceId: () => null,
    nextClientSeq: () => 0,
    now: Date.now,
    serverConnected: () => true,
    recordEvent: () => {},
    sendInactiveStatus: () => {},
  };
  /**
   * task #365: the server's id for the current connection (from
   * `machine:context`); an automatic start claimed against another one is
   * stale. Null before `machine:context` or from an older server.
   */
  private connectionEpochId: string | null = null;
  /** See `reportStartFailure`. */
  private readonly lastStartFailures = new Map<string, LastStartFailure>();

  /** The legacy host's server channel, instance id, frame counter, clock, connection and trace, read at each use. */
  bindHost(host: ServerStartLedgerHost): void {
    this.host = host;
  }

  // ----- CONNECTION EPOCH (task #365) -----

  /** task #365: from `machine:context`. */
  setConnectionEpochId(connectionEpochId: string | null): void {
    this.connectionEpochId = connectionEpochId;
  }

  /** task #365: the current connection's server-side id, null before `machine:context` or from an older server. */
  get currentConnectionEpochId(): string | null {
    return this.connectionEpochId;
  }

  /**
   * task #365: a start's claimed connection epoch (carried with the start
   * itself) names another connection than the current one. A start without
   * one (older server, human start, daemon-internal restart) has no claim to
   * check.
   */
  isStaleClaim(claimedConnectionEpochId: string | null | undefined): boolean {
    const current = this.connectionEpochId;
    return Boolean(claimedConnectionEpochId && current && claimedConnectionEpochId !== current);
  }

  // ----- START FAILURES -----

  /**
   * A start failed: a server-dispatched one, or a daemon-local restart the
   * legacy host stopped retrying. Report `inactive` and the failure's
   * activity, and remember it until the agent starts or is stopped, so a
   * delivery that later finds no process shows this failure again instead of
   * a bare "restart required" (the owner keeps seeing what to fix).
   */
  reportStartFailure(
    agentId: string,
    launchId: string | null | undefined,
    classification: SpawnFailureClassification,
    model: string | null | undefined,
  ): void {
    const report: LastStartFailure = { launchId: launchId ?? null, ...startFailureActivity(classification, model) };
    this.lastStartFailures.set(agentId, report);
    this.sendStartFailure(agentId, report);
  }

  /** The agent's remembered failed start (see `reportStartFailure`). */
  lastStartFailure(agentId: string): LastStartFailure | undefined {
    return this.lastStartFailures.get(agentId);
  }

  /** Shows the agent's remembered failed start again; returns whether there was one. */
  resendStartFailure(agentId: string): boolean {
    const report = this.lastStartFailures.get(agentId);
    if (!report) return false;
    this.sendStartFailure(agentId, report);
    return true;
  }

  /** The agent started, or a person stopped it: its failed start is no longer shown. */
  forgetStartFailure(agentId: string): void {
    this.lastStartFailures.delete(agentId);
  }

  private sendStartFailure(agentId: string, report: LastStartFailure): void {
    this.host.sendInactiveStatus(agentId, report.launchId);
    // Accepted ambient clock: telemetry records the daemon's observed wall-clock time for this failure.
    this.host.send({
      type: "agent:activity",
      agentId,
      detail: report.detail,
      detailKind: "runtime_unavailable",
      ...(report.launchId ? { launchId: report.launchId } : {}),
      observedAtMs: Date.now(),
      isHeartbeat: false,
      spawnFailure: report.spawnFailure,
    });
  }

  // ----- START ACCEPTANCE (RFC 071) -----

  /**
   * RFC 071: DaemonCore accepted a server `agent:start` for this launch. The
   * launch now owes exactly one final result: named in `process_spawned`
   * (its own launch or `supersededLaunchIds`), `rebound` onto a running
   * process, or `not_spawned` with a reason. Internal restarts never call this.
   */
  noteServerStartAccepted(agentId: string, launchId: string | undefined): boolean {
    if (!launchId) return true;
    const pending = this.acceptedLaunches.get(agentId) ?? [];
    if (pending.includes(launchId)) return true;
    // Bounded admission: never drop an accepted launch. When the agent already
    // has the maximum number of launches waiting for a result, this start is
    // refused before acceptance and gets its own correlated final result.
    if (pending.length >= ACCEPTED_LAUNCHES_PER_AGENT_MAX) {
      const daemonInstanceId = this.host.daemonInstanceId();
      if (daemonInstanceId) {
        this.host.send({
          type: "agent:start:outcome",
          agentId,
          daemonInstanceId,
          launchId,
          clientSeq: this.host.nextClientSeq(agentId),
          result: { kind: "not_spawned", reason: "admission_full" },
        });
      }
      return false;
    }
    pending.push(launchId);
    this.acceptedLaunches.set(agentId, pending);
    return true;
  }

  /**
   * RFC 071: a start DaemonCore failed on its own (before or around the
   * process manager). Settles the launch `not_spawned` only if it is still
   * waiting for a result; a launch the process manager already settled
   * (spawned, rebound, or failed with its own reason) is left alone.
   */
  settleServerStartNotSpawned(agentId: string, launchId: string | undefined, reason: AgentStartNotSpawnedReason): void {
    if (!launchId || !this.acceptedLaunches.get(agentId)?.includes(launchId)) return;
    this.settleLaunches(agentId, [launchId], { kind: "not_spawned", reason });
  }

  /**
   * RFC 071: take every accepted launch of this agent still waiting for its
   * result, which the spawning host's `process_spawned` names (the spawn's own
   * launch and `supersededLaunchIds`).
   */
  takeAcceptedLaunches(agentId: string): string[] {
    const waiting = this.acceptedLaunches.get(agentId) ?? [];
    this.acceptedLaunches.delete(agentId);
    return [...waiting];
  }

  /**
   * task #1277 — take only `launchId` if it is still waiting (a newer attempt
   * may own the others); returns whether it was.
   */
  takeAcceptedLaunch(agentId: string, launchId: string | null): boolean {
    const waiting = this.acceptedLaunches.get(agentId);
    const owned = Boolean(launchId && waiting?.includes(launchId));
    if (owned && waiting && launchId) {
      waiting.splice(waiting.indexOf(launchId), 1);
      if (waiting.length === 0) this.acceptedLaunches.delete(agentId);
    }
    return owned;
  }

  /** RFC 071: this launch is carried by a running process. */
  settleServerStartRebound(agentId: string, launchId: string, processInstanceId: string): void {
    this.settleLaunches(agentId, [launchId], { kind: "rebound", processInstanceId });
  }

  /** RFC 071: settle every accepted launch of this agent that is still waiting. */
  settleAllAcceptedLaunches(agentId: string, reason: AgentStartNotSpawnedReason): void {
    const waiting = this.acceptedLaunches.get(agentId);
    if (!waiting || waiting.length === 0) return;
    this.settleLaunches(agentId, [...waiting], { kind: "not_spawned", reason });
  }

  /**
   * RFC 071 `agent:start:outcome`: the final result of accepted launches that
   * `process_spawned` does not name. Only launches still waiting are settled,
   * so each launch gets exactly one result.
   */
  settleLaunches(agentId: string, launchIds: string[], result: ServerStartResult): void {
    const waiting = this.acceptedLaunches.get(agentId);
    if (!waiting) return;
    for (const launchId of launchIds) {
      const index = waiting.indexOf(launchId);
      if (index < 0) continue;
      waiting.splice(index, 1);
      const daemonInstanceId = this.host.daemonInstanceId();
      if (!daemonInstanceId) continue;
      this.host.send({
        type: "agent:start:outcome",
        agentId,
        daemonInstanceId,
        launchId,
        clientSeq: this.host.nextClientSeq(agentId),
        result,
      });
    }
    if (waiting.length === 0) this.acceptedLaunches.delete(agentId);
  }

  // ----- SERVER WAKES (task #1103) -----

  /**
   * Parks a wake for `item` and asks the Server for a start (or leaves it
   * parked while offline). A duplicate fire for the item already parked sends
   * nothing.
   */
  requestServerWake(
    agentId: string,
    item: AgentInboxAppItem,
    pendingAppItems: number,
    recordNotice: (outcome: string, status: "ok" | "error") => void,
  ): boolean {
    const existing = this.pendingServerWakes.get(agentId);
    if (existing && existing.itemId === item.itemId) {
      // Duplicate fire while the Server has not answered yet: the parked
      // request already carries this exact item and id.
      recordNotice("server_wake_pending", "ok");
      return true;
    }
    const pending: PendingServerWake = {
      wakeRequestId: serverWakeRequestId(agentId, item.itemId),
      itemId: item.itemId,
      appId: item.appId,
      sourceRef: {
        kind: item.sourceRef.kind,
        id: item.sourceRef.id,
        ...(item.sourceRef.revision !== undefined ? { revision: item.sourceRef.revision } : {}),
      },
      pendingAppItems,
      requestedAtMs: this.host.now(),
    };
    const activeContext = getActiveTraceContext();
    if (activeContext) pending.traceparent = formatTraceparent(activeContext);
    this.pendingServerWakes.set(agentId, pending);
    if (!this.host.serverConnected()) {
      // Parked, not dropped: handleConnect resends it once. No local timer.
      recordNotice("server_wake_queued_offline", "ok");
      return true;
    }
    this.host.send(this.serverWakeRequestMessage(agentId, pending));
    recordNotice("server_wake_requested", "ok");
    return true;
  }

  /**
   * An agent whose start failed because the runtime it needs was still being
   * installed on this Computer (the Cursor SDK on a Linux single-file
   * Computer, runtimeNative/cursorSdk.ts), with work waiting, now that the
   * install is ready: asks the Server for an ordinary start, which carries
   * the unread messages (nothing was taken from the failed start). Parked and
   * resent like an app-inbox wake. An agent with a wake already parked keeps
   * that one: either start runs the agent.
   */
  requestRuntimeInstalledWake(agentId: string, runtimeId: string, version: string): boolean {
    if (this.pendingServerWakes.has(agentId)) return true;
    const itemId = `runtime_installed:${runtimeId}:${version}:${this.host.now()}`;
    const pending: PendingServerWake = {
      wakeRequestId: serverWakeRequestId(agentId, itemId),
      reason: "runtime_installed",
      itemId,
      // Not an app: older servers read these fields; they only reach a trace.
      appId: "computer.runtime_installed",
      sourceRef: { kind: "runtime", id: runtimeId, revision: version },
      pendingAppItems: 0,
      requestedAtMs: this.host.now(),
    };
    this.pendingServerWakes.set(agentId, pending);
    const queued = !this.host.serverConnected();
    if (!queued) this.host.send(this.serverWakeRequestMessage(agentId, pending));
    this.host.recordEvent("daemon.agent.server_wake.runtime_installed", {
      agentId,
      runtime: runtimeId,
      wake_request_id: pending.wakeRequestId,
      outcome: queued ? "queued_offline" : "requested",
    }, "ok");
    return true;
  }

  /** Any start settles a parked server wake: returns (and clears) the one the start answers. */
  takePendingServerWake(agentId: string): PendingServerWake | undefined {
    const pending = this.pendingServerWakes.get(agentId);
    this.pendingServerWakes.delete(agentId);
    return pending;
  }

  /**
   * Puts back a wake a start took but did not run (the OAR host handed the
   * start to the legacy host, which takes it itself). A wake parked since
   * then is newer and stays.
   */
  restorePendingServerWake(agentId: string, pending: PendingServerWake): void {
    if (!this.pendingServerWakes.has(agentId)) this.pendingServerWakes.set(agentId, pending);
  }

  private serverWakeRequestMessage(
    agentId: string,
    pending: PendingServerWake,
  ): Extract<MachineToServerMessage, { type: "agent:wake:request" }> {
    return {
      type: "agent:wake:request",
      agentId,
      wakeRequestId: pending.wakeRequestId,
      reason: pending.reason ?? "app_inbox_notice",
      appId: pending.appId,
      sourceRef: pending.sourceRef,
      pendingAppItems: pending.pendingAppItems,
      ...(pending.traceparent ? { traceparent: pending.traceparent } : {}),
    };
  }

  /** Resend every parked server wake once; called on each connect edge. */
  resendPendingServerWakes(): void {
    for (const [agentId, pending] of this.pendingServerWakes) {
      this.host.send(this.serverWakeRequestMessage(agentId, pending));
      this.host.recordEvent("daemon.agent.server_wake.resent", {
        agent_id: agentId,
        wake_request_id: pending.wakeRequestId,
        item_id: pending.itemId,
        requested_at_ms: pending.requestedAtMs,
      }, "ok");
    }
  }

  /** The Server's typed answer to a parked wake request. */
  handleServerWakeOutcome(msg: Extract<ServerToMachineMessage, { type: "agent:wake:outcome" }>): void {
    const pending = this.pendingServerWakes.get(msg.agentId);
    const attrs = {
      agent_id: msg.agentId,
      wake_request_id: msg.wakeRequestId,
      outcome: msg.outcome,
      ...(msg.reason ? { reason: msg.reason } : {}),
      matched_pending: pending?.wakeRequestId === msg.wakeRequestId,
    };
    if (!pending || pending.wakeRequestId !== msg.wakeRequestId) {
      // Stale or unknown: never apply it to a different live request.
      this.host.recordEvent("daemon.agent.server_wake.outcome", { ...attrs, ignored: true }, "ok");
      return;
    }
    this.pendingServerWakes.delete(msg.agentId);
    if (msg.outcome === "dispatched") {
      this.host.recordEvent("daemon.agent.server_wake.outcome", attrs, "ok");
      return;
    }
    // Refused is terminal for this request; the inbox item stays visible and
    // the next fire may ask again (the Server may have changed its answer).
    logger.error(`[Agent ${msg.agentId}] Server refused wake for ${pending.reason === "runtime_installed" ? "an installed runtime" : "due app-inbox item"} ${pending.itemId}: ${msg.reason ?? "unspecified"}`);
    this.host.recordEvent("daemon.agent.server_wake.outcome", attrs, "error");
  }
}
