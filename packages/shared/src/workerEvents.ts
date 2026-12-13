// Worker v1 observability (docs/contracts/worker-events.md): a Worker's
// timeline, as the daemon's WorkerHost records it. The daemon sends
// `agent:worker:events` (batches of numbered events, per Worker launch) to a
// server that says it reads them (SERVER_CAPABILITY_WORKER_EVENTS_V1 in
// `machine:context`); the server answers `agent:worker:events:ack` with the
// highest seq it kept per launch, and the daemon forgets those. Never a
// brief, a message body, a tool's arguments or output, or a working
// directory: no event has a field for them, and every schema is strict.

import { z } from "zod";

import { WORKER_REPORT_KINDS } from "./agentText/workerCli";
import { lazySchema } from "./lazySchema";
import { WORKER_HOLDINGS_MAX } from "./workerHoldings";
import { PROC_STOPPED_BY_PATTERN } from "./procJobs";
import { quoted, systemText, type SystemText } from "./systemText";

export const WORKER_EVENTS_PROTOCOL_VERSION = 1 as const;
/** Events in one `agent:worker:events` frame, at most. */
export const WORKER_EVENTS_MAX_PER_FRAME = 200;
/** Events the daemon keeps unacknowledged per agent; past it the oldest go (and are traced). */
export const WORKER_EVENTS_MAX_QUEUED_PER_AGENT = 5_000;
/** A reported line in an event: one line, at most this many characters (the daemon cuts it). */
export const WORKER_EVENT_TEXT_MAX_CHARS = 200;
/** A Worker's own ending note, as it wrote it (lines kept), at most this many characters. */
export const WORKER_EVENT_NOTE_MAX_CHARS = 2_000;
/** Message ids in one event's list (a turn's inputs, what it sent), at most. */
export const WORKER_EVENT_IDS_MAX = 50;
/** The highest seq an event may carry (Postgres `integer`). */
export const WORKER_EVENT_SEQ_MAX = 2_147_483_647;
/**
 * The one seq an `end_report_taken` carries, on any Computer: past every seq
 * a daemon numbers (they count from 1 per launch), so the Computer the parent
 * is on now never takes a seq the one it moved off still sends (its late
 * `ended`), and a second taken of the launch is a duplicate.
 */
export const WORKER_EVENT_END_REPORT_TAKEN_SEQ = WORKER_EVENT_SEQ_MAX;
/** The oldest an event may be when sent (its `ageMs`); older is malformed (skipped, acked): the server dates by it. */
export const WORKER_EVENT_AGE_MAX_MS = 30 * 24 * 60 * 60_000;
/** A running turn with no runtime event this long is quiet (`quiet`; the next event writes `active`). */
export const WORKER_QUIET_AFTER_MS = 10 * 60_000;
/** A person's message unanswered this long is `human_waiting` (the hand-back's wait). */
export const WORKER_HUMAN_WAITING_AFTER_MS = 2 * 60_000;
/** A person's message nobody answered in this long is settled `expired_24h`. */
export const WORKER_WAITING_EXPIRES_MS = 24 * 60 * 60_000;

/**
 * The daemon sends `agent:worker:events` and the snapshot's observability
 * fields (docs/contracts/worker-events.md). A server reads them only from a
 * connection that advertises this.
 */
export const DAEMON_CAPABILITY_WORKER_EVENTS = "agent:worker-events";
/**
 * The server reads `agent:worker:events` (and answers acks) and accepts the
 * snapshot's observability fields. Its strict snapshot parse drops a whole
 * snapshot carrying a field it does not know, so without this in
 * `machine:context` the daemon sends neither.
 */
export const SERVER_CAPABILITY_WORKER_EVENTS_V1 = "machine:worker-events-v1";
/**
 * Worker observability, what the daemon saw a Worker do (docs/contracts/worker-events.md, "What the daemon saw"):
 * the server accepts a snapshot row's `lastOutputAt`, `outputKind`, `cpuPct`, `rssBytes` and `steps`, the
 * snapshot's top-level `computer`, and the `no_output` event. Without it in `machine:context` the daemon sends
 * none of them (an older server's strict parse would drop the whole snapshot, or skip the event). One capability
 * for all of it (Tenny, 506e2c62); no daemon side: every field is optional, so an older daemon simply sends none.
 */
export const SERVER_CAPABILITY_WORKER_OBSERVED_V1 = "machine:worker-observed-v1";
/**
 * #40 `raft worker start --name`: the server accepts a snapshot row's `label`
 * and a `handed_out` event's `label` (the parent's name for the Worker, shown
 * next to its id to the viewers who see `rule`; display only, never an
 * identifier). Without it in `machine:context` the daemon sends neither (an
 * older server's strict parse would drop the whole snapshot or event).
 */
export const SERVER_CAPABILITY_WORKER_LABEL_V1 = "machine:worker-label-v1";

