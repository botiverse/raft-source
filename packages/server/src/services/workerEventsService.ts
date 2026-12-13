/**
 * Worker v1 observability, the server's half of a Worker's timeline
 * (docs/contracts/worker-events.md): what `agent:worker:events` frames write
 * into `agent_worker_events`, the 7-day prune, and the two reads (an agent's
 * recent Workers, one Worker's timeline).
 *
 * Untrusted input: the frame comes from a daemon. The caller
 * (agentOrchestrator `ingestWorkerEventsFrame`) has checked the connection;
 * this file checks each event's strict schema, that its agent is assigned to
 * this Computer with worker_v1 on (the daemon's `agentId` and `object` are
 * not believed), and resolves the handled conversation itself, keeping it only
 * when the agent can view it now. Every launch in the frame is acked, the
 * refused ones too, so the daemon stops resending them.
 */
import { and, desc, eq, gt, inArray, isNotNull, lt, sql } from "drizzle-orm";
import {
  currentDate,
  safeParseWorkerEvent,
  workerEndReportCountsOnly,
  workerEndReportSchema,
  WORKER_END_REPORTS_MAX_PER_START,
  WORKER_EVENT_END_REASONS,
  type WorkerEventEndReason,
  type AgentStartWorkerEndReport,
  WORKER_EVENT_SEQ_MAX,
  workerEventsFrameSchema,
  asServerId,
  type WorkerEvent,
  type WorkerHolding,
  type WorkerEventsAck,
  type WorkerTimelineResponse,
  type WorkersRecentResponse,
} from "@botiverse/raft-shared";

import { getDb, type DatabaseExecutor } from "../db/index";
import { isPrivacyModeOn } from "../config/privacyMode";
import { agentMigrations, agents as agentsTable, agentWorkerEvents, channels, messages } from "../db/schema";
import { resolveAgentTaskRefConversation } from "../routes/agentWritableTarget";
import * as channelService from "./channelService";
import { canView } from "./visibilityService";

/** Timeline rows are kept this long (by the server's `created_at`). */
export const WORKER_EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_BATCH_SIZE = 1000;
const PRUNE_MAX_BATCHES = 20;

/** The handled conversation, as the rows store it. */
export interface WorkerConversation {
  channelId: string;
  /** A thread's root message; null for a task's conversation. */
  parentMessageId: string | null;
  /** The task; null for a thread. */
  taskId: string | null;
}

/**
 * The conversation a Worker of `agentId` holds, resolved as the agent
 * addresses it (`#eng:#7`, `#eng:abcd1234`): a task's conversation (or its
 * board, before it has one), a thread. Null when it does not resolve.
 */
export async function resolveWorkerConversation(serverId: string, agentId: string, object: string, objectKind: "task" | "thread"): Promise<WorkerConversation | null> {
  try {
    if (objectKind === "task") {
      const found = await resolveAgentTaskRefConversation(serverId, agentId, object, { create: false });
      if (!found || typeof found !== "object") return null;
      return { channelId: found.kind === "conversation" ? found.channelId : found.boardChannelId, parentMessageId: null, taskId: found.taskId };
    }
    const channel = await channelService.resolveChannelByName(serverId, agentId, object);
    if (!channel) return null;
    const [row] = await getDb().select({ parentMessageId: channels.parentMessageId }).from(channels).where(eq(channels.id, channel.channelId)).limit(1);
    return { channelId: channel.channelId, parentMessageId: row?.parentMessageId ?? null, taskId: null };
  } catch {
    return null;
  }
}

/** An agent assigned to the Computer the frame came from, with worker_v1 on for its server. */
export interface WorkerEventsAgent {
  id: string;
  serverId: string;
}

export interface WorkerEventsIngestResult {
  /** Per launch in the frame (refused and skipped ones too), the highest seq it carried. */
  acks: WorkerEventsAck;
  /** Rows written (a resend writes none). */
  stored: number;
  /** Ended records written in the conversation (step 3b). */
  records?: number;
  /** Why an `ended` of this frame got no record. */
  recordSkips?: string[];
  /** Events not written: malformed, of an agent not allowed, already stored, or refused by Postgres as data (acked all the same). */
  skipped: { malformed: number; notAllowed: number; duplicate: number; unstorable: number };
  /** `ended` events taken from the Computer an agent moved off (`movedOff`). */
  movedAccepted?: number;
}

/** #22: the kinds of event that name a launch's holdings: on its timeline (who holds what is the snapshot's record). */
export const WORKER_HOLDING_EVENT_KINDS = ["handed_out", "delegated", "undelegated"] as const;
export type WorkerHoldingEventKind = (typeof WORKER_HOLDING_EVENT_KINDS)[number];

/** #22: one of a launch's events that names holdings, with the conversation the server resolved for its row (null: none the agent could view). */
export interface LaunchHoldingEvent {
  seq: number;
  kind: WorkerHoldingEventKind;
  /** What it names: a `handed_out` what the start handed (its `conversations`, else its `object`; possibly none), the others their one holding. */
  holdings: WorkerHolding[];
  conversation: WorkerConversation | null;
  /** Server clock; null when not known. */
  occurredAtMs: number | null;
}

/** The holdings an event names (#22: a `handed_out` with `conversations` names those, none included). */
export function holdingsOfEvent(kind: WorkerHoldingEventKind, data: unknown): WorkerHolding[] {
  if (kind !== "handed_out") return [data as WorkerHolding];
  const start = data as Extract<WorkerEvent, { kind: "handed_out" }>["data"];
  if (start.conversations) return [...start.conversations];
  return start.object !== undefined && start.objectKind !== undefined ? [{ mode: "full", object: start.object, objectKind: start.objectKind }] : [];
}

/** The launch's start: its first `handed_out` (lowest seq), if any. */
export function launchStart(events: readonly LaunchHoldingEvent[]): LaunchHoldingEvent | null {
  return [...events].sort((a, b) => a.seq - b.seq).find((event) => event.kind === "handed_out") ?? null;
}

/** Its start's first full holding (the `handed_out`'s `object`): the conversation of the launch's other events. */
function startObject(start: LaunchHoldingEvent | null): string | null {
  return start?.holdings.find((holding) => holding.mode === "full")?.object ?? null;
}

/**
 * #22: since when (server clock) the launch had `object` before `beforeSeq`:
 * the latest `delegated` of it, or its start's. Timeline facts only (the
 * undelegate record's "after 12m"); null when its events don't say.
 */
export function heldSinceMs(events: readonly LaunchHoldingEvent[], object: string, beforeSeq: number): number | null {
  const taking = [...events]
    .filter((event) => event.seq < beforeSeq && event.kind !== "undelegated" && event.holdings.some((holding) => holding.mode === "full" && holding.object === object))
    .sort((a, b) => b.seq - a.seq)[0];
  return taking?.occurredAtMs ?? null;
}

/**
 * #22 (Tenny, d8a7b2b0): one full conversation a launch has held at some
 * time, with its channel as its event row stored it (`undefined`: none is
 * stored, so the reader resolves it; `null`: the agent could not view it, so no
 * one reads it).
 */
export interface LaunchHeldConversation {
  object: string;
  objectKind: "task" | "thread";
  channelId?: string | null;
}

