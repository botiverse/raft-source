// Worker v1: a parent agent's Workers as people see them in the agent page's
// Workers panel (docs/contracts/worker-snapshot.md). The daemon sends
// `machine:workers:snapshot` (every live Worker of every agent it runs); the
// server re-validates it, keeps only agents assigned to that Computer, caps it
// and keeps it for 15 minutes; the web reads it per agent. A Worker's brief,
// working directory, pid and messages never cross this boundary: the snapshot
// has no field for them, and the schema is strict, so a payload that carries
// one is dropped whole.

import { z } from "zod";

import { lazySchema } from "./lazySchema";
import { PROC_STOPPED_BY_PATTERN } from "./procJobs";
import { cutWhole, SERVER_CAPABILITY_WORKER_OBSERVED_V1, storableText, WORKER_TOOL_NAME_PATTERN, workerLabelSchema, workerHoldingSchema, workerHoldingsShapeIssue, type WorkerHolding } from "./workerEvents";
import { SERVER_CAPABILITY_WORKER_HOLDINGS_V1, WORKER_HOLDINGS_MAX } from "./workerHoldings";

export const WORKERS_SNAPSHOT_PROTOCOL_VERSION = 1 as const;

/**
 * Workers of one agent the server keeps from a snapshot (`capWorkersSnapshotRows`). Nothing on the Computer limits
 * how many Workers an agent runs, and a parent running 20–30 at once is ordinary: at 10, the panel showed w1–w10 of
 * an agent's 23 and nothing said the rest were cut. Every row past this is dropped, so it stays well
 * above what an agent runs; the read says how many were dropped (`omitted`).
 */
export const WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT = 50;
/** Workers of one Computer the server keeps from a snapshot (several agents' Workers; under WORKERS_SNAPSHOT_MAX_WIRE_ROWS). */
export const WORKERS_SNAPSHOT_MAX_ROWS_PER_MACHINE = 200;
/** A snapshot with more rows than this is not read at all (a well-behaved daemon sends far fewer). */
export const WORKERS_SNAPSHOT_MAX_WIRE_ROWS = 500;
/** A rule, a progress line or a task title in a row: one line, at most this many characters (the daemon cuts it). */
export const WORKERS_SNAPSHOT_TEXT_MAX_CHARS = 200;

/**
 * While any Worker lives, the daemon sends a snapshot at least this often
 * (its heartbeat: the panel can tell live from stale). With none, every
 * WORKERS_SNAPSHOT_IDLE_INTERVAL_MS. A change sends one within
 * WORKERS_SNAPSHOT_CHANGE_DELAY_MS (an upper bound: a burst sends one).
 */
export const WORKERS_SNAPSHOT_LIVE_INTERVAL_MS = 15_000;
export const WORKERS_SNAPSHOT_IDLE_INTERVAL_MS = 5 * 60 * 1_000;
export const WORKERS_SNAPSHOT_CHANGE_DELAY_MS = 2_000;
/** A snapshot the server received longer ago than this is stale: the panel says how old it is, and a Stop is refused. */
export const WORKERS_SNAPSHOT_STALE_MS = 30_000;

/**
 * The daemon offers a person's Stop of one Worker (`agent:worker:stop`,
 * answered by `agent:worker:stop:result`). Without it the server answers the
 * web `computer_upgrade_required` instead of sending the request.
 */
export const DAEMON_CAPABILITY_WORKER_STOP = "agent:worker-stop";

/** How a person's Stop of one Worker ended on the Computer: `not_found` also for one that had already ended (a Stop is idempotent). */
export const WORKER_STOP_OUTCOMES = ["stopped", "not_found"] as const;
export type WorkerStopOutcome = (typeof WORKER_STOP_OUTCOMES)[number];

/** A person's handle as the stop names it (`stoppedBy`), as a proc job's stop does. */
export const WORKER_STOPPED_BY_PATTERN = PROC_STOPPED_BY_PATTERN;
/** A Worker's name: `w1`, `w2`, … */
export const WORKER_NAME_PATTERN = /^w[1-9][0-9]{0,6}$/;