/**
 * #40: a Worker's name of its parent's (`--name`): lower-case letters, digits,
 * `.`, `_` and `-`, starting with a letter or a digit, at most 24. So it holds
 * no space, quote, line break, `@`, `#` or `:` (it never reads as a
 * conversation and fits a comma list), and needs no quoting in a row.
 */
export const WORKER_LABEL_PATTERN = /^[a-z0-9][a-z0-9._-]{0,23}$/;
/** Names a Worker cannot have: `all` and `parent` (`--all`, `worker:parent`), and anything that reads as an id (`w3`). */
export const WORKER_LABEL_RESERVED = /^(?:all|parent|w[0-9]+)$/;

/** `--name` as given: folded to lower case, then the name, or why it is refused. */
export function parseWorkerLabel(given: string): { ok: true; label: string } | { ok: false; reason: "charset" | "reserved" } {
  const label = given.trim().toLowerCase();
  if (!WORKER_LABEL_PATTERN.test(label)) return { ok: false, reason: "charset" };
  if (WORKER_LABEL_RESERVED.test(label)) return { ok: false, reason: "reserved" };
  return { ok: true, label };
}

/** A label as a reader keeps it: one the pattern takes, else none (an older or odd writer's value is dropped, never shown). */
export function workerLabelOrNull(value: unknown): string | null {
  return typeof value === "string" && WORKER_LABEL_PATTERN.test(value) && !WORKER_LABEL_RESERVED.test(value) ? value : null;
}
/**
 * #40: a label on the wire (a snapshot row's, a `handed_out` event's): the same rule as the CLI and the daemon
 * (`workerLabelOrNull`), so the server never stores a reserved name (`all`, `parent`, an id-lookalike `w9`) for a
 * reader that does not filter (Tenny, b5e7e338).
 */
export const workerLabelSchema = lazySchema("workerLabelSchema", () => z.string().regex(WORKER_LABEL_PATTERN).refine((value) => workerLabelOrNull(value) !== null, { message: "a Worker's name: the pattern, and not all, parent or an id" }));
/**
 * The server keeps a Worker's end report (`ended.report`), reads
 * `end_report_taken`, and hands untaken reports to the parent's next start on
 * any Computer (`agent:start` `workerEndReports`). Without it in
 * `machine:context` the daemon sends neither (an older server's strict schema
 * would drop the event).
 */
export const SERVER_CAPABILITY_WORKER_END_REPORT = "machine:worker-end-report-v1";
/** The daemon reads `agent:start` `workerEndReports` (the server loads them only for such a daemon). */
export const DAEMON_CAPABILITY_WORKER_END_REPORT = "agent:worker-end-report";
/** An end report's text (its item as the parent reads it), at most this many characters. */
export const WORKER_END_REPORT_TEXT_MAX_CHARS = 4_000;
/** Untaken end reports one start carries, at most (the newest). */
export const WORKER_END_REPORTS_MAX_PER_START = 20;

export const WORKER_EVENT_KINDS = [
  "handed_out",
  "delivered",
  "turn_started",
  "turn_ended",
  "reported",
  "quiet",
  "active",
  "human_waiting",
  "handed_to_parent",
  "human_settled",
  "ended",
  /** The parent's runtime took the end item (or the parent read it): the server hands it to no later start. */
  "end_report_taken",
  /**
   * An end item written after its `ended` went (a daemon start, for a Worker a
   * crash or shutdown ended): its report alone, so the server holds it as it
   * holds an `ended.report`. Never a second `ended` (that would post a second
   * ended record).
   */
  "end_report",
  /**
   * #22 (docs/contracts/worker-holdings.md): the Worker took a conversation
   * (a delegate, `full` or `post`) or gave one back. Only to a server with
   * SERVER_CAPABILITY_WORKER_HOLDINGS_V1. A replay is applied once, by its
   * per-launch `seq`; a `delegated` of a holding the server already has, or
   * an `undelegated` of one it does not, changes nothing.
   */
  "delegated",
  "undelegated",
  /**
   * The daemon told the parent that a running turn made no output for its threshold (the no-output notice).
   * Only to a server with SERVER_CAPABILITY_WORKER_OBSERVED_V1.
   */
  "no_output",
] as const;
export type WorkerEventKind = (typeof WORKER_EVENT_KINDS)[number];

/** Why a Worker ended (the daemon's WorkerEndReason). */
export const WORKER_EVENT_END_REASONS = [
  "exited",
  "stopped",
  "parent_restarted",
  "daemon_shutdown",
  "start_failed",
  "done",
  "waiting_on",
  "stopped_by",
  "stopped_by_person",
  "expired",
  "turn_failed",
] as const;
export type WorkerEventEndReason = (typeof WORKER_EVENT_END_REASONS)[number];

