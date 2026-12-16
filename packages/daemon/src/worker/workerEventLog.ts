// Worker v1 observability (docs/contracts/worker-events.md): the daemon's
// half of a Worker's timeline.
//
// WorkerHost appends events (`append`); each gets the next seq of its launch
// and waits here, on disk beside the parent's other Worker records
// (`.agent-state/<parent>/worker-events.json`, next to `delegations.json`),
// until the server acks it. At most WORKER_EVENTS_MAX_QUEUED_PER_AGENT wait
// per agent: past that the oldest go, traced (`daemon.worker.events_dropped`),
// so an old server that never acks costs a bounded file. Frames go only to a
// server that reads them (`setServerReads`, from SERVER_CAPABILITY_WORKER_EVENTS_V1
// in `machine:context`), one at a time: the next once the last is acked, the
// same again when no ack comes, everything unacked again on a reconnect.
//
// The same record keeps the agent's waiting list: people's messages handed to
// a Worker that nobody has answered yet, whoever holds them now (the Worker,
// or the parent after a hand-back). Each ends with `human_settled` on the
// Worker's timeline: a reply or reaction (WorkerHost), or 24 h without one
// (here). It survives a daemon restart.

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  safeParseWorkerEvent,
  WORKER_EVENT_END_REPORT_TAKEN_SEQ,
  WORKER_EVENTS_MAX_PER_FRAME,
  WORKER_EVENTS_MAX_QUEUED_PER_AGENT,
  WORKER_EVENTS_PROTOCOL_VERSION,
  WORKER_HUMAN_WAITING_AFTER_MS,
  WORKER_WAITING_EXPIRES_MS,
  workerEventForPrivacy,
  type WorkerEvent,
  type WorkerEventData,
  type WorkerEventKind,
  type WorkerEventsAck,
  type WorkerEventsFrame,
} from "@botiverse/raft-shared";
import { AGENT_STATE_DIR_NAME, agentStateFile, readPlainSmallFile, writeAgentStateText } from "../agentStateFiles";
import { logger } from "../logger";

export const WORKER_EVENTS_FILE = "worker-events.json";
/** A record larger than this is not read (5,000 events of a few hundred bytes fit well within). */
const FILE_MAX_BYTES = 8 * 1024 * 1024;
/** Waiting messages kept per agent, at most (the oldest go first). */
const WAITING_MAX_PER_AGENT = 500;
/** A launch's seq counter is forgotten this long after its last event, once nothing of it waits. */
const SEQ_FORGET_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_ACK_WAIT_MS = 30_000;
/** An event sent this many times without an ack is dropped (a server that refuses its launch and never acks it). */
const DEFAULT_MAX_SEND_ATTEMPTS = 5;
/** The largest time a JS Date holds (ms from the epoch, either way). */
const MAX_DATE_MS = 8.64e15;
const DEFAULT_SEND_DELAY_MS = 1_000;
const DEFAULT_WRITE_DELAY_MS = 250;

export interface StoredWorkerEvent {
  agentId: string;
  launchId: string;
  worker: string;
  seq: number;
  atMs: number;
  kind: WorkerEventKind;
  data: Record<string, unknown>;
  /** Frames it went in whose ack did not come within the wait (a reconnect's resend is not counted). */
  attempts?: number;
  /** It went in a frame at least once (an ack can forget only such an event). */
  sent?: boolean;
}

/** A person's message nobody has answered yet. */
export interface WaitingEntry {
  agentId: string;
  /** The conversation (the Worker's object, a delegation target key). */
  object: string;
  /** The same conversation's other name: a task conversation's thread form (`#eng:abcd1234`) beside its task ref. */
  alias?: string;
  /** The Server channel the message was delivered in (its `channel_id`), for the server's "agent out of these channels". */
  channelId?: string;
  /** Its parent channel (a thread's, a task conversation's), when the delivery named one. */
  parentChannelId?: string;
  /** Who sent it (a person's handle, no `@`), for the conversation's line. */
  from?: string;
  messageId: string;
  sinceMs: number;
  /** The Worker (`w1`) or, once handed back, `parent`. */
  holder: string;
  /** The launch and name of the Worker it was given to: its timeline gets the rest. */
  launchId: string;
  worker: string;
  /** `human_waiting` was written. */
  waitingNoted: boolean;
}

