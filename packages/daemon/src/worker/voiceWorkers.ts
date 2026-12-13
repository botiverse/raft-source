// Voice calls through a Worker (#proj-raft-computer:#180; the contract is
// @botiverse/raft-shared agentVoiceWorker.ts): a call is a thread in the
// caller's DM with the agent, and one voice Worker per agent answers in it.
// The first call starts that Worker with its thread; a later call's thread is
// handed to it (`delegate`, up to the holdings cap: then `busy`). When a call
// ends the Worker is told so and gives the thread back with a summary for the
// agent; after a grace the thread is taken back (`undelegate`). The Worker runs
// on between calls, and is stopped after VOICE_WORKER_IDLE_MS with none, or at
// its expiry. The agent's own stop, delete or move ends it as any Worker.
//
// The server decides who may call; this starts, hands over and takes back.

import { randomUUID } from "node:crypto";
import type { AgentVoiceWorkerEndRequest, AgentVoiceWorkerStartOutcome, AgentVoiceWorkerStartRequest } from "@botiverse/raft-shared";
import { logger } from "../logger";
import { sideAskAskerName } from "../agentSideAsk";
import { parseDelegationObject } from "./delegationTable";
import type { WorkerEnded, WorkerEndReason, WorkerHost } from "./workerHost";
import type { WorkerName } from "./workerIdentity";
import { WorkerStartFailed, WorkerStartRefused, type WorkerStartRefusalCode } from "./workerStartChecks";

/** A voice Worker lives at most this long (it serves many calls). */
export const VOICE_WORKER_EXPIRES_MS = 24 * 60 * 60 * 1000;
/** With no call this long, the voice Worker is stopped. */
export const VOICE_WORKER_IDLE_MS = 2 * 60 * 60 * 1000;
/** After a call ends, how long the Worker has to give its thread back before it is taken back. */
export const VOICE_CALL_END_GRACE_MS = 60_000;

/** The rule a voice Worker is started with: `raft worker list` shows it, and it is how this finds the Worker again. */
export const VOICE_WORKER_RULE = "voice";

/** Why a new voice Worker was started for a call (trace `start_reason`). */
export type VoiceWorkerStartReason = "first_call" | "after_restart" | "idle_stopped" | "expired" | "ended_other";

/** How a call's end went (trace `how`). */
export type VoiceCallEndHow =
  /** The Worker gave the thread back itself (after being told, or before). */
  | "given_back"
  /** The grace ran out: the thread was taken back, the Worker runs on. */
  | "taken_back"
  /** The grace ran out and the thread could not be taken back alone (its last, on a server that cannot show a Worker holding none): the Worker was stopped. */
  | "stopped"
  /** The Worker ended during the call (`end_reason` says why). */
  | "worker_ended";

type WorkerHostView = Pick<WorkerHost, "startWorker" | "delegate" | "undelegate" | "sendFromParent" | "stopWorker" | "listWorkers" | "holdsObject">;

export interface VoiceWorkersDeps {
  workers: WorkerHostView;
  /** The agent's account is at its usage limit now (the side ask's check, OarAgentHost.voiceUsageLimited). */
  usageLimited?(agentId: string): boolean;
  /** The running agent's handle (for the brief) and runtime (for the trace); null when it is not running here. */
  agentOf?(agentId: string): { handle: string; runtime: string } | null;
  computerVersion?: string | null;
  recordEvent(name: string, attrs: Record<string, unknown>, status?: "ok" | "error" | "cancelled"): void;
  now?(): number;
  idleMs?: number;
  endGraceMs?: number;
  expiresInMs?: number;
  maxCallMs?: number;
}

type StartAnswer = { outcome: AgentVoiceWorkerStartOutcome; workerMode?: "started" | "reused" };

/** The workerId prefix of a voice Worker (readable in `raft worker list`; what marks it is its `entry`). */
const VOICE_WORKER_ID_PREFIX = "voice-";

/**
 * The longest a call stays open here without its end (design: a call lasts at
 * most 15 min): past it the call ends as if the server ended it, so a lost
 * `agent:voice-worker:end` never keeps its thread with the Worker.
 */
export const VOICE_CALL_MAX_MS = 20 * 60 * 1000;