/**
 * Every full conversation a launch's events say it has held: its start's
 * (`handed_out`: `object` as stored, the rest of its `conversations`
 * unresolved) and each full `delegated`'s. An `undelegated` takes nothing
 * away: what it held once stays in the union.
 */
export function heldFromEvents(events: ReadonlyArray<{ kind: string; data: unknown; channelId: string | null }>): LaunchHeldConversation[] {
  const out: LaunchHeldConversation[] = [];
  for (const event of events) {
    if (event.kind === "handed_out") {
      const start = event.data as Extract<WorkerEvent, { kind: "handed_out" }>["data"];
      if (start.object !== undefined && start.objectKind !== undefined) out.push({ object: start.object, objectKind: start.objectKind, channelId: event.channelId });
      for (const holding of start.conversations ?? []) if (holding.mode === "full") out.push({ object: holding.object, objectKind: holding.objectKind });
    } else if (event.kind === "delegated") {
      const holding = event.data as WorkerHolding;
      if (holding.mode === "full") out.push({ object: holding.object, objectKind: holding.objectKind, channelId: event.channelId });
    }
  }
  return out;
}

/**
 * The union of what a launch has held: its events' and its record's (the
 * snapshot's current holdings), full ones only, once per object (a stored
 * channel kept over none).
 */
export function heldUnion(...lists: ReadonlyArray<ReadonlyArray<LaunchHeldConversation | WorkerHolding>>): LaunchHeldConversation[] {
  const out = new Map<string, LaunchHeldConversation>();
  for (const list of lists) {
    for (const each of list) {
      if ("mode" in each && each.mode !== "full") continue;
      const entry: LaunchHeldConversation = { object: each.object, objectKind: (each as { objectKind: "task" | "thread" }).objectKind, ...("channelId" in each && each.channelId !== undefined ? { channelId: each.channelId } : {}) };
      const seen = out.get(entry.object);
      if (!seen || (seen.channelId === undefined && entry.channelId !== undefined)) out.set(entry.object, entry);
    }
  }
  return [...out.values()];
}

/**
 * Whether a viewer reads every conversation in `held` (a launch's union):
 * by its stored channel, else by its object as resolved now (`reads*`). A
 * stored null is read by no one. An empty union (a launch that has held no
 * conversation) is read by whoever passed the panel's gate, the caller's
 * check: the parent's owner and admins, as its row.
 */
export function readsEveryHeld(held: readonly LaunchHeldConversation[], readsChannel: (channelId: string) => boolean, readsObject: (object: string) => boolean): boolean {
  return held.every((each) => (each.channelId === undefined ? readsObject(each.object) : each.channelId !== null && readsChannel(each.channelId)));
}

/** The full conversations these launches' events say they have held (one query, the last 7 days), per launch. */
export async function readLaunchesHeld(agentId: string, launchIds: readonly string[], nowMs: number, executor: DatabaseExecutor = getDb()): Promise<Map<string, LaunchHeldConversation[]>> {
  const out = new Map<string, LaunchHeldConversation[]>();
  const ids = [...new Set(launchIds)].slice(0, 200);
  if (ids.length === 0) return out;
  const cutoff = new Date(nowMs - WORKER_EVENT_RETENTION_MS);
  const rows = await executor
    .select({ launchId: agentWorkerEvents.launchId, kind: agentWorkerEvents.kind, data: agentWorkerEvents.data, channelId: agentWorkerEvents.channelId })
    .from(agentWorkerEvents)
    .where(and(eq(agentWorkerEvents.agentId, agentId), inArray(agentWorkerEvents.launchId, ids), inArray(agentWorkerEvents.kind, ["handed_out", "delegated"]), sql`${agentWorkerEvents.createdAt} >= ${cutoff}`))
    .orderBy(agentWorkerEvents.seq)
    .limit(5_000);
  for (const id of ids) out.set(id, heldFromEvents(rows.filter((row) => row.launchId === id)));
  return out;
}

/**
 * #22 (Tenny, d8a7b2b0): free text the Worker wrote (a `reported` progress
 * text, an `ended` note) is only for a viewer who reads every full
 * conversation its launch has held; anyone else gets the event without it.
 * Counts, durations, tool names and message ids stay.
 */
export function timelineEventWithoutWorkerText(event: WorkerTimelineEvent): WorkerTimelineEvent {
  if (event.kind === "reported" && (event.data as { text?: string }).text !== undefined) {
    const { text: _text, ...data } = event.data as Extract<WorkerEvent, { kind: "reported" }>["data"];
    return { ...event, data };
  }
  if (event.kind === "ended" && (event.data as { note?: string }).note !== undefined) {
    const { note: _note, ...data } = event.data as Extract<WorkerEvent, { kind: "ended" }>["data"];
    return { ...event, data };
  }
  return event;
}

/** The launch's stored holding events (handed_out, delegated, undelegated), by seq. */
async function readStoredLaunchHoldings(db: DatabaseExecutor, agentId: string, launchId: string): Promise<LaunchHoldingEvent[]> {
  const rows = await db
    .select({ seq: agentWorkerEvents.seq, kind: agentWorkerEvents.kind, data: agentWorkerEvents.data, channelId: agentWorkerEvents.channelId, parentMessageId: agentWorkerEvents.parentMessageId, taskId: agentWorkerEvents.taskId, occurredAt: agentWorkerEvents.occurredAt })
    .from(agentWorkerEvents)
    .where(and(eq(agentWorkerEvents.agentId, agentId), eq(agentWorkerEvents.launchId, launchId), inArray(agentWorkerEvents.kind, [...WORKER_HOLDING_EVENT_KINDS])))
    .orderBy(agentWorkerEvents.seq)
    // A Worker holds at most 10 at once (WORKER_HOLDINGS_MAX); a launch's history of delegates is bounded far above that.
    .limit(500);
  return rows.map((row) => ({
    seq: row.seq,
    kind: row.kind as WorkerHoldingEventKind,
    holdings: holdingsOfEvent(row.kind as WorkerHoldingEventKind, row.data),
    conversation: row.channelId ? { channelId: row.channelId, parentMessageId: row.parentMessageId, taskId: row.taskId } : null,
    occurredAtMs: row.occurredAt.getTime(),
  }));
}

/** After a move, an agent's old Computer may send this long (from the flip) its Workers' `ended`, nothing else. */
export const WORKER_MOVED_OFF_ENDED_WINDOW_MS = 60 * 60_000;

/**
 * An agent this Computer was the source of a move for, within
 * WORKER_MOVED_OFF_ENDED_WINDOW_MS of the flip: `flippedAt` (the move), and
 * since when the agent was on this Computer (`onSince`: the flip of the move
 * that brought it, null when none is known).
 */
export interface WorkerMovedOffAgent extends WorkerEventsAgent {
  flippedAt: Date;
  onSince: Date | null;
}

/** What an ended record posts (workerEndedRecord.ts WorkerEndedRecordPlan). */
export interface WorkerEndedRecordPlanShape {
  /** The record's quoted spans (workerEndedRecord.ts), carried from the plan to the write. */
  systemParts?: import("@botiverse/raft-shared").StoredSystemTextPart[];
  channelId: string;
  content: string;
  agentId: string;
}