/** An agent id as the daemon names it (a uuid today); bounded, never free text. */
const workersAgentIdSchema = lazySchema("workersAgentIdSchema", () => z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/));
const isoInstantSchema = lazySchema("workersIsoInstantSchema", () => z.string().datetime({ offset: true }));
const oneLineTextSchema = lazySchema("workersOneLineTextSchema", () => z.string().min(1).max(WORKERS_SNAPSHOT_TEXT_MAX_CHARS).regex(/^[^\r\n]*$/));

/** A row's `steps`, at most (the daemon's ring: WORKER_OBSERVED_STEPS_MAX). */
export const WORKERS_SNAPSHOT_STEPS_MAX = 5;
/** What a Worker's last output was (docs/contracts/worker-events.md, "What the daemon saw"). */
/** A row's `noOutputAfterMs`, at most (`--no-output-after`'s limit, WORKER_MAX_EXPIRES_MS). */
export const WORKERS_NO_OUTPUT_AFTER_MAX_MS = 24 * 3_600_000;
export const WORKER_OUTPUT_KINDS = ["commit", "files", "message", "task"] as const;
export type WorkerOutputKindWire = (typeof WORKER_OUTPUT_KINDS)[number];
/**
 * One step: a tool call's name (as the row's `tool`: WORKER_TOOL_NAME_PATTERN) and when it started. Never a target
 * (a path, a command): the strict schema refuses one, so a row carrying `target` is not kept.
 */
const workersStepSchema = lazySchema("workersStepSchema", () => z.strictObject({
  tool: z.string().regex(WORKER_TOOL_NAME_PATTERN),
  at: isoInstantSchema,
}));

