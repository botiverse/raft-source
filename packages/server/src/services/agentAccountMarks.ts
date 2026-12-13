// The names on a message an agent reads, and whether each is a live
// account's own handle. A message's sender, the assistant that sent it for
// its owner (`delegatedBy`) and its own task's assignee are stored by id and
// named from `users.name` / `agents.name` when the message is read. That name
// is a handle only while the account is live (liveActorNames: an agent that
// is not deleted; a person with a name who is not retired). A deleted agent's
// handle is free for another agent, a deleted person's name is a tombstone, a
// nameless person is named by a stand-in. An agent that reads such a name as
// `@name` attributes the message to, or addresses, the wrong account.
//
// So every name an agent receives goes out with its mark, decided here:
// - Stored rows (history, search, thread context, catch-up, the routes'
//   answers): withAgentAccountMarks, the one agent-only step, puts the marks
//   on a copy of each row and records that it ran. The rows people's clients
//   are served from never carry the keys.
// - The mappers that turn a row into what an agent receives read the marks
//   through agentSenderMarkOf / agentTaskAssigneeMarkOf / agentDelegatedByOf:
//   a row the step never saw is marked. A read path that forgets the step
//   prints no handle at all, instead of an unchecked one.
// - Live delivery reads the sender once (messageService getSenderIdentity)
//   and prints through agentSenderNameFields, name and mark together.
// - An inbox row names its latest message's sender from the page's one
//   message query, which joins the sender's row: agentInboxLatestSenderOf
//   decides the mark from those columns, agentInboxLatestSenderMarkField
//   spells it for each of the two row shapes.
// - A task's own rows name people under other keys, each from rows a read
//   already made: its creator and assignee (agentTaskActorMarkFields; the
//   board, `--mine`, the task view), a history event's actor
//   (agentTaskHistoryActorMarkField), who handed a held task over and who
//   holds a task an agent's claim was refused for (agentNamedActorMarkField).
//   An attachment comment is a message row: it takes the step.
//
// The rule everywhere is "mark unless found live": a missing row, an id that
// is not an id, an unknown actor type or a failed lookup is marked. One
// exception: an inbox row names its latest sender only when the sender's row
// has a name, so a sender with no row has no name there and no mark ("no
// name, no mark": the mark says what a name is, and there is none to read).
import { getDb, type DatabaseExecutor } from "../db/index";
import { UUID_RE } from "../lib/messageId";
import { actorKey, isLiveAgentRow, isLiveUserRow, liveActorNames, type ActorRef } from "../platform/actors";

// The rule for "live" is platform/actors.ts' (liveActorNames and its two row predicates); nothing here restates it.
export { isLiveAgentRow, isLiveUserRow };

/**
 * Set on a row by withAgentAccountMarks: the step ran for it. A symbol key:
 * it is copied by a spread like any own key, and never serialised, so it
 * reaches no client.
 */
const AGENT_ACCOUNT_MARKS_READ = Symbol("agentAccountMarksRead");

/** The row fields the marks are decided from; all optional, as the callers' rows are of many shapes. */
export type AgentAccountMarkableRow = {
  senderType?: unknown;
  senderId?: unknown;
  messageType?: unknown;
  taskAssigneeType?: unknown;
  taskAssigneeId?: unknown;
  delegatedByAgentId?: unknown;
  delegatedBy?: unknown;
};

/** What withAgentAccountMarks adds: each key only as `true`, on the rows it applies to. */
export type AgentAccountMarks = {
  /** The sender's name is not a live account's own handle. */
  senderNoCurrentHandle?: true;
  /** The task assignee's name is not a live account's own handle. */
  taskAssigneeNoCurrentHandle?: true;
};

/**
 * The actor a row names by a type and an id, or null when they name none (an
 * id that is not an id, a type that is not a person's or an agent's). A null
 * is never live: liveActorKeys is asked only for refs, and has only their keys.
 */
export function actorRefOf(type: unknown, id: unknown): ActorRef | null {
  if (typeof id !== "string" || !UUID_RE.test(id)) return null;
  // Rows name a person `user`; agent-facing shapes name one `human`.
  if (type === "user" || type === "human") return { type: "user", id };
  if (type === "agent") return { type: "agent", id };
  return null;
}