export interface WorkerEventsIngestDeps {
  executor?: DatabaseExecutor;
  /** The handled conversation (resolveWorkerConversation by default). */
  resolveConversation?(serverId: string, agentId: string, object: string, objectKind: "task" | "thread"): Promise<WorkerConversation | null>;
  /** Whether the agent can view the channel now (visibilityService.canView by default). */
  agentCanView?(agent: WorkerEventsAgent, channelId: string): Promise<boolean>;
  /**
   * The frame's daemon advertised DAEMON_CAPABILITY_WORKER_ENDING_NOTE: its
   * Workers are told their note is public. Otherwise the note is not stored.
   */
  endingNote?: boolean;
  /** This server's privacy mode (isPrivacyModeOn by default): no note is stored, whatever the daemon sent, and an end report keeps its counts only. */
  privacy?: boolean;
  /**
   * The agents among `agentIds` (not assigned to this Computer, with an
   * `ended` in the frame) this Computer moved away within the last hour.
   * Only their Workers' `ended` is taken, once per launch, for a launch this
   * Computer started before the move (its `handed_out` stored while the agent
   * was here). Absent: none is.
   */
  movedOff?(agentIds: readonly string[]): Promise<ReadonlyMap<string, WorkerMovedOffAgent>>;
  /**
   * Step 3b, the ended record (workerEndedRecord.ts): what to post for an
   * `ended` (or why nothing), the row in the event's transaction, and its
   * publication after the commit. Absent: timeline only.
   */
  endedRecord?: {
    /** Called once per full conversation the launch held at its end (#22), once with null when it held none. */
    plan(input: { agent: WorkerEventsAgent; event: Extract<WorkerEvent, { kind: "ended" }>; conversation: WorkerConversation | null; endingNote: boolean }): Promise<WorkerEndedRecordPlanShape | string>;
    /** #22: the record an `undelegated` of a full holding leaves in that conversation (`heldMs`: since its `delegated`, when known). Absent: timeline only. */
    planUndelegated?(input: { agent: WorkerEventsAgent; event: Extract<WorkerEvent, { kind: "undelegated" }>; conversation: WorkerConversation | null; heldMs: number | null }): Promise<WorkerEndedRecordPlanShape | string>;
    write(tx: DatabaseExecutor, plan: WorkerEndedRecordPlanShape): Promise<{ id: string }>;
    publish(plan: WorkerEndedRecordPlanShape, message: { id: string }): Promise<void>;
  };
  /** #22: a launch's stored holding events (the table by default); a seam for tests. */
  storedHoldings?(agentId: string, launchId: string): Promise<LaunchHoldingEvent[]>;
  /**
   * #22: the server's record of what a launch holds, replaced from each
   * snapshot (docs/contracts/worker-holdings.md, "After a gap"): what its end
   * leaves records in. Null (or absent): no snapshot named it; its start's
   * holdings are used.
   */
  holdingsRecord?(agentId: string, launchId: string): Promise<WorkerHolding[] | null>;
}

async function defaultAgentCanView(agent: WorkerEventsAgent, channelId: string): Promise<boolean> {
  const [visible] = await canView({ type: "agent", id: agent.id, serverId: asServerId(agent.serverId) }, [{ kind: "conversation", channelId }]);
  return visible === true;
}

/** A Postgres data exception (SQLSTATE class 22: a value it cannot keep), as opposed to a write that could succeed later. */
function isDataError(error: unknown): boolean {
  for (let current: unknown = error; current && typeof current === "object"; current = (current as { cause?: unknown }).cause) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^22/.test(code)) return true;
  }
  return false;
}

/** A launch id and seq read off a raw event that failed its schema, so it is acked too (only when both look right). */
function launchSeqOf(raw: unknown): { launchId: string; seq: number } | null {
  if (!raw || typeof raw !== "object") return null;
  const { launchId, seq } = raw as { launchId?: unknown; seq?: unknown };
  if (typeof launchId !== "string" || !/^worker-[A-Za-z0-9_-]{1,160}$/.test(launchId)) return null;
  // Past a Postgres integer it cannot be acked either (the daemon's ack schema refuses it, and the whole ack with it).
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1 || seq > WORKER_EVENT_SEQ_MAX) return null;
  return { launchId, seq };
}

/**
 * One `agent:worker:events` frame. Null: not a frame at all (nothing to ack).
 * `receivedAtMs`: this server's clock; an event happened `ageMs` before it.
 */