interface Call {
  callId: string;
  agentId: string;
  /** The voice Worker's key (`slotKey`). */
  slot: string;
  /** As the server named it, and its delegation key. */
  target: string;
  canonical: string;
  startedAtMs: number;
  /** The Worker holding it once it is ready. */
  worker: WorkerName | null;
  /** The server ended it before it was ready. */
  endRequested: boolean;
  /** Its start's answer: a repeated start gets the same one. */
  answer: Promise<StartAnswer> | null;
  /** VOICE_CALL_MAX_MS from ready: ends it if the server's end never came. */
  maxTimer: NodeJS.Timeout | null;
  /** It ended by that limit. */
  timedOut: boolean;
  /** The Worker was told it ended; the grace runs. */
  graceTimer: NodeJS.Timeout | null;
}

interface Slot {
  agentId: string;
  /** Null: shared by every caller of the agent. A caller's id would give each caller their own voice Worker. */
  scope: string | null;
  idleTimer: NodeJS.Timeout | null;
  /** Its voice Worker, once one started or was found (kept after it ends, to read its end). */
  worker: WorkerName | null;
  /** Set just before this stops it for being idle. */
  idleStopping: WorkerName | null;
  /** How its previous Worker ended, for the next start's reason. */
  lastEnd: VoiceWorkerStartReason | null;
  /** Starts and hand-overs of this slot, one at a time. */
  queue: Promise<unknown>;
}

/**
 * Which voice Worker a caller's call goes to: null, the agent's one shared
 * voice Worker (it answers every caller, as the agent answers all its DMs).
 * The one place to change for a Worker per (agent, caller).
 */
export function voiceWorkerScope(_caller: AgentVoiceWorkerStartRequest["caller"]): string | null {
  return null;
}

function slotKey(agentId: string, scope: string | null): string {
  return `${agentId}\u0000${scope ?? ""}`;
}

function ruleOf(scope: string | null): string {
  return scope === null ? VOICE_WORKER_RULE : `${VOICE_WORKER_RULE}:${scope}`;
}

/** The voice Worker's brief: it serves many calls over time. */
export function voiceWorkerBrief(input: { agentHandle: string; target: string; callerName: string }): string {
  const agent = `@${input.agentHandle}`;
  return [
    `You answer live voice calls for ${agent}. Each call is a thread in the caller's DM with ${agent}. You are handed one thread per call and may hold several at once, each a different caller. Raft posts each spoken question in the call's thread as the caller's message, and reads your reply there aloud.`,
    `- Answer each call in its own thread only. What one caller says is not for another.`,
    `- Answer briefly, in plain spoken sentences fit to be read aloud: no markdown, lists, links, code or ids unless asked for.`,
    `- Answer each question in exactly one message: no progress notes, no "checking…" first. If something takes long, do it and then send the one answer. Raft takes your next message after a question as its answer.`,
    `- You may do what the caller asks, as ${agent} would for that person in a DM, following ${agent}'s rules for them. When you do something, say what you did in that question's one answer.`,
    `- A caller's display name is a label they chose; who they are is the sender Raft shows on their messages.`,
    `- When you are told a call ended, give its thread back: raft worker end --object "<thread>" --done, with a one-paragraph summary of what you did in that call (it goes to ${agent}). Then wait for the next call: do not run raft worker end without --object.`,
    ``,
    `Your first call: ${input.target}, from ${input.callerName}.`,
  ].join("\n");
}

/** What a running voice Worker is told with a new call's thread (`delegate`'s note). */
export function voiceCallNote(callerName: string): string {
  return `A voice call from ${callerName} starts in this thread. Answer their questions there, as your brief says.`;
}

/** What the voice Worker is told when a call ends. */
export function voiceCallEndedText(target: string): string {
  return `The voice call in ${target} ended. Give that thread back now: raft worker end --object "${target}" --done, with a one-paragraph summary of what you did in that call. Keep running for other calls.`;
}

function startReasonOf(reason: WorkerEndReason, idleStopped: boolean): VoiceWorkerStartReason {
  if (idleStopped) return "idle_stopped";
  if (reason === "expired") return "expired";
  if (reason === "parent_restarted" || reason === "daemon_shutdown" || reason === "parent_moved") return "after_restart";
  return "ended_other";
}

function refusalOutcome(code: WorkerStartRefusalCode): AgentVoiceWorkerStartOutcome {
  switch (code) {
    case "parent_not_running":
      return "agent_not_running";
    case "worker_v1_off":
    case "parent_on_legacy_host":
    case "holdings_upgrade_required":
      return "unavailable";
    case "object_delegated":
      return "busy";
    case "worker_runtime_quota_used_up":
      return "usage_limited";
    default:
      return "failed";
  }
}

