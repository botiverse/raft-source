import { z } from "zod";
import { lazySchema } from "./lazySchema";
import { agentApiExternalSenderSchema } from "./agentApiMessageContract";

import { AGENT_INBOX_FLAGS, type AgentInboxFlag } from "./agentInbox";
import { ATTENTION_HINT_SCHEMA } from "./attentionDependencyOracle";
import {
  EXTERNAL_AGENT_ACTIVITY_LEGACY_STATUS_VALUES,
  RAFT_AGENT_STATUS_DETAIL_LIMIT,
  RAFT_AGENT_STATUS_VALUES,
} from "./agentStatusStandard";

export const DAEMON_API_BASE_PATH = "/internal/agent-api";

export const daemonApiMethods = ["GET", "POST"] as const;
export type DaemonApiMethod = (typeof daemonApiMethods)[number];

const optionalStringSchema = lazySchema("optionalStringSchema", () => z.string().trim().optional());
const optionalNonNegativeIntSchema = lazySchema("optionalNonNegativeIntSchema", () => z.number().int().nonnegative().optional());
const optionalQueryIntSchema = lazySchema("optionalQueryIntSchema", () => z.union([z.number().int().nonnegative(), z.string().trim().min(1)]).optional());
const nullableNumberSchema = lazySchema("nullableNumberSchema", () => z.number().finite().nullable());
const passthroughObject = <T extends z.ZodRawShape>(shape: T) => z.object(shape).passthrough();

// Derived, never restated: a second hand-written copy of this list is what caused the
// 2026-09-06 inbox-check outage.
export const daemonApiKnownInboxFlagSchema = lazySchema("daemonApiKnownInboxFlagSchema", () => z.enum(AGENT_INBOX_FLAGS));

/**
 * Daemon and CLI are deployed independently -- the outage ran CLI 0.0.22 against daemon
 * 1.0.23 -- so a newer daemon WILL eventually emit a flag this build has never seen.
 * An exhaustive enum on that boundary is a future outage no matter how carefully the two
 * lists are kept in sync, so an unrecognised value must not reject the response: the row
 * schema is already `passthrough` for unknown KEYS, and this makes it consistent for
 * unknown VALUES. The cost is bounded (one row shows one badge it cannot name, and
 * formatAgentInboxFlag renders it as a bounded, JSON-quoted `unknown inbox flag: "..."`);
 * the alternative is the entire inbox becoming unreadable.
 *
 * The declared output type keeps the known literals for editor completion while still
 * admitting a future string -- `string` alone would silently drop every call site's
 * knowledge of what the real flags are.
 */
const daemonApiInboxFlagSchema: z.ZodType<AgentInboxFlag | (string & {})> = lazySchema("daemonApiInboxFlagSchema", () => z.union([
  daemonApiKnownInboxFlagSchema,
  z.string(),
]));
const daemonApiAttentionHintSchema = lazySchema("daemonApiAttentionHintSchema", () => passthroughObject({
  schema: z.literal(ATTENTION_HINT_SCHEMA),
  trigger: z.enum(["M2", "M3"]),
  scope: z.string().trim().min(1),
  suggested_command: z.string().trim().min(1),
  copy: z.string().trim().min(1),
  copy_version: z.literal("attention-hint-copy-v1"),
  epoch_ms: z.number().int().nonnegative(),
  thresholds: passthroughObject({
    K: optionalNonNegativeIntSchema,
    k: optionalNonNegativeIntSchema,
    window_ms: z.number().int().positive(),
  }),
}));

export const daemonApiInboxTargetRowSchema = lazySchema("daemonApiInboxTargetRowSchema", () => passthroughObject({
  target: z.string().trim().min(1),
  channelId: optionalStringSchema,
  channelType: optionalStringSchema,
  pendingCount: z.number().int().nonnegative(),
  firstPendingMsgId: optionalStringSchema,
  firstPendingSeq: optionalNonNegativeIntSchema,
  latestMsgId: optionalStringSchema,
  latestSeq: optionalNonNegativeIntSchema,
  latestSenderName: optionalStringSchema,
  /** The latest sender is not a Raft account: its source and display name (shared AgentExternalSender). */
  latestExternalSender: agentApiExternalSenderSchema.optional(),
  latestSenderType: z.enum(["human", "agent", "system", "third_party_app"]).optional(),
  /** The latest sender is not a live account (the delivered message's mark): printed as a fixed word, never `@name`. */
  latestSenderNoCurrentHandle: z.boolean().optional(),
  /** A person is waiting on the agent here: the time of the oldest held message from a person in a DM or @mentioning the agent. */
  waitingSince: optionalStringSchema,
  flags: z.array(daemonApiInboxFlagSchema),
  attentionHint: daemonApiAttentionHintSchema.optional(),
}));

const daemonApiInboxPrimaryActionSchema = lazySchema("daemonApiInboxPrimaryActionSchema", () => passthroughObject({
  kind: z.enum(["open_target", "run_command", "none"]),
  target: optionalStringSchema,
  commandId: optionalStringSchema,
}));

const daemonApiInboxSourceRefSchema = lazySchema("daemonApiInboxSourceRefSchema", () => z
  .object({
    kind: z.string().trim().min(1),
    id: z.string().trim().min(1),
    revision: z.string().trim().min(1).optional(),
  })
  .strict());

const daemonApiInboxAppItemSchema = lazySchema("daemonApiInboxAppItemSchema", () => passthroughObject({
  source: z.literal("app"),
  itemId: z.string().trim().min(1),
  appId: z.string().trim().min(1),
  notificationClass: z.string().trim().min(1),
  /** Structured typed source identity/revision — not an opaque freeform string. */
  sourceRef: daemonApiInboxSourceRefSchema,
  primaryAction: daemonApiInboxPrimaryActionSchema,
  /** Exact closed CLI from registry action-builder at mint (never freeform shell). */
  actionCli: z.string().trim().min(1),
  retention: z.enum(["until_source_read", "until_explicit_ack", "transient"]),
  title: optionalStringSchema,
  summary: optionalStringSchema,
  createdAtMs: optionalNonNegativeIntSchema,
  seal: passthroughObject({
    owner: z.string().trim().min(1),
    until: z.string().trim().min(1),
    sealedAtMs: z.number().int().nonnegative(),
  }).optional(),
}));
const daemonApiInboxAcknowledgedAppSourceSchema = lazySchema("daemonApiInboxAcknowledgedAppSourceSchema", () => passthroughObject({
  appId: z.string().trim().min(1),
  notificationClass: z.string().trim().min(1),
  sourceRef: daemonApiInboxSourceRefSchema,
  itemId: z.string().trim().min(1),
  acknowledgedAtMs: z.number().int().nonnegative(),
  ownerAgentId: optionalStringSchema,
}));
const daemonApiInboxSourceSealSchema = lazySchema("daemonApiInboxSourceSealSchema", () => passthroughObject({
  appId: z.string().trim().min(1),
  notificationClass: z.string().trim().min(1),
  sourceRef: daemonApiInboxSourceRefSchema,
  owner: z.string().trim().min(1),
  until: z.string().trim().min(1),
  sealedAtMs: z.number().int().nonnegative(),
}));
const daemonApiInboxMessageTargetItemSchema = lazySchema("daemonApiInboxMessageTargetItemSchema", () => passthroughObject({
  source: z.literal("message_target"),
  row: daemonApiInboxTargetRowSchema,
}));