/** A Worker's name: `w1`, `w2`, … (as the snapshot's). */
const workerNameSchema = lazySchema("workerEventsWorkerNameSchema", () => z.string().regex(/^w[1-9][0-9]{0,6}$/));
const agentIdSchema = lazySchema("workerEventsAgentIdSchema", () => z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/));
/** A Worker launch id (`worker-w1-<uuid>`, workerLaunchId.ts); bounded, never free text. */
const launchIdSchema = lazySchema("workerEventsLaunchIdSchema", () => z.string().regex(/^worker-[A-Za-z0-9_-]{1,160}$/));
/** A Server message id (a uuid today). */
const messageIdSchema = lazySchema("workerEventsMessageIdSchema", () => z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/));
const isoInstantSchema = lazySchema("workerEventsIsoInstantSchema", () => z.string().datetime({ offset: true }));
const durationSchema = lazySchema("workerEventsDurationSchema", () => z.number().int().nonnegative());
/**
 * Text Postgres can keep in jsonb: no NUL, no lone surrogate (half of a pair a
 * cut split). One event that has either would fail its whole frame's insert.
 */
const STORABLE_TEXT = /^(?:[^\u0000\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])*$/;
const oneLineTextSchema = lazySchema("workerEventsOneLineTextSchema", () => z.string().min(1).max(WORKER_EVENT_TEXT_MAX_CHARS).regex(/^[^\r\n]*$/).regex(STORABLE_TEXT));
/** A conversation as the agent addresses it (`#eng:#7`, `#eng:abcd1234`), as the snapshot's `object`. */
const objectSchema = lazySchema("workerEventsObjectSchema", () => z.string().min(1).max(200).regex(/^\S+$/).regex(STORABLE_TEXT));
/** A tool's name as the runtime reports it (`Bash`, `mcp__raft__send`); never its arguments. */
export const WORKER_TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,63}$/;
const toolSchema = lazySchema("workerEventsToolSchema", () => z.string().regex(WORKER_TOOL_NAME_PATTERN));
const tokensSchema = lazySchema("workerEventsTokensSchema", () => z.strictObject({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cacheRead: z.number().int().nonnegative().optional(),
  cacheWrite: z.number().int().nonnegative().optional(),
}));
export type WorkerEventTokens = z.infer<typeof tokensSchema>;
const idListSchema = lazySchema("workerEventsIdListSchema", () => z.array(messageIdSchema).max(WORKER_EVENT_IDS_MAX));
const countSchema = lazySchema("workerEventsCountSchema", () => z.number().int().nonnegative().max(1_000_000));
const reportTextSchema = lazySchema("workerEventsReportTextSchema", () => z.string().min(1).max(WORKER_END_REPORT_TEXT_MAX_CHARS).regex(STORABLE_TEXT));

/**
 * A Worker's end report (`ended.report`): its end item as the parent reads it
 * (`head`, the Worker's own `quote`, the daemon's `tail`, the row's `summary`)
 * and what it left in git as counts. Under privacy mode (the Computer's or
 * the server's) only `counts` go: no path, branch, sha or text.
 */
export const workerEndReportSchema = lazySchema("workerEndReportSchema", () => z.strictObject({
  head: reportTextSchema.optional(),
  quote: reportTextSchema.optional(),
  tail: reportTextSchema.optional(),
  summary: oneLineTextSchema.optional(),
  counts: z.strictObject({
    /** Repos read. */
    repos: countSchema,
    /** Of them, holding work (unpushed, changed, untracked, or unreadable). */
    reposWithWork: countSchema,
    unpushed: countSchema,
    changed: countSchema,
    untracked: countSchema,
    /** Its working directory was kept (`workers-ended/<name>`). */
    kept: z.boolean(),
    /** The read ran out of time. */
    incomplete: z.boolean(),
  }),
}));
export type WorkerEndReport = z.infer<typeof workerEndReportSchema>;

/**
 * #22: one conversation a Worker holds, as an event or a snapshot row names it
 * (docs/contracts/worker-holdings.md): `full` (delegated, with its kind) or
 * `post` (post-only: any conversation it may post in, which stays the
 * parent's).
 */
export const workerHoldingSchema = lazySchema("workerHoldingSchema", () => z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("full"), object: objectSchema, objectKind: z.enum(["task", "thread"]) }),
  z.strictObject({ mode: z.literal("post"), object: objectSchema }),
]));
export type WorkerHolding = z.infer<typeof workerHoldingSchema>;

/**
 * #22: how a snapshot row or a `handed_out` names what the Worker holds
 * (docs/contracts/worker-holdings.md): the old shape (`object` and
 * `objectKind`), `conversations`, or both. With both, `object` is the list's
 * first full holding (design §9.2); a list without one (a Worker that holds
 * nothing, or only post-only conversations) has no `object`. Null when it
 * is one of these; else what is wrong.
 */