interface AgentRecord {
  seqs: Record<string, { next: number; atMs: number }>;
  events: StoredWorkerEvent[];
  waiting: WaitingEntry[];
  /** Dropped by the cap since the last trace. */
  dropped: number;
}

export interface WorkerEventLogDeps {
  /** The agents dir (the record is `.agent-state/<agent>/worker-events.json`). */
  dataDir: string;
  /**
   * #200: whether an agent's record is this daemon's to load at its start
   * (its agent belongs to this daemon's server; WorkerHostDeps.ownsAgentState).
   * The agents dir is shared by every server's runner on a Computer: another
   * server's record is not read, sent, handed back or written here. One
   * skipped is read when this daemon first uses that agent. Absent: every
   * agent's.
   */
  owns?(agentId: string): boolean;
  now?(): number;
  recordEvent?(name: string, attrs: Record<string, unknown>, status?: "ok" | "error" | "cancelled"): void;
  maxQueuedPerAgent?: number;
  /** Events per frame (WORKER_EVENTS_MAX_PER_FRAME by default). */
  maxPerFrame?: number;
  /** Frames an event may go in without an ack before it is dropped (5 by default). */
  maxSendAttempts?: number;
  ackWaitMs?: number;
  sendDelayMs?: number;
  writeDelayMs?: number;
  humanWaitingAfterMs?: number;
  waitingExpiresMs?: number;
}

export interface WorkerEventTransport {
  /**
   * Sends one frame; false when there is no connection to send it on.
   * #185: `held` when the connection keeps it until its `ready`; it calls `onLeave` once the frame was written
   * or dropped, and the ack wait starts then.
   */
  send(frame: WorkerEventsFrame, onLeave?: () => void): boolean | "held";
  /** Privacy mode (the Computer's or its server's): events go without rule, reported text or tool. */
  privacy(): boolean;
}

export class WorkerEventLog {
  private readonly agents = new Map<string, AgentRecord>();
  private readonly dirty = new Set<string>();
  private writeTimer: NodeJS.Timeout | null = null;
  private sendTimer: NodeJS.Timeout | null = null;
  private waitTimer: NodeJS.Timeout | null = null;
  private waitTimerDueMs = 0;
  private transport: WorkerEventTransport | null = null;
  private serverReads = false;
  /** The frame out, until its ack (or the wait for one runs out). */
  /** The frame waiting for its ack; `timer` is null while the connection still holds it until ready (#185). */
  private inFlight: { timer: NodeJS.Timeout | null } | null = null;
  /** The last `machine:context` said this server does not read events: none is queued (the waiting list goes on). */
  private serverLacksEvents = false;
  private stopped = false;

  /** #200: agents with a record on disk not loaded at the start (not known as this daemon's): read on their first use. */
  private readonly notLoaded = new Set<string>();