export async function ingestWorkerEvents(
  frame: unknown,
  allowed: ReadonlyMap<string, WorkerEventsAgent>,
  receivedAtMs: number,
  deps: WorkerEventsIngestDeps = {},
): Promise<WorkerEventsIngestResult | null> {
  const parsedFrame = workerEventsFrameSchema.safeParse(frame);
  if (!parsedFrame.success) return null;
  const db = deps.executor ?? getDb();
  const resolve = deps.resolveConversation ?? resolveWorkerConversation;
  const agentCanView = deps.agentCanView ?? defaultAgentCanView;
  const upTo = new Map<string, number>();
  const ack = (launchId: string, seq: number) => upTo.set(launchId, Math.max(upTo.get(launchId) ?? 0, seq));
  const skipped = { malformed: 0, notAllowed: 0, duplicate: 0, unstorable: 0 };
  const privacy = deps.privacy ?? isPrivacyModeOn();
  const valid: WorkerEvent[] = [];
  // The agent each kept event is of: assigned here, or moved off with its `ended` taken.
  const agents = new Map<string, WorkerEventsAgent>(allowed);
  const movedCandidates: Array<Extract<WorkerEvent, { kind: "ended" }>> = [];
  for (const raw of parsedFrame.data.events) {
    const parsed = safeParseWorkerEvent(raw);
    if (!parsed.success) {
      skipped.malformed += 1;
      const ids = launchSeqOf(raw);
      if (ids) ack(ids.launchId, ids.seq);
      continue;
    }
    ack(parsed.data.launchId, parsed.data.seq);
    const event = endedForServer(parsed.data, { endingNote: deps.endingNote === true, privacy });
    if (!allowed.has(event.agentId)) {
      // Of an agent moved off this Computer: only its `ended` may be taken (checked below), nothing else.
      if (event.kind === "ended" && deps.movedOff) movedCandidates.push(event);
      else skipped.notAllowed += 1;
      continue;
    }
    valid.push(event);
  }
  let movedAccepted = 0;
  if (movedCandidates.length > 0) {
    const moved = await deps.movedOff!([...new Set(movedCandidates.map((event) => event.agentId))]);
    const takenLaunches = new Set<string>();
    for (const event of movedCandidates) {
      const agent = moved.get(event.agentId);
      const key = `${event.agentId}\u0000${event.launchId}`;
      const accepted = agent !== undefined
        && receivedAtMs - agent.flippedAt.getTime() <= WORKER_MOVED_OFF_ENDED_WINDOW_MS
        && !takenLaunches.has(key)
        && await movedOffEndedAccepted(db, agent, event);
      if (!accepted) {
        skipped.notAllowed += 1;
        continue;
      }
      takenLaunches.add(key);
      agents.set(event.agentId, { id: agent.id, serverId: agent.serverId });
      valid.push(event);
      movedAccepted += 1;
    }
  }
  // #22: each launch's holding events (stored, then this frame's by seq), for its timeline: each row's conversation,
  // resolved once. A handed_out as before (the launch's first is its conversation, a later one gets it too; one
  // that names no full holding, none); a delegated / undelegated from its own holding. Every other event is of
  // the launch's start. Who holds what is not built from them: that is the snapshot's record (holdingsRecord).
  const keyOf = (event: WorkerEvent) => `${event.agentId}\u0000${event.launchId}`;
  const holdingsOf = new Map<string, LaunchHoldingEvent[]>();
  const readStored = deps.storedHoldings ?? ((agentId: string, launchId: string) => readStoredLaunchHoldings(db, agentId, launchId));
  const resolveViewable = async (agent: WorkerEventsAgent, object: string, objectKind: "task" | "thread") => {
    // The daemon's `object` names it; the server resolves it and keeps it only if the agent can view it now.
    const found = await resolve(agent.serverId, agent.id, object, objectKind);
    return found && await agentCanView(agent, found.channelId) ? found : null;
  };
  /** How a holding is resolved: a post-only one is any conversation it may post in, by name as a channel or thread. */
  const kindOf = (holding: WorkerHolding): "task" | "thread" => (holding.mode === "full" ? holding.objectKind : "thread");
  for (const event of valid) {
    const key = keyOf(event);
    if (holdingsOf.has(key)) continue;
    const agent = agents.get(event.agentId)!;
    const holdings = await readStored(event.agentId, event.launchId);
    const storedSeqs = new Set(holdings.map((each) => each.seq));
    const named = valid
      .filter((each) => keyOf(each) === key && (WORKER_HOLDING_EVENT_KINDS as readonly string[]).includes(each.kind) && !storedSeqs.has(each.seq))
      .sort((a, b) => a.seq - b.seq);
    for (const each of named) {
      const kind = each.kind as WorkerHoldingEventKind;
      const eventHoldings = holdingsOfEvent(kind, each.data);
      let conversation: WorkerConversation | null;
      if (kind === "handed_out") {
        const first = launchStart(holdings);
        const object = each.kind === "handed_out" ? each.data.object : undefined;
        const objectKind = each.kind === "handed_out" ? each.data.objectKind : undefined;
        conversation = first ? first.conversation : object !== undefined && objectKind !== undefined ? await resolveViewable(agent, object, objectKind) : null;
      } else {
        conversation = await resolveViewable(agent, eventHoldings[0]!.object, kindOf(eventHoldings[0]!));
      }
      holdings.push({ seq: each.seq, kind, holdings: eventHoldings, conversation, occurredAtMs: receivedAtMs - each.ageMs });
    }
    holdingsOf.set(key, holdings);
  }
  /** The conversation an event's row is of: a delegated / undelegated its own, any other the launch's start's. */
  const conversationOf = (event: WorkerEvent): WorkerConversation | null => {
    const holdings = holdingsOf.get(keyOf(event)) ?? [];
    if (event.kind === "delegated" || event.kind === "undelegated") return holdings.find((each) => each.seq === event.seq)?.conversation ?? null;
    return launchStart(holdings)?.conversation ?? null;
  };
  let stored = 0;
  const rowOf = (event: WorkerEvent) => {
    const conversation = conversationOf(event);
    return {
        serverId: agents.get(event.agentId)!.serverId,
        agentId: event.agentId,
        launchId: event.launchId,
        worker: event.worker,
        seq: event.seq,
        channelId: conversation?.channelId ?? null,
        parentMessageId: conversation?.parentMessageId ?? null,
        taskId: conversation?.taskId ?? null,
        kind: event.kind,
        data: event.data,
      occurredAt: new Date(receivedAtMs - event.ageMs),
    };
  };
  const insert = async (events: readonly WorkerEvent[]) => (await db.insert(agentWorkerEvents).values(events.map(rowOf)).onConflictDoNothing().returning({ id: agentWorkerEvents.id })).length;
  // An `ended` (or an `undelegated`, #22) with records: its row and its records in one transaction; a row
  // already stored (a resend) writes no record.
  const records: Array<{ plan: WorkerEndedRecordPlanShape; message: { id: string } }> = [];
  const recordSkips: string[] = [];
  const plain: WorkerEvent[] = [];
  const conversationKey = (conversation: WorkerConversation | null) => (conversation ? `${conversation.channelId}\u0000${conversation.parentMessageId ?? ""}\u0000${conversation.taskId ?? ""}` : "");
  /** The records an event leaves (or why none), one per conversation. */
  const plansOf = async (event: WorkerEvent): Promise<Array<WorkerEndedRecordPlanShape | string> | null> => {
    const recordDeps = deps.endedRecord;
    if (!recordDeps) return null;
    const agent = agents.get(event.agentId)!;
    if (event.kind === "ended") {
      // #22: one in each full conversation it held at its end, by the server's record (replaced from each snapshot);
      // without one (no snapshot named the launch), its start's. Today's daemons: the one it was handed out.
      const holdings = holdingsOf.get(keyOf(event)) ?? [];
      const start = launchStart(holdings);
      const record = deps.holdingsRecord ? await deps.holdingsRecord(event.agentId, event.launchId) : null;
      const fulls = (record ?? start?.holdings ?? []).filter((each): each is Extract<WorkerHolding, { mode: "full" }> => each.mode === "full");
      const conversations = new Map<string, WorkerConversation | null>();
      for (const holding of fulls) {
        // Its start's conversation as its rows have it; any other resolved now, as the agent can view it now.
        const conversation = holding.object === startObject(start) ? start!.conversation : await resolveViewable(agent, holding.object, holding.objectKind);
        conversations.set(conversationKey(conversation), conversation);
      }
      // Tenny (d8a7b2b0): its note is the Worker's own words; a conversation's readers may not read the others it
      // held, so a launch that has held more than one posts its records without it.
      const held = heldUnion(record ?? [], ...holdings.map((each) => (each.kind === "undelegated" ? [] : each.holdings)));
      const endingNote = deps.endingNote === true && held.length <= 1;
      const plans: Array<WorkerEndedRecordPlanShape | string> = [];
      for (const conversation of fulls.length > 0 ? conversations.values() : [null]) plans.push(await recordDeps.plan({ agent, event, conversation, endingNote }));
      return plans;
    }
    if (event.kind === "undelegated" && event.data.mode === "full" && recordDeps.planUndelegated) {
      const holdings = holdingsOf.get(keyOf(event)) ?? [];
      const own = holdings.find((each) => each.seq === event.seq);
      const since = heldSinceMs(holdings, event.data.object, event.seq);
      const heldMs = since !== null && own?.occurredAtMs != null ? Math.max(0, own.occurredAtMs - since) : null;
      return [await recordDeps.planUndelegated({ agent, event, conversation: own?.conversation ?? null, heldMs })];
    }
    return null;
  };
  for (const event of valid) {
    const plans = await plansOf(event);
    if (!plans) {
      plain.push(event);
      continue;
    }
    const writable = plans.filter((plan): plan is WorkerEndedRecordPlanShape => typeof plan !== "string");
    for (const plan of plans) if (typeof plan === "string") recordSkips.push(plan);
    if (writable.length === 0) {
      plain.push(event);
      continue;
    }
    const record = deps.endedRecord!;
    let written: Array<{ id: string }> | null;
    try {
      written = await (deps.executor ?? getDb()).transaction(async (tx) => {
        const [row] = await tx.insert(agentWorkerEvents).values(rowOf(event)).onConflictDoNothing().returning({ id: agentWorkerEvents.id });
        if (!row) return null;
        const messages: Array<{ id: string }> = [];
        for (const plan of writable) messages.push(await record.write(tx, plan));
        return messages;
      });
    } catch (error) {
      if (!isDataError(error)) throw error;
      // The record (or the row with it) is data Postgres will not keep: the row alone, as any event; acked either way.
      recordSkips.push("unstorable");
      plain.push(event);
      continue;
    }
    if (written) {
      stored += 1;
      written.forEach((message, index) => records.push({ plan: writable[index]!, message }));
    } else {
      skipped.duplicate += 1;
      recordSkips.push("duplicate");
    }
  }
  for (const { plan, message } of records) {
    try {
      await deps.endedRecord!.publish(plan, message);
    } catch {
      // Stored: the conversation shows it on its next read.
    }
  }
  if (plain.length > 0) {
    let plainStored = 0;
    try {
      plainStored = await insert(plain);
    } catch (error) {
      if (!isDataError(error)) throw error;
      // One event Postgres will not keep (its schema let it through): the rest are kept, it is skipped and acked.
      for (const event of plain) {
        try {
          plainStored += await insert([event]);
        } catch (each) {
          if (!isDataError(each)) throw each;
          skipped.unstorable += 1;
        }
      }
    }
    stored += plainStored;
    skipped.duplicate += plain.length - plainStored - skipped.unstorable;
  }
  return { acks: [...upTo].map(([launchId, upToSeq]) => ({ launchId, upToSeq })), stored, skipped, records: records.length, recordSkips, ...(movedAccepted > 0 ? { movedAccepted } : {}) };
}