export function workerHoldingsShapeIssue(value: { object?: string; objectKind?: string; conversations?: readonly WorkerHolding[] }): string | null {
  if ((value.object === undefined) !== (value.objectKind === undefined)) return "object and objectKind go together";
  if (value.conversations === undefined) return value.object === undefined ? "object or conversations is required" : null;
  const first = value.conversations.find((holding) => holding.mode === "full");
  if (!first) return value.object === undefined ? null : "object without a full holding in conversations";
  return value.object === first.object && value.objectKind === first.objectKind ? null : "object is not the first full holding in conversations";
}

const holdingsShapeRefinement = (value: Parameters<typeof workerHoldingsShapeIssue>[0], context: z.RefinementCtx) => {
  const issue = workerHoldingsShapeIssue(value);
  if (issue) context.addIssue({ code: "custom", message: issue, path: ["object"] });
};

/** Each kind's `data` (design 12.2), strict. */
export const workerEventDataSchemas = {
  handed_out: lazySchema("workerEventHandedOutSchema", () => z.strictObject({
    /** Its first full holding. #22: absent only with `conversations` (a start with none; workerHoldingsShapeIssue). */
    object: objectSchema.optional(),
    objectKind: z.enum(["task", "thread"]).optional(),
    runtime: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/).optional(),
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/).optional(),
    /** Not in privacy mode. */
    rule: oneLineTextSchema.optional(),
    /** #40 `--name`: display only, never an identifier; not in privacy mode; only to a server with SERVER_CAPABILITY_WORKER_LABEL_V1. */
    label: workerLabelSchema.optional(),
    /** #22: what the start handed it (none or more); only to a server with SERVER_CAPABILITY_WORKER_HOLDINGS_V1. */
    conversations: z.array(workerHoldingSchema).max(WORKER_HOLDINGS_MAX).optional(),
  }).superRefine(holdingsShapeRefinement)),
  delivered: lazySchema("workerEventDeliveredSchema", () => z.strictObject({
    messageId: messageIdSchema,
    sender: z.enum(["human", "agent", "system"]),
    /** How it was routed when the Worker took it: a turn of its own, into the running turn, or behind it. */
    via: z.enum(["new_turn", "steered", "queued"]),
  })),
  turn_started: lazySchema("workerEventTurnStartedSchema", () => z.strictObject({
    turn: z.number().int().positive(),
    inputs: idListSchema,
  })),
  turn_ended: lazySchema("workerEventTurnEndedSchema", () => z.strictObject({
    turn: z.number().int().positive(),
    outcome: z.enum(["completed", "failed", "interrupted"]),
    durationMs: durationSchema,
    toolCalls: z.number().int().nonnegative(),
    sent: idListSchema,
    tokens: tokensSchema.optional(),
  })),
  reported: lazySchema("workerEventReportedSchema", () => z.strictObject({
    reportKind: z.enum(WORKER_REPORT_KINDS),
    /** Not in privacy mode. */
    text: oneLineTextSchema.optional(),
  })),
  quiet: lazySchema("workerEventQuietSchema", () => z.strictObject({
    doing: z.enum(["model", "tool"]),
    /** Not in privacy mode. */
    tool: toolSchema.optional(),
    quietSinceAt: isoInstantSchema,
  })),
  active: lazySchema("workerEventActiveSchema", () => z.strictObject({
    doing: z.enum(["model", "tool"]),
    tool: toolSchema.optional(),
    quietSinceAt: isoInstantSchema,
  })),
  human_waiting: lazySchema("workerEventHumanWaitingSchema", () => z.strictObject({
    messageId: messageIdSchema,
    sinceAt: isoInstantSchema,
  })),
  handed_to_parent: lazySchema("workerEventHandedToParentSchema", () => z.strictObject({
    messageId: messageIdSchema,
    reason: z.enum(["overdue", "ended"]),
    waitedMs: durationSchema,
  })),
  human_settled: lazySchema("workerEventHumanSettledSchema", () => z.strictObject({
    messageId: messageIdSchema,
    by: z.enum(["worker", "parent"]).nullable(),
    how: z.enum(["replied", "reacted", "deleted", "agent_left", "expired_24h"]),
    waitedMs: durationSchema,
  })),
  ended: lazySchema("workerEventEndedSchema", () => z.strictObject({
    reason: z.enum(WORKER_EVENT_END_REASONS),
    /** Who stopped it: the person's handle (a Stop, `--stopped-by`), without `@`. */
    stoppedBy: z.string().regex(PROC_STOPPED_BY_PATTERN).optional(),
    /** `waiting_on`: whom it waits on (`end --waiting-on @x`: `x`); absent when the daemon does not say. */
    waitingOn: z.string().regex(PROC_STOPPED_BY_PATTERN).optional(),
    /** Its own ending note as it wrote it (lines kept), at most WORKER_EVENT_NOTE_MAX_CHARS. */
    note: z.string().min(1).max(WORKER_EVENT_NOTE_MAX_CHARS).regex(STORABLE_TEXT).optional(),
    handedBack: z.number().int().nonnegative(),
    durationMs: durationSchema,
    tokens: tokensSchema.optional(),
    /** Only to a server with SERVER_CAPABILITY_WORKER_END_REPORT. */
    report: workerEndReportSchema.optional(),
  })),
  end_report_taken: lazySchema("workerEventEndReportTakenSchema", () => z.strictObject({})),
  end_report: lazySchema("workerEventEndReportSchema", () => z.strictObject({
    report: workerEndReportSchema,
  })),
  /** #22: the holding it took. */
  delegated: lazySchema("workerEventDelegatedSchema", () => workerHoldingSchema),
  /** #22: the holding it gave back (the rest stay). */
  undelegated: lazySchema("workerEventUndelegatedSchema", () => workerHoldingSchema),
  /**
   * The no-output notice went to the parent. No target, path or Worker text: as `quiet`, what it was doing is
   * `model` / `tool` and the open call's name only (not in privacy mode).
   */
  no_output: lazySchema("workerEventNoOutputSchema", () => z.strictObject({
    /** Since when it made no output: its last output, else its turn's start (or the daemon's restart, if later). */
    sinceAt: isoInstantSchema,
    /** Its runtime's last event of any kind; absent when none was seen. */
    lastActionAt: isoInstantSchema.optional(),
    doing: z.enum(["model", "tool"]).optional(),
    /** Not in privacy mode. */
    tool: toolSchema.optional(),
  })),
} as const;