export const workersSnapshotRowSchema = lazySchema("workersSnapshotRowSchema", () => z.strictObject({
  /** The parent agent. */
  agentId: workersAgentIdSchema,
  worker: z.string().regex(WORKER_NAME_PATTERN),
  /**
   * The conversation it holds (#22: its first full holding), as the agent
   * addresses it: `#eng:#7` (a task conversation), `#eng:abcd1234` (a
   * thread). #22: absent only with `conversations`, for a Worker that holds
   * no full conversation (workerHoldingsShapeIssue); a daemon sends such a
   * row only to a server with SERVER_CAPABILITY_WORKER_HOLDINGS_V1.
   */
  object: z.string().min(1).max(200).regex(/^\S+$/).optional(),
  objectKind: z.enum(["task", "thread"]).optional(),
  /** A task conversation's title; absent for a thread, and in privacy mode. */
  taskTitle: oneLineTextSchema.nullable().optional(),
  /** The runtime it runs on (today always its parent's), e.g. `claude`. */
  runtime: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/).nullable().optional(),
  /** The runtime-native model id it was launched with (its parent's, or the one `raft worker start --model` chose), e.g. `claude-opus-5-5`; absent when the launch named none. */
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/).nullable().optional(),
  /** The rule it was handed out by (`raft worker start --rule`), cut to one line; absent when none, and in privacy mode. */
  rule: oneLineTextSchema.nullable().optional(),
  /**
   * #40 `raft worker start --name`: its parent's name for it, shown next to
   * its id (`w3 reviewer`); display only, never an identifier. Absent when
   * none, in privacy mode, and to a server without
   * SERVER_CAPABILITY_WORKER_LABEL_V1. Read by the same viewers as `rule`.
   */
  label: workerLabelSchema.optional(),
  /** When it took the conversation. */
  since: isoInstantSchema,
  /** `starting` until its first input was taken. */
  state: z.enum(["starting", "running"]),
  /** Its latest progress line (`raft worker report --kind progress`), cut to one line, and when it came; absent when none, and in privacy mode. */
  progress: z.strictObject({ text: oneLineTextSchema, at: isoInstantSchema }).nullable().optional(),
  // Observability (docs/contracts/worker-events.md): sent only to a server with SERVER_CAPABILITY_WORKER_EVENTS_V1
  // (an older server's strict parse would drop the whole snapshot).
  /** Its launch id: the key of its timeline (`agent:worker:events`). */
  launchId: z.string().regex(/^worker-[A-Za-z0-9_-]{1,160}$/).optional(),
  /** When its running turn started; absent when no turn runs. */
  turnStartedAt: isoInstantSchema.optional(),
  /** When its runtime last did anything (text, a tool call's start or end, usage); absent before the first. */
  lastEventAt: isoInstantSchema.optional(),
  /** `model`: a turn runs and no tool call is open; `tool`: one is (`tool` names it). */
  doing: z.enum(["starting", "model", "tool", "idle"]).optional(),
  /** The open tool call's name (`Bash`), never its arguments; absent in privacy mode. */
  tool: z.string().regex(WORKER_TOOL_NAME_PATTERN).optional(),
  /** Messages it took that no turn has had yet. */
  queued: z.number().int().nonnegative().optional(),
  /** Since when the oldest person's message it holds unanswered has waited. */
  oldestWaitingAt: isoInstantSchema.optional(),
  /**
   * #22 (docs/contracts/worker-holdings.md): every conversation it holds, in
   * the order it took them, full and post-only; `object` / `objectKind` stay
   * its first full holding, for an older reader. Only to a server with
   * SERVER_CAPABILITY_WORKER_HOLDINGS_V1.
   */
  conversations: z.array(workerHoldingSchema).max(WORKER_HOLDINGS_MAX).optional(),
  // What the daemon saw it do (docs/contracts/worker-events.md, "What the daemon saw"): only to a server with
  // SERVER_CAPABILITY_WORKER_OBSERVED_V1. Each is optional both ways; absent means "not observed", never "no output".
  /** When the daemon last saw it make output (a commit, changed files, a post, a task status change); absent when none was seen. */
  lastOutputAt: isoInstantSchema.optional(),
  /** What that output was; with `lastOutputAt` only. */
  outputKind: z.enum(WORKER_OUTPUT_KINDS).optional(),
  /** Its runtime's processes' CPU, % of one core (over 100 on several), at the last sample of its running turn; absent when not read. */
  cpuPct: z.number().int().nonnegative().max(100_000).optional(),
  /** Their resident memory, bytes, at the same sample. */
  rssBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  /** Its last tool calls, newest first: names only (absent in privacy mode, as `tool`). */
  steps: z.array(workersStepSchema).max(WORKERS_SNAPSHOT_STEPS_MAX).optional(),
  /**
   * Its no-output notice's threshold (`--no-output-after`, 20 min by default; 0: off), so a reader can tell when
   * `noOutputForMs` passed it. At most 24 h (the flag's limit). Absent: not known (no mark), never "off".
   */
  noOutputAfterMs: z.number().int().nonnegative().max(WORKERS_NO_OUTPUT_AFTER_MAX_MS).optional(),
}).superRefine((row, context) => {
  const issue = workerHoldingsShapeIssue(row);
  if (issue) context.addIssue({ code: "custom", message: issue, path: ["object"] });
}));
/** A row as it crosses the wire: #22, `object` may be absent (with `conversations`). */
export type WorkersSnapshotWireRow = z.infer<typeof workersSnapshotRowSchema>;
/** A row with a conversation (`object`): what the server keeps and the web reads (`workersSnapshotRowsWithObject`). */
export type WorkersSnapshotRow = WorkersSnapshotWireRow & { object: string; objectKind: "task" | "thread" };

/** The rows that name a conversation (`object`): the server keeps only these until #22 part 5 shows a Worker that holds none. */
export function workersSnapshotRowsWithObject(rows: readonly WorkersSnapshotWireRow[]): WorkersSnapshotRow[] {
  return rows.filter((row): row is WorkersSnapshotRow => row.object !== undefined && row.objectKind !== undefined);
}

/** At most this many waiting messages per agent in a snapshot (the daemon sends the oldest). */
export const WORKERS_SNAPSHOT_WAITING_MAX_PER_AGENT = 10;