/** Whether a row's sender is an account at all: not Raft itself (a system message) and not someone outside Raft (`external_sender` names those). */
function hasAccountSender(row: AgentAccountMarkableRow): boolean {
  return row.messageType !== "system" && row.senderType !== "external_projection" && row.senderType !== "third_party_app" && row.senderType !== "system";
}

/** The id of the assistant a row was sent by for its owner: the column, else the label's. */
function delegatedByAgentIdOf(row: AgentAccountMarkableRow): unknown {
  if (row.delegatedByAgentId) return row.delegatedByAgentId;
  const label = row.delegatedBy;
  return label && typeof label === "object" ? (label as { id?: unknown }).id : null;
}

/**
 * The keys (actorKey) of the given actors that are live accounts. A failed
 * lookup finds no one live: a name that could not be checked is not written
 * as a handle.
 */
export async function liveActorKeys(actors: ReadonlyArray<ActorRef | null>, executor: DatabaseExecutor = getDb()): Promise<ReadonlySet<string>> {
  return liveKeysOf(actors.filter((actor): actor is ActorRef => actor !== null), executor);
}

/** Whether `actor` is one of the live accounts liveActorKeys found: a null (no actor named) never is. */
export function isLiveActor(live: ReadonlySet<string>, actor: ActorRef | null): boolean {
  return actor !== null && live.has(actorKey(actor));
}

async function liveKeysOf(actors: readonly ActorRef[], executor: DatabaseExecutor): Promise<ReadonlySet<string>> {
  if (actors.length === 0) return new Set();
  try {
    return new Set((await liveActorNames(actors, executor)).keys());
  } catch (err) {
    console.error("[agentAccountMarks] live account lookup failed:", err);
    return new Set();
  }
}

/**
 * These message rows, for an agent: a copy of each with the marks on the
 * names it carries, and the record that the step ran.
 * - `senderNoCurrentHandle: true` when the sender is an account (not a system
 *   message, not someone outside Raft) that is not found live.
 * - `taskAssigneeNoCurrentHandle: true` when the row's own task (a task from
 *   before task v2) has an assignee that is not found live.
 * - `delegatedBy.no_current_handle: true` when the assistant that sent the
 *   message for its owner is not found live.
 * Agents only: the rows people's clients are served from do not carry the
 * keys. One live-account read for the page (two queries: people, agents),
 * none when no row names an account.
 */
export async function withAgentAccountMarks<T extends AgentAccountMarkableRow>(
  rows: readonly T[],
  executor: DatabaseExecutor = getDb(),
): Promise<Array<T & AgentAccountMarks>> {
  const wanted = new Map<string, ActorRef>();
  const want = (ref: ActorRef | null) => {
    if (ref) wanted.set(actorKey(ref), ref);
  };
  for (const row of rows) {
    if (hasAccountSender(row)) want(actorRefOf(row.senderType, row.senderId));
    if (row.taskAssigneeId) want(actorRefOf(row.taskAssigneeType, row.taskAssigneeId));
    want(actorRefOf("agent", delegatedByAgentIdOf(row)));
  }
  const live = await liveActorKeys([...wanted.values()], executor);
  const isLive = (type: unknown, id: unknown) => isLiveActor(live, actorRefOf(type, id));
  return rows.map((row) => {
    const { senderNoCurrentHandle: _sender, taskAssigneeNoCurrentHandle: _assignee, ...rest } = row as T & AgentAccountMarks;
    const label = row.delegatedBy;
    const marked = {
      ...rest,
      ...(hasAccountSender(row) && !isLive(row.senderType, row.senderId) ? { senderNoCurrentHandle: true as const } : {}),
      ...(row.taskAssigneeId && !isLive(row.taskAssigneeType, row.taskAssigneeId) ? { taskAssigneeNoCurrentHandle: true as const } : {}),
      ...(label && typeof label === "object" && !isLive("agent", delegatedByAgentIdOf(row))
        ? { delegatedBy: { ...label, no_current_handle: true as const } }
        : {}),
      [AGENT_ACCOUNT_MARKS_READ]: true,
    };
    return marked as unknown as T & AgentAccountMarks;
  });
}

/** Whether withAgentAccountMarks ran for this row. */
export function hasAgentAccountMarks(row: object): boolean {
  return (row as { [AGENT_ACCOUNT_MARKS_READ]?: unknown })[AGENT_ACCOUNT_MARKS_READ] === true;
}

/**
 * Whether an agent must not read this row's sender name as a handle: the
 * step marked it, or the step never ran for the row. Never for a row whose
 * sender is not an account.
 */