export type WorkerEventData<K extends WorkerEventKind> = z.infer<(typeof workerEventDataSchemas)[K]>;

function eventSchemaOf<K extends WorkerEventKind>(kind: K) {
  return z.strictObject({
    /** The parent agent. */
    agentId: agentIdSchema,
    /** The Worker's launch id (the X-Agent-Launch-Id on its sends). */
    launchId: launchIdSchema,
    worker: workerNameSchema,
    /** 1, 2, 3 … per launch id; gaps allowed (a dropped event). `end_report_taken`: WORKER_EVENT_END_REPORT_TAKEN_SEQ only. */
    /** Postgres `integer`: at most 2,147,483,647. */
    seq: kind === "end_report_taken" ? z.literal(WORKER_EVENT_END_REPORT_TAKEN_SEQ) : z.number().int().positive().max(WORKER_EVENT_SEQ_MAX),
    /** When it happened, by the daemon's clock (shown only). */
    at: isoInstantSchema,
    /** How long before the frame was sent it happened: the server dates it by its own clock with this. */
    ageMs: z.number().int().nonnegative().max(WORKER_EVENT_AGE_MAX_MS),
    kind: z.literal(kind),
    data: workerEventDataSchemas[kind] as (typeof workerEventDataSchemas)[K],
  });
}

export const workerEventSchema = lazySchema("workerEventSchema", () => z.discriminatedUnion("kind", [
  eventSchemaOf("handed_out"),
  eventSchemaOf("delivered"),
  eventSchemaOf("turn_started"),
  eventSchemaOf("turn_ended"),
  eventSchemaOf("reported"),
  eventSchemaOf("quiet"),
  eventSchemaOf("active"),
  eventSchemaOf("human_waiting"),
  eventSchemaOf("handed_to_parent"),
  eventSchemaOf("human_settled"),
  eventSchemaOf("ended"),
  eventSchemaOf("end_report_taken"),
  eventSchemaOf("end_report"),
  eventSchemaOf("delegated"),
  eventSchemaOf("undelegated"),
  eventSchemaOf("no_output"),
]));
export type WorkerEvent = z.infer<typeof workerEventSchema>;

/**
 * One `agent:worker:events` frame. The server reads each event on its own: one
 * that fails its schema is skipped, never the frame (a well-behaved daemon
 * never sends one; it checks each event before sending).
 */
export const workerEventsFrameSchema = lazySchema("workerEventsFrameSchema", () => z.strictObject({
  protocolVersion: z.literal(WORKER_EVENTS_PROTOCOL_VERSION),
  events: z.array(z.unknown()).max(WORKER_EVENTS_MAX_PER_FRAME),
}));
export interface WorkerEventsFrame {
  protocolVersion: typeof WORKER_EVENTS_PROTOCOL_VERSION;
  events: WorkerEvent[];
}

/** `agent:worker:events:ack`: per launch, the highest seq the server kept (it kept every one up to it, or skipped it as bad). */
export const workerEventsAckSchema = lazySchema("workerEventsAckSchema", () => z.array(z.strictObject({
  launchId: launchIdSchema,
  upToSeq: z.number().int().positive().max(WORKER_EVENT_SEQ_MAX),
})).max(WORKER_EVENTS_MAX_PER_FRAME));
export type WorkerEventsAck = z.infer<typeof workerEventsAckSchema>;

export function safeParseWorkerEvent(value: unknown) {
  return workerEventSchema.safeParse(value);
}

export function safeParseWorkerEventsAck(value: unknown) {
  return workerEventsAckSchema.safeParse(value);
}