export const workersSnapshotWaitingSchema = lazySchema("workersSnapshotWaitingSchema", () => z.strictObject({
  agentId: workersAgentIdSchema,
  /** The conversation, as a row's `object`. */
  object: z.string().min(1).max(200).regex(/^\S+$/),
  messageId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  /** When it arrived (the wait runs from there). */
  sinceAt: isoInstantSchema,
  /** Who has it now: the Worker (`w1`) or, once handed back, the parent. */
  holder: z.union([z.string().regex(WORKER_NAME_PATTERN), z.literal("parent")]),
  /** The launch of the Worker it was given to: its timeline gets the answer. */
  launchId: z.string().regex(/^worker-[A-Za-z0-9_-]{1,160}$/),
  /** The person who sent it, by handle (no `@`); absent from older daemons. Anyone who reads the conversation sees it. */
  from: z.string().regex(PROC_STOPPED_BY_PATTERN).optional(),
}));
export type WorkersSnapshotWaiting = z.infer<typeof workersSnapshotWaitingSchema>;

export const workersSnapshotSchema = lazySchema("workersSnapshotSchema", () => z.strictObject({
  protocolVersion: z.literal(WORKERS_SNAPSHOT_PROTOCOL_VERSION),
  /** When the daemon took it (the daemon's clock; the server judges freshness by its own receive time). */
  reportedAt: isoInstantSchema,
  workers: z.array(workersSnapshotRowSchema).max(WORKERS_SNAPSHOT_MAX_WIRE_ROWS),
  /**
   * People's messages waiting for an answer, per agent (at most
   * WORKERS_SNAPSHOT_WAITING_MAX_PER_AGENT, oldest first), whether a Worker or
   * the parent holds them: one handed back stays here until someone answers
   * it. Only to a server with SERVER_CAPABILITY_WORKER_EVENTS_V1.
   */
  waiting: z.array(workersSnapshotWaitingSchema).max(WORKERS_SNAPSHOT_MAX_WIRE_ROWS).optional(),
  /**
   * The Computer the Workers run on: its cores and its 1-minute load (absent on Windows). Only to a server with
   * SERVER_CAPABILITY_WORKER_OBSERVED_V1; the read returns it only to a viewer who may see Computers.
   */
  computer: lazySchema("workersComputerSchema", () => z.strictObject({
    cores: z.number().int().positive().max(65_536),
    load1: z.number().nonnegative().max(1_000_000).optional(),
  })).optional(),
}));
export type WorkersSnapshotComputer = NonNullable<z.infer<typeof workersSnapshotSchema>["computer"]>;

/** The daemon sends what it saw (rows' observed fields, `computer`, `no_output`) to a server of these capabilities only. */
export function serverReadsWorkerObserved(serverCapabilities: readonly string[] | null | undefined): boolean {
  return serverCapabilities?.includes(SERVER_CAPABILITY_WORKER_OBSERVED_V1) === true;
}
/** A snapshot as it crosses the wire (#22: a row may name no `object`). */
export type WorkersSnapshotWire = z.infer<typeof workersSnapshotSchema>;
/** A snapshot whose rows all name a conversation: what the server keeps (`workersSnapshotRowsWithObject`). */
export type WorkersSnapshot = Omit<WorkersSnapshotWire, "workers"> & { workers: WorkersSnapshotRow[] };

export function safeParseWorkersSnapshot(value: unknown) {
  return workersSnapshotSchema.safeParse(value);
}

/**
 * #22, the daemon's row for one Worker (docs/contracts/worker-holdings.md,
 * "After a gap"), as part 6 sends it. To a server with
 * SERVER_CAPABILITY_WORKER_HOLDINGS_V1: `conversations` (every holding) and,
 * when it has one, its first full holding as `object`. To any other server,
 * today's shape only: its first full holding as `object` and no
 * `conversations` (that server's strict parse would drop the whole snapshot);
 * a Worker with no full holding is left out (it holds no messages), and its
 * other full holdings are returned in `undelegate`: the daemon gives them back
 * with the usual hand-back and tells the parent, as the server's record wins
 * (design §9.1). Post-only holdings stay (they route nothing; today's `--also`).
 */