export const daemonApiInboxCheckResponseSchema = lazySchema("daemonApiInboxCheckResponseSchema", () => passthroughObject({
  rows: z.array(daemonApiInboxTargetRowSchema).optional(),
  items: z.array(z.union([daemonApiInboxMessageTargetItemSchema, daemonApiInboxAppItemSchema])).optional(),
  pending_targets: optionalNonNegativeIntSchema,
  pending_messages: optionalNonNegativeIntSchema,
  pending_app_items: optionalNonNegativeIntSchema,
  acknowledged_app_sources: z.array(daemonApiInboxAcknowledgedAppSourceSchema).optional(),
  seals: z.array(daemonApiInboxSourceSealSchema).optional(),
  /** Worker v1: one row per `worker:<name>` target with unread items (a parent's Workers' ends and reports). */
  workerRows: z.array(passthroughObject({
    target: z.string().min(1),
    unread: z.number().int().nonnegative(),
    object: z.string().min(1),
    summary: z.string().min(1),
  })).optional(),
}));

export const daemonApiInboxAckBodySchema = lazySchema("daemonApiInboxAckBodySchema", () => z.object({
  itemId: z.string().trim().min(1),
  /**
   * The exact source, for an item the daemon does not hold (a lost store):
   * a server-authority source (a fired reminder) is then acked on the Server.
   * A daemon that does not read it answers item_not_found.
   */
  source: z.object({
    appId: z.string().trim().min(1),
    notificationClass: z.string().trim().min(1),
    sourceRef: daemonApiInboxSourceRefSchema,
  }).strict().optional(),
}).strict());

export const daemonApiInboxAckResponseSchema = lazySchema("daemonApiInboxAckResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  itemId: z.string().trim().min(1),
  remaining_app_items: z.number().int().nonnegative(),
}));

// Task #178 — application-layer ack for third-party app events served from the
// daemon Local Inbox. A `/events` request carrying `X-Raft-Events-Ack: lease`
// only leases the third-party events it returns; the CLI acks the batch here
// after it has written the bodies to stdout and flushed. Only then does the
// daemon consume them locally and report them delivered (task #175 reporter).
export const daemonApiThirdPartyEventsAckBodySchema = lazySchema("daemonApiThirdPartyEventsAckBodySchema", () => z.object({
  batchId: z.string().trim().min(1),
  eventIds: z.array(z.string().trim().min(1)).min(1).max(200),
}).strict());

export const daemonApiThirdPartyEventsAckResponseSchema = lazySchema("daemonApiThirdPartyEventsAckResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  batchId: z.string(),
  acked: z.array(z.string()),
}));

export const daemonApiInboxSealBodySchema = lazySchema("daemonApiInboxSealBodySchema", () => z.object({
  sources: z.array(passthroughObject({
    appId: z.string().trim().min(1),
    notificationClass: z.string().trim().min(1),
    sourceRef: daemonApiInboxSourceRefSchema,
  })).min(1),
  owner: z.string().trim().min(1).max(120),
  until: z.string().trim().min(1).max(500),
}).strict());

export const daemonApiInboxUnsealBodySchema = lazySchema("daemonApiInboxUnsealBodySchema", () => z.object({
  sources: z.array(passthroughObject({
    appId: z.string().trim().min(1),
    notificationClass: z.string().trim().min(1),
    sourceRef: daemonApiInboxSourceRefSchema,
  })).min(1),
}).strict());

export const daemonApiInboxSealResponseSchema = lazySchema("daemonApiInboxSealResponseSchema", () => passthroughObject({
  ok: z.literal(true),
  affected: z.number().int().positive(),
}));

export const daemonApiRuntimeVersionResponseSchema = lazySchema("daemonApiRuntimeVersionResponseSchema", () => passthroughObject({
  daemonVersion: z.string().trim().min(1),
  computerVersion: z.string().trim().min(1).nullable(),
  observation: z.literal("live_daemon_process"),
  /** What this daemon build runs for its agents (e.g. `proc@1`); absent from older daemons. */
  capabilities: z.array(z.string()).optional(),
}));

// `raft proc` (procJobs.ts). Every response a daemon that runs jobs sends
// carries `capability: "proc@1"`; an older daemon forwards the path to the
// Server, whose answer has none, so the CLI tells the two apart.
const daemonApiProcCapabilitySchema = lazySchema("daemonApiProcCapabilitySchema", () => z.literal("proc@1"));

export const daemonApiProcJobSchema = lazySchema("daemonApiProcJobSchema", () => passthroughObject({
  name: z.string(),
  pid: z.number().int(),
  state: z.enum(["running", "exited"]),
  /** The command's basename, never its arguments. */
  command: z.string(),
  startedAt: z.string(),
  exitedAt: z.string().nullable(),
  /** Null when the exit could not be collected (an adopted job, a signal). */
  exitCode: z.number().int().nullable(),
  exitSignal: z.string().nullable(),
  logPath: z.string(),
  scope: z.enum(["none", "agent", "created"]),
  adopted: z.boolean(),
  /** The job's memory cap in bytes; absent from an older daemon, null: none. */
  memoryMaxBytes: z.number().int().positive().nullable().optional(),
  /**
   * `memory_limit`: the Computer stopped the job at its cap; `owner_stop`: a
   * person stopped it from the Computer page. Absent from an
   * older daemon; a string, so a reason a newer daemon adds never fails a
   * listing (the CLI shows only the ones it knows).
   */
  exitReason: z.string().nullable().optional(),
  /** With `owner_stop`: the handle of the person who stopped it; absent from an older daemon, null: not known. */
  stoppedBy: z.string().nullable().optional(),
  /** `proc@2`: the restart policy (`on-failure:5`, `always`); absent: `no`, or an older daemon. */
  restart: z.string().optional(),
  /** `proc@2`: times the daemon started the job again under its policy. */
  restartCount: z.number().int().nonnegative().optional(),
  /** `proc@2`, an exited job: when the daemon starts it again; absent when it won't. */
  restartAt: z.string().optional(),
  /** `proc@2`: the policy gave up (`on-failure:N` used up). */
  restartGaveUp: z.boolean().optional(),
  /** `proc@2`, with `restartAt`: the restart waits for the agent's next session on the Computer. */
  restartWaiting: z.boolean().optional(),
  /** `proc@2`: how the previous run ended, for a job started again. */
  lastExitCode: z.number().int().nullable().optional(),
  lastExitSignal: z.string().nullable().optional(),
}));