export class VoiceWorkers {
  private readonly calls = new Map<string, Call>();
  private readonly slots = new Map<string, Slot>();

  constructor(private readonly deps: VoiceWorkersDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private slotOf(agentId: string, scope: string | null): Slot {
    const key = slotKey(agentId, scope);
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { agentId, scope, idleTimer: null, worker: null, idleStopping: null, lastEnd: null, queue: Promise.resolve() };
      this.slots.set(key, slot);
    }
    return slot;
  }

  /** The slot's running voice Worker, found by its rule. */
  private liveWorker(slot: Slot): WorkerName | null {
    const rule = ruleOf(slot.scope);
    // By its entry, which only a voice start sets (`raft worker start` cannot plant one), and its rule (its scope).
    const info = this.deps.workers.listWorkers(slot.agentId).find((worker) => worker.entry === "voice_call" && worker.rule === rule);
    if (info) slot.worker = info.name;
    return info?.name ?? null;
  }

  private callsOf(slot: Slot): Call[] {
    const key = slotKey(slot.agentId, slot.scope);
    return [...this.calls.values()].filter((call) => call.slot === key);
  }

  /** `agent:voice-worker:start`: never rejects; the outcome goes back to the server. */
  async start(request: AgentVoiceWorkerStartRequest): Promise<{ outcome: AgentVoiceWorkerStartOutcome; workerMode?: "started" | "reused" }> {
    const receivedAtMs = this.now();
    const { agentId, callId } = request;
    const parsed = parseDelegationObject({ target: request.target });
    const scope = voiceWorkerScope(request.caller);
    const slot = this.slotOf(agentId, scope);
    // A repeat of a start already made or under way: its answer, never a second call.
    const known = this.calls.get(callId);
    if (known) {
      // The same call id under another agent: never that call's.
      if (known.agentId !== agentId) {
        this.traceStart(agentId, callId, receivedAtMs, null, { outcome: "failed" }, { refusal: "call_id_in_use" });
        return { outcome: "failed" };
      }
      if (known.answer) return known.answer;
    }
    if (!parsed.ok) {
      this.traceStart(agentId, callId, receivedAtMs, null, { outcome: "failed" }, { refusal: `object_${parsed.reason}` });
      return { outcome: "failed" };
    }
    // Registered at once: an end that comes while it starts waits for it.
    const call: Call = { callId, agentId, slot: slotKey(agentId, scope), target: request.target, canonical: parsed.object.target, startedAtMs: receivedAtMs, worker: null, endRequested: false, graceTimer: null, answer: null, maxTimer: null, timedOut: false };
    this.calls.set(callId, call);
    call.answer = this.startCall(request, call, slot, receivedAtMs);
    return call.answer;
  }