  constructor(private readonly deps: WorkerEventLogDeps) {
    for (const agentId of listRecords(deps.dataDir)) {
      if (deps.owns && !deps.owns(agentId)) {
        this.notLoaded.add(agentId);
        continue;
      }
      const record = readRecord(agentStateFile(deps.dataDir, agentId, WORKER_EVENTS_FILE), agentId);
      if (record.events.length > 0 || record.waiting.length > 0 || Object.keys(record.seqs).length > 0) this.agents.set(agentId, record);
    }
    this.armWaitTimer();
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** An agent's record in memory; one skipped at the start is read from disk now (this daemon uses it: it is its own). */
  private loaded(agentId: string): AgentRecord | undefined {
    if (this.notLoaded.delete(agentId)) {
      const record = readRecord(agentStateFile(this.deps.dataDir, agentId, WORKER_EVENTS_FILE), agentId);
      if (record.events.length > 0 || record.waiting.length > 0 || Object.keys(record.seqs).length > 0) {
        this.agents.set(agentId, record);
        this.armWaitTimer();
      }
    }
    return this.agents.get(agentId);
  }

  /** #200: the agents whose record the start left on disk unread (not known as this daemon's), until their first use. */
  notLoadedAgents(): string[] {
    return [...this.notLoaded];
  }

  private record(agentId: string): AgentRecord {
    let record = this.loaded(agentId);
    if (!record) {
      record = { seqs: {}, events: [], waiting: [], dropped: 0 };
      this.agents.set(agentId, record);
    }
    return record;
  }

  /** Appends one event to the launch's timeline (its next seq), on disk soon, sent when the server reads them. */
  append<K extends WorkerEventKind>(input: { agentId: string; launchId: string; worker: string; kind: K; data: WorkerEventData<K>; atMs?: number }): void {
    if (this.stopped || this.serverLacksEvents) return;
    const record = this.record(input.agentId);
    const atMs = input.atMs ?? this.now();
    const counter = record.seqs[input.launchId] ?? { next: 1, atMs };
    // `end_report_taken` has its own seq (past any this or another daemon numbers): the counter stays.
    const reserved = input.kind === "end_report_taken";
    const seq = reserved ? WORKER_EVENT_END_REPORT_TAKEN_SEQ : counter.next;
    record.seqs[input.launchId] = reserved ? counter : { next: seq + 1, atMs };
    record.events.push({ agentId: input.agentId, launchId: input.launchId, worker: input.worker, seq, atMs, kind: input.kind, data: input.data as Record<string, unknown> });
    const cap = this.deps.maxQueuedPerAgent ?? WORKER_EVENTS_MAX_QUEUED_PER_AGENT;
    if (record.events.length > cap) {
      const over = record.events.length - cap;
      record.events.splice(0, over);
      record.dropped += over;
    }
    this.touch(input.agentId);
    this.sendSoon();
  }

  /**
   * The launch's next seq is at least `next` (a daemon start's `end_report`
   * past the seqs a crash may have lost), so what is appended for it is not a
   * seq the server already holds.
   */
  seedSeq(agentId: string, launchId: string, next: number): void {
    if (this.stopped || !Number.isSafeInteger(next) || next < 1) return;
    const record = this.record(agentId);
    const counter = record.seqs[launchId];
    if (counter && counter.next >= next) return;
    record.seqs[launchId] = { next, atMs: this.now() };
    this.touch(agentId);
  }

  /** The seq the launch's next event gets here; null when this daemon numbers nothing of it (yet, or any more). */
  nextSeqOf(agentId: string, launchId: string): number | null {
    return this.loaded(agentId)?.seqs[launchId]?.next ?? null;
  }

  /** Unacked events of an agent, oldest first (tests, telemetry). */
  queued(agentId: string): StoredWorkerEvent[] {
    return [...(this.loaded(agentId)?.events ?? [])];
  }

  // ── The waiting list ──

  /** A person's message was handed to a Worker: it waits from `sinceMs` until someone answers it. */
  waitStart(entry: Omit<WaitingEntry, "waitingNoted">): void {
    if (this.stopped) return;
    const record = this.record(entry.agentId);
    if (record.waiting.some((each) => each.messageId === entry.messageId)) return;
    record.waiting.push({ ...entry, waitingNoted: false });
    if (record.waiting.length > WAITING_MAX_PER_AGENT) record.waiting.splice(0, record.waiting.length - WAITING_MAX_PER_AGENT);
    this.touch(entry.agentId);
    this.armWaitTimer();
  }

  /** The agent's waiting messages, oldest first. */
  waitingOf(agentId: string): WaitingEntry[] {
    return [...(this.loaded(agentId)?.waiting ?? [])].sort((a, b) => a.sinceMs - b.sinceMs);
  }

  /** Every agent's waiting messages (the snapshot's `waiting`), oldest first per agent. */
  allWaiting(): WaitingEntry[] {
    return [...this.agents.keys()].sort().flatMap((agentId) => this.waitingOf(agentId));
  }

  /** At the wait's mark: `human_waiting` once (also written by the sweep for one nobody handed back). */
  noteWaiting(agentId: string, messageId: string): void {
    const entry = this.loaded(agentId)?.waiting.find((each) => each.messageId === messageId);
    if (!entry || entry.waitingNoted) return;
    entry.waitingNoted = true;
    this.append({ agentId, launchId: entry.launchId, worker: entry.worker, kind: "human_waiting", data: { messageId, sinceAt: new Date(entry.sinceMs).toISOString() } });
  }

  /**
   * The message went to the parent (`overdue`: the Worker did not answer in
   * time; `ended`: the Worker ended with it): `handed_to_parent` on its
   * Worker's timeline, and the parent holds it from now on. No entry (one
   * already answered): the event is still written when `fallback` names the
   * Worker it came from.
   */
  handToParent(agentId: string, messageId: string, reason: "overdue" | "ended", fallback?: { launchId: string; worker: string; sinceMs: number }): void {
    const entry = this.loaded(agentId)?.waiting.find((each) => each.messageId === messageId);
    if (entry?.holder === "parent") return;
    const from = entry ?? fallback;
    if (!from) return;
    if (entry) {
      entry.holder = "parent";
      this.touch(agentId);
    }
    this.append({ agentId, launchId: from.launchId, worker: from.worker, kind: "handed_to_parent", data: { messageId, reason, waitedMs: Math.max(0, this.now() - from.sinceMs) } });
  }

  /**
   * A daemon start: no Worker survived the last run, and what each held went
   * back to its parent (WorkerHost's start hand-back). Every message a Worker
   * held is the parent's now (`handed_to_parent`, `ended`). `agentIds`: of
   * these agents only (#200: one whose leftovers this daemon takes later, at
   * its first launch here); absent: every agent loaded at the start.
   */
  workersGone(agentIds?: Iterable<string>): void {
    for (const agentId of agentIds ? [...agentIds] : [...this.agents.keys()]) {
      const record = this.loaded(agentId);
      if (!record) continue;
      for (const entry of record.waiting.filter((each) => each.holder !== "parent")) this.handToParent(agentId, entry.messageId, "ended");
    }
  }

  /** Answered (or gone): `human_settled` on its Worker's timeline for each that `matches`, and off the list. */
  settle(agentId: string, matches: (entry: WaitingEntry) => boolean, by: "worker" | "parent" | null, how: WorkerEventData<"human_settled">["how"]): WaitingEntry[] {
    const record = this.loaded(agentId);
    if (!record) return [];
    const settled = record.waiting.filter(matches);
    if (settled.length === 0) return [];
    record.waiting = record.waiting.filter((entry) => !settled.includes(entry));
    const now = this.now();
    for (const entry of settled) {
      this.append({ agentId, launchId: entry.launchId, worker: entry.worker, kind: "human_settled", data: { messageId: entry.messageId, by, how, waitedMs: Math.max(0, now - entry.sinceMs) } });
    }
    this.touch(agentId);
    this.armWaitTimer();
    return settled;
  }

  /**
   * The server said waiting messages are gone (`messageIds`, how `deleted`)
   * or the agent is out of their channels (`channelIds`: its removal, leaving,
   * an archive; how `agent_left`): `human_settled` with `by: null`. A channel
   * matches the channel the message was delivered in (a thread's or task
   * conversation's own channel) or that channel's parent.
   */
  settleFromServer(agentId: string, which: { messageIds?: readonly string[]; channelIds?: readonly string[] }, how: "deleted" | "agent_left"): WaitingEntry[] {
    const messageIds = new Set(which.messageIds ?? []);
    const channelIds = new Set(which.channelIds ?? []);
    if (messageIds.size === 0 && channelIds.size === 0) return [];
    return this.settle(agentId, (entry) => messageIds.has(entry.messageId) || (entry.channelId !== undefined && channelIds.has(entry.channelId))
      || (entry.parentChannelId !== undefined && channelIds.has(entry.parentChannelId)), null, how);
  }

  /** The 2-minute mark and the 24-hour end of every waiting message, due now. */
  sweep(): void {
    const now = this.now();
    const afterMs = this.deps.humanWaitingAfterMs ?? WORKER_HUMAN_WAITING_AFTER_MS;
    const expiresMs = this.deps.waitingExpiresMs ?? WORKER_WAITING_EXPIRES_MS;
    for (const [agentId, record] of [...this.agents]) {
      for (const entry of record.waiting.filter((each) => !each.waitingNoted && now - each.sinceMs >= afterMs)) this.noteWaiting(agentId, entry.messageId);
      this.settle(agentId, (entry) => now - entry.sinceMs >= expiresMs, null, "expired_24h");
    }
    this.armWaitTimer();
  }

  /** One timer for the next mark or end due on the waiting list. */
  private armWaitTimer(): void {
    if (this.stopped) return;
    const afterMs = this.deps.humanWaitingAfterMs ?? WORKER_HUMAN_WAITING_AFTER_MS;
    const expiresMs = this.deps.waitingExpiresMs ?? WORKER_WAITING_EXPIRES_MS;
    let due = Number.POSITIVE_INFINITY;
    for (const record of this.agents.values()) {
      for (const entry of record.waiting) due = Math.min(due, entry.waitingNoted ? entry.sinceMs + expiresMs : entry.sinceMs + afterMs);
    }
    if (due === Number.POSITIVE_INFINITY) {
      if (this.waitTimer) clearTimeout(this.waitTimer);
      this.waitTimer = null;
      return;
    }
    if (this.waitTimer && this.waitTimerDueMs <= due) return;
    if (this.waitTimer) clearTimeout(this.waitTimer);
    this.waitTimerDueMs = due;
    // A timer's delay is capped by Node at ~24.8 days; this is at most 24 h.
    this.waitTimer = setTimeout(() => {
      this.waitTimer = null;
      try {
        this.sweep();
      } catch (error) {
        logger.warn(`[Worker] waiting list sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, Math.max(0, due - this.now()));
    this.waitTimer.unref?.();
  }

  // ── Transport ──

  setTransport(transport: WorkerEventTransport | null): void {
    this.transport = transport;
  }

  /**
   * What the connection's `machine:context` said (never a disconnect): a
   * server that does not advertise SERVER_CAPABILITY_WORKER_EVENTS_V1 will
   * never read them, so none is queued from now on (what is queued stays, for a
   * later server that does). The waiting list is kept either way.
   */
  setServerAdvertises(advertises: boolean): void {
    this.serverLacksEvents = !advertises;
  }

  /**
   * The connection's server keeps end reports (SERVER_CAPABILITY_WORKER_END_REPORT):
   * only then does an `ended` carry its `report`, and does `end_report_taken`
   * go (to any other server it is forgotten here unsent: its strict schema
   * would refuse both).
   */
  setServerEndReports(keeps: boolean): void {
    this.serverEndReports = keeps;
  }

  private serverEndReports = false;

  /**
   * The connection's server reads what the daemon saw (SERVER_CAPABILITY_WORKER_OBSERVED_V1): only then does a
   * `no_output` go (to any other server it is forgotten here unsent: its strict schema would refuse it).
   */
  setServerObserved(reads: boolean): void {
    this.serverObserved = reads;
  }

  private serverObserved = false;

  /**
   * #40: the connection's server reads a Worker's name (SERVER_CAPABILITY_WORKER_LABEL_V1): only then does a
   * `handed_out` carry its `label` (any other server's strict schema would refuse the event).
   */
  setServerLabels(reads: boolean): void {
    this.serverLabels = reads;
  }

  private serverLabels = false;

  /**
   * This connection's server reads events (or no longer does: a disconnect).
   * Reading: what is unacked goes again, from the oldest.
   */
  setServerReads(reads: boolean): void {
    this.serverReads = reads;
    if (this.inFlight?.timer) clearTimeout(this.inFlight.timer);
    this.inFlight = null;
    if (reads) this.safely(() => this.sendNext());
  }

  /** The server's `agent:worker:events:ack`: what it kept is forgotten here; the next frame goes. */
  onAck(acks: WorkerEventsAck): void {
    const upTo = new Map<string, number>();
    for (const ack of acks) upTo.set(ack.launchId, Math.max(upTo.get(ack.launchId) ?? 0, ack.upToSeq));
    let removed = 0;
    for (const [agentId, record] of this.agents) {
      const before = record.events.length;
      // Only what was sent: an ack never forgets an event the server cannot have seen.
      record.events = record.events.filter((event) => event.seq > (upTo.get(event.launchId) ?? 0) || event.sent !== true);
      if (record.events.length !== before) {
        removed += before - record.events.length;
        this.touch(agentId);
      }
    }
    this.deps.recordEvent?.("daemon.worker.events_acked", { launch_count: upTo.size, removed_count: removed });
    if (this.inFlight?.timer) clearTimeout(this.inFlight.timer);
    this.inFlight = null;
    this.safely(() => this.sendNext());
  }

  private sendSoon(): void {
    if (!this.serverReads || this.inFlight || this.sendTimer || this.stopped) return;
    this.sendTimer = setTimeout(() => {
      this.sendTimer = null;
      this.safely(() => this.sendNext());
    }, this.deps.sendDelayMs ?? DEFAULT_SEND_DELAY_MS);
    this.sendTimer.unref?.();
  }

  /**
   * The next frame: launches in the order of their oldest unacked event, each
   * launch's events in seq order and whole up to the frame's size, so a frame
   * never has seq N+1 of a launch without N (a clock that stepped back changes
   * nothing: an ack up to N+1 can never forget an N not sent). Each event is
   * checked against its schema; a bad one is dropped and traced. One sent
   * WORKER_EVENT_MAX_SEND_ATTEMPTS times without an ack is dropped too, so a
   * server that never acks a launch cannot hold the others back.
   */
  private sendNext(): void {
    if (!this.serverReads || this.inFlight || !this.transport || this.stopped) return;
    if (this.sendTimer) clearTimeout(this.sendTimer);
    this.sendTimer = null;
    const now = this.now();
    const privacy = this.transport.privacy();
    const maxAttempts = this.deps.maxSendAttempts ?? DEFAULT_MAX_SEND_ATTEMPTS;
    const maxPerFrame = this.deps.maxPerFrame ?? WORKER_EVENTS_MAX_PER_FRAME;
    const byLaunch = new Map<string, StoredWorkerEvent[]>();
    for (const record of this.agents.values()) {
      for (const event of record.events) {
        const key = `${event.agentId}\u0000${event.launchId}`;
        const list = byLaunch.get(key) ?? [];
        list.push(event);
        byLaunch.set(key, list);
      }
    }
    const launches = [...byLaunch.values()].map((list) => list.sort((a, b) => a.seq - b.seq));
    const firstAt = (list: StoredWorkerEvent[]) => Math.min(...list.map((event) => event.atMs));
    launches.sort((a, b) => firstAt(a) - firstAt(b) || (a[0]!.launchId < b[0]!.launchId ? -1 : 1));
    const events: WorkerEvent[] = [];
    const sent: StoredWorkerEvent[] = [];
    for (const list of launches) {
      for (const stored of list) {
        if (events.length >= maxPerFrame) break;
        if ((stored.attempts ?? 0) >= maxAttempts) {
          this.dropEvent(stored, "unacked", "");
          continue;
        }
        let wire: WorkerEvent | null = null;
        let field = "";
        try {
          const parsed = safeParseWorkerEvent({
            agentId: stored.agentId,
            launchId: stored.launchId,
            worker: stored.worker,
            seq: stored.seq,
            at: new Date(stored.atMs).toISOString(),
            ageMs: Math.max(0, Math.round(now - stored.atMs)),
            kind: stored.kind,
            data: stored.data,
          });
          if (parsed.success) wire = parsed.data;
          else field = parsed.error.issues[0]?.path.join(".") ?? "unknown";
        } catch {
          // A date out of range (`toISOString` throws): as malformed.
          field = "at";
        }
        if (!wire) {
          this.dropEvent(stored, "malformed", field);
          continue;
        }
        if (!this.serverObserved && wire.kind === "no_output") {
          this.forget(stored);
          continue;
        }
        if (!this.serverLabels && wire.kind === "handed_out" && "label" in wire.data) {
          const { label: _label, ...data } = wire.data;
          wire = { ...wire, data };
        }
        if (!this.serverEndReports) {
          if (wire.kind === "end_report_taken" || wire.kind === "end_report") {
            this.forget(stored);
            continue;
          }
          if (wire.kind === "ended" && wire.data.report) {
            const { report: _report, ...data } = wire.data;
            wire = { ...wire, data };
          }
        }
        // Privacy mode: an end report goes as its counts only (workerEventForPrivacy).
        events.push(privacy ? workerEventForPrivacy(wire) : wire);
        sent.push(stored);
      }
      if (events.length >= maxPerFrame) break;
    }
    if (events.length === 0) return;
    const flight: { timer: NodeJS.Timeout | null } = { timer: null };
    // The ack wait starts when the frame is on the wire: at once, or when the
    // connection's hold until ready lets it go (#185). A hold that drops it
    // starts it too (the wait's end is the resend). A late call for a frame
    // no longer in flight (a disconnect or an ack since) does nothing.
    const startAckWait = () => {
      if (this.inFlight !== flight || flight.timer || this.stopped) return;
      flight.timer = setTimeout(() => {
        // No ack within the wait: counted against each event (a reconnect's resend is not), then the same again
        // (the server keeps each seq once), until an event's attempts run out.
        this.inFlight = null;
        for (const stored of sent) stored.attempts = (stored.attempts ?? 0) + 1;
        for (const agentId of new Set(sent.map((stored) => stored.agentId))) this.touch(agentId);
        this.safely(() => this.sendNext());
      }, this.deps.ackWaitMs ?? DEFAULT_ACK_WAIT_MS);
      flight.timer.unref?.();
    };
    const result = this.transport.send({ protocolVersion: WORKER_EVENTS_PROTOCOL_VERSION, events }, startAckWait);
    if (!result) return;
    for (const stored of sent) stored.sent = true;
    for (const agentId of new Set(sent.map((stored) => stored.agentId))) this.touch(agentId);
    this.deps.recordEvent?.("daemon.worker.events_sent", { event_count: events.length });
    this.inFlight = flight;
    if (result !== "held") startAckWait();
  }

  /** A send step never throws out to its caller (`machine:context` handling, an ack, a timer). */
  private safely(step: () => void): void {
    try {
      step();
    } catch (error) {
      logger.warn(`[Worker] worker events not sent: ${error instanceof Error ? error.message : String(error)}`);
      this.deps.recordEvent?.("daemon.worker.events_send_failed", { error: error instanceof Error ? error.name : "unknown" }, "error");
    }
  }

  /** An event this server never reads (an `end_report_taken` to an older one): gone, not traced as dropped. */
  private forget(stored: StoredWorkerEvent): void {
    const record = this.loaded(stored.agentId);
    if (record) record.events = record.events.filter((event) => event !== stored);
    this.touch(stored.agentId);
  }

  private dropEvent(stored: StoredWorkerEvent, reason: "malformed" | "unacked", field: string): void {
    const record = this.loaded(stored.agentId);
    if (record) record.events = record.events.filter((event) => event !== stored);
    this.touch(stored.agentId);
    this.deps.recordEvent?.("daemon.worker.event_dropped", {
      agentId: stored.agentId, worker: stored.worker, launchId: stored.launchId, kind: stored.kind, seq: stored.seq, reason,
      ...(reason === "malformed" ? { field } : { attempts: stored.attempts ?? 0 }),
    }, "error");
  }

  // ── Disk ──

  private touch(agentId: string): void {
    this.dirty.add(agentId);
    if (this.writeTimer || this.stopped) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      this.flush();
    }, this.deps.writeDelayMs ?? DEFAULT_WRITE_DELAY_MS);
    this.writeTimer.unref?.();
  }

  /** Writes what changed now (a shutdown, a test). */
  flush(): void {
    if (this.writeTimer) clearTimeout(this.writeTimer);
    this.writeTimer = null;
    const now = this.now();
    for (const agentId of [...this.dirty]) {
      this.dirty.delete(agentId);
      const record = this.loaded(agentId);
      if (!record) continue;
      if (record.dropped > 0) {
        this.deps.recordEvent?.("daemon.worker.events_dropped", { agentId, dropped_count: record.dropped, reason: "queue_full", queued_count: record.events.length }, "error");
        record.dropped = 0;
      }
      // A launch's counter goes once nothing of it waits and it has been quiet a week.
      const live = new Set([...record.events.map((event) => event.launchId), ...record.waiting.map((entry) => entry.launchId)]);
      for (const [launchId, counter] of Object.entries(record.seqs)) {
        if (!live.has(launchId) && now - counter.atMs > SEQ_FORGET_MS) delete record.seqs[launchId];
      }
      try {
        writeAgentStateText(agentStateFile(this.deps.dataDir, agentId, WORKER_EVENTS_FILE), `${JSON.stringify({ v: 1, seqs: record.seqs, events: record.events, waiting: record.waiting })}\n`);
      } catch (error) {
        logger.warn(`[Worker] ${agentId}: worker events not written: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** The daemon stops: written now, no timer left. */
  stop(): void {
    this.flush();
    this.stopped = true;
    for (const timer of [this.sendTimer, this.waitTimer, this.inFlight?.timer]) if (timer) clearTimeout(timer);
    this.sendTimer = null;
    this.waitTimer = null;
    this.inFlight = null;
  }
}

/** The agents with a record (`.agent-state/<agent>/worker-events.json`). */
function listRecords(dataDir: string): string[] {
  const root = path.join(dataDir, AGENT_STATE_DIR_NAME);
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(path.join(root, entry.name, WORKER_EVENTS_FILE)))
      .map((entry) => decodeURIComponent(entry.name));
  } catch {
    return [];
  }
}

/** What a previous run left; anything unreadable or malformed reads as nothing (an event is checked again before it is sent). */
function readRecord(file: string, agentId: string): AgentRecord {
  const empty: AgentRecord = { seqs: {}, events: [], waiting: [], dropped: 0 };
  const text = readPlainSmallFile(file, FILE_MAX_BYTES);
  if (text === null) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== "object") return empty;
  const raw = parsed as { seqs?: unknown; events?: unknown; waiting?: unknown };
  const seqs: AgentRecord["seqs"] = {};
  if (raw.seqs && typeof raw.seqs === "object") {
    for (const [launchId, counter] of Object.entries(raw.seqs as Record<string, unknown>)) {
      const value = counter as { next?: unknown; atMs?: unknown } | null;
      if (value && Number.isSafeInteger(value.next) && (value.next as number) > 0 && isTime(value.atMs)) seqs[launchId] = { next: value.next as number, atMs: value.atMs };
    }
  }
  const events = (Array.isArray(raw.events) ? raw.events : []).filter((event): event is StoredWorkerEvent => {
    const each = event as Partial<StoredWorkerEvent> | null;
    return Boolean(each) && each!.agentId === agentId && typeof each!.launchId === "string" && typeof each!.worker === "string"
      && Number.isSafeInteger(each!.seq) && each!.seq! > 0 && isTime(each!.atMs) && typeof each!.kind === "string" && Boolean(each!.data) && typeof each!.data === "object"
      && (each!.attempts === undefined || (Number.isSafeInteger(each!.attempts) && each!.attempts! >= 0))
      && (each!.sent === undefined || typeof each!.sent === "boolean");
  });
  // A seq is never given twice: the counter is at least past every kept event.
  for (const event of events) {
    if (event.kind === "end_report_taken") continue;
    const counter = seqs[event.launchId];
    if (!counter || counter.next <= event.seq) seqs[event.launchId] = { next: event.seq + 1, atMs: Math.max(counter?.atMs ?? 0, event.atMs) };
  }
  const waiting = (Array.isArray(raw.waiting) ? raw.waiting : []).filter((entry): entry is WaitingEntry => {
    const each = entry as Partial<WaitingEntry> | null;
    return Boolean(each) && each!.agentId === agentId && typeof each!.object === "string" && typeof each!.messageId === "string"
      && isTime(each!.sinceMs) && typeof each!.holder === "string" && typeof each!.launchId === "string" && typeof each!.worker === "string"
      && (each!.alias === undefined || typeof each!.alias === "string")
      && (each!.channelId === undefined || typeof each!.channelId === "string")
      && (each!.parentChannelId === undefined || typeof each!.parentChannelId === "string")
      && (each!.from === undefined || typeof each!.from === "string");
  }).map((entry) => ({ ...entry, waitingNoted: entry.waitingNoted === true }));
  return { seqs, events, waiting, dropped: 0 };
}

/** A time a Date can hold (a record's numbers are not trusted: 1e300 would make `toISOString` throw in a timer). */
function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS;
}
