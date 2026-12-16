// Hints: the "run this next" pointers in agent-facing text and in an
// outcome's `next`, in one structured form.
//
// A hint is the CLI words after `raft` (exactly as the CLI prints them, quotes
// included) plus, when an operation does the same thing, that operation's
// manifest name and arguments in manifest shape. `formatHint` renders it: the
// CLI form by default (byte-identical to the hand-written strings it
// replaced, so the CLI's pinned output does not move), or, for runtimes that
// call operations as model tools (`createRaft({ hints: "tool" })`), the tool
// call: `messages_read({ target: "#ops" })`.
//
// Every hint in packages/shared/src/agentOps, agentText and agentMessageText
// comes from a builder in `RAFT_HINTS`; hint.test.ts forbids hand-written
// `raft <group> <command>` strings there and pins every builder's CLI form,
// and the SDK checks every builder's arguments against the operation's schema.

import { parseRaftRefTarget } from "../raftRefs";

/** How hints are rendered: `cli` (default) as `raft …` commands, `tool` as operation tool calls. */
export type RaftHintStyle = "cli" | "tool";

/** Options every hint-rendering operation accepts. */
export interface RaftHintOptions {
  hints?: RaftHintStyle;
}

/** The operation a next step maps to: manifest name and arguments in manifest shape. */
export interface RaftNextOperation {
  /** Manifest name (`RAFT_OPERATIONS`), for example `messages.read`. */
  name: string;
  args: Record<string, unknown>;
  /** Some required arguments are left for the caller (for example a message's `content`). */
  partial?: true;
}

export interface RaftHint {
  /** The CLI words after `raft`, as printed (quoted values keep their quotes). */
  cli: readonly string[];
  /** The operation that does the same; absent when no operation does (admin writes left to humans). */
  op?: RaftNextOperation;
  /** Required arguments the caller fills in; the tool form shows them as `name: …`. Present exactly when `op.partial`. */
  fill?: readonly string[];
  /** The operation is a typed method only (binary result, not a model tool); the tool form is a code call. */
  codeOnly?: true;
}