export function agentSenderMarkOf(row: AgentAccountMarkableRow & AgentAccountMarks): boolean {
  if (!hasAccountSender(row)) return false;
  return row.senderNoCurrentHandle === true || !hasAgentAccountMarks(row);
}

/**
 * The sender's mark as an agent-facing envelope carries it, in the envelope's
 * key style: `{ sender_no_current_handle: true }` (`snake`: deliveries,
 * resolve, thread context) or `{ senderNoCurrentHandle: true }` (`camel`:
 * history and mutation rows), or nothing. Spread it right after the
 * envelope's sender name: a row the step never saw is marked.
 */
export function agentSenderMarkField(row: AgentAccountMarkableRow & AgentAccountMarks, keys: "snake"): { sender_no_current_handle?: true };
export function agentSenderMarkField(row: AgentAccountMarkableRow & AgentAccountMarks, keys: "camel"): { senderNoCurrentHandle?: true };
export function agentSenderMarkField(row: AgentAccountMarkableRow & AgentAccountMarks, keys: "snake" | "camel"): { sender_no_current_handle?: true; senderNoCurrentHandle?: true } {
  if (!agentSenderMarkOf(row)) return {};
  return keys === "snake" ? { sender_no_current_handle: true } : { senderNoCurrentHandle: true };
}

/**
 * Whether an agent must not read this row's own task assignee name as a
 * handle: the step marked it, or the row names an assignee and the step
 * never ran for it. A row with no assignee name and no mark says nothing.
 */
export function agentTaskAssigneeMarkOf(row: AgentAccountMarkableRow & AgentAccountMarks, name: string | null): boolean {
  if (!row.taskAssigneeId) return false;
  return row.taskAssigneeNoCurrentHandle === true || (name !== null && !hasAgentAccountMarks(row));
}

/**
 * `delegated_by` of a row's `delegatedBy` label, as an agent-facing envelope
 * carries it: the assistant's name, and `no_current_handle: true` unless the
 * step found that assistant live (the label's own `deleted` counts too).
 * Nothing when the row has no label.
 */
export function agentDelegatedByOf(row: AgentAccountMarkableRow): { delegated_by?: { name: string; no_current_handle?: true } } {
  const label = row.delegatedBy;
  if (!label || typeof label !== "object") return {};
  const { name, no_current_handle: mark, deleted } = label as { name?: unknown; no_current_handle?: unknown; deleted?: unknown };
  if (typeof name !== "string" || !name) return {};
  const marked = mark === true || deleted === true || !hasAgentAccountMarks(row);
  return { delegated_by: { name, ...(marked ? { no_current_handle: true as const } : {}) } };
}

/**
 * A row's `delegatedBy` label for a camel envelope, which carries the label
 * itself: the same label, with `no_current_handle: true` unless the step
 * found the assistant live. Nothing when the row has no label.
 */
export function agentDelegatedByLabelField(row: AgentAccountMarkableRow): { delegatedBy?: Record<string, unknown> } {
  const label = row.delegatedBy;
  if (!label || typeof label !== "object") return {};
  const { no_current_handle: mark, deleted } = label as { no_current_handle?: unknown; deleted?: unknown };
  const marked = mark === true || deleted === true || !hasAgentAccountMarks(row);
  return marked ? { delegatedBy: { ...label, no_current_handle: true } } : {};
}

/**
 * What an inbox page's message query reads of a message's sender, beside the
 * message's own type columns: the name and `retired_at` of its `users` row,
 * or the name and `deleted_at` of its `agents` row with that agent's server's
 * `deleted_at` (left joins: all null when the sender is not of that kind, or
 * has no row).
 */
export type AgentInboxLatestSenderColumns = {
  messageType: unknown;
  senderType: unknown;
  userName: string | null;
  userRetiredAt: Date | null;
  agentName: string | null;
  agentDeletedAt: Date | null;
  agentServerDeletedAt: Date | null;
};

/** What agentInboxLatestSenderOf reads of an inbox row's latest sender. */
export type AgentInboxLatestSender = { name: string | null; type: "human" | "agent" | null; noCurrentHandle: boolean };

/**
 * The latest sender an inbox row names: the name these rows always carried
 * (`users.name` / `agents.name`; none for Raft itself, an App or someone
 * outside Raft), and whether that name is not a live account's own handle
 * (isLiveUserRow, isLiveAgentRow on the joined row). No name, no mark: there
 * is nothing an agent could read as a handle.
 */