/**
 * An `ended` as the server keeps it: no note the Worker was not told is
 * public (its daemon predates the ending-note capability), none under this
 * server's privacy mode, whose end report also keeps its counts only.
 */
function endedForServer(event: WorkerEvent, options: { endingNote: boolean; privacy: boolean }): WorkerEvent {
  if (event.kind === "end_report") return options.privacy ? { ...event, data: { report: workerEndReportCountsOnly(event.data.report) } } : event;
  if (event.kind !== "ended") return event;
  let data = event.data;
  if ((!options.endingNote || options.privacy) && data.note !== undefined) data = (({ note: _note, ...rest }) => rest)(data);
  if (options.privacy && data.report) data = { ...data, report: workerEndReportCountsOnly(data.report) };
  return data === event.data ? event : { ...event, data };
}

/**
 * A moved-off agent's `ended` is taken only for a launch its old Computer
 * started before the move (its `handed_out` stored while the agent was there:
 * after `onSince`, before the flip) and only once (no `ended` of that launch
 * stored yet).
 */
async function movedOffEndedAccepted(db: DatabaseExecutor, agent: WorkerMovedOffAgent, event: Extract<WorkerEvent, { kind: "ended" }>): Promise<boolean> {
  const [handedOut] = await db
    .select({ createdAt: agentWorkerEvents.createdAt })
    .from(agentWorkerEvents)
    .where(and(eq(agentWorkerEvents.agentId, event.agentId), eq(agentWorkerEvents.launchId, event.launchId), eq(agentWorkerEvents.kind, "handed_out")))
    .orderBy(agentWorkerEvents.seq)
    .limit(1);
  if (!handedOut || handedOut.createdAt.getTime() >= agent.flippedAt.getTime()) return false;
  if (agent.onSince && handedOut.createdAt.getTime() < agent.onSince.getTime()) return false;
  const [ended] = await db
    .select({ id: agentWorkerEvents.id })
    .from(agentWorkerEvents)
    .where(and(eq(agentWorkerEvents.agentId, event.agentId), eq(agentWorkerEvents.launchId, event.launchId), eq(agentWorkerEvents.kind, "ended")))
    .limit(1);
  return !ended;
}

/** Hourly maintenance: rows older than 7 days (server time), in bounded batches. */
export async function pruneAgentWorkerEvents(opts: { now?: Date; batchSize?: number; maxBatches?: number; executor?: DatabaseExecutor } = {}): Promise<number> {
  const db = opts.executor ?? getDb();
  const cutoff = new Date((opts.now ?? currentDate()).getTime() - WORKER_EVENT_RETENTION_MS);
  const batchSize = opts.batchSize ?? PRUNE_BATCH_SIZE;
  let total = 0;
  for (let batch = 0; batch < (opts.maxBatches ?? PRUNE_MAX_BATCHES); batch += 1) {
    const old = db.select({ id: agentWorkerEvents.id }).from(agentWorkerEvents).where(lt(agentWorkerEvents.createdAt, cutoff)).orderBy(agentWorkerEvents.createdAt).limit(batchSize);
    const deleted = await db.delete(agentWorkerEvents).where(sql`${agentWorkerEvents.id} IN (${old})`).returning({ id: agentWorkerEvents.id });
    total += deleted.length;
    if (deleted.length < batchSize) break;
  }
  return total;
}

/** One Worker of the agent's last 7 days, as `GET /api/agents/:id/workers/recent` lists it. */
export type RecentWorker = WorkersRecentResponse["workers"][number];
/** A timeline row as `GET /api/agents/:id/workers/:launchId/timeline` returns it. */
export type WorkerTimelineEvent = WorkerTimelineResponse["events"][number];

/** The agent's launches of the last 7 days (newest first) and the channel each is in (null: readable by no one). */
/** The rows the recent list reads: each launch's starts and ends of the last 7 days, newest first (exported for its plan's test). */
export function recentLaunchRowsQuery(agentId: string, nowMs: number, executor: DatabaseExecutor = getDb()) {
  const cutoff = new Date(nowMs - WORKER_EVENT_RETENTION_MS);
  return executor
    .select({
      launchId: agentWorkerEvents.launchId,
      worker: agentWorkerEvents.worker,
      seq: agentWorkerEvents.seq,
      kind: agentWorkerEvents.kind,
      data: agentWorkerEvents.data,
      channelId: agentWorkerEvents.channelId,
      occurredAt: agentWorkerEvents.occurredAt,
    })
    .from(agentWorkerEvents)
    // The kinds as literals, as the partial index idx_agent_worker_events_agent_bounds names them (a bound
    // parameter would not match its predicate): only each launch's starts and ends are read.
    .where(and(eq(agentWorkerEvents.agentId, agentId), sql`${agentWorkerEvents.createdAt} >= ${cutoff}`, sql`${agentWorkerEvents.kind} IN ('handed_out', 'ended')`))
    .orderBy(desc(agentWorkerEvents.createdAt))
    .limit(2_000);
}