/** `proc@2` on: every proc capability the daemon declares (`PROC_CAPABILITIES`); absent from a `proc@1` daemon. */
const daemonApiProcCapabilitiesSchema = lazySchema("daemonApiProcCapabilitiesSchema", () => z.array(z.string()).optional());

// `raft worker` (Worker v1, phase 2c): answered by the daemon itself
// (core.ts, worker/workerApi.ts), never forwarded. A refusal is a 4xx with
// `error` (the lines after `Error: `) and code `worker_scope_refused`.
export const daemonApiWorkerStartBodySchema = lazySchema("daemonApiWorkerStartBodySchema", () => passthroughObject({
  /**
   * The conversation it takes. #22: optional in the contract (a Worker that
   * starts with none, then is handed conversations with `/worker/delegate`);
   * a daemon refuses a start without it unless it and its server both read
   * holdings (`workerHoldingsGate`). Today's CLI always sends it.
   */
  target: z.string().trim().min(1).optional(),
  brief: z.string(),
  rule: z.string().nullable().optional(),
  /** Absent: 8h. At most 24h. */
  expiresInMs: z.number().int().positive().optional(),
  /**
   * `--no-output-after`: a running turn this long without output tells the parent once (0: never). Absent: 20 min.
   * At least 5 min, at most 24h. An older daemon ignores it (its answer has no `noOutputAfterMs`).
   */
  noOutputAfterMs: z.number().int().nonnegative().optional(),
  /** A task target: its record's `sourceMessageId` (null: it has none); the CLI reads it. */
  taskSourceMessageId: z.string().nullable().optional(),
  /** A task target: its title, for the Worker's frame. */
  taskTitle: z.string().nullable().optional(),
  /**
   * The caller's id for this start (the CLI: from its target and brief): a
   * start naming one a live Worker of the caller already has returns that
   * Worker, so a retry after a timeout is not refused as a second delegation.
   */
  workerId: z.string().min(1).max(128).optional(),
  /**
   * Another model of the parent's runtime (`--model`): checked against the
   * model list this Computer last read for it, when it has one. Absent: the
   * parent's. An older daemon ignores it (its answer has no `runtime`).
   */
  model: z.string().trim().min(1).max(256).optional(),
  /** Another reasoning effort (`--effort`), checked against what the model takes when the Computer knows it. Absent: the parent's. */
  reasoningEffort: z.string().trim().min(1).max(64).optional(),
  /**
   * Worker v1 step 2: another runtime (`--runtime`, a runtime id such as
   * `codex` or `kimi-sdk`), on this Computer's own sign-in for it. Absent or
   * the parent's own: the parent's runtime. An older daemon ignores it (its
   * runtimes answer has no `state`, which the CLI checks first).
   */
  runtime: z.string().trim().min(1).max(64).optional(),
  /**
   * `--also`: conversations the Worker may post in too (a send or a task
   * reply; never a read), at most 5. Not delegated: they stay the caller's.
   * An older daemon ignores it (its answer has no `also`).
   */
  also: z.array(z.string().trim().min(1).max(300)).max(16).optional(),
  /**
   * #40 `--cwd`: the absolute directory its runtime and shell start in (the
   * CLI resolves a relative one against its own cwd). The daemon checks it
   * (exists, a directory it can enter, not Raft's state, a Worker's
   * directory or another agent's workspace, nor one that contains them) and
   * uses its real path. An older daemon ignores it (its answer has no `cwd`).
   */
  cwd: z.string().min(1).max(4096).optional(),
  /**
   * #40 `--name`: the parent's name for it, shown after its id (`w3
   * reviewer`); lower case, at most 24 (WORKER_LABEL_PATTERN), not `all`,
   * `parent` or an id; unique among the caller's live Workers. Display only:
   * the id stays what commands name. An older daemon ignores it (its answer
   * has no `label`), and the Worker runs without one.
   */
  label: z.string().min(1).max(64).optional(),
}));

export const daemonApiWorkerStartResponseSchema = lazySchema("daemonApiWorkerStartResponseSchema", () => passthroughObject({
  worker: z.string(),
  /** Its conversation; #22: absent for a start without a target (then `objects: []`). */
  object: z.string().optional(),
  /** A task's: the thread it was asked in, which stays the parent's (absent for a thread, or a task without a recorded source). */
  sourceThread: z.string().optional(),
  /** A task's: the caller's other Workers on tasks from the same source thread, oldest first (absent from an older daemon, which refused those starts, or when there are none). */
  sharesSourceWith: z.array(passthroughObject({ worker: z.string(), object: z.string() })).optional(),
  /** The runtime the Worker runs on (absent from an older daemon, which cannot choose a model or effort). */
  runtime: z.string().optional(),
  /** The model it runs on; null: the runtime's own default (the launch names none). */
  model: z.string().nullable().optional(),
  /** The reasoning effort it runs with; null: the runtime's default. */
  reasoningEffort: z.string().nullable().optional(),
  /** It runs on the caller's own model and effort. */
  sameAsYours: z.boolean().optional(),
  /** Where else it may post (`--also`); absent from an older daemon, which ignored it. */
  also: z.array(z.string()).optional(),
  /** `--no-output-after` as the daemon keeps it (0: off), said back when given; absent from an older daemon, which ignored it. */
  noOutputAfterMs: z.number().int().nonnegative().optional(),
  /** #22: every conversation it holds now (full ones, in the order it took them), `object` first; absent from an older daemon (read `object`). */
  objects: z.array(z.string()).optional(),
  /** #40 `--cwd`: the real path it starts in, said back when given; absent from an older daemon, which ignored it. */
  cwd: z.string().optional(),
  /** #40 `--cwd` on Codex Auto: true when it can change files there but not commit (its sandbox keeps git read-only). */
  cwdNoCommit: z.boolean().optional(),
  /** #40 `--name`: the name as kept, said back when given; absent from an older daemon, which ignored it. */
  label: z.string().optional(),
}));

/** One model a Worker can run on, and the effort levels it takes (absent: the runtime did not say; empty: none). */
export const daemonApiWorkerRuntimeModelSchema = lazySchema("daemonApiWorkerRuntimeModelSchema", () => passthroughObject({
  id: z.string(),
  efforts: z.array(z.string()).optional(),
  /** The level it runs at without --effort, when the runtime said (additive). */
  defaultEffort: z.string().optional(),
}));

/**
 * What a Worker of the caller can run on (`raft worker runtimes`): the
 * caller's own runtime (`yours`) first, then (Worker v1 step 2) every other
 * runtime installed here or allowed or turned on for Workers, each with its
 * `state`. Also the CLI's probe that this daemon can choose a Worker's model
 * or effort at all: an older one has no such route (404, error
 * `workerVerbUnknownText("runtimes")`), and the CLI refuses --model and
 * --effort before anything starts; any other 404 is a daemon with no Worker
 * routes (the Server answers).
 */