export function snapshotRowFor(
  base: Omit<WorkersSnapshotWireRow, "object" | "objectKind" | "conversations">,
  holdings: readonly WorkerHolding[],
  serverCapabilities: readonly string[],
): { row: WorkersSnapshotWireRow | null; undelegate: WorkerHolding[] } {
  const fulls = holdings.filter((holding): holding is Extract<WorkerHolding, { mode: "full" }> => holding.mode === "full");
  const first = fulls[0];
  const named = first ? { object: first.object, objectKind: first.objectKind } : {};
  if (serverCapabilities.includes(SERVER_CAPABILITY_WORKER_HOLDINGS_V1)) {
    return { row: { ...base, ...named, conversations: [...holdings] }, undelegate: [] };
  }
  if (!first) return { row: null, undelegate: [] };
  return { row: { ...base, ...named }, undelegate: fulls.slice(1) };
}

/** One line, at most WORKERS_SNAPSHOT_TEXT_MAX_CHARS (the rest cut with `…`); null when nothing is left. */
export function workersSnapshotText(text: string | null | undefined): string | null {
  // No NUL or lone surrogate (a Worker's text may have either; jsonb keeps neither), never a pair cut in half.
  const line = storableText(text ?? "").replace(/\s+/gu, " ").trim();
  if (!line) return null;
  return line.length > WORKERS_SNAPSHOT_TEXT_MAX_CHARS ? `${cutWhole(line, WORKERS_SNAPSHOT_TEXT_MAX_CHARS - 1)}…` : line;
}

/** Workers in name order (`w2` before `w10`). */
function compareRows(a: Pick<WorkersSnapshotWireRow, "worker">, b: Pick<WorkersSnapshotWireRow, "worker">): number {
  return Number(a.worker.slice(1)) - Number(b.worker.slice(1));
}

/**
 * Per agent, how many of its rows the caps dropped (only agents that lost
 * some): rows past WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT, and, once the
 * Computer's WORKERS_SNAPSHOT_MAX_ROWS_PER_MACHINE is reached, the rest of its
 * rows (an agent late in id order can lose all of them). Only a count: no
 * name or conversation of a dropped row is kept. The server keeps it beside
 * the snapshot (`StoredWorkersSnapshot.omitted`, never in it: the stored
 * snapshot is read with the strict schema, by older replicas too) and the read
 * returns the agent's as `omitted`.
 */
export type WorkersSnapshotOmitted = Record<string, number>;

/**
 * The rows a server keeps from a snapshot: only those of `allowedAgentIds`
 * (agents assigned to this Computer now), one per agent and Worker name, at
 * most WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT per agent and
 * WORKERS_SNAPSHOT_MAX_ROWS_PER_MACHINE in all, and how many each agent lost
 * to those caps (`omitted`). Deterministic: agents in id order, each agent's
 * Workers by name.
 */
export function capWorkersSnapshot<Row extends Pick<WorkersSnapshotWireRow, "agentId" | "worker">>(
  rows: readonly Row[],
  allowedAgentIds: ReadonlySet<string>,
): { kept: Row[]; omitted: WorkersSnapshotOmitted } {
  const byAgent = new Map<string, Row[]>();
  for (const row of rows) {
    if (!allowedAgentIds.has(row.agentId)) continue;
    const list = byAgent.get(row.agentId) ?? [];
    if (list.some((other) => other.worker === row.worker)) continue;
    list.push(row);
    byAgent.set(row.agentId, list);
  }
  const kept: Row[] = [];
  const omitted: WorkersSnapshotOmitted = {};
  for (const agentId of [...byAgent.keys()].sort()) {
    const all = byAgent.get(agentId)!;
    const room = Math.max(0, Math.min(WORKERS_SNAPSHOT_MAX_ROWS_PER_AGENT, WORKERS_SNAPSHOT_MAX_ROWS_PER_MACHINE - kept.length));
    kept.push(...all.sort(compareRows).slice(0, room));
    if (all.length > room) omitted[agentId] = all.length - room;
  }
  return { kept, omitted };
}

/** `capWorkersSnapshot`'s kept rows only. */
export function capWorkersSnapshotRows<Row extends Pick<WorkersSnapshotWireRow, "agentId" | "worker">>(
  rows: readonly Row[],
  allowedAgentIds: ReadonlySet<string>,
): Row[] {
  return capWorkersSnapshot(rows, allowedAgentIds).kept;
}