export async function listRecentWorkerLaunches(agentId: string, nowMs: number, executor: DatabaseExecutor = getDb()): Promise<Array<RecentWorker & { channelId: string | null }>> {
  const rows = await recentLaunchRowsQuery(agentId, nowMs, executor);
  const byLaunch = new Map<string, { handedOut?: (typeof rows)[number]; ended?: (typeof rows)[number] }>();
  for (const row of rows) {
    const entry = byLaunch.get(row.launchId) ?? {};
    // The launch's first handed_out (lowest seq) and its first ended.
    if (row.kind === "handed_out") { if (!entry.handedOut || row.seq < entry.handedOut.seq) entry.handedOut = row; }
    else if (!entry.ended || row.seq < entry.ended.seq) entry.ended = row;
    byLaunch.set(row.launchId, entry);
  }
  const out: Array<RecentWorker & { channelId: string | null }> = [];
  for (const [launchId, { handedOut, ended }] of byLaunch) {
    // A launch without its handed_out (pruned, or never received) names no conversation: left out.
    if (!handedOut) continue;
    const start = handedOut.data as Extract<WorkerEvent, { kind: "handed_out" }>["data"];
    // #22: a start with no conversation names none either (part 5 lists it by its holdings).
    if (start.object === undefined || start.objectKind === undefined) continue;
    const end = ended ? ended.data as Extract<WorkerEvent, { kind: "ended" }>["data"] : null;
    out.push({
      launchId,
      worker: handedOut.worker,
      object: start.object,
      objectKind: start.objectKind,
      startedAt: handedOut.occurredAt.toISOString(),
      endedAt: ended ? ended.occurredAt.toISOString() : null,
      reason: end?.reason ?? null,
      handedBack: end?.handedBack ?? null,
      // Handles only (the event schema's pattern), as the end carried them.
      ...(end?.stoppedBy ? { stoppedBy: end.stoppedBy } : {}),
      ...(end?.waitingOn ? { waitingOn: end.waitingOn } : {}),
      // Stored only from a daemon whose Workers are told it is public (ingestWorkerEvents).
      ...(end?.note?.split("\n").map((line) => line.trim()).find(Boolean) ? { noteFirstLine: end.note.split("\n").map((line) => line.trim()).find(Boolean)! } : {}),
      channelId: handedOut.channelId,
    });
  }
  return out.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

/**
 * An event's data as people read it: a report keeps its text only for a
 * progress line (the one the Workers panel already shows). Every other
 * report (`needs_decision`, `needs_parent`, `out_of_scope`, `delivered`,
 * `heads_up` #39, and any kind not named here, #31 Tenny) is the Worker's word to its parent:
 * stored as it came, never read out (`needs_parent` for good, Sage). An `ended` keeps its note: the server stores one only from a
 * daemon whose Workers are told it is public (ingestWorkerEvents).
 */
function dataForReaders(kind: WorkerEvent["kind"], data: WorkerEvent["data"]): WorkerEvent["data"] {
  // An end report is the parent agent's (its paths, branches, the item it reads): never shown to people.
  if (kind === "ended" && (data as Extract<WorkerEvent, { kind: "ended" }>["data"]).report) {
    const { report: _report, ...rest } = data as Extract<WorkerEvent, { kind: "ended" }>["data"];
    return rest;
  }
  if (kind !== "reported") return data;
  const report = data as Extract<WorkerEvent, { kind: "reported" }>["data"];
  if (report.reportKind === "progress" || report.text === undefined) return data;
  const { text: _text, ...rest } = report;
  return rest;
}

/**
 * A timeline row with what a viewer must read to see it: its conversation's
 * channel, or (`parentOnly`) nothing more than the panel's gate: an event of a
 * launch started with no conversation, which no conversation's access covers
 * (#22: the parent's owner and admins, as its live row).
 */
export type WorkerTimelineRow = WorkerTimelineEvent & { channelId: string | null; parentOnly?: true };

/**
 * One launch's events by seq, and its channel (null: no such launch, or
 * readable by no one). Each event carries what it is shown under
 * (`timelineForViewer`): a `delegated` / `undelegated` its own conversation's
 * (#22), any other the launch's (its first `handed_out`'s), or, for a launch
 * whose `handed_out` names no full holding (started with none), the parent's.
 */
export async function readWorkerTimeline(agentId: string, launchId: string, nowMs: number = Date.now(), executor: DatabaseExecutor = getDb()): Promise<{ channelId: string | null; events: WorkerTimelineRow[] } | null> {
  // The last 7 days by the server's clock, whatever the prune has reached.
  const cutoff = new Date(nowMs - WORKER_EVENT_RETENTION_MS);
  const rows = await executor
    .select({ seq: agentWorkerEvents.seq, kind: agentWorkerEvents.kind, data: agentWorkerEvents.data, channelId: agentWorkerEvents.channelId, occurredAt: agentWorkerEvents.occurredAt })
    .from(agentWorkerEvents)
    .where(and(eq(agentWorkerEvents.agentId, agentId), eq(agentWorkerEvents.launchId, launchId), sql`${agentWorkerEvents.createdAt} >= ${cutoff}`, sql`${agentWorkerEvents.kind} NOT IN ('end_report_taken', 'end_report')`))
    .orderBy(agentWorkerEvents.seq)
    .limit(5_000);
  if (rows.length === 0) return null;
  const isHolding = (kind: string) => kind === "delegated" || kind === "undelegated";
  const start = rows.find((row) => row.kind === "handed_out");
  const startedEmpty = start !== undefined && (start.data as Extract<WorkerEvent, { kind: "handed_out" }>["data"]).object === undefined;
  // Every other row of a launch carries its first handed_out's resolution.
  const channelId = (start ?? rows.find((row) => !isHolding(row.kind)) ?? rows[0])!.channelId;
  return {
    channelId,
    events: rows.map((row) => ({
      seq: row.seq,
      kind: row.kind,
      data: dataForReaders(row.kind, row.data),
      occurredAt: row.occurredAt.toISOString(),
      channelId: isHolding(row.kind) ? row.channelId : channelId,
      ...(!isHolding(row.kind) && startedEmpty ? { parentOnly: true as const } : {}),
    })),
  };
}

/** #22: the conversations a timeline's `handed_out` events name (what a start handed), to check per viewer. */
export function timelineStartObjects(events: readonly WorkerTimelineRow[]): Array<{ object: string; objectKind: "task" | "thread" }> {
  const out = new Map<string, { object: string; objectKind: "task" | "thread" }>();
  for (const event of events) {
    if (event.kind !== "handed_out") continue;
    for (const holding of (event.data as Extract<WorkerEvent, { kind: "handed_out" }>["data"]).conversations ?? []) {
      if (!out.has(holding.object)) out.set(holding.object, { object: holding.object, objectKind: holding.mode === "full" ? holding.objectKind : "thread" });
    }
  }
  return [...out.values()];
}

/**
 * #22: every object the timeline read resolves for the viewer: what its
 * starts handed (`timelineStartObjects`), and each conversation of its union
 * (events and `record`) with no stored channel.
 */
export function timelineHeldObjects(events: readonly WorkerTimelineRow[], record: readonly WorkerHolding[] | null = null): Array<{ object: string; objectKind: "task" | "thread" }> {
  const out = new Map(timelineStartObjects(events).map((each) => [each.object, each]));
  for (const each of heldUnion(heldFromEvents(events), record ?? [])) if (each.channelId === undefined && !out.has(each.object)) out.set(each.object, { object: each.object, objectKind: each.objectKind });
  return [...out.values()];
}

/**
 * #22 (Tenny, d8a7b2b0): the recent list as a viewer reads it: each launch
 * only for a reader of its conversation (`readsChannel`, as before), its
 * ending note's first line only for a reader of every full conversation it
 * has held (`held`: by its events; `records`: its record, when kept).
 */
export function recentForViewer(
  launches: ReadonlyArray<RecentWorker & { channelId: string | null }>,
  held: ReadonlyMap<string, readonly LaunchHeldConversation[]>,
  records: ReadonlyMap<string, readonly WorkerHolding[] | null>,
  readsChannel: (channelId: string) => boolean,
  readsObject: (object: string) => boolean,
): RecentWorker[] {
  return launches
    .filter((launch) => launch.channelId !== null && readsChannel(launch.channelId))
    .map(({ channelId: _channelId, ...launch }) => {
      if (launch.noteFirstLine === undefined) return launch;
      if (readsEveryHeld(heldUnion(held.get(launch.launchId) ?? [], records.get(launch.launchId) ?? []), readsChannel, readsObject)) return launch;
      const { noteFirstLine: _note, ...rest } = launch;
      return rest;
    });
}

/**
 * #22: the timeline as a viewer reads it: only the events of conversations
 * they read (`readable`: channel ids) and the launch's own if it started with
 * none (`parentOnly`: the route's gate is its check), without the channels;
 * a `handed_out`'s `conversations` only those they read (`readsObject`).
 * Null when nothing is left (the route's 404: nothing says whether the launch
 * exists). A launch of one conversation (today's daemons) is all or nothing,
 * as before.
 */
export function timelineForViewer(events: readonly WorkerTimelineRow[], readable: ReadonlySet<string>, readsObject: (object: string) => boolean = () => false, record: readonly WorkerHolding[] | null = null): WorkerTimelineEvent[] | null {
  // Tenny (d8a7b2b0): the Worker's own words only for a reader of every full conversation the launch has held, by
  // its events and its record (`record`, the snapshot's current holdings); a launch of one conversation: its readers.
  const readsAll = readsEveryHeld(heldUnion(heldFromEvents(events), record ?? []), (channelId) => readable.has(channelId), readsObject);
  const shown = events
    .filter((event) => event.parentOnly === true || (event.channelId !== null && readable.has(event.channelId)))
    .map(({ channelId: _channelId, parentOnly: _parentOnly, ...event }) => {
      if (event.kind !== "handed_out") return event;
      const data = event.data as Extract<WorkerEvent, { kind: "handed_out" }>["data"];
      return data.conversations ? { ...event, data: { ...data, conversations: data.conversations.filter((holding) => readsObject(holding.object)) } } : event;
    })
    .map((event) => (readsAll ? event : timelineEventWithoutWorkerText(event)));
  return shown.length > 0 ? shown : null;
}

/** The agents of a message's conversation and of that conversation's parent channel (who may hold a wait on it). */
export async function agentsOfMessageConversation(messageId: string, executor: DatabaseExecutor = getDb()): Promise<string[]> {
  // One query: the agents of the message's channel and of that channel's parent.
  const rows = await executor.execute<{ id: string }>(sql`
    SELECT DISTINCT ca.agent_id::text AS id
    FROM messages m JOIN channels c ON c.id = m.channel_id
    JOIN channel_agents ca ON ca.channel_id = c.id OR ca.channel_id = c.parent_channel_id
    WHERE m.id = ${messageId}::uuid
    ORDER BY id
    LIMIT 500`);
  return rows.rows.map((row) => row.id);
}

/**
 * The agents that may hold a conversation of this channel: its members, the
 * members of its sub-conversations (task conversations), and the agents
 * following its threads (an agent may follow a thread of a channel it is not
 * in). At most 500.
 */
export async function agentsOfChannelTree(channelId: string, executor: DatabaseExecutor = getDb()): Promise<string[]> {
  const rows = await executor.execute<{ id: string }>(sql`
    SELECT ca.agent_id::text AS id FROM channel_agents ca WHERE ca.channel_id = ${channelId}::uuid
    UNION SELECT ca.agent_id::text FROM channel_agents ca JOIN channels c ON c.id = ca.channel_id WHERE c.parent_channel_id = ${channelId}::uuid
    UNION SELECT f.follower_id::text FROM thread_follows f JOIN channels t ON t.id = f.thread_channel_id
      WHERE f.follower_type = 'agent' AND t.parent_channel_id = ${channelId}::uuid
    ORDER BY id
    LIMIT 500`);
  return rows.rows.map((row) => row.id);
}

/**
 * #22 (docs/contracts/worker-holdings.md, "End report"): the full
 * conversations a launch held at its end, in the order it took them: its
 * record (replaced from each snapshot, kept 2 hours) when it is still kept,
 * else its events replayed up to `beforeSeq` (its start's holdings, each
 * full `delegated` added, each `undelegated` taken out). The replay is only
 * this fallback: an end report is read at the parent's next start, maybe days
 * later, past the record.
 */
export function heldAtEnd(events: readonly LaunchHoldingEvent[], record: readonly WorkerHolding[] | null, beforeSeq: number): string[] {
  const fulls = (holdings: readonly WorkerHolding[]) => holdings.flatMap((holding) => (holding.mode === "full" ? [holding.object] : []));
  if (record) return [...new Set(fulls(record))];
  const held: string[] = [];
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    if (event.seq >= beforeSeq) break;
    for (const object of fulls(event.holdings)) {
      const at = held.indexOf(object);
      if (event.kind === "undelegated") { if (at >= 0) held.splice(at, 1); }
      else if (at < 0) held.push(object);
    }
  }
  return held;
}