export const daemonApiWorkerRuntimesResponseSchema = lazySchema("daemonApiWorkerRuntimesResponseSchema", () => passthroughObject({
  runtimes: z.array(passthroughObject({
    id: z.string(),
    yours: z.boolean(),
    /**
     * Worker v1 step 2 (additive; absent from a daemon that cannot start a
     * Worker on another runtime): whether a Worker can run on it here.
     * `yours` and `ready` can; `not_installed`, `not_allowed` (the Server
     * does not run it here: the agent cannot change it), `not_turned_on`
     * (the Computer's owner has not turned it on for Workers), `no_oar_host`
     * (this Computer cannot host it) cannot.
     */
    state: z.enum(["yours", "ready", "not_installed", "not_allowed", "not_turned_on", "no_oar_host"]).optional(),
    /** Its sign-in on this Computer, as last read (`expired`: reads signed in, but a rejection of it is recorded): absent where it does not apply (not installed, or the caller's own). */
    signIn: z.enum(["signed_in", "not_signed_in", "unknown", "expired"]).optional(),
    /** Its quota on this Computer: `used_up` while a hit on this sign-in holds (`resetsAt` ISO, null: not said), else `not_checked`. */
    quota: z.union([
      passthroughObject({ kind: z.literal("used_up"), resetsAt: z.string().nullable() }),
      passthroughObject({ kind: z.literal("not_checked") }),
    ]).optional(),
    /** The caller's own model on it (null: the runtime's default). */
    model: z.string().nullable(),
    /** The caller's own reasoning effort (null: the runtime's default). Additive: absent from older daemons. */
    effort: z.string().nullable().optional(),
    /** The model it runs without one named (`model` null), when its list says (additive). */
    defaultModel: z.string().optional(),
    /** The models this Computer last listed for it; null: none listed (or a custom provider's), so any is taken as given. */
    models: z.array(daemonApiWorkerRuntimeModelSchema).nullable(),
    /**
     * `models` is Raft's own suggestion (no live list was read here), not
     * checked on this Computer: a --model outside it is still taken as given.
     * Additive: absent when `models` is live or null.
     */
    modelsSuggested: z.literal(true).optional(),
  })),
  /**
   * Worker v1 step 2 (additive): who can turn a runtime on for Workers here:
   * the Computer's Owner by handle, or null for a Public Computer (any member
   * of the server). Absent: not known (an older Server).
   */
  turnOnBy: passthroughObject({ owner: z.string().nullable() }).optional(),
}));

export const daemonApiWorkerListQuerySchema = lazySchema("daemonApiWorkerListQuerySchema", () => passthroughObject({
  /** An object or a Worker's name: only the Worker that holds it, or that one. */
  filter: z.string().optional(),
}));

export const daemonApiWorkerListRowSchema = lazySchema("daemonApiWorkerListRowSchema", () => passthroughObject({
  /** Its first conversation; #22: absent when it holds none (then `objects: []`). */
  object: z.string().optional(),
  worker: z.string(),
  doing: z.string(),
  forMs: z.number().int().nonnegative(),
  rule: z.string().nullable().optional(),
  waitingFor: passthroughObject({ who: z.string(), since: z.string() }).nullable().optional(),
  /** Its latest progress line (`report --kind progress`) and how long ago it came. */
  progress: passthroughObject({ text: z.string(), ageMs: z.number().int().nonnegative() }).nullable().optional(),
  /** The runtime and model it runs on (absent from an older daemon; model null: the runtime's own default). */
  runtime: z.string().optional(),
  model: z.string().nullable().optional(),
  reasoningEffort: z.string().nullable().optional(),
  /** It runs on the caller's own model and effort. */
  sameAsYours: z.boolean().optional(),
  /** The app items it follows (`raft worker follow`), in the order it followed them (absent from an older daemon). */
  follows: z.array(z.string()).optional(),
  /** Where else it may post (`--also`). */
  also: z.array(z.string()).optional(),
  /** #40 `--name`: its parent's name for it, shown after its id; absent when none. */
  label: z.string().optional(),
  /** #22: every conversation it holds (full ones, in the order it took them); `object` stays the first for an older CLI. Absent from an older daemon. */
  objects: z.array(z.string()).optional(),
  /**
   * What the daemon saw it do (Worker observability; absent from an older daemon): its last output's age and kind, whether the running turn
   * has made none, repos it could not read, its last action's age and tool, CPU and memory (none on Windows), and its last steps (only when
   * the list is filtered; targets left out in privacy mode). Every field optional.
   */
  observed: passthroughObject({
    turn: z.boolean().optional(),
    lastOutputAgeMs: z.number().int().nonnegative().optional(),
    outputKind: z.string().optional(),
    noOutputThisTurn: z.boolean().optional(),
    unread: z.array(z.string()).optional(),
    lastActionAgeMs: z.number().int().nonnegative().optional(),
    tool: z.string().optional(),
    cpuPct: z.number().nonnegative().optional(),
    rssBytes: z.number().int().nonnegative().optional(),
    steps: z.array(passthroughObject({ tool: z.string(), target: z.string().optional(), ageMs: z.number().int().nonnegative().optional() })).optional(),
  }).optional(),
}));

export const daemonApiWorkerListResponseSchema = lazySchema("daemonApiWorkerListResponseSchema", () => passthroughObject({
  workers: z.array(daemonApiWorkerListRowSchema),
  /** The Computer (Worker observability; absent from an older daemon): its cores, its 1-minute load (absent on Windows), its live Workers. */
  computer: passthroughObject({ cores: z.number().int().positive(), load1: z.number().nonnegative().optional(), workers: z.number().int().nonnegative() }).optional(),
}));

export const daemonApiWorkerSendBodySchema = lazySchema("daemonApiWorkerSendBodySchema", () => passthroughObject({
  /** An object or a Worker's name. */
  to: z.string().trim().min(1),
  text: z.string(),
  /** `--interrupt`: stop the Worker's current turn; the message starts its next one. */
  interrupt: z.boolean().optional(),
}));

export const daemonApiWorkerSendResponseSchema = lazySchema("daemonApiWorkerSendResponseSchema", () => passthroughObject({
  worker: z.string(),
  /** Its first conversation; #22: absent when it holds none. */
  object: z.string().optional(),
  /** Where it lands: `into_turn` (put into the running turn), `now` (it was idle: its next turn), `after_turn` (its runtime cannot steer: when the turn ends). */
  landed: z.enum(["into_turn", "now", "after_turn", "interrupted"]).optional(),
}));

/** #37: one message to several of the caller's Workers: `all`, or `to` (names or conversations, at most 50). */
export const daemonApiWorkerBroadcastBodySchema = lazySchema("daemonApiWorkerBroadcastBodySchema", () => passthroughObject({
  all: z.boolean().optional(),
  to: z.array(z.string().trim().min(1)).max(50).optional(),
  text: z.string(),
}));