/** An `omitted` as read back from storage: only whole positive counts of bounded agent ids; anything else is none. */
export function workersSnapshotOmittedFrom(value: unknown): WorkersSnapshotOmitted {
  const omitted: WorkersSnapshotOmitted = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return omitted;
  for (const [agentId, count] of Object.entries(value as Record<string, unknown>)) {
    if (!workersAgentIdSchema.safeParse(agentId).success) continue;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0) continue;
    omitted[agentId] = count;
  }
  return omitted;
}

/**
 * The waiting messages a server keeps from a snapshot: only those of
 * `allowedAgentIds`, one per agent and message, at most
 * WORKERS_SNAPSHOT_WAITING_MAX_PER_AGENT per agent (the oldest).
 */
export function capWorkersSnapshotWaiting(
  waiting: readonly WorkersSnapshotWaiting[] | undefined,
  allowedAgentIds: ReadonlySet<string>,
): WorkersSnapshotWaiting[] {
  const byAgent = new Map<string, WorkersSnapshotWaiting[]>();
  for (const entry of waiting ?? []) {
    if (!allowedAgentIds.has(entry.agentId)) continue;
    const list = byAgent.get(entry.agentId) ?? [];
    if (list.some((other) => other.messageId === entry.messageId)) continue;
    list.push(entry);
    byAgent.set(entry.agentId, list);
  }
  const kept: WorkersSnapshotWaiting[] = [];
  for (const agentId of [...byAgent.keys()].sort()) {
    const list = byAgent.get(agentId)!.sort((a, b) => Date.parse(a.sinceAt) - Date.parse(b.sinceAt));
    kept.push(...list.slice(0, WORKERS_SNAPSHOT_WAITING_MAX_PER_AGENT));
  }
  return kept;
}

/**
 * One agent's rows as a short stable digest (FNV-1a over their JSON), the
 * nudge's `digest`: the web reads again only when it changed. `omitted` (rows
 * the caps dropped) counts only when above 0, so the digest of an agent that
 * lost none is the one an older server computes.
 */
export function workersRowsDigest(rows: readonly WorkersSnapshotWireRow[], omitted = 0): string {
  const text = JSON.stringify(omitted > 0 ? { rows, omitted } : rows);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * An agent's Workers count as "running" for its presence (it shows as busy)
 * while its Computer's snapshot is at most this old by the server's clock:
 * three heartbeats (WORKERS_SNAPSHOT_LIVE_INTERVAL_MS).
 */
export const RUNNING_WORKERS_FRESH_MS = 3 * WORKERS_SNAPSHOT_LIVE_INTERVAL_MS;

/**
 * How many Workers each agent has starting or running in these rows (only
 * `agentId` and `state` are read), plus the rows the caps dropped (`omitted`:
 * a snapshot row is always starting or running). An agent with none is not in
 * the map.
 */
export function runningWorkersByAgent(rows: readonly Pick<WorkersSnapshotRow, "agentId" | "state">[], omitted?: Readonly<WorkersSnapshotOmitted>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [agentId, count] of Object.entries(omitted ?? {})) if (count > 0) counts.set(agentId, count);
  for (const row of rows) {
    if (row.state !== "starting" && row.state !== "running") continue;
    counts.set(row.agentId, (counts.get(row.agentId) ?? 0) + 1);
  }
  return counts;
}

/**
 * The agent's running Workers for its presence: its CURRENT Computer's
 * snapshot (`snapshotMachineId` must be the agent's `machineId`), received at
 * most RUNNING_WORKERS_FRESH_MS ago, while that Computer is connected.
 * Anything else, an unknown snapshot included, is 0.
 */