/** One untaken end report's row, as `listUntakenWorkerEndReports` reads it. */
export interface UntakenEndReportRow {
  launchId: string;
  worker: string;
  seq: number;
  kind: string;
  data: unknown;
  occurredAt: Date;
  /** Its first `handed_out`'s `object`; null when that names none, or there is no `handed_out`. */
  object: string | null;
  /** It has a `handed_out` (a launch this server saw start). */
  started: boolean;
  endedReason: string | null;
}

/**
 * The report a start carries for this row, or null. `held` (#22, B.3):
 * null for a daemon without DAEMON_CAPABILITY_WORKER_HOLDINGS, which gets
 * today's report (`object`, no `objects`; none for a launch whose start named
 * no conversation, which its reader would skip); for a daemon with it, what
 * the launch held at its end (`heldAtEnd`), as `objects`, and `object` its
 * first (absent when it held none: a Worker started with none, or that gave
 * everything back).
 */
export function workerEndReportOf(row: UntakenEndReportRow, held: readonly string[] | null): AgentStartWorkerEndReport | null {
  const data = row.data as { report?: unknown; reason?: unknown };
  const report = workerEndReportSchema.safeParse(data.report);
  if (!report.success) return null;
  // No handed_out stored (pruned, or a launch from before worker_v1): nothing says what it was, as before.
  if (held === null ? !row.object : !row.object && !row.started) return null;
  const reason = row.kind === "ended" ? data.reason : row.endedReason;
  const object = held === null ? row.object! : held[0];
  return {
    launchId: row.launchId,
    worker: row.worker,
    ...(object !== undefined ? { object } : {}),
    ...(held !== null ? { objects: [...held] } : {}),
    endedAt: row.occurredAt.toISOString(),
    reason: typeof reason === "string" && (WORKER_EVENT_END_REASONS as readonly string[]).includes(reason) ? reason as WorkerEventEndReason : null,
    report: report.data,
  };
}