export function agentInboxLatestSenderOf(row: AgentInboxLatestSenderColumns): AgentInboxLatestSender {
  if (!hasAccountSender(row)) return { name: null, type: null, noCurrentHandle: false };
  if (row.senderType === "user") {
    return { name: row.userName, type: "human", noCurrentHandle: row.userName !== null && !isLiveUserRow({ name: row.userName, retiredAt: row.userRetiredAt }) };
  }
  if (row.senderType === "agent") {
    return { name: row.agentName, type: "agent", noCurrentHandle: row.agentName !== null && !isLiveAgentRow({ deletedAt: row.agentDeletedAt, serverDeletedAt: row.agentServerDeletedAt }) };
  }
  return { name: null, type: null, noCurrentHandle: false };
}

/**
 * The latest sender's kind and mark as an inbox row carries them, in the
 * row's shape: `{ no_current_handle: true }` inside an item row's
 * `latestSender` object (`object`, as `delegated_by` carries it; that object
 * has its own `type`), or `{ latestSenderType, latestSenderNoCurrentHandle:
 * true }` beside a conversation row's `latestSenderName` (`flat`: the kind
 * whenever the row names a sender, as that row has no sender type of its own;
 * the mark only for a name that is not a live account's own handle). Nothing
 * for a row that names no sender. Spread it right after the name.
 */
export function agentInboxLatestSenderMarkField(sender: AgentInboxLatestSender, shape: "object"): { no_current_handle?: true };
export function agentInboxLatestSenderMarkField(sender: AgentInboxLatestSender, shape: "flat"): { latestSenderType?: "human" | "agent"; latestSenderNoCurrentHandle?: true };
export function agentInboxLatestSenderMarkField(sender: AgentInboxLatestSender, shape: "object" | "flat"): { no_current_handle?: true; latestSenderType?: "human" | "agent"; latestSenderNoCurrentHandle?: true } {
  if (!sender.name || sender.type === null) return {};
  const marked = sender.noCurrentHandle;
  if (shape === "object") return marked ? { no_current_handle: true } : {};
  return { latestSenderType: sender.type, ...(marked ? { latestSenderNoCurrentHandle: true as const } : {}) };
}

/**
 * The marks of a task's own row (the board, `--mine`, the task view), from
 * whether its creator and its assignee were found live in the reads the task
 * enrichment already makes (taskService enrichTaskRows: isLiveUserRow,
 * isLiveAgentRow on the rows it names them from). `createdByNoCurrentHandle:
 * true`: `createdByHandle` / `createdByName` is not a live account's own
 * handle; `claimedByNoCurrentHandle: true`: `claimedByName` is not. A task
 * with no assignee (`assigneeLive: null`) has no assignee mark. Agents only:
 * the rows people's clients are served from do not carry the keys.
 */
export function agentTaskActorMarkFields(task: { creatorLive: boolean; assigneeLive: boolean | null }): { createdByNoCurrentHandle?: true; claimedByNoCurrentHandle?: true } {
  return {
    ...(task.creatorLive ? {} : { createdByNoCurrentHandle: true as const }),
    ...(task.assigneeLive === false ? { claimedByNoCurrentHandle: true as const } : {}),
  };
}

/**
 * The mark of a task history event's `actorName` (`raft task history`):
 * `{ actorNoCurrentHandle: true }` for an actor with a name that was not
 * found live (taskService listTaskHistory, on the rows it names them from).
 * Raft itself (`system`) and an actor with no name carry none: there is no
 * name an agent could read as a handle.
 */
export function agentTaskHistoryActorMarkField(actor: { type: unknown; name: string | null; live: boolean }): { actorNoCurrentHandle?: true } {
  return actor.type === "system" || actor.name === null || actor.live ? {} : { actorNoCurrentHandle: true };
}

/**
 * The mark of a name that stands in an object of its own (a task hold's
 * `assignedBy`, a claim conflict's `currentAssignee`): `{ no_current_handle: true }` for a name that was not found
 * live, as `delegated_by` carries it; nothing for no name.
 */
export function agentNamedActorMarkField(actor: { name: string | null; live: boolean }): { no_current_handle?: true } {
  return actor.name === null || actor.live ? {} : { no_current_handle: true };
}