export const daemonApiWorkerBroadcastResultSchema = lazySchema("daemonApiWorkerBroadcastResultSchema", () => passthroughObject({
  /** As named (`--all`: the Worker's name). */
  to: z.string(),
  worker: z.string().optional(),
  object: z.string().optional(),
  /** Sent: where it landed, as a single send says it. */
  landed: z.enum(["into_turn", "now", "after_turn"]).optional(),
  /** Not sent: `no_worker` (none of the caller's is named so), `ending`. */
  refused: z.string().optional(),
}));

export const daemonApiWorkerBroadcastResponseSchema = lazySchema("daemonApiWorkerBroadcastResponseSchema", () => passthroughObject({
  /** One per recipient, in the order named (`all`: in order of start); a Worker named twice, once. */
  results: z.array(daemonApiWorkerBroadcastResultSchema),
}));

export const daemonApiWorkerStopBodySchema = lazySchema("daemonApiWorkerStopBodySchema", () => passthroughObject({
  to: z.string().trim().min(1),
  reason: z.string().nullable().optional(),
}));

export const daemonApiWorkerHandBackReadSchema = lazySchema("daemonApiWorkerHandBackReadSchema", () => passthroughObject({
  target: z.string(),
  kind: z.enum(["task", "thread"]),
  afterSeq: z.number().int().nonnegative(),
}));

export const daemonApiWorkerStopResponseSchema = lazySchema("daemonApiWorkerStopResponseSchema", () => passthroughObject({
  worker: z.string(),
  /** Its first conversation; #22: absent when it held none (then `objects: []`). */
  object: z.string().optional(),
  handedBack: z.number().int().nonnegative(),
  reads: z.array(daemonApiWorkerHandBackReadSchema),
  /** Its working directory was kept (it held work): the repos that held it and where it is, lines the CLI prints under the answer. */
  kept: z.string().optional(),
  /** #22: every conversation that came back with it, `object` first; absent from an older daemon (read `object`). */
  objects: z.array(z.string()).optional(),
}));

// ── #22: delegate / undelegate (docs/contracts/worker-holdings.md) ──
// In the contract from part 4; a daemon answers them from part 6. Until then
// (and from an older daemon) they answer 404 `No raft worker <verb>.`, which
// the CLI reads as a daemon without them (workerVerbUnknownText).

/** A task target's record, as the CLI reads it (`tasks/view`), so the daemon knows its source thread (as `start` takes it). */
export const daemonApiWorkerDelegateTaskSchema = lazySchema("daemonApiWorkerDelegateTaskSchema", () => passthroughObject({
  target: z.string().trim().min(1),
  /** Its record's `sourceMessageId`; null: it has none. */
  sourceMessageId: z.string().nullable(),
  /** Its title, for the Worker's notice. */
  title: z.string().nullable().optional(),
}));

export const daemonApiWorkerDelegateBodySchema = lazySchema("daemonApiWorkerDelegateBodySchema", () => passthroughObject({
  /** The Worker, by name (`w1`). */
  worker: z.string().trim().min(1),
  /** The conversations to hand it, as the parent names them (a thread, a task conversation; with `postOnly`, any conversation). */
  targets: z.array(z.string().trim().min(1).max(300)).min(1).max(16),
  /** `--post-only`: it may only post there; the conversations stay the parent's (today's `--also`). */
  postOnly: z.boolean().optional(),
  /** `--note`: what the parent says about these, in the Worker's notice. */
  note: z.string().optional(),
  /** The records of the task targets (the CLI reads them first); a task target without one is answered `task_record_needed`. */
  tasks: z.array(daemonApiWorkerDelegateTaskSchema).max(16).optional(),
}));

/** Why one target was not handed over (`refused` results). A newer daemon may send another code: a reader shows its `error`. */
export const WORKER_DELEGATE_REFUSAL_CODES = [
  /** Another Worker of the caller holds it, or a part of it: `holder` names it. */
  "held",
  /** Not a thread or a task conversation (a full delegate), or not a conversation at all. */
  "not_a_conversation",
  /** The Worker holds WORKER_HOLDINGS_FULL_MAX (or WORKER_HOLDINGS_POST_MAX) already. */
  "limit",
  /** The caller cannot read or write it. */
  "not_found",
  /** A task target without its record in `tasks`. */
  "task_record_needed",
  /** A second conversation while this Computer or its server cannot read holdings (`workerHoldingsGate`). */
  "upgrade_required",
] as const;
export type WorkerDelegateRefusalCode = (typeof WORKER_DELEGATE_REFUSAL_CODES)[number];

/**
 * What the parent is told is linked to a conversation it handed over (design
 * §2, tygg's rule: say it, link nothing): a thread's tasks, a task's source
 * thread. `holder`: the Worker that holds it; null: nobody (the parent's).
 */
export const daemonApiWorkerLinkedSchema = lazySchema("daemonApiWorkerLinkedSchema", () => passthroughObject({
  target: z.string(),
  relation: z.enum(["task_of_thread", "source_thread"]),
  holder: z.string().nullable(),
}));

export const daemonApiWorkerDelegateResultSchema = lazySchema("daemonApiWorkerDelegateResultSchema", () => passthroughObject({
  /** As the request named it. */
  target: z.string(),
  /** `already`: the Worker held it (a retry); nothing changed. */
  outcome: z.enum(["delegated", "already", "refused"]),
  /** The conversation as the Worker holds it (canonical); absent when refused. */
  object: z.string().optional(),
  mode: z.enum(["full", "post"]).optional(),
  /** `refused`: why (WORKER_DELEGATE_REFUSAL_CODES). */
  code: z.string().optional(),
  /** `refused`: the text the CLI prints for it. */
  error: z.string().optional(),
  /** `held`: the Worker that holds it. */
  holder: z.string().optional(),
  /** `delegated`: what links to it, for the parent's answer. */
  linked: z.array(daemonApiWorkerLinkedSchema).optional(),
}));

export const daemonApiWorkerDelegateResponseSchema = lazySchema("daemonApiWorkerDelegateResponseSchema", () => passthroughObject({
  worker: z.string(),
  /** One per target, in the request's order. */
  results: z.array(daemonApiWorkerDelegateResultSchema),
  /** Every conversation it holds now (full ones, in the order it took them). */
  objects: z.array(z.string()),
  /** Where it may post too (its post-only holdings). */
  postOnly: z.array(z.string()).optional(),
}));

export const daemonApiWorkerUndelegateBodySchema = lazySchema("daemonApiWorkerUndelegateBodySchema", () => passthroughObject({
  worker: z.string().trim().min(1),
  /** The conversations to take back (full or post-only); the Worker keeps the rest. */
  targets: z.array(z.string().trim().min(1).max(300)).min(1).max(16),
}));