/** #22: how `listUntakenWorkerEndReports` reads a launch's holdings, for a daemon with DAEMON_CAPABILITY_WORKER_HOLDINGS. */
export interface WorkerEndReportHoldings {
  /** The launch's record (workersCacheService readWorkerHoldingsRecord); null when not kept. */
  record(launchId: string): Promise<readonly WorkerHolding[] | null>;
  /** Its stored holding events (the table by default). */
  storedHoldings?(launchId: string): Promise<LaunchHoldingEvent[]>;
}

/**
 * The agent's Worker end reports its parent has not taken (no
 * `end_report_taken` of the launch), of the last 7 days, newest first, one
 * per launch, at most WORKER_END_REPORTS_MAX_PER_START: what its next
 * `agent:start` carries, on whichever Computer.
 */
export async function listUntakenWorkerEndReports(agentId: string, nowMs: number, executor: DatabaseExecutor = getDb(), holdings?: WorkerEndReportHoldings): Promise<AgentStartWorkerEndReport[]> {
  const cutoff = new Date(nowMs - WORKER_EVENT_RETENTION_MS);
  // The outer row's columns, qualified by hand: drizzle leaves a select list's columns unqualified, which inside
  // a subquery would name the subquery's own table.
  const outerAgent = sql.raw(`"agent_worker_events"."agent_id"`);
  const outerLaunch = sql.raw(`"agent_worker_events"."launch_id"`);
  const taken = sql`EXISTS (SELECT 1 FROM ${agentWorkerEvents} t WHERE t.agent_id = ${outerAgent} AND t.launch_id = ${outerLaunch} AND t.kind = 'end_report_taken')`;
  const rows = await executor
    .select({
      launchId: agentWorkerEvents.launchId,
      worker: agentWorkerEvents.worker,
      seq: agentWorkerEvents.seq,
      data: agentWorkerEvents.data,
      occurredAt: agentWorkerEvents.occurredAt,
      object: sql<string | null>`(SELECT h.data ->> 'object' FROM ${agentWorkerEvents} h WHERE h.agent_id = ${outerAgent} AND h.launch_id = ${outerLaunch} AND h.kind = 'handed_out' ORDER BY h.seq LIMIT 1)`,
      // #22: a start that named no conversation still has its handed_out.
      started: sql<boolean>`EXISTS (SELECT 1 FROM ${agentWorkerEvents} s WHERE s.agent_id = ${outerAgent} AND s.launch_id = ${outerLaunch} AND s.kind = 'handed_out')`,
      // An `end_report` (a daemon start's item after a crash or shutdown) has no reason of its own: its `ended`'s, if any.
      endedReason: sql<string | null>`(SELECT r.data ->> 'reason' FROM ${agentWorkerEvents} r WHERE r.agent_id = ${outerAgent} AND r.launch_id = ${outerLaunch} AND r.kind = 'ended' ORDER BY r.seq LIMIT 1)`,
      kind: agentWorkerEvents.kind,
    })
    .from(agentWorkerEvents)
    .where(and(
      eq(agentWorkerEvents.agentId, agentId),
      inArray(agentWorkerEvents.kind, ["ended", "end_report"]),
      sql`${agentWorkerEvents.createdAt} >= ${cutoff}`,
      sql`${agentWorkerEvents.data} -> 'report' IS NOT NULL`,
      sql`NOT ${taken}`,
    ))
    .orderBy(desc(agentWorkerEvents.createdAt), desc(agentWorkerEvents.seq))
    .limit(WORKER_END_REPORTS_MAX_PER_START * 2);
  const reports: AgentStartWorkerEndReport[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.launchId) || reports.length >= WORKER_END_REPORTS_MAX_PER_START) continue;
    seen.add(row.launchId);
    // The newest row of the launch: a daemon start's `end_report` is newer than the `ended` it follows.
    let held: string[] | null = null;
    if (holdings) {
      const events = await (holdings.storedHoldings ?? ((launchId: string) => readStoredLaunchHoldings(executor, agentId, launchId)))(row.launchId);
      held = heldAtEnd(events, await holdings.record(row.launchId), row.seq);
    }
    const report = workerEndReportOf({ ...row, started: row.started === true }, held);
    if (report) reports.push(report);
  }
  return reports;
}

/**
 * Of `agentIds`, the agents `machineId` was the source of a move for whose
 * flip is at most WORKER_MOVED_OFF_ENDED_WINDOW_MS old and that are not on
 * `machineId` now: the latest such move each (`flippedAt`), and the flip of
 * the move that last brought it to `machineId` before that (`onSince`).
 */
export async function loadWorkerMovedOffAgents(machineId: string, agentIds: readonly string[], nowMs: number, executor: DatabaseExecutor = getDb()): Promise<Map<string, WorkerMovedOffAgent>> {
  const moved = new Map<string, WorkerMovedOffAgent>();
  if (agentIds.length === 0) return moved;
  const since = new Date(nowMs - WORKER_MOVED_OFF_ENDED_WINDOW_MS);
  const rows = await executor
    .select({ agentId: agentMigrations.agentId, serverId: agentMigrations.serverId, flippedAt: agentMigrations.flippedAt })
    .from(agentMigrations)
    .innerJoin(agentsTable, eq(agentsTable.id, agentMigrations.agentId))
    .where(and(
      inArray(agentMigrations.agentId, [...agentIds].slice(0, 200)),
      eq(agentMigrations.sourceMachineId, machineId),
      isNotNull(agentMigrations.flippedAt),
      gt(agentMigrations.flippedAt, since),
      // On another Computer now (or none): never one that is back here.
      sql`${agentsTable.machineId} IS DISTINCT FROM ${machineId}::uuid`,
    ))
    .orderBy(desc(agentMigrations.flippedAt));
  for (const row of rows) {
    if (moved.has(row.agentId) || !row.flippedAt) continue;
    const [arrival] = await executor
      .select({ flippedAt: agentMigrations.flippedAt })
      .from(agentMigrations)
      .where(and(eq(agentMigrations.agentId, row.agentId), eq(agentMigrations.targetMachineId, machineId), isNotNull(agentMigrations.flippedAt), lt(agentMigrations.flippedAt, row.flippedAt)))
      .orderBy(desc(agentMigrations.flippedAt))
      .limit(1);
    moved.set(row.agentId, { id: row.agentId, serverId: row.serverId, flippedAt: row.flippedAt, onSince: arrival?.flippedAt ?? null });
  }
  return moved;
}