/**
 * The event as a privacy-mode Computer or server may send it: no rule, no
 * reported text, no tool name, no ending note. The note is free text the
 * Worker wrote for its parent: nothing has told it the note may be shown to
 * people, so it is dropped too until the ending-note capability
 * (`agent:worker-ending-note`) ships and its standing prompt says so.
 */
export function workerEventForPrivacy(event: WorkerEvent): WorkerEvent {
  switch (event.kind) {
    case "handed_out": {
      const { rule: _rule, label: _label, ...data } = event.data;
      return { ...event, data };
    }
    case "reported": {
      const { text: _text, ...data } = event.data;
      return { ...event, data };
    }
    case "quiet":
    case "active":
    case "no_output": {
      const { tool: _tool, ...data } = event.data;
      return { ...event, data } as WorkerEvent;
    }
    case "ended": {
      const { note: _note, report, ...data } = event.data;
      return { ...event, data: { ...data, ...(report ? { report: workerEndReportCountsOnly(report) } : {}) } };
    }
    case "end_report":
      return { ...event, data: { report: workerEndReportCountsOnly(event.data.report) } };
    default:
      return event;
  }
}

/**
 * One untaken end report an `agent:start` carries (`workerEndReports`): a
 * Worker of the agent ended in the last 7 days, its parent has not taken its
 * end item (no `end_report_taken`), wherever it ran. The daemon adds it to the
 * parent's `worker:<name>` inbox unless an item of that launch is there.
 */
export interface AgentStartWorkerEndReport {
  launchId: string;
  worker: string;
  /**
   * Its object (`#eng:#7`), from its `handed_out`. #22: absent only with
   * `objects` (a Worker that held no conversation at its end).
   */
  object?: string;
  /**
   * #22: every conversation it held at its end, `object` first (empty: none).
   * A server fills it only for a daemon that advertises
   * DAEMON_CAPABILITY_WORKER_HOLDINGS (#22 part 6): that is the signal; an
   * older daemon reads `object`.
   */
  objects?: string[];
  endedAt: string;
  /** Null for a report whose `ended` the server has not (an `end_report` after a crash). */
  reason: WorkerEventEndReason | null;
  report: WorkerEndReport;
}

/** An end report as privacy mode lets it go: its counts, no text. */
export function workerEndReportCountsOnly(report: WorkerEndReport): WorkerEndReport {
  return { counts: report.counts };
}

/** A Worker's ending note as an event carries it: its own words, lines kept, cut at WORKER_EVENT_NOTE_MAX_CHARS; null when blank. */
export function workerEventNote(text: string | null | undefined): string | null {
  const note = storableText(text ?? "").trim();
  if (!note) return null;
  return note.length > WORKER_EVENT_NOTE_MAX_CHARS ? `${cutWhole(note, WORKER_EVENT_NOTE_MAX_CHARS - 1)}…` : note;
}

/** `text` without NUL or a lone surrogate (dropped): what jsonb can keep. */
export function storableText(text: string): string {
  return text.replace(/\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, "");
}