export const daemonApiWorkerUndelegateResultSchema = lazySchema("daemonApiWorkerUndelegateResultSchema", () => passthroughObject({
  target: z.string(),
  /**
   * `not_held`: the Worker did not hold it; nothing changed. `refused` (#22, Tenny): it is the Worker's last
   * full conversation and the server can't show a Worker holding none (`code: upgrade_required`, `error`);
   * nothing changed.
   */
  outcome: z.enum(["undelegated", "not_held", "refused"]),
  object: z.string().optional(),
  mode: z.enum(["full", "post"]).optional(),
  /** `undelegated`, full: messages it had not handled, handed back to the parent. */
  handedBack: z.number().int().nonnegative().optional(),
  /** Where to read them (as `stop` answers). */
  reads: z.array(daemonApiWorkerHandBackReadSchema).optional(),
  /** `refused`: why (WORKER_DELEGATE_REFUSAL_CODES) and the text the CLI prints. */
  code: z.string().optional(),
  error: z.string().optional(),
}));

export const daemonApiWorkerUndelegateResponseSchema = lazySchema("daemonApiWorkerUndelegateResponseSchema", () => passthroughObject({
  worker: z.string(),
  results: z.array(daemonApiWorkerUndelegateResultSchema),
  /** What it still holds (it keeps running with none). */
  objects: z.array(z.string()),
  postOnly: z.array(z.string()).optional(),
}));

export const daemonApiWorkerReportBodySchema = lazySchema("daemonApiWorkerReportBodySchema", () => passthroughObject({
  /** `progress`: the Worker's latest line for its parent (replaces the one before, does not wake it). */
  kind: z.enum(["out_of_scope", "needs_decision", "needs_parent", "progress", "delivered", "heads_up"]),
  text: z.string(),
}));

export const daemonApiWorkerReportResponseSchema = lazySchema("daemonApiWorkerReportResponseSchema", () => passthroughObject({
  parentHandle: z.string(),
}));

export const daemonApiWorkerEndBodySchema = lazySchema("daemonApiWorkerEndBodySchema", () => passthroughObject({
  how: z.enum(["done", "waiting_on", "stopped_by"]),
  /** `waiting_on` / `stopped_by`: the person, `@alice` or `alice`. */
  who: z.string().nullable().optional(),
  text: z.string(),
  /**
   * #22 `--object`: give back only this conversation (`done` / `waiting_on`)
   * and keep running with the rest. An older daemon ignores it and ends the
   * Worker (its answer has no `objects`).
   */
  object: z.string().trim().min(1).max(300).optional(),
}));

export const daemonApiWorkerEndResponseSchema = lazySchema("daemonApiWorkerEndResponseSchema", () => passthroughObject({
  /** What came back (its first, for a whole end); #22: absent when it held none. */
  object: z.string().optional(),
  /** #22: a whole end, every conversation that came back (sent when not just `object`); `--object`, what it still holds (sent always). */
  objects: z.array(z.string()).optional(),
  /** #22 `--object`: true, it gave back only `object` and keeps running. */
  kept: z.boolean().optional(),
  parentHandle: z.string(),
  /** `waiting_on`: the person, `@alice`. */
  waitingOn: z.string().nullable().optional(),
  /** `done` with commits not pushed in a repo it worked in: one line the CLI prints under its answer (it still ended). */
  warning: z.string().optional(),
}));

/** `raft worker follow <app item>`, from a Worker: the app item (`app:<app>/<ref>`) whose notices come to it while it holds its conversation. */
export const daemonApiWorkerFollowBodySchema = lazySchema("daemonApiWorkerFollowBodySchema", () => passthroughObject({
  target: z.string(),
}));

export const daemonApiWorkerFollowResponseSchema = lazySchema("daemonApiWorkerFollowResponseSchema", () => passthroughObject({
  /** The app item, as the Worker follows it. */
  target: z.string(),
  /** The Worker's own conversation: it follows the item while it holds this. #22: absent when it holds none (it follows it while it runs). */
  object: z.string().optional(),
  /** It followed the item already: nothing changed. */
  already: z.boolean(),
}));

export const daemonApiProcListResponseSchema = lazySchema("daemonApiProcListResponseSchema", () => passthroughObject({
  capability: daemonApiProcCapabilitySchema,
  capabilities: daemonApiProcCapabilitiesSchema,
  jobs: z.array(daemonApiProcJobSchema),
  maxJobs: z.number().int().positive(),
}));

export const daemonApiProcStartBodySchema = lazySchema("daemonApiProcStartBodySchema", () => passthroughObject({
  name: z.string().optional(),
  argv: z.array(z.string()).min(1),
  /** Absolute: the CLI resolves `--cwd` against its own working directory. */
  cwd: z.string().min(1),
  /** The CLI's own environment; the daemon swaps the per-session CLI variables for the agent's stable entry. */
  env: z.record(z.string(), z.string()),
  /** The CLI's pid: on Linux, the cgroup the agent's commands run in is read from it. */
  callerPid: z.number().int().positive().optional(),
  /**
   * `proc@2`: the restart policy (`no`, `on-failure[:N]`, `always`). A
   * `proc@1` daemon ignores the field, so the CLI sends it only to a daemon
   * that declares `proc@2`.
   */
  restart: z.string().optional(),
}));

export const daemonApiProcStartResponseSchema = lazySchema("daemonApiProcStartResponseSchema", () => passthroughObject({
  capability: daemonApiProcCapabilitySchema,
  capabilities: daemonApiProcCapabilitiesSchema,
  job: daemonApiProcJobSchema,
  /** The name was made from the command (no `--name`). */
  autoNamed: z.boolean(),
  /**
   * The job shares the Computer service's cgroup (Linux without user
   * systemd), so a restart of the service ends it. Absent: it doesn't, or an
   * older daemon didn't say.
   */
  stopsWithService: z.boolean().optional(),
}));

export const daemonApiProcStopBodySchema = lazySchema("daemonApiProcStopBodySchema", () => passthroughObject({
  name: z.string(),
  force: z.boolean().optional(),
}));

export const daemonApiProcStopResponseSchema = lazySchema("daemonApiProcStopResponseSchema", () => passthroughObject({
  capability: daemonApiProcCapabilitySchema,
  capabilities: daemonApiProcCapabilitiesSchema,
  job: daemonApiProcJobSchema,
  /** `exited` after SIGTERM, `killed` by the SIGKILL that ends the grace (or at once with --force), `already_exited`. */
  outcome: z.enum(["exited", "killed", "already_exited"]),
  graceMs: z.number().int().nonnegative(),
}));

export const daemonApiProcLogsQuerySchema = lazySchema("daemonApiProcLogsQuerySchema", () => passthroughObject({
  name: z.string(),
  tail: optionalQueryIntSchema,
  /** Read from this byte offset on (`--follow`); the answer's `offset` is the next one. */
  offset: optionalQueryIntSchema,
}));

export const daemonApiProcLogsResponseSchema = lazySchema("daemonApiProcLogsResponseSchema", () => passthroughObject({
  capability: daemonApiProcCapabilitySchema,
  capabilities: daemonApiProcCapabilitiesSchema,
  job: daemonApiProcJobSchema,
  text: z.string(),
  offset: z.number().int().nonnegative(),
  /** The log was rotated since the given offset; `text` starts at the new file's beginning. */
  rotated: z.boolean(),
}));