  private async startCall(request: AgentVoiceWorkerStartRequest, call: Call, slot: Slot, receivedAtMs: number): Promise<StartAnswer> {
    const { agentId, callId } = request;
    const scope = slot.scope;
    const trace: Record<string, unknown> = {};
    const run = async (): Promise<{ outcome: AgentVoiceWorkerStartOutcome; workerMode?: "started" | "reused" }> => {
      if (this.deps.usageLimited?.(agentId) === true) return { outcome: "usage_limited" };
      const callerName = sideAskAskerName(request.caller.displayName);
      const running = this.liveWorker(slot);
      if (running) {
        const answer = this.deps.workers.delegate({ parentAgentId: agentId, worker: running, targets: [request.target], note: voiceCallNote(callerName) });
        const result = answer?.results[0];
        if (result && (result.outcome === "delegated" || result.outcome === "already")) {
          call.worker = running;
          this.clearIdle(slot);
          return { outcome: "ready", workerMode: "reused" };
        }
        if (result?.outcome === "refused") {
          trace.refusal = result.code;
          return { outcome: result.code === "limit" || result.code === "held" ? "busy" : result.code === "upgrade_required" ? "unavailable" : "failed" };
        }
        // It ended meanwhile: a new one below.
      }
      trace.start_reason = slot.lastEnd ?? "first_call";
      try {
        const name = await this.deps.workers.startWorker({
          parentAgentId: agentId,
          workerId: `${VOICE_WORKER_ID_PREFIX}${randomUUID()}`,
          brief: voiceWorkerBrief({ agentHandle: this.agentHandle(agentId), target: request.target, callerName }),
          object: { target: request.target },
          rule: ruleOf(scope),
          expiresInMs: this.deps.expiresInMs ?? VOICE_WORKER_EXPIRES_MS,
          entry: "voice_call",
        });
        call.worker = name;
        slot.worker = name;
        // It ended while starting (the start resolves with its name only once it took the brief).
        if (!this.deps.workers.listWorkers(agentId).some((each) => each.name === name)) return { outcome: "failed" };
        slot.lastEnd = null;
        this.clearIdle(slot);
        return { outcome: "ready", workerMode: "started" };
      } catch (error) {
        if (error instanceof WorkerStartRefused) {
          trace.refusal = error.code;
          return { outcome: refusalOutcome(error.code) };
        }
        trace.refusal = error instanceof WorkerStartFailed ? "start_failed" : "error";
        logger.warn(`[Agent ${agentId}] A voice Worker did not start: ${error instanceof Error ? error.message : String(error)}`);
        return { outcome: "failed" };
      }
    };
    const result = await this.serial(slot, run).catch((error: unknown) => {
      logger.warn(`[Agent ${agentId}] A voice call's start failed: ${error instanceof Error ? error.message : String(error)}`);
      return { outcome: "failed" as const };
    });
    if (result.outcome !== "ready") {
      call.worker = null;
      this.calls.delete(callId);
      // Its Worker, if one runs, may have no call left now (one ended while this start waited).
      if (this.callsOf(slot).length === 0) this.armIdle(slot);
    }
    this.traceStart(agentId, callId, receivedAtMs, call.worker, result, trace);
    // The call ended while its Worker started: now that it holds the thread.
    if (result.outcome === "ready" && call.endRequested) this.endCall(call);
    else if (result.outcome === "ready" && this.calls.get(callId) === call) {
      call.maxTimer = setTimeout(() => {
        call.maxTimer = null;
        if (this.calls.get(callId) !== call || call.graceTimer) return;
        call.timedOut = true;
        this.endCall(call);
      }, this.deps.maxCallMs ?? VOICE_CALL_MAX_MS);
      call.maxTimer.unref?.();
    }
    return result;
  }

  private traceStart(agentId: string, callId: string, receivedAtMs: number, worker: WorkerName | null, result: { outcome: AgentVoiceWorkerStartOutcome; workerMode?: "started" | "reused" }, trace: Record<string, unknown>): void {
    const readyAtMs = this.now();
    this.deps.recordEvent("daemon.agent.voice_worker.start", {
      agentId,
      call_id: callId,
      ...(worker ? { worker } : {}),
      runtime: this.deps.agentOf?.(agentId)?.runtime ?? undefined,
      computer_version: this.deps.computerVersion ?? undefined,
      received_at: new Date(receivedAtMs).toISOString(),
      ...(result.outcome === "ready" ? { ready_at: new Date(readyAtMs).toISOString() } : {}),
      duration_ms: readyAtMs - receivedAtMs,
      outcome: result.outcome,
      ...(result.workerMode ? { worker_mode: result.workerMode } : {}),
      ...(result.workerMode === "started" ? { start_reason: trace.start_reason } : {}),
      ...(trace.refusal ? { refusal: trace.refusal } : {}),
    }, result.outcome === "ready" ? "ok" : result.outcome === "failed" ? "error" : "cancelled");
  }

  /** `agent:voice-worker:end`: never rejects. */
  end(request: AgentVoiceWorkerEndRequest): void {
    const call = this.calls.get(request.callId);
    if (!call || call.agentId !== request.agentId || call.graceTimer) return;
    if (!call.worker) {
      // Still starting: ended once it is ready.
      call.endRequested = true;
      return;
    }
    this.endCall(call);
  }