/** At most `units` UTF-16 units of `text`, never half of a surrogate pair (an emoji is kept whole or left out). */
export function cutWhole(text: string, units: number): string {
  const cut = text.slice(0, units);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** `GET /api/agents/:id/workers/recent`: one row per Worker launch of the last 7 days, newest first, of conversations the viewer reads. */
export interface WorkersRecentResponse {
  workers: Array<{
    launchId: string;
    worker: string;
    /** The conversation, as the agent addressed it (`#eng:#7`). */
    object: string;
    objectKind: "task" | "thread";
    /** Server clock. */
    startedAt: string;
    /** Null while it runs (no `ended` received yet). */
    endedAt: string | null;
    reason: WorkerEventEndReason | null;
    handedBack: number | null;
    /** Who stopped it (a person's Stop, `end --stopped-by @x`), by handle; absent otherwise. */
    stoppedBy?: string;
    /** Whom it waits on (`end --waiting-on @x`), by handle; absent otherwise (or from an older daemon). */
    waitingOn?: string;
    /**
     * The first line of its ending note, only from a daemon whose Workers are
     * told the note is public (`agent:worker-ending-note`; the server keeps no
     * other note) and never in privacy mode (the daemon sends none).
     */
    noteFirstLine?: string;
  }>;
}

/** `GET /api/agents/:id/workers/:launchId/timeline`: the launch's events by seq (an `ended` has its `note` only from a daemon with `agent:worker-ending-note`). */
export interface WorkerTimelineResponse {
  launchId: string;
  events: Array<{ seq: number; kind: WorkerEventKind; data: WorkerEvent["data"]; occurredAt: string }>;
}

// ── Step 3b: the ending note in the conversation, the conversation's line, the end of a wait ──

/**
 * The Worker's standing prompt says its ending note is posted in the
 * conversation it handled (#22 part 7: when it has held exactly one,
 * workerEndingNotePromptLineWithoutConversation). Only such a
 * daemon's `ended.note` is posted there, or returned by the reads.
 */
export const DAEMON_CAPABILITY_WORKER_ENDING_NOTE = "agent:worker-ending-note";
/** The daemon reads `agent:worker:waits:end` (a waiting message deleted, the agent out of its channel). */
export const DAEMON_CAPABILITY_WORKER_WAIT_SIGNALS = "agent:worker-wait-signals";

/**
 * #22 (Sage's wording, T22): the ending-note line of every Worker's standing
 * prompt (from part 7, which names no conversation; part 6 had it only for a
 * start without one). The
 * server posts the ending note in a record only for a launch that has held
 * exactly one full conversation, ever (#22 part 5: a conversation's readers
 * may not read the others): with none, or after more than one, only the
 * parent reads it.
 */
export function workerEndingNotePromptLineWithoutConversation(parentHandle: string): string {
  const parent = parentHandle.startsWith("@") ? parentHandle : `@${parentHandle}`;
  return `Your ending note: if you have held exactly one conversation, it is posted there for the people there to read, and it wakes no one. Say what you did and what is still open, and send anything meant only for ${parent} in a report instead. If you have held none, or more than one, only ${parent} reads it. At most ${WORKER_ENDED_RECORD_NOTE_MAX_CHARS} characters.`;
}

/**
 * #22 (a draft for Sage): told to the Worker, with the conversation that makes
 * it two (its delegate notice), before it can write its note: from now on the
 * server posts it in none of them (#22 part 5's rule, as above).
 */
export function workerEndingNoteHeldSeveralLine(parentHandle: string): string {
  const parent = parentHandle.startsWith("@") ? parentHandle : `@${parentHandle}`;
  return `You have now held more than one conversation, so the note you write when you end (raft worker end) is posted in none of them: only ${parent} reads it. Before you end, tell the people in each conversation yourself what you did and what is still open there.`;
}

/** A note in the ended record: at most this many characters before it is cut. */
export const WORKER_ENDED_RECORD_NOTE_MAX_CHARS = 500;

/**
 * Why a Worker ended, as its ended record says it in parentheses (Sage:
 * `done` finished, `waiting_on` paused, anything else stopped, with this).
 */
export function workerEndedRecordReason(reason: WorkerEventEndReason, stoppedBy: string | null, parentHandle: string): string {
  const parent = parentHandle.startsWith("@") ? parentHandle : `@${parentHandle}`;
  switch (reason) {
    case "expired": return "expired";
    case "stopped_by_person":
    case "stopped_by": return stoppedBy ? `stopped by @${stoppedBy}` : "stopped by a person";
    case "stopped": return `stopped by ${parent}`;
    case "parent_restarted": return `${parent} restarted`;
    case "daemon_shutdown": return "the Computer shut down";
    case "start_failed": return "it couldn't start";
    // `done` and `waiting_on` have forms of their own (formatWorkerEndedRecord); never in parentheses.
    case "done":
    case "waiting_on":
    case "exited":
    case "turn_failed": return "it hit an error";
  }
}

/**
 * The note as the record carries it: at most 500 characters, cut at a word
 * boundary, then the cut line naming where the whole note went. The note is
 * the Worker's text, a quoted value of the record (systemText.ts); the cut
 * line is Raft's.
 */
export function workerEndedRecordNote(note: string, parentHandle: string): SystemText {
  const parent = parentHandle.startsWith("@") ? parentHandle : `@${parentHandle}`;
  // Characters as people count them: code points (an emoji is one), never half of a pair.
  const chars = Array.from(storableText(note).trim());
  if (chars.length <= WORKER_ENDED_RECORD_NOTE_MAX_CHARS) return systemText`${quoted("note", chars.join(""))}`;
  const head = chars.slice(0, WORKER_ENDED_RECORD_NOTE_MAX_CHARS).join("");
  // At a word: whole when the next character is a space, else without the word the cut went through
  // (unless that would leave less than half).
  const nextIsSpace = /\s/u.test(chars[WORKER_ENDED_RECORD_NOTE_MAX_CHARS]!);
  const atWord = nextIsSpace ? head : head.replace(/\s+\S*$/u, "");
  const kept = Array.from(atWord).length >= WORKER_ENDED_RECORD_NOTE_MAX_CHARS / 2 ? atWord : head;
  // \u2026, not the character: a tagged template holds only Latin-1 in its source (taggedTemplateLatin1.structure.test.ts).
  return systemText`${quoted("note", kept.trimEnd())}\u2026 (cut at ${WORKER_ENDED_RECORD_NOTE_MAX_CHARS} characters; the full note went to ${parent})`;
}

/**
 * A Worker's ended record in its conversation (Sage, 2026-11-25):
 * `Worker w3 of @Sage finished (ran 47m): <note>` when it was done;
 * `Worker w3 of @Sage paused, waiting on @x (ran 47m): <note>` when it ended
 * waiting on someone (`waiting on someone else` when the daemon does not say
 * who); else `Worker w3 of @Sage stopped (<reason>) after 47m: <note, or "no note">`;
 * ` · N message(s) handed back to @Sage` when it handed any back. `note`
 * null: none to show (none written, or its daemon did not tell the Worker
 * the note is public).
 */
export function formatWorkerEndedRecord(input: {
  worker: string;
  parentHandle: string;
  reason: WorkerEventEndReason;
  stoppedBy: string | null;
  /** `waiting_on`: whom it waits on (a handle, without `@`); null when unknown. */
  waitingOn?: string | null;
  durationMs: number;
  note: string | null;
  handedBack: number;
  formatDuration(ms: number): string;
}): SystemText {
  const parent = input.parentHandle.startsWith("@") ? input.parentHandle : `@${input.parentHandle}`;
  const duration = input.formatDuration(input.durationMs);
  const written = input.note ? workerEndedRecordNote(input.note, parent) : null;
  const note = written && written.content ? written : "no note";
  const head = input.reason === "done"
    ? systemText`Worker ${input.worker} of ${parent} finished (ran ${duration}): ${note}`
    : input.reason === "waiting_on"
      ? systemText`Worker ${input.worker} of ${parent} paused, waiting on ${input.waitingOn ? `@${input.waitingOn}` : "someone else"} (ran ${duration}): ${note}`
      : systemText`Worker ${input.worker} of ${parent} stopped (${workerEndedRecordReason(input.reason, input.stoppedBy, parent)}) after ${duration}: ${note}`;
  const handedBack = input.handedBack > 0 ? ` · ${input.handedBack} ${input.handedBack === 1 ? "message" : "messages"} handed back to ${parent}` : "";
  return systemText`${head}${handedBack}`;
}

/**
 * #22: the record an undelegate leaves in the conversation the Worker gave
 * back (docs/contracts/worker-holdings.md), plain text as the ended record.
 * `heldMs`: since it took the conversation; null when the server doesn't know.
 */
export function formatWorkerUndelegatedRecord(input: { worker: string; parentHandle: string; heldMs: number | null; formatDuration(ms: number): string }): string {
  const parent = input.parentHandle.startsWith("@") ? input.parentHandle : `@${input.parentHandle}`;
  const held = input.heldMs === null ? "" : ` after ${input.formatDuration(input.heldMs)}`;
  return `Worker ${input.worker} of ${parent} handed this conversation back${held}. ${parent} answers here again.`;
}

/** The web's socket event (to the conversation's channel room) and the read's answer: who handles this conversation now. */
export const CONVERSATION_WORKER_STATE_SOCKET_EVENT = "conversation:worker:state";

export const CONVERSATION_WORKER_STATES = ["handling", "stalled", "waiting", "handed_back", "none"] as const;
export type ConversationWorkerStateKind = (typeof CONVERSATION_WORKER_STATES)[number];

/**
 * One conversation's Worker state (design §6): pushed only when it changes;
 * the page counts the time from `sinceAt` / `waitingSinceAt` itself (both by
 * the server's clock). A joint channel's version, for everyone, has no
 * `worker`, `doing` or `tool`; privacy mode has no `doing` or `tool`.
 */
export interface ConversationWorkerState {
  channelId: string;
  parentMessageId?: string;
  taskId?: string;
  agentId: string;
  /** The Worker's name; absent once handed back, and in a joint channel. */
  worker?: string;
  state: ConversationWorkerStateKind;
  /** When the Worker took the conversation (`handling`, `stalled`, `waiting`), or the oldest waiting message arrived (`handed_back`). */
  sinceAt: string;
  /** When the oldest unanswered message of a person arrived (`waiting`, `handed_back`). */
  waitingSinceAt?: string;
  /**
   * Who sent that oldest message, by handle (no `@`): the line's "@alice
   * waiting 3m". Absent when the daemon predates it, and in a joint channel
   * (a sender there may be of another server, which message rows name with
   * its origin; the snapshot's bare handle has none): the web words the line
   * without a name then. Kept in privacy mode: anyone reading the
   * conversation sees who wrote there.
   */
  waitingFrom?: string;
  doing?: "starting" | "model" | "tool" | "idle";
  tool?: string;
  /**
   * In a running turn (in the model or a tool): when its runtime last did
   * anything, by the server's clock. The page counts the silence from it
   * ("in Bash for 12m" where the tool is shown; `stalled` comes at 10 minutes
   * in the model). In the reduced versions too (joint, privacy). Pushed when a
   * silence of a minute or more starts and when it ends, not on every event.
   */
  quietSinceAt?: string;
}

/**
 * `GET /api/conversations/worker-state`: one state per agent whose Worker
 * handles (or whose hand-back waits in) the conversation; none at all when
 * nobody's does. The web keys the line by `agentId` (two agents may each
 * have a Worker there).
 */
export interface ConversationWorkerStateResponse {
  states: ConversationWorkerState[];
}