export const daemonApiWakeHintsQuerySchema = lazySchema("daemonApiWakeHintsQuerySchema", () => passthroughObject({
  since: z.union([z.literal("latest"), z.number().int().nonnegative(), z.string().trim().min(1)]).optional(),
  limit: optionalQueryIntSchema,
}));

export const daemonApiWakeHintSchema = lazySchema("daemonApiWakeHintSchema", () => passthroughObject({
  hintId: optionalStringSchema,
  hint_id: optionalStringSchema,
  eventId: optionalStringSchema,
  event_id: optionalStringSchema,
  messageId: z.string().nullable().optional(),
  message_id: z.string().nullable().optional(),
  seq: optionalNonNegativeIntSchema,
  id: optionalStringSchema,
  target: z.string().trim().nullable().optional(),
  targetType: optionalStringSchema,
  target_type: optionalStringSchema,
  reason: optionalStringSchema,
  wake_reason: optionalStringSchema,
  attention_hint: daemonApiAttentionHintSchema.optional(),
  createdAt: optionalStringSchema,
  created_at: optionalStringSchema,
}));

export const daemonApiWakeHintsFetchResponseSchema = lazySchema("daemonApiWakeHintsFetchResponseSchema", () => passthroughObject({
  hints: z.array(daemonApiWakeHintSchema).optional(),
  wake_hints: z.array(daemonApiWakeHintSchema).optional(),
  last_seen_hint_seq: nullableNumberSchema.optional(),
  last_hint_seq: nullableNumberSchema.optional(),
  has_more: z.boolean().optional(),
}));

const daemonApiActivityEventSchema = lazySchema("daemonApiActivityEventSchema", () => passthroughObject({
  schema: optionalStringSchema,
  // raft-agent-status.v1 status (or a legacy hook-outcome value) and its detail.
  status: z.enum([...RAFT_AGENT_STATUS_VALUES, ...EXTERNAL_AGENT_ACTIVITY_LEGACY_STATUS_VALUES]).optional(),
  detail: z.string().max(RAFT_AGENT_STATUS_DETAIL_LIMIT).optional(),
}));

export const daemonApiActivityForwardBodySchema = lazySchema("daemonApiActivityForwardBodySchema", () => passthroughObject({
  schema: z.literal("raft-agent-activity-ingest.v1"),
  coreSessionId: optionalStringSchema,
  adapterInstance: optionalStringSchema,
  events: z.array(daemonApiActivityEventSchema),
  dropped: optionalNonNegativeIntSchema,
}));

export const daemonApiActivityForwardResponseSchema = lazySchema("daemonApiActivityForwardResponseSchema", () => passthroughObject({
  ok: z.literal(true).optional(),
  acceptedCount: z.number().int().nonnegative().optional(),
  rejectedCount: z.number().int().nonnegative().optional(),
  droppedCount: z.number().int().nonnegative().optional(),
}));

type DaemonApiContractResponse = {
  body: z.ZodType;
};

type DaemonApiContractRoute = {
  key: string;
  method: DaemonApiMethod;
  path: string;
  fullPath: string;
  client: {
    resource: string;
    method: string;
  };
  description: string;
  request: {
    query?: z.ZodType;
    body?: z.ZodType;
  };
  response: DaemonApiContractResponse;
};

function route<const T extends Omit<DaemonApiContractRoute, "fullPath">>(input: T): T & { fullPath: string } {
  return {
    ...input,
    fullPath: `${DAEMON_API_BASE_PATH}${input.path}`,
  };
}

/**
 * CLI routes owned by the local daemon/proxy runtime surface.
 *
 * These routes deliberately reuse the id-less `/internal/agent-api/*` shape so
 * command code can keep one credential/proxy entry point. They are still not
 * part of `agentApiContract`: that contract is the server-router manifest and
 * is checked against `internalAgentApiRouter` registration.
 *
 * Route ownership here is mixed by design: `inbox` is intercepted locally by
 * the daemon proxy, while `wake-hints` and `activity` are existing bridge paths
 * reached through that proxy. The shared contract only types the CLI-facing
 * daemon/proxy surface; it must not imply new server route registration.
 */