export function agentRunningWorkersCount(input: {
  agentId: string;
  agentMachineId: string | null | undefined;
  snapshotMachineId: string;
  rows: readonly Pick<WorkersSnapshotRow, "agentId" | "state">[] | null | undefined;
  receivedAtMs: number | null | undefined;
  nowMs: number;
  machineConnected: boolean;
  /** The snapshot's rows the caps dropped, per agent (they run too). */
  omitted?: Readonly<WorkersSnapshotOmitted>;
}): number {
  if (!input.agentMachineId || input.agentMachineId !== input.snapshotMachineId) return 0;
  if (!input.machineConnected || !input.rows || input.receivedAtMs == null || !Number.isFinite(input.receivedAtMs)) return 0;
  const ageMs = input.nowMs - input.receivedAtMs;
  if (ageMs > RUNNING_WORKERS_FRESH_MS) return 0;
  return runningWorkersByAgent(input.rows, input.omitted).get(input.agentId) ?? 0;
}

/** What a joint channel's viewers get of a count: 1 (some) or 0, never the count. */
export function runningWorkersPresence(count: number | undefined): 0 | 1 {
  return count !== undefined && count > 0 ? 1 : 0;
}

/**
 * `GET /api/agents/:id/workers`. `unknown`: no snapshot of its Computer within
 * 15 minutes (not "no Workers"). `ageMs`: how long ago the server received the
 * snapshot, by the server's clock; `stale` past WORKERS_SNAPSHOT_STALE_MS.
 * `digest`: workersRowsDigest of all the agent's rows (before rows the viewer
 * cannot read are left out), the one a nudge names: the web skips a nudge for
 * rows it already has (with `omitted` when above 0: workersRowsDigest).
 */
export type WorkersReadResponse =
  | {
    status: "known"; receivedAt: string; ageMs: number; stale: boolean; digest: string; workers: WorkersReadRow[];
    /**
     * How many of the agent's Workers the server's caps dropped from the snapshot (WorkersSnapshotOmitted): the
     * panel says "N more not shown". 0 normally; absent from an older server (read as 0).
     */
    omitted?: number;
    /** The snapshot's `computer`, only to a viewer who may see Computers (`viewMachines`); absent otherwise, or when not sent. */
    computer?: WorkersSnapshotComputer;
  }
  | { status: "unknown" };

/**
 * A row as the read returns it: the snapshot's, plus what the server works out
 * from a newer daemon's observability fields by its own clock
 * (docs/contracts/worker-events.md). `stalled`: `doing` is `model` and its
 * runtime has been silent WORKER_QUIET_AFTER_MS or more. `inToolForMs`:
 * `doing` is `tool`, silent this long (a long build, not a stall). Both
 * absent for a row without `lastEventAt`.
 */
/** #22: a row may name no `object` (a Worker that holds no full conversation, `conversations` only). */
export type WorkersReadRow = WorkersSnapshotWireRow & {
  stalled?: boolean;
  inToolForMs?: number;
  /**
   * How long since its `lastOutputAt`, by the server's clock (skew-corrected as `stalled`); absent without
   * `lastOutputAt` (not observed, never "no output") and while the snapshot is stale. The daemon sends no duration.
   */
  noOutputForMs?: number;
  /**
   * The sender (a handle) of the oldest person's message this Worker holds
   * unanswered, from the snapshot's `waiting` (its launch); absent when none,
   * or the daemon names no sender. The Workers panel's readers only (its
   * activity-log gate keeps joint peers out).
   */
  waitingFrom?: string;
};

/** `POST /api/agents/:id/workers/:worker/stop`'s answer (200). */
export interface WorkerStopResponse {
  outcome: WorkerStopOutcome;
}

/** Why a Stop was refused (409): the Computer is offline, its snapshot is stale, or it predates the Stop. */
export const WORKER_STOP_REFUSAL_CODES = ["computer_offline", "workers_snapshot_stale", "computer_upgrade_required"] as const;
export type WorkerStopRefusalCode = (typeof WORKER_STOP_REFUSAL_CODES)[number];

/**
 * The socket nudge to the agent's viewers (`agent:workers:changed`): a
 * snapshot of its Computer was received. `digest`: its rows'
 * (workersRowsDigest); the web reads again only when it differs, and takes
 * `receivedAt` as the rows' freshness either way.
 */
export interface AgentWorkersChangedEvent {
  agentId: string;
  digest: string;
  receivedAt: string;
}