/** `tasks.updateStatus` → `tasks_update_status`: the manifest's tool name for an operation name. */
export function raftToolNameFor(name: string): string {
  return name.replace(/\./g, "_").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

/** Tool-form wording for a CLI command that has no operation. */
export const RAFT_NO_TOOL_WORDING = "ask a human via an action card (`actions_prepare`)";

const ELLIPSIS = "…";

function q(value: string): string {
  return `"${value}"`;
}

/** A `<placeholder>` bare, anything else quoted. */
function placeholderOrQuoted(value: string): string {
  return value.startsWith("<") ? value : q(value);
}

/** #22 part 7 (Sage): a Worker's name (`w1`) bare, as every command that names one prints it; else as placeholderOrQuoted. */
function workerOrQuoted(value: string): string {
  return /^w[1-9][0-9]*$/u.test(value) ? value : placeholderOrQuoted(value);
}

function hint(cli: readonly string[], op?: { name: string; args: Record<string, unknown> }, fill?: readonly string[]): RaftHint {
  if (!op) return { cli };
  const args = Object.fromEntries(Object.entries(op.args).filter(([, value]) => value !== undefined));
  return fill && fill.length > 0
    ? { cli, op: { name: op.name, args, partial: true }, fill }
    : { cli, op: { name: op.name, args } };
}

function toolArgs(hint: RaftHint): string {
  const parts = Object.entries(hint.op?.args ?? {}).map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
  for (const key of hint.fill ?? []) parts.push(`${key}: ${ELLIPSIS}`);
  return parts.length > 0 ? `{ ${parts.join(", ")} }` : "{}";
}

/** Render a hint: `raft message read --target "#ops"` (cli) or `messages_read({ target: "#ops" })` (tool). */
export function formatHint(hint: RaftHint, style: RaftHintStyle = "cli"): string {
  if (style === "cli") return ["raft", ...hint.cli].join(" ");
  if (!hint.op) return RAFT_NO_TOOL_WORDING;
  if (hint.codeOnly) return `raft.${hint.op.name}(${toolArgs(hint)})`;
  return `${raftToolNameFor(hint.op.name)}(${toolArgs(hint)})`;
}

/** Just the command's name, for prose that lists commands: `raft channel join` (cli) or `channels_join` (tool). */
export function formatHintName(hint: RaftHint, style: RaftHintStyle = "cli"): string {
  if (style === "cli") return ["raft", ...hint.cli].join(" ");
  if (!hint.op) return RAFT_NO_TOOL_WORDING;
  return hint.codeOnly ? `raft.${hint.op.name}` : raftToolNameFor(hint.op.name);
}

/** A flag named in prose: `--limit` (cli) or `limit` (tool, the argument name). */
export function formatHintFlag(flag: string, arg: string, style: RaftHintStyle = "cli"): string {
  return style === "cli" ? `--${flag}` : arg;
}

/**
 * The hint as a next step: `command` is the rendered hint, `operation` the
 * structured call (when there is one). `args` keeps the step's own arguments.
 */
export function hintStep(
  kind: string,
  hint: RaftHint,
  why: string,
  style: RaftHintStyle = "cli",
  args?: Record<string, unknown>,
): { kind: string; command: string; args?: Record<string, unknown>; operation?: RaftNextOperation; why: string } {
  return {
    kind,
    command: formatHint(hint, style),
    ...(args ? { args } : {}),
    ...(hint.op ? { operation: hint.op } : {}),
    why,
  };
}

/** A conversation read window; `around` shows the short id the CLI prints and sends the full id. */
interface MessageReadHint {
  target: string;
  after?: number;
  before?: number;
  around?: { shown: string; id: string };
  /** Read the target's unread (`--unread`); never combined with after/before/around. */
  unread?: true;
  /** The window size the read that printed this hint asked for (`--limit`). */
  limit?: number;
}

/** One shell word: single quotes, as the CLI's search commands print values. */
export function shellWord(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** What every Manual fetch sends: what the user wants to accomplish, and why the Manual is needed now. */
export interface RaftManualContext {
  intent: string;
  reason: string;
}

/** A Manual fetch's intent or reason (or a push's title): double-quoted as the CLI's help prints them, single-quoted when it holds anything a shell reads inside double quotes. */
function manualContextWord(value: string): string {
  return /^[^"\\$`!]*$/.test(value) ? q(value) : shellWord(value);
}

/** An Artifact as a CLI argument: an id, an old name or a `<…>` placeholder bare; anything else (a title) quoted. */
function artifactWord(artifact: string): string {
  return /^(?:<[^<>]*>|[A-Za-z0-9_-]+)$/.test(artifact) ? artifact : shellWord(artifact);
}

/** A local path as one shell word: bare when it has only safe characters (`/tmp/q3/report.pdf`), else in single quotes. */
export function shellPathWord(path: string): string {
  return /^[A-Za-z0-9._/-]+$/.test(path) ? path : shellWord(path);
}

/** A local file name as a CLI argument: bare when it is plain (`comment-c_812-1.png`, a `<…>` placeholder), else quoted. */
function fileWord(file: string): string {
  return /^(?:<[^<>]*>|[A-Za-z0-9_][A-Za-z0-9_.-]*)$/.test(file) ? file : shellWord(file);
}

/** A recent text search continued from the server's cursor, with the caller's own query and filters. */
export interface MessageSearchContinueHint {
  query: string;
  target?: string;
  sender?: string;
  after?: string;
  before?: string;
  limit?: number;
  cursor: string;
}

/** `#channel:#7` / `dm:@peer:#7` / `lounge:@agent:#7` (raftRefs.ts parses; the separator lives there). */
function isTaskRefTarget(target: string): boolean {
  const parsed = parseRaftRefTarget(target);
  return parsed?.kind === "task" && (parsed.channelName !== undefined || parsed.peerName !== undefined || parsed.loungeAgentName !== undefined);
}

/**
 * The task a ref names, in the task operations' addressing (`tasks.reply`,
 * `tasks.read`): the board (`#channel`, `dm:@peer`, `lounge:@agent`) and the
 * number. Null for anything that is not a task ref.
 */
function taskRefOpArgs(ref: string): { target: string; taskNumber: number } | null {
  const parsed = parseRaftRefTarget(ref);
  if (parsed?.kind !== "task") return null;
  const target = parsed.channelName !== undefined
    ? `#${parsed.channelName}`
    : parsed.peerName !== undefined
      ? `dm:@${parsed.peerName}`
      : parsed.loungeAgentName !== undefined
        ? `lounge:@${parsed.loungeAgentName}`
        : null;
  return target ? { target, taskNumber: parsed.taskNumber } : null;
}

const RAFT_TASK_HINTS = {
  /**
   * Task v2: a task's own conversation, addressed by its ref (`#channel:#7`,
   * `dm:@peer:#7`). Replying and reading are operations (`tasks.reply`,
   * `tasks.read`, by board and number); viewing and following a task
   * conversation are CLI only: no SDK operation for them yet.
   */
  taskReply: (ref: string, attachmentId?: string): RaftHint => {
    const task = taskRefOpArgs(ref);
    return hint(
      [
        "task", "reply", q(ref),
        ...(attachmentId === undefined ? [] : ["--attachment-id", attachmentId]),
      ],
      task ? { name: "tasks.reply", args: { ...task, attachmentIds: attachmentId === undefined ? undefined : [attachmentId] } } : undefined,
      ["content"],
    );
  },
  taskRead: ({ ref, after, before, around, unread, limit }: { ref: string; after?: number; before?: number; around?: { shown: string; id: string }; unread?: true; limit?: number }): RaftHint => {
    const task = taskRefOpArgs(ref);
    return hint(
      [
        "task", "read", q(ref),
        ...(unread ? ["--unread"] : []),
        ...(after === undefined ? [] : ["--after", String(after)]),
        ...(before === undefined ? [] : ["--before", String(before)]),
        ...(around === undefined ? [] : ["--around", around.shown]),
        ...(limit === undefined ? [] : ["--limit", String(limit)]),
      ],
      task ? { name: "tasks.read", args: { ...task, after, before, around: around?.id, ...(unread ? { unread } : {}), limit } } : undefined,
    );
  },
  taskView: (ref: string): RaftHint => hint(["task", "view", q(ref)]),
  /** A task's event history (each hand-over with its whole reason); CLI only. */
  taskHistory: ({ target, taskNumber }: { target: string; taskNumber: number }): RaftHint => hint(["task", "history", "--target", q(target), "--number", String(taskNumber)]),
  taskFollow: (ref: string): RaftHint => hint(["task", "follow", q(ref)]),
  taskUnfollow: (ref: string): RaftHint => hint(["task", "unfollow", q(ref)]),
  /** The task reply / read commands by name (prose). */
  taskReplyName: (): RaftHint => hint(["task", "reply"], { name: "tasks.reply", args: {} }, ["target", "taskNumber", "content"]),
  taskReadName: (): RaftHint => hint(["task", "read"], { name: "tasks.read", args: {} }, ["target", "taskNumber"]),
  /** The task status / assign / claim commands by name (prose, e.g. the idle task reminder). */
  taskUpdateName: (): RaftHint => hint(["task", "update"], { name: "tasks.updateStatus", args: {} }, ["target", "taskNumber", "status"]),
  /** Set one task's status by its ref: `raft task update "#ops:#12" --status closed`. */
  taskUpdateStatus: ({ ref, status }: { ref: string; status: "backlog" | "todo" | "in_progress" | "in_review" | "done" | "closed" }): RaftHint => {
    const task = taskRefOpArgs(ref);
    return hint(["task", "update", q(ref), "--status", status], task ? { name: "tasks.updateStatus", args: { ...task, status } } : undefined);
  },
  taskAssignName: (): RaftHint => hint(["task", "assign"], { name: "tasks.assign", args: {} }, ["target", "taskNumber", "assignee"]),
  /** The hand-off a refusal asks for (task_assign_reason_required): the same task and assignee, with the reason left to fill. */
  taskAssignWithReason: ({ ref, target, taskNumber, assignee }: { ref: string; target: string; taskNumber: number; assignee: string }): RaftHint => hint(
    ["task", "assign", q(ref), assignee, "--reason", q(ELLIPSIS)],
    { name: "tasks.assign", args: { target, taskNumber, assignee } },
    ["reason"],
  ),
  /** Giving a task to someone else (the assignee can't start): the task's ref when known, the new assignee left to fill. */
  taskReassign: (ref: string | null): RaftHint => hint(
    ["task", "assign", ref ? q(ref) : "\"<task ref>\"", "@<other>"],
    { name: "tasks.assign", args: {} },
    ["target", "taskNumber", "assignee"],
  ),
  /** Handing a task to someone with what it waits on them for (the idle task reminder's rule): the reason travels with the assignment. */
  taskHandoff: (): RaftHint => hint(
    ["task", "assign", q("#channel:#N"), "@who", "--reason", q("what you need from them")],
    { name: "tasks.assign", args: {} },
    ["target", "taskNumber", "assignee", "reason"],
  ),
  taskClaimName: (): RaftHint => hint(["task", "claim"], { name: "tasks.claim", args: {} }, ["target", "taskNumbers"]),
  /** A board's tasks (the idle task reminder, naming the boards in prose). */
  taskListName: (): RaftHint => hint(["task", "list", "--target", "<board>"], { name: "tasks.list", args: {} }, ["target"]),
  /** The agent's own open tasks across channels (the idle task reminder, past the tasks it names). */
  taskListMine: (): RaftHint => hint(["task", "list", "--mine"], { name: "tasks.list", args: { mine: true } }),
} satisfies Record<string, (...args: never[]) => RaftHint>;

/**
 * Every hint the shared formatters and operations produce. Placeholder
 * arguments (`<name>`, `"…"`) are `fill` keys: the CLI form prints the
 * placeholder, the tool form `name: …`.
 */
export const RAFT_HINTS = {
  /** The Apps this agent can use on this server and how (`raft integration list`). */
  integrationList: (): RaftHint => hint(["integration", "list"]),
  // A task ref (`#channel:#7`) is never a message target: the read / send
  // hints for one are the task commands (`raft task read|reply <ref>`).
  messageRead: ({ target, after, before, around, unread, limit }: MessageReadHint): RaftHint => isTaskRefTarget(target)
    ? RAFT_TASK_HINTS.taskRead({ ref: target, after, before, around, unread, limit })
    : hint(
    [
      "message", "read", "--target", q(target),
      ...(unread ? ["--unread"] : []),
      ...(after === undefined ? [] : ["--after", String(after)]),
      ...(before === undefined ? [] : ["--before", String(before)]),
      ...(around === undefined ? [] : ["--around", around.shown]),
      ...(limit === undefined ? [] : ["--limit", String(limit)]),
    ],
    { name: "messages.read", args: { target, after, before, around: around?.id, ...(unread ? { unread } : {}), limit } },
  ),
  /** Continue a recent text search below what the previous page covered. */
  messageSearch: ({ query, target, sender, after, before, limit, cursor }: MessageSearchContinueHint): RaftHint => hint(
    [
      // A text-free search in a channel continues without --query (#proj-o11y:#72).
      "message", "search", ...(query ? ["--query", shellWord(query)] : []),
      ...(target === undefined ? [] : ["--target", shellWord(target)]),
      ...(sender === undefined ? [] : ["--sender", shellWord(sender)]),
      ...(after === undefined ? [] : ["--after", shellWord(after)]),
      ...(before === undefined ? [] : ["--before", shellWord(before)]),
      ...(limit === undefined ? [] : ["--limit", String(limit)]),
      "--sort", "recent", "--cursor", shellWord(cursor),
    ],
    { name: "messages.search", args: { ...(query ? { query } : {}), target, sender, after, before, limit, sort: "recent", cursor } },
  ),
  /** A new text search of messages (first page, relevance), e.g. from an Artifact search that found nothing. */
  messageSearchQuery: ({ query, target }: { query: string; target?: string }): RaftHint => hint(
    ["message", "search", "--query", shellWord(query), ...(target === undefined ? [] : ["--target", shellWord(target)])],
    { name: "messages.search", args: { query, target } },
  ),
  /** Send into a conversation; `content` is always the caller's. Without a target the target is left too. */
  messageSend: ({ target, attachmentId, targetConfirmed }: { target?: string; attachmentId?: string; targetConfirmed?: true }): RaftHint => target !== undefined && isTaskRefTarget(target)
    ? RAFT_TASK_HINTS.taskReply(target, attachmentId)
    : hint(
    [
      "message", "send",
      ...(target === undefined ? [] : ["--target", target.startsWith("<") ? target : q(target)]),
      ...(attachmentId === undefined ? [] : ["--attachment-id", attachmentId]),
      ...(targetConfirmed ? ["--target-confirmed"] : []),
    ],
    { name: "messages.send", args: { target, attachmentIds: attachmentId === undefined ? undefined : [attachmentId], ...(targetConfirmed ? { targetConfirmed } : {}) } },
    target === undefined ? ["target", "content"] : ["content"],
  ),
  /**
   * Send a message whose text is known (an Artifact's link after a push): the CLI form runs as
   * printed, the text given on stdin as a here-string (or a `RAFTMSG` heredoc for a task ref,
   * routed to `task reply`); the tool form carries it as `content`.
   */
  messageSendContent: ({ target, content }: { target: string; content: string }): RaftHint => {
    if (isTaskRefTarget(target)) {
      const task = taskRefOpArgs(target);
      return hint(
        ["task", "reply", q(target), `<<'RAFTMSG'\n${content}\nRAFTMSG`],
        task ? { name: "tasks.reply", args: { ...task, content } } : undefined,
      );
    }
    return hint(
      ["message", "send", "--target", q(target), `<<<${shellWord(content)}`],
      { name: "messages.send", args: { target, content } },
    );
  },
  /**
   * Reply in a conversation, the reply left to the caller: the CLI form gives
   * it on stdin as a here-string placeholder (`<<<'<your reply>'`), the tool
   * form leaves `content` to fill. A task ref is replied to with `task reply`.
   */
  messageReply: ({ target }: { target: string }): RaftHint => isTaskRefTarget(target)
    ? RAFT_TASK_HINTS.taskReply(target)
    : hint(
      ["message", "send", "--target", q(target), `<<<${shellWord("<your reply>")}`],
      { name: "messages.send", args: { target } },
      ["content"],
    ),
  /** The send command's name alone (prose, never a call). */
  messageSendName: (): RaftHint => hint(["message", "send"], { name: "messages.send", args: {} }, ["target", "content"]),
  /**
   * Edit or delete one of the caller's own messages (#proj-chat:#56), by the short id a notice or a
   * receipt prints; an edit's new text is the caller's (stdin).
   */
  messageEdit: ({ id }: { id: string }): RaftHint => hint(["message", "edit", "--id", id], { name: "messages.edit", args: { messageId: id } }, ["content"]),
  messageDelete: ({ id }: { id: string }): RaftHint => hint(["message", "delete", "--id", id], { name: "messages.delete", args: { messageId: id } }),
  messageEditName: (): RaftHint => hint(["message", "edit"], { name: "messages.edit", args: {} }, ["messageId", "content"]),
  /** Replace a card message's card; the card file is the caller's. */
  messageUpdateCard: ({ id }: { id: string }): RaftHint => hint(["message", "update-card", "--message-id", id, "--card", "<file>"], { name: "messages.updateCard", args: { messageId: id } }, ["card"]),
  /** Read one message by its id. */
  messageResolve: ({ id }: { id: string }): RaftHint => hint(["message", "resolve", id], { name: "messages.resolve", args: { messageId: id } }),
  messageCheck: (): RaftHint => hint(["message", "check"], { name: "inbox.check", args: {} }),
  inboxList: ({ view, before }: { view?: "mentions"; before?: number } = {}): RaftHint => hint(
    [
      "inbox", "check",
      ...(view === undefined ? [] : ["--view", view]),
      ...(before === undefined ? [] : ["--before", String(before)]),
    ],
    { name: "inbox.list", args: { view, before } },
  ),
  /** RFC 081: read one page of one inbox item (SDK `inbox.read`). `cursor` is a reminder's next page. */
  /** The rest of a message whose body goes on past one page: from the byte offset the page gave. */
  messageResolveFrom: ({ messageId, from }: { messageId: string; from: number }): RaftHint => hint(
    ["message", "resolve", messageId, "--from", String(from)],
    { name: "messages.resolve", args: { messageId, from } },
  ),
  inboxRead: ({ target, cursor }: { target: string; cursor?: string }): RaftHint => hint(
    [
      "inbox", "read", "--target", q(target),
      ...(cursor === undefined ? [] : ["--cursor", cursor]),
    ],
    { name: "inbox.read", args: { target, cursor } },
  ),
  /** RFC 081: dismiss one item, or every item with no activity since `before`, without reading. CLI only. */
  inboxDismiss: ({ target, before }: { target?: string; before?: string } = {}): RaftHint => hint([
    "inbox", "dismiss",
    ...(target === undefined ? [] : ["--target", q(target)]),
    ...(before === undefined ? [] : ["--before", before]),
  ]),
  /**
   * Worker v1: read a Worker's items in the parent's inbox (`worker:w1`). The
   * target is printed bare, as the reviewed inbox row has it. CLI only: the
   * daemon answers it, no SDK operation reads it.
   */
  inboxReadWorker: (target: string): RaftHint => hint(["inbox", "read", "--target", target]),
  /**
   * Worker v1, `raft worker`: CLI only (the daemon answers each; no SDK
   * operation). An object or Worker is quoted; a `<placeholder>` is printed bare.
   */
  /**
   * `runtime`, `model`, `effort` and `expiresIn`: an id, level or duration,
   * or a `<placeholder>`, printed bare. `target`: quoted, a `<placeholder>`
   * bare. `rule`: always quoted.
   */
  workerStart: ({ target, briefFile, runtime, model, effort, rule, expiresIn, noOutputAfter }: { target?: string; briefFile?: string; runtime?: string; model?: string; effort?: string; rule?: string; expiresIn?: string; noOutputAfter?: string } = {}): RaftHint => hint([
    "worker", "start",
    ...(target === undefined ? [] : ["--target", placeholderOrQuoted(target)]),
    ...(briefFile === undefined ? [] : ["--brief-file", q(briefFile)]),
    ...(runtime === undefined ? [] : ["--runtime", runtime]),
    ...(model === undefined ? [] : ["--model", model]),
    ...(effort === undefined ? [] : ["--effort", effort]),
    ...(rule === undefined ? [] : ["--rule", q(rule)]),
    ...(expiresIn === undefined ? [] : ["--expires-in", expiresIn]),
    ...(noOutputAfter === undefined ? [] : ["--no-output-after", noOutputAfter]),
  ]),
  /** What a Worker of the caller can run on here (`raft worker runtimes`). */
  workerRuntimes: (): RaftHint => hint(["worker", "runtimes"]),
  workerList: (what?: string): RaftHint => hint(["worker", "list", ...(what === undefined ? [] : [workerOrQuoted(what)])]),
  workerSend: (what: string, { interrupt }: { interrupt?: boolean } = {}): RaftHint => hint(["worker", "send", workerOrQuoted(what), ...(interrupt ? ["--interrupt"] : [])]),
  /** #37: one message to several Workers: `--all`, or `--to` with names or conversations (`w3,w5`; a `<placeholder>` bare), comma-separated. CLI only. */
  workerSendSeveral: (to: "all" | readonly string[]): RaftHint => hint(["worker", "send", ...(to === "all" ? ["--all"] : ["--to", to.map((each) => (each.startsWith("<") || /^w[1-9][0-9]*$/u.test(each) ? each : q(each))).join(",")])]),
  workerStop: (what: string): RaftHint => hint(["worker", "stop", workerOrQuoted(what)]),
  /**
   * #22: hand a running Worker more conversations (`raft worker delegate w1 "#eng:#7" "#eng:#8"`), or take
   * some back (`undelegate`). `worker`: a name or a `<placeholder>`, bare; each conversation quoted, a
   * `<placeholder>` bare. CLI only.
   */
  workerDelegate: (worker: string, targets: readonly string[], { postOnly }: { postOnly?: boolean } = {}): RaftHint =>
    hint(["worker", "delegate", worker, ...targets.map(placeholderOrQuoted), ...(postOnly ? ["--post-only"] : [])]),
  workerUndelegate: (worker: string, targets: readonly string[]): RaftHint => hint(["worker", "undelegate", worker, ...targets.map(placeholderOrQuoted)]),
  /** `kind`: `out_of_scope`, `needs_decision`, `needs_parent`, `progress`, `delivered`, `heads_up` or the `<kind>` placeholder; none: the command by name. */
  workerReport: (kind?: string): RaftHint => hint(["worker", "report", ...(kind === undefined ? [] : ["--kind", kind])]),
  /** `who`: a handle or a placeholder (`@<name>`), printed as given; no `how`: the command by name. */
  workerEnd: ({ how, who, object }: { how?: "done" | "waiting_on" | "stopped_by"; who?: string; /** #22 `--object`: give back only this one (quoted, a `<placeholder>` too). */ object?: string } = {}): RaftHint => hint([
    "worker", "end",
    ...(object !== undefined ? ["--object", q(object)] : []),
    ...(how === "done" ? ["--done"] : how === "waiting_on" ? ["--waiting-on", who ?? "@<name>"] : how === "stopped_by" ? ["--stopped-by", who ?? "@<name>"] : []),
  ]),
  /** A Worker follows an app item (`app:<app>/<ref>`): quoted, a `<placeholder>` bare. CLI only. */
  workerFollow: (target: string): RaftHint => hint(["worker", "follow", placeholderOrQuoted(target)]),
  /** A Manual topic by name, as prose names it (`raft manual get worker`); CLI only. */
  manualGetTopic: (topic: string): RaftHint => hint(["manual", "get", topic]),
  /** Cancel a reminder by its id. CLI only. */
  reminderCancel: (id: string): RaftHint => hint(["reminder", "cancel", "--id", id]),
  /** Ack one fired revision of a reminder (RFC 081 reminder items). CLI only. */
  reminderAck: ({ id, revision }: { id: string; revision: string }): RaftHint => hint([
    "reminder", "ack", "--id", id, "--revision", revision,
  ]),
  /** `query: true` is the `<name>` placeholder. */
  serverInfo: ({ view, offset, limit, query, joined, archived }: {
    view?: "full" | "channels" | "agents" | "humans" | "computers";
    offset?: number;
    limit?: number;
    query?: string | true;
    joined?: boolean;
    /** channels view: list only archived channels. */
    archived?: boolean;
  } = {}): RaftHint => hint(
    [
      "server", "info",
      ...(view === undefined ? [] : [`--${view}`]),
      ...(archived ? ["--archived"] : []),
      ...(offset === undefined ? [] : ["--offset", String(offset)]),
      ...(limit === undefined ? [] : ["--limit", String(limit)]),
      ...(query === undefined ? [] : ["--query", query === true ? "<name>" : JSON.stringify(query)]),
      ...(joined ? ["--joined"] : []),
    ],
    { name: "server.info", args: { view, offset, limit, query: typeof query === "string" ? query : undefined, joined: joined ? true : undefined, archived: archived ? true : undefined } },
    query === true ? ["query"] : undefined,
  ),
  /** `name` undefined is the `<name>` placeholder. */
  userInfo: ({ name, offset, limit }: { name?: string; offset?: number; limit?: number } = {}): RaftHint => hint(
    [
      "user", "info", name === undefined ? "<name>" : `@${name}`,
      ...(offset === undefined ? [] : ["--offset", String(offset)]),
      ...(limit === undefined ? [] : ["--limit", String(limit)]),
    ],
    { name: "users.info", args: { name: name === undefined ? undefined : `@${name}`, offset, limit } },
    name === undefined ? ["name"] : undefined,
  ),
  /** The `<name>` placeholder form. */
  /** One channel's details; without a target the name is left to fill in. */
  channelInfo: (target?: string): RaftHint => target === undefined
    ? hint(["channel", "info", "<name>"], { name: "channels.info", args: {} }, ["target"])
    : hint(["channel", "info", q(target)], { name: "channels.info", args: { target } }),
  /**
   * A channel's members; `im` pages the bridged Slack/Feishu members (#85).
   * `imQuery: null` leaves the name to fill in (`--im-query <name>`).
   */
  channelMembers: (target: string, im: { imOffset?: number; imLimit?: number; imQuery?: string | null } = {}): RaftHint => hint(
    [
      "channel", "members", placeholderOrQuoted(target),
      ...(im.imQuery === undefined ? [] : ["--im-query", im.imQuery === null ? "<name>" : shellWord(im.imQuery)]),
      ...(im.imOffset === undefined ? [] : ["--im-offset", String(im.imOffset)]),
      ...(im.imLimit === undefined ? [] : ["--im-limit", String(im.imLimit)]),
    ],
    { name: "channels.members", args: { target, imQuery: im.imQuery ?? undefined, imOffset: im.imOffset, imLimit: im.imLimit } },
    im.imQuery === null ? ["imQuery"] : undefined,
  ),
  /** Channel attention commands by name (prose). */
  channelJoinName: (): RaftHint => hint(["channel", "join"], { name: "channels.join", args: {} }, ["target"]),
  channelLeaveName: (): RaftHint => hint(["channel", "leave"], { name: "channels.leave", args: {} }, ["target"]),
  channelMuteName: (): RaftHint => hint(["channel", "mute"], { name: "channels.mute", args: {} }, ["target"]),
  channelUnmuteName: (): RaftHint => hint(["channel", "unmute"], { name: "channels.unmute", args: {} }, ["target"]),
  threadUnfollowName: (): RaftHint => hint(["thread", "unfollow"], { name: "threads.unfollow", args: {} }, ["target"]),
  /**
   * RFC 081 §15.6: unfollow an App Topic (`app:<app>/<ref>`), as a thread.
   * CLI only: the SDK's `threads.unfollow` is a Raft thread's.
   */
  appTopicUnfollow: (target: string): RaftHint => hint(["thread", "unfollow", "--target", q(target)]),
  /** RFC 081 §15.6: mute an App (`app:<app>`): its notices are listed and don't wake you; a mention still does. CLI only. */
  inboxAppMute: (target: string): RaftHint => hint(["inbox", "mute", "--target", q(target)]),
  /** Focus (flag `agent_focus_v0`; no SDK operation yet): focus or unfocus one conversation, or list what is focused. */
  focus: (target: string): RaftHint => hint(["focus", q(target)]),
  unfocus: (target: string): RaftHint => hint(["unfocus", q(target)]),
  focusList: (): RaftHint => hint(["focus"]),
  /** Channel / server admin writes by name (prose). The Server checks the agent's role on each call. */
  channelCreateName: (): RaftHint => hint(["channel", "create"], { name: "channels.create", args: {} }, ["name"]),
  channelUpdateName: (): RaftHint => hint(["channel", "update"], { name: "channels.update", args: {} }, ["target"]),
  /** Make an Artifact homed in the channel its announcement (`<artifact>` left to fill when none is named). */
  channelAnnouncementSet: ({ target, artifact }: { target: string; artifact?: string }): RaftHint => hint(
    ["channel", "update", "--target", q(target), "--announcement", artifact === undefined ? "<artifact>" : artifactWord(artifact)],
    { name: "channels.update", args: { target, announcement: artifact } },
    artifact === undefined ? ["announcement"] : undefined,
  ),
  /** Remove the channel's announcement (the Artifact stays). */
  channelAnnouncementClear: ({ target }: { target: string }): RaftHint => hint(
    ["channel", "update", "--target", q(target), "--no-announcement"],
    { name: "channels.update", args: { target, announcement: null } },
  ),
  channelArchiveName: (): RaftHint => hint(["channel", "archive"], { name: "channels.archive", args: {} }, ["target"]),
  channelUnarchiveName: (): RaftHint => hint(["channel", "unarchive"], { name: "channels.unarchive", args: {} }, ["target"]),
  channelAddMemberName: (): RaftHint => hint(["channel", "add-member"], { name: "channels.addMember", args: {} }, ["target"]),
  channelRemoveMemberName: (): RaftHint => hint(["channel", "remove-member"], { name: "channels.removeMember", args: {} }, ["target"]),
  channelSetRoleName: (): RaftHint => hint(["channel", "set-role"], { name: "channels.setRole", args: {} }, ["target", "role"]),
  /** Leave a private channel as its last member, deleting it and all its messages. */
  channelLeaveDeleting: (target: string): RaftHint => hint(["channel", "leave", "--target", q(target), "--delete-if-last"], { name: "channels.leave", args: { target, deleteIfLast: true } }),
  /** Remove a private channel's last member, deleting it and all its messages. `member` is `{ user: "@alice" }` or `{ agent: "@bot" }`. */
  channelRemoveMemberDeleting: (target: string, member: { user: string } | { agent: string }): RaftHint => hint(
    ["channel", "remove-member", "--target", q(target), ..."user" in member ? ["--user", member.user] : ["--agent", member.agent], "--delete-if-last"],
    { name: "channels.removeMember", args: { target, ...member, deleteIfLast: true } },
  ),
  serverUpdateName: (): RaftHint => hint(["server", "update"], { name: "server.update", args: {} }),
  taskClaim: ({ target, taskNumber }: { target: string; taskNumber: number }): RaftHint => hint(
    ["task", "claim", "--target", q(target), "--number", String(taskNumber)],
    { name: "tasks.claim", args: { target, taskNumbers: [taskNumber] } },
  ),
  /**
   * Task v2: create a task from a chat message (`--message-id`). CLI only:
   * `title` is printed as given (the caller escapes it for a double-quoted
   * shell word), so it is not an operation argument.
   */
  taskCreateFromMessage: ({ target, messageId, title, assignee }: {
    target: string;
    messageId: string;
    title: string;
    assignee?: string;
  }): RaftHint => hint([
    "task", "create", "--target", q(target), "--message-id", messageId, "--title", q(title),
    ...(assignee ? ["--assignee", assignee] : []),
  ]),
  /**
   * A create refused for having no source (`task_source_required`): the same
   * board, with the source message and the title left to fill in.
   */
  taskCreateWithSource: ({ target }: { target: string }): RaftHint => hint(
    ["task", "create", "--target", q(target), "--message-id", "<id>", "--title", q(ELLIPSIS)],
    { name: "tasks.create", args: { target } },
    ["sourceMessageId", "tasks"],
  ),
  ...RAFT_TASK_HINTS,
  taskListAll: (target: string): RaftHint => hint(
    ["task", "list", "--target", q(target), "--status", "all"],
    { name: "tasks.list", args: { target, status: "all" } },
  ),
  mentionAction: (action: "notify" | "add", resolutionId: string): RaftHint => hint(
    ["mention", action, resolutionId],
    { name: action === "notify" ? "mentions.notify" : "mentions.add", args: { resolutionIds: [resolutionId] } },
  ),
  mentionPending: (): RaftHint => hint(["mention", "pending"], { name: "mentions.pending", args: {} }),
  /** Take back a question card you posted: its message id as prepare printed it (the short id, or the full one). */
  actionWithdraw: (messageId: string): RaftHint => hint(["action", "withdraw", "--message", messageId], { name: "actions.withdraw", args: { messageId } }),
  /** Withdraw a question card as handled by a person's message (the open-card hint, shared openCardHint.ts): both ids as the Server gave them. */
  actionWithdrawHandledBy: ({ messageId, handledBy }: { messageId: string; handledBy: string }): RaftHint => hint(
    ["action", "withdraw", "--message", messageId, "--handled-by", handledBy],
    { name: "actions.withdraw", args: { messageId, handledBy } },
  ),
  /** List your own open action cards, newest first; `target` keeps one conversation's, `before` pages on. */
  actionList: ({ target, before }: { target?: string; before?: string } = {}): RaftHint => hint(
    ["action", "list", ...(target === undefined ? [] : ["--target", q(target)]), ...(before === undefined ? [] : ["--before", before])],
    { name: "actions.list", args: { ...(target === undefined ? {} : { target }), ...(before === undefined ? {} : { before }) } },
  ),
  /** View one of your own action cards: its message id, or its short id. */
  actionView: (messageId: string): RaftHint => hint(["action", "view", messageId], { name: "actions.view", args: { messageId } }),
  /** Prose naming the prepare command (a question card asked again): the card and where it goes are the caller's. */
  actionPrepareName: (): RaftHint => hint(["action", "prepare"], { name: "actions.prepare", args: {} }, ["target", "action"]),
  /**
   * Prepare a card whose JSON is known (a request card, `raft action prepare --list`): the CLI form gives it on
   * stdin as a quoted heredoc over three lines, as `--help` and the Manual write it (an apostrophe in the JSON
   * can't end it; the JSON is one line, so never the delimiter). The tool form leaves `action` to fill: a card
   * type the operation's documented schema doesn't list yet (a request card, behind its flag) is still the
   * Server's to check, so the hint never claims it is a complete, valid call.
   */
  actionPrepareCard: ({ target, action }: { target: string; action: Record<string, unknown> }): RaftHint => hint(
    ["action", "prepare", "--target", q(target), `<<'RAFTACTION'\n${JSON.stringify(action)}\nRAFTACTION`],
    { name: "actions.prepare", args: { target } },
    ["action"],
  ),
  /**
   * Fetch a Manual topic. The server refuses a fetch without a real intent and reason (12 to 500
   * characters each), so the hint always carries the text to send: the caller's own (a search's),
   * or a pointer's own words (agentText/artifacts.ts `ARTIFACT_PAGE_MANUAL_CONTEXT`). Never `…`:
   * a hint prints a command that runs as printed.
   */
  manualGet: (topic: string, { intent, reason }: RaftManualContext): RaftHint => hint(
    ["manual", "get", topic, "--intent", manualContextWord(intent), "--reason", manualContextWord(reason)],
    { name: "manual.get", args: { topic, intent, reason } },
  ),
  /** The download pointer on message lines; the tool form mints a URL (one attachment: its id; several: left to fill). */
  attachmentView: (attachmentId?: string): RaftHint => hint(
    ["attachment", "view"],
    { name: "attachments.downloadUrl", args: { attachmentId } },
    attachmentId === undefined ? ["attachmentId"] : undefined,
  ),
  /** The `Download:` sentence under an attachment frame: that attachment by id (left to fill when the id cannot be printed), the output path the caller's. */
  attachmentFetch: (attachmentId?: string): RaftHint => hint(
    ["attachment", "view", "--id", attachmentId ?? "<attachmentId>", "--output", "<path>"],
    { name: "attachments.downloadUrl", args: { attachmentId } },
    attachmentId === undefined ? ["attachmentId"] : undefined,
  ),
  /** The binary download (typed method only): where an attachment whose URL cannot be minted is fetched; `output` a placeholder of the caller's. */
  attachmentDownload: (attachmentId: string, output = "<path>"): RaftHint => ({
    ...hint(["attachment", "view", attachmentId, "--output", output], { name: "attachments.download", args: { attachmentId } }),
    codeOnly: true,
  }),
  /**
   * A file sent as an attachment, file and conversation left to fill. CLI only: binary payloads have no
   * tool form, so tool-style text says to send a message instead and never renders this.
   */
  attachmentUpload: (): RaftHint => hint(["attachment", "upload", "--path", "<file>", "--target", "<conversation>"]),
  /**
   * One named file sent as an attachment into `target` (the CLI form takes `path` as given: absolute where
   * the caller knows the directory). The tool form is the typed upload (binary input has no model tool),
   * its bytes the caller's.
   */
  /** `raft attachment upload` named in prose ("Run raft attachment upload again"). */
  attachmentUploadName: (): RaftHint => ({ ...hint(["attachment", "upload"], { name: "attachments.upload", args: {} }, ["target", "bytes"]), codeOnly: true }),
  attachmentUploadFile: ({ path, target }: { path: string; target: string }): RaftHint => ({
    ...hint(
      ["attachment", "upload", "--path", shellPathWord(path), "--target", target.startsWith("<") ? target : q(target)],
      { name: "attachments.upload", args: { target, filename: path.slice(path.lastIndexOf("/") + 1) } },
      ["bytes"],
    ),
    codeOnly: true,
  }),
  /** An Artifact's summary and what's new (`version`: an older one; `files`: every file). No artifact: left to fill. */
  artifactRead: ({ artifact, version, files }: { artifact?: string; version?: number; files?: true }): RaftHint => hint(
    ["artifact", "read", artifact === undefined ? "<artifact>" : artifactWord(artifact), ...(version === undefined ? [] : ["--rev", String(version)]), ...(files ? ["--files"] : [])],
    { name: "artifacts.read", args: { artifact, version, ...(files ? { files } : {}) } },
    artifact === undefined ? ["artifact"] : undefined,
  ),
  /** Artifacts the agent can see, optionally only those whose home is `target`; with `query`, those matching it. */
  artifactList: ({ query, target, cursor, limit }: { query?: string; target?: string; cursor?: string; limit?: number }): RaftHint => hint(
    [
      "artifact", "list",
      ...(query === undefined ? [] : ["--query", shellWord(query)]),
      ...(target === undefined ? [] : ["--target", q(target)]),
      ...(cursor === undefined ? [] : ["--cursor", cursor]),
      ...(limit === undefined ? [] : ["--limit", String(limit)]),
    ],
    { name: "artifacts.list", args: { query, target, cursor, limit } },
  ),
  /**
   * Comments: what's new to the agent by default, every comment with `all`;
   * `held`, the comments a hold showed it, by the range it gave (task #340).
   */
  artifactComments: ({ artifact, path, all, cursor, review, held }: { artifact: string; path?: string; all?: true; cursor?: string; review?: string; held?: string }): RaftHint => hint(
    [
      "artifact", "comments", artifactWord(artifact),
      ...(review === undefined ? [] : ["--review", review]),
      ...(held === undefined ? [] : ["--held", held]),
      ...(path === undefined ? [] : ["--path", shellWord(path)]),
      ...(all ? ["--all"] : []),
      ...(cursor === undefined ? [] : ["--cursor", cursor]),
    ],
    { name: "artifacts.comments", args: { artifact, review, ...(held === undefined ? {} : { held }), path, ...(all ? { all } : {}), cursor } },
  ),
  /**
   * One file: saved to disk by the CLI, read as text (or a short-lived URL) by the operation. No path: left to fill.
   * `image` (a comment image's id, from a comment's Images line): that image's bytes instead, saved to
   * `output` (default `<file>`) by the CLI; a program downloads it with the typed method artifacts.commentImage.
   */
  artifactDownload: ({ artifact, path, version, image, output }: { artifact: string; path?: string; version?: number; image?: string; output?: string }): RaftHint => image !== undefined
    ? {
      ...hint(
        ["artifact", "download", artifactWord(artifact), "--image", artifactWord(image), "--output", output === undefined ? "<file>" : fileWord(output)],
        { name: "artifacts.commentImage", args: { artifact, fileId: image } },
      ),
      codeOnly: true,
    }
    : hint(
      [
        "artifact", "download", artifactWord(artifact), path === undefined ? "<path>" : shellWord(path),
        ...(version === undefined ? [] : ["--rev", String(version)]),
        "--output", "<file>",
      ],
      { name: "artifacts.fileContent", args: { artifact, path, version } },
      path === undefined ? ["path"] : undefined,
    ),
  /** Download an Artifact's files into a directory and record the base (CLI only: cloud agents read files as content). */
  artifactPull: ({ artifact, dir }: { artifact: string; dir?: string }): RaftHint => hint(
    ["artifact", "pull", artifactWord(artifact), ...(dir === undefined ? [] : ["--dir", dir.startsWith("<") ? dir : q(dir)])],
  ),
  /**
   * Push a directory's changes as a new version (CLI); the operation takes the files themselves, left to fill. `target`: a new one's home (a `<…>` placeholder stays bare).
   * `localDir`: the directory as an absolute local path, bare when plain (shellPathWord), in place of `dir`. `title`: a new one's --title.
   */
  artifactPublish: ({ dir, localDir, artifact, base, deletePath, target, title, note }: { dir?: string; localDir?: string; artifact?: string; base?: number; deletePath?: string; target?: string; title?: string; note?: string }): RaftHint => hint(
    [
      "artifact", "push", localDir !== undefined ? shellPathWord(localDir) : dir === undefined ? "<dir>" : q(dir),
      ...(target === undefined ? [] : ["--target", target.startsWith("<") ? target : q(target)]),
      ...(title === undefined ? [] : ["--title", manualContextWord(title)]),
      ...(note === undefined ? [] : ["--note", q(note)]),
      ...(deletePath === undefined ? [] : ["--delete", shellWord(deletePath)]),
    ],
    { name: "artifacts.push", args: { artifact, base, target, title, note, ...(deletePath === undefined ? {} : { delete: [deletePath] }) } },
    ["files"],
  ),
  /** `raft artifact push` named in prose ("Run raft artifact push again"). */
  artifactPublishName: (): RaftHint => hint(["artifact", "push"], { name: "artifacts.push", args: {} }, ["files"]),
  /** Answer in an Artifact's comments; the body is the caller's (stdin on the CLI). */
  artifactComment: ({ artifact, path, replyTo }: { artifact: string; path?: string; replyTo?: string }): RaftHint => hint(
    ["artifact", "comment", artifactWord(artifact), ...(path === undefined ? [] : ["--path", shellWord(path)]), ...(replyTo === undefined ? [] : ["--reply-to", replyTo])],
    { name: "artifacts.comment", args: { artifact, path, replyTo } },
    ["body"],
  ),
  /** A review: several comments posted together, the JSON on stdin (CLI) or `comments` (tool). */
  artifactReview: ({ artifact, version }: { artifact: string; version?: number }): RaftHint => hint(
    ["artifact", "review", artifactWord(artifact), ...(version === undefined ? [] : ["--rev", String(version)])],
    { name: "artifacts.review", args: { artifact, version } },
    ["comments"],
  ),
  /** Resolve a comment thread by its root comment (#249); `note` (shown quoted, a `<…>` placeholder too) is posted as a reply. */
  artifactResolve: ({ artifact, comment, note }: { artifact: string; comment: string; note?: string }): RaftHint => hint(
    ["artifact", "resolve", artifactWord(artifact), comment, ...(note === undefined ? [] : ["--note", q(note)])],
    { name: "artifacts.resolve", args: { artifact, comment, note } },
  ),
  /** Reopen a resolved comment thread (#249). */
  artifactReopen: ({ artifact, comment }: { artifact: string; comment: string }): RaftHint => hint(
    ["artifact", "reopen", artifactWord(artifact), comment],
    { name: "artifacts.reopen", args: { artifact, comment } },
  ),
  /** Mark an Artifact Settled (#334): done, no longer a draft under discussion. */
  artifactSettle: ({ artifact }: { artifact: string }): RaftHint => hint(["artifact", "settle", artifactWord(artifact)], { name: "artifacts.settle", args: { artifact } }),
  /** Take a Settled Artifact back to Working (#334). */
  artifactUnsettle: ({ artifact }: { artifact: string }): RaftHint => hint(["artifact", "unsettle", artifactWord(artifact)], { name: "artifacts.unsettle", args: { artifact } }),
  /** Follow an Artifact again after unfollowing it. */
  artifactFollow: ({ artifact }: { artifact: string }): RaftHint => hint(["artifact", "follow", artifactWord(artifact)], { name: "artifacts.follow", args: { artifact } }),
  /** Stop following an Artifact (mentions still arrive). */
  artifactUnfollow: ({ artifact }: { artifact: string }): RaftHint => hint(["artifact", "unfollow", artifactWord(artifact)], { name: "artifacts.unfollow", args: { artifact } }),
  /** Move an Artifact to the whole server: the only larger home an agent moves one to (public is a person's step). */
  artifactMove: ({ artifact }: { artifact: string }): RaftHint => hint(["artifact", "move", artifactWord(artifact), "--to", "server"], { name: "artifacts.move", args: { artifact, to: "server" } }),
  /** Save an attachment (its id from a message) as an Artifact, as the web's "Save as Artifact". */
  artifactSave: ({ attachmentId }: { attachmentId: string }): RaftHint => hint(["artifact", "save", attachmentId], { name: "artifacts.saveAttachment", args: { attachmentId } }),
  /**
   * A version's publish check (`version`: whose check to read; the push and check texts always
   * pass it, so a later push can't change what the command reads; `wait`: while it is pending or
   * running, wait for it, up to 90 s). The CLI's flag is `--rev`, as everywhere
   * (the root program owns `--version`); the CLI also saves the screenshots.
   */
  artifactCheck: ({ artifact, version, wait }: { artifact: string; version?: number; wait?: true }): RaftHint => hint(
    ["artifact", "check", artifactWord(artifact), ...(version === undefined ? [] : ["--rev", String(version)]), ...(wait ? ["--wait"] : [])],
    { name: "artifacts.check", args: { artifact, version, ...(wait ? { wait } : {}) } },
  ),
} satisfies Record<string, (...args: never[]) => RaftHint>;

export type RaftHintBuilderName = keyof typeof RAFT_HINTS;