export const daemonApiContract = {
  runtimeVersion: route({
    key: "runtimeVersion",
    method: "GET",
    path: "/runtime-version",
    client: { resource: "runtime", method: "version" },
    description: "Read versions from the daemon process currently serving this managed runner.",
    request: {},
    response: { body: daemonApiRuntimeVersionResponseSchema },
  }),
  inboxCheck: route({
    key: "inboxCheck",
    method: "GET",
    path: "/inbox",
    client: { resource: "inbox", method: "check" },
    description: "Read the managed-runner daemon inbox snapshot without draining message content.",
    request: {},
    response: { body: daemonApiInboxCheckResponseSchema },
  }),
  inboxAck: route({
    key: "inboxAck",
    method: "POST",
    path: "/inbox/ack",
    client: { resource: "inbox", method: "ack" },
    description: "Acknowledge one managed-runner app Inbox item after its source read succeeds.",
    request: { body: daemonApiInboxAckBodySchema },
    response: { body: daemonApiInboxAckResponseSchema },
  }),
  thirdPartyEventsAck: route({
    key: "thirdPartyEventsAck",
    method: "POST",
    path: "/third-party-events/ack",
    client: { resource: "thirdPartyEvents", method: "ack" },
    description: "Acknowledge a leased batch of third-party app events after the CLI has written them out; intercepted locally by the daemon proxy.",
    request: { body: daemonApiThirdPartyEventsAckBodySchema },
    response: { body: daemonApiThirdPartyEventsAckResponseSchema },
  }),
  inboxSeal: route({
    key: "inboxSeal",
    method: "POST",
    path: "/inbox/seal",
    client: { resource: "inbox", method: "seal" },
    description: "Register one or more local app source seals against destructive actions.",
    request: { body: daemonApiInboxSealBodySchema },
    response: { body: daemonApiInboxSealResponseSchema },
  }),
  inboxUnseal: route({
    key: "inboxUnseal",
    method: "POST",
    path: "/inbox/unseal",
    client: { resource: "inbox", method: "unseal" },
    description: "Remove local seals from one or more app source identities.",
    request: { body: daemonApiInboxUnsealBodySchema },
    response: { body: daemonApiInboxSealResponseSchema },
  }),
  procList: route({
    key: "procList",
    method: "GET",
    path: "/proc",
    client: { resource: "proc", method: "list" },
    description: "List the calling agent's background jobs; answered by the daemon itself (proc@1).",
    request: {},
    response: { body: daemonApiProcListResponseSchema },
  }),
  procStart: route({
    key: "procStart",
    method: "POST",
    path: "/proc/start",
    client: { resource: "proc", method: "start" },
    description: "Start a background job the daemon owns for the calling agent (proc@1; `restart`: proc@2).",
    request: { body: daemonApiProcStartBodySchema },
    response: { body: daemonApiProcStartResponseSchema },
  }),
  procStop: route({
    key: "procStop",
    method: "POST",
    path: "/proc/stop",
    client: { resource: "proc", method: "stop" },
    description: "Stop one of the calling agent's background jobs: group SIGTERM, the stop grace, then SIGKILL (proc@1).",
    request: { body: daemonApiProcStopBodySchema },
    response: { body: daemonApiProcStopResponseSchema },
  }),
  procLogs: route({
    key: "procLogs",
    method: "GET",
    path: "/proc/logs",
    client: { resource: "proc", method: "logs" },
    description: "Read the tail of, or what follows an offset in, one of the calling agent's job logs (proc@1).",
    request: { query: daemonApiProcLogsQuerySchema },
    response: { body: daemonApiProcLogsResponseSchema },
  }),
  workerStart: route({
    key: "workerStart",
    method: "POST",
    path: "/worker/start",
    client: { resource: "worker", method: "start" },
    description: "Worker v1: hand one thread or task conversation of the calling agent to a new Worker on this Computer; answered by the daemon.",
    request: { body: daemonApiWorkerStartBodySchema },
    response: { body: daemonApiWorkerStartResponseSchema },
  }),
  workerList: route({
    key: "workerList",
    method: "GET",
    path: "/worker/list",
    client: { resource: "worker", method: "list" },
    description: "Worker v1: the calling agent's Workers, one row each; answered by the daemon.",
    request: { query: daemonApiWorkerListQuerySchema },
    response: { body: daemonApiWorkerListResponseSchema },
  }),
  workerRuntimes: route({
    key: "workerRuntimes",
    method: "GET",
    path: "/worker/runtimes",
    client: { resource: "worker", method: "runtimes" },
    description: "Worker v1: what the calling agent's Workers can run on (its own runtime, with the models and efforts this Computer lists); answered by the daemon.",
    request: {},
    response: { body: daemonApiWorkerRuntimesResponseSchema },
  }),
  workerSend: route({
    key: "workerSend",
    method: "POST",
    path: "/worker/send",
    client: { resource: "worker", method: "send" },
    description: "Worker v1: tell one of the calling agent's Workers something (it arrives from worker:parent); answered by the daemon.",
    request: { body: daemonApiWorkerSendBodySchema },
    response: { body: daemonApiWorkerSendResponseSchema },
  }),
  workerBroadcast: route({
    key: "workerBroadcast",
    method: "POST",
    path: "/worker/broadcast",
    client: { resource: "worker", method: "broadcast" },
    description: "#37: tell several of the calling agent's Workers the same thing at once (all, or to), each told no reply is needed; answered by the daemon, per Worker. A daemon without it answers 404.",
    request: { body: daemonApiWorkerBroadcastBodySchema },
    response: { body: daemonApiWorkerBroadcastResponseSchema },
  }),
  workerStop: route({
    key: "workerStop",
    method: "POST",
    path: "/worker/stop",
    client: { resource: "worker", method: "stop" },
    description: "Worker v1: take an object back from the calling agent's Worker; answered by the daemon.",
    request: { body: daemonApiWorkerStopBodySchema },
    response: { body: daemonApiWorkerStopResponseSchema },
  }),
  workerDelegate: route({
    key: "workerDelegate",
    method: "POST",
    path: "/worker/delegate",
    client: { resource: "worker", method: "delegate" },
    description: "#22: hand conversations of the calling agent to one of its Workers (postOnly: let it post there); answered by the daemon, per target. A daemon without it answers 404.",
    request: { body: daemonApiWorkerDelegateBodySchema },
    response: { body: daemonApiWorkerDelegateResponseSchema },
  }),
  workerUndelegate: route({
    key: "workerUndelegate",
    method: "POST",
    path: "/worker/undelegate",
    client: { resource: "worker", method: "undelegate" },
    description: "#22: take conversations back from one of the calling agent's Workers, which keeps the rest; answered by the daemon, per target. A daemon without it answers 404.",
    request: { body: daemonApiWorkerUndelegateBodySchema },
    response: { body: daemonApiWorkerUndelegateResponseSchema },
  }),
  workerReport: route({
    key: "workerReport",
    method: "POST",
    path: "/worker/report",
    client: { resource: "worker", method: "report" },
    description: "Worker v1, from a Worker: a report to its parent's inbox (worker:<name>); the Worker keeps going. Answered by the daemon.",
    request: { body: daemonApiWorkerReportBodySchema },
    response: { body: daemonApiWorkerReportResponseSchema },
  }),
  workerEnd: route({
    key: "workerEnd",
    method: "POST",
    path: "/worker/end",
    client: { resource: "worker", method: "end" },
    description: "Worker v1, from a Worker: end it and give its object back to its parent, with its end item. Answered by the daemon.",
    request: { body: daemonApiWorkerEndBodySchema },
    response: { body: daemonApiWorkerEndResponseSchema },
  }),
  workerFollow: route({
    key: "workerFollow",
    method: "POST",
    path: "/worker/follow",
    client: { resource: "worker", method: "follow" },
    description: "Worker v1, from a Worker: follow an app item (`app:<app>/<ref>`, e.g. the pull request it opened); its notices come to the Worker instead of its parent while the Worker holds its conversation. Answered by the daemon.",
    request: { body: daemonApiWorkerFollowBodySchema },
    response: { body: daemonApiWorkerFollowResponseSchema },
  }),
  wakeHintsFetch: route({
    key: "wakeHintsFetch",
    method: "GET",
    path: "/wake-hints",
    client: { resource: "wakeHints", method: "fetch" },
    description: "Peek content-free wake hints without advancing delivery cursors.",
    request: { query: daemonApiWakeHintsQuerySchema },
    response: { body: daemonApiWakeHintsFetchResponseSchema },
  }),
  activityForward: route({
    key: "activityForward",
    method: "POST",
    path: "/activity",
    client: { resource: "activity", method: "forward" },
    description: "Forward plugin-observed activity from a local bridge to the daemon/server activity ingest path.",
    request: { body: daemonApiActivityForwardBodySchema },
    response: { body: daemonApiActivityForwardResponseSchema },
  }),
} as const;

export type DaemonApiContract = typeof daemonApiContract;
export type DaemonApiRouteKey = keyof DaemonApiContract;

export type DaemonApiRequestQueryByRoute = {
  [K in DaemonApiRouteKey]: DaemonApiContract[K]["request"] extends { query: infer S extends z.ZodType }
    ? z.infer<S>
    : never;
};

export type DaemonApiRequestBodyByRoute = {
  [K in DaemonApiRouteKey]: DaemonApiContract[K]["request"] extends { body: infer S extends z.ZodType }
    ? z.infer<S>
    : never;
};

export type DaemonApiResponseByRoute = {
  [K in DaemonApiRouteKey]: z.infer<DaemonApiContract[K]["response"]["body"]>;
};

export function parseDaemonApiResponse<K extends DaemonApiRouteKey>(
  routeKey: K,
  data: unknown,
): DaemonApiResponseByRoute[K] {
  return daemonApiContract[routeKey].response.body.parse(data) as DaemonApiResponseByRoute[K];
}