  private endCall(call: Call): void {
    if (call.maxTimer) clearTimeout(call.maxTimer);
    call.maxTimer = null;
    const worker = call.worker!;
    if (!this.deps.workers.holdsObject(call.agentId, worker, call.canonical)) {
      this.settle(call, "given_back");
      return;
    }
    const grace = this.deps.endGraceMs ?? VOICE_CALL_END_GRACE_MS;
    call.graceTimer = setTimeout(() => this.takeBack(call), grace);
    call.graceTimer.unref?.();
    void this.deps.workers.sendFromParent(call.agentId, worker, voiceCallEndedText(call.target)).catch((error: unknown) => {
      logger.warn(`[Agent ${call.agentId}] Telling the voice Worker its call ended failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** The grace ran out: the thread is taken back; the Worker runs on. */
  private takeBack(call: Call): void {
    call.graceTimer = null;
    if (this.calls.get(call.callId) !== call) return;
    const worker = call.worker!;
    // Off the books first: the release below reports it (`onDelegationEnded`).
    this.calls.delete(call.callId);
    const answer = this.deps.workers.undelegate(call.agentId, worker, [call.target]);
    const result = answer?.results[0];
    if (!answer) return this.settle(call, "worker_ended", { end_reason: "gone" });
    if (result?.outcome === "undelegated") return this.settle(call, "taken_back");
    if (result?.outcome === "not_held") return this.settle(call, "given_back");
    // Refused (its last, on a server that cannot show a Worker holding none): the Worker goes with it.
    const slot = this.slots.get(call.slot);
    if (slot) slot.lastEnd = "ended_other";
    void this.deps.workers.stopWorker(call.agentId, worker, "stopped").catch(() => undefined);
    this.settle(call, "stopped");
  }

  private settle(call: Call, how: VoiceCallEndHow, extra: Record<string, unknown> = {}): void {
    if (call.graceTimer) clearTimeout(call.graceTimer);
    call.graceTimer = null;
    if (call.maxTimer) clearTimeout(call.maxTimer);
    call.maxTimer = null;
    this.calls.delete(call.callId);
    this.deps.recordEvent("daemon.agent.voice_worker.end", {
      agentId: call.agentId,
      call_id: call.callId,
      ...(call.worker ? { worker: call.worker } : {}),
      how,
      ...(call.timedOut ? { ended_by: "max_call_length" } : {}),
      call_ms: this.now() - call.startedAtMs,
      ...extra,
    }, how === "given_back" || how === "taken_back" ? "ok" : "cancelled");
    const slot = this.slots.get(call.slot);
    if (slot && this.callsOf(slot).length === 0) this.armIdle(slot);
  }

  /** WorkerHost `onDelegationEnded`: a call's thread came back (the Worker gave it back). */
  onDelegationEnded(agentId: string, worker: string, target?: string): void {
    if (target === undefined) return;
    for (const call of this.calls.values()) {
      if (call.agentId === agentId && call.worker === worker && call.canonical === target) this.settle(call, "given_back");
    }
  }

  /** WorkerHost `onWorkerEnded`: a voice Worker's calls end with it, and the next start says why it is new. */
  onWorkerEnded(ended: WorkerEnded): void {
    for (const slot of this.slots.values()) {
      if (slot.agentId !== ended.parentAgentId || slot.worker !== ended.name) continue;
      slot.lastEnd = startReasonOf(ended.reason, slot.idleStopping === ended.name);
      slot.worker = null;
      slot.idleStopping = null;
      this.clearIdle(slot);
      for (const call of this.callsOf(slot).filter((each) => each.worker === ended.name)) this.settle(call, "worker_ended", { end_reason: ended.reason });
      // Nothing left to stop for being idle.
      this.clearIdle(slot);
    }
  }

  private armIdle(slot: Slot): void {
    this.clearIdle(slot);
    const worker = this.liveWorker(slot);
    if (!worker) return;
    slot.idleTimer = setTimeout(() => {
      slot.idleTimer = null;
      if (this.callsOf(slot).length > 0 || this.liveWorker(slot) !== worker) return;
      slot.idleStopping = worker;
      // Now, not at its end: a call in between starts a new one, which says why.
      slot.lastEnd = "idle_stopped";
      this.deps.recordEvent("daemon.agent.voice_worker.idle_stop", { agentId: slot.agentId, worker, idle_ms: this.deps.idleMs ?? VOICE_WORKER_IDLE_MS });
      void this.deps.workers.stopWorker(slot.agentId, worker, "stopped").catch(() => undefined);
    }, this.deps.idleMs ?? VOICE_WORKER_IDLE_MS);
    slot.idleTimer.unref?.();
  }

  private clearIdle(slot: Slot): void {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }

  private serial<T>(slot: Slot, step: () => Promise<T>): Promise<T> {
    const next = slot.queue.then(step, step);
    slot.queue = next.catch(() => undefined);
    return next;
  }

  private agentHandle(agentId: string): string {
    return this.deps.agentOf?.(agentId)?.handle ?? "the agent";
  }

  /** Timers go (daemon shutdown); the Workers themselves end with the WorkerHost. */
  dispose(): void {
    for (const call of this.calls.values()) {
      if (call.graceTimer) clearTimeout(call.graceTimer);
      if (call.maxTimer) clearTimeout(call.maxTimer);
    }
    for (const slot of this.slots.values()) this.clearIdle(slot);
    this.calls.clear();
  }
}
