/**
 * The writer's side of attached frames (attachedFrames.ts holds the one
 * definition of the writing and its readers; message format slice 1a,
 * #wg-ax:#94). The writers of a received message's line print through this
 * module: the shared line (agentMessageText.ts formatAgentMessageLine: `raft
 * message check`, `raft inbox read`, the SDK's `message.text`) and the
 * daemon's live delivery (formatIncomingMessage). (A Worker's inbox entry,
 * agentText/workers.ts, writes its header from the daemon's own values and
 * has no suffixes.)
 *
 * Two things are printed here.
 *
 * 1. The message header. Every slot is tested against its closed type when it
 *    is printed, whoever built the value. In the new writing a value that
 *    fails is printed `key=?`, and what it was goes into a `[raft value
 *    of=msg key=<name>]` frame, as content. `frames=1` is added last, and only
 *    when the finished header is one RAFT_MESSAGE_HEADER_RE reads; a header
 *    it does not read (`msg=-`, no time) keeps today's writing.
 *
 * 2. The frames under the body, in this order: the message header's `value`
 *    frames, `about`, one `attachment` frame and its `Download:` sentence per
 *    attachment, one `task` frame per task, the `Reply:` sentence. A `value`
 *    frame stands directly after the header or the frame whose slot failed.
 *    A system message's quoted values (agentText/systemParts.ts) are `value`
 *    frames too, `of=msg`, after the header's own.
 *    A header is printed only through formatRaftFrameHeader; someone else's
 *    text only as content lines, cut at every break character and otherwise
 *    unchanged.
 *
 * 3. The frames after those (formatRaftUnderFrames; #wg-ax:#101), in this
 *    order: `card` (the card's text), `ui` (the message has a generated view:
 *    a header alone, never the view's source), `task-edit` with its `title` and
 *    `description` frames (an edited task's current text), `note` (what a
 *    Worker left when it ended), one `reaction` frame per emoji, and last
 *    `card-status` (an action card's state, then the `View:` sentence for
 *    the reader's own card). Every slot is closed and tested as it is printed; everything
 *    someone else wrote is content.
 *
 * A message that cannot be printed this way keeps today's writing whole
 * (raftMessageCanBeFramed): a description with no handle to stand under, a
 * task with no canonical ref, an edited task with none. The rows of a read page and of a thread context
 * (`[1/5 seq=… msg=…]`, `- [msg=…]`) print the same frames under them, their
 * own header marked the same way (formatRaftRowHeader); no program reads
 * frames there, the marker is for the agent.
 *
 * "Today's writing" here and in the writers is the writing from before the
 * switch (RAFT_MESSAGE_FRAMES_WRITING, on): what a message that cannot be
 * framed still gets, and what `frames` false prints. It prints some of
 * Raft's own values after the body (an
 * attachment's id, a task's number, status and assignee, a task ref, the
 * lineage id). Each goes through raftOneLineValue: one that holds a line
 * break prints `?`, so nothing of it can start a line of its own.
 */

import { formatHint, RAFT_HINTS, type RaftHintStyle } from "../agentOps/hint";
import { MESSAGE_FRAMES_CAPABILITY } from "../knowledgeContext";
import { RAFT_REF_CHANNEL_NAME_PATTERN, RAFT_REF_TASK_NUMBER_PATTERN, RAFT_REF_USER_NAME_PATTERN } from "../raftRefs";
import {
  formatRaftFrameContentLine,
  formatRaftFrameHeader,
  formatRaftFrameTime,
  isRaftFrameEmoji,
  isRaftFrameHandle,
  isRaftFrameTaskRef,
  RAFT_FRAME_ATTACHMENT_ID_RE,
  RAFT_FRAME_BREAKS,
  RAFT_FRAME_DOWNLOAD_LABEL,
  RAFT_FRAME_KINDS,
  RAFT_FRAME_REPLY_LABEL,
  RAFT_FRAME_TASK_STATUS_RE,
  RAFT_FRAME_UI_OWN_VALUE,
  RAFT_FRAME_UI_WORD_RE,
  RAFT_FRAME_VIEW_LABEL,
  RAFT_FRAME_WORKER_ID_RE,
  RAFT_HEADER_UNPRINTABLE,
  RAFT_MESSAGE_FRAMES_FIELD,
  RAFT_MESSAGE_FRAMES_MARKER,
  RAFT_MESSAGE_FRAMES_WRITING,
  raftMessageHeaderHasFrames,
  splitRaftFrameLines,
} from "./attachedFrames";

const SHORT_OR_FULL_ID = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})?";
// A DM peer: a name (any script, as NAME_REGEX allows; dots for built-in app
// conversations), then an optional kind (`skyzh~agent`, dmPeerRef.ts).
const DM_PEER = String.raw`[\p{L}\p{N}_.-]+(?:~(?:agent|human))?`;
const CONVERSATION = `(?:#${RAFT_REF_CHANNEL_NAME_PATTERN}|dm:@${DM_PEER}|lounge:@${RAFT_REF_USER_NAME_PATTERN})`;
/**
 * A message header's `target=`: a conversation (`#channel`, `dm:@peer`,
 * `lounge:@agent`), a thread or a task in one (`:<8 hex or a whole id>`,
 * `:#7`), one app event (`agent-event:<8 hex>`), an inbox item of an app
 * (`app:<key>[/<ref>]`), a reminder, or a Worker's parent (`worker:parent`).
 * None of them holds whitespace, `]` or `=`.
 */
const HEADER_TARGET_RE = new RegExp(
  `^(?:${CONVERSATION}(?::(?:${SHORT_OR_FULL_ID}|#${RAFT_REF_TASK_NUMBER_PATTERN}))?`
  + "|agent-event:[0-9a-f]{8}"
  + "|app:[a-z0-9._-]+(?:/[A-Za-z0-9._/#:@~+-]{1,200})?"
  + "|reminder:[A-Za-z0-9][A-Za-z0-9-]{0,63}"
  + `|worker:${RAFT_REF_USER_NAME_PATTERN})$`,
  "u",
);

/** Whether a string is a target a message header may print (HEADER_TARGET_RE). */
export function isRaftHeaderTarget(value: string): boolean {
  return HEADER_TARGET_RE.test(value);
}

const HEADER_MSG_RE = /^[0-9a-f]{8}$/;
const HEADER_TIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z$/;
const HEADER_TYPE_RE = /^(?:human|agent|system|third_party_app)$/;
const HEADER_POSTED_BY_RE = /^[a-z][a-z_]*$/;

/**
 * One `key=value` of a message header. `legal`: the value is of the slot's
 * closed type. `whenIllegal` is what today's writing does with a value that
 * is not: `keep` prints it as it is, `mask` prints `key=?`, `omit` leaves the
 * field out. The new writing prints `key=?` for all three.
 */
export type RaftMessageHeaderSlot = { key: string; value: string; legal: boolean; whenIllegal: "keep" | "mask" | "omit" };

/** A text that could not stand in a header: printed as a `value` frame, `of` the kind of header it was for (`msg`, `task`, `attachment`). */
export type RaftValueFrame = {
  of: string;
  key: string;
  text: string;
  /** A system message's quoted value whose key stands more than once (agentText/systemParts.ts): which one, from 1. Printed `n=<int>`. */
  n?: number;
};

/** The four slots every message header starts with, in the order every reader expects, each tested here. */
export function raftMessageHeaderLeadSlots(input: { target: string; msg: string; time: string; type: string }): RaftMessageHeaderSlot[] {
  return [
    { key: "target", value: input.target, legal: isRaftHeaderTarget(input.target), whenIllegal: "keep" },
    { key: "msg", value: input.msg, legal: HEADER_MSG_RE.test(input.msg), whenIllegal: "keep" },
    { key: "time", value: input.time, legal: HEADER_TIME_RE.test(input.time), whenIllegal: "keep" },
    { key: "type", value: input.type, legal: HEADER_TYPE_RE.test(input.type), whenIllegal: "keep" },
  ];
}

/** What `delegated_by=` reads when the assistant has no current handle: the word today's writing has for an assignee Raft cannot name. */
export const RAFT_DELEGATED_BY_UNRESOLVED = "<unresolved>";

/**
 * `delegated_by=@name` (RFC 077). The name is a handle or the slot prints
 * `?`, in today's writing too: an unchecked name with a space in it would add
 * fields of its own to the header (` frames=1` among them). An assistant the
 * Server marks as not a live account (`delegated_by.no_current_handle`) reads
 * `delegated_by=<unresolved>`, in both writings: its name is no one's handle
 * now (a deleted agent's handle may be another agent's), so the name is never
 * printed; that an assistant sent the message for its owner still is.
 */
export function raftDelegatedBySlot(name: string | null | undefined, noCurrentHandle?: unknown): RaftMessageHeaderSlot[] {
  if (noCurrentHandle === true) return [{ key: "delegated_by", value: RAFT_DELEGATED_BY_UNRESOLVED, legal: true, whenIllegal: "mask" }];
  if (!name) return [];
  const value = `@${name}`;
  return [{ key: "delegated_by", value, legal: isRaftFrameHandle(value), whenIllegal: "mask" }];
}

/** `posted_by=<kind>`: a bare lowercase kind. Today's writing leaves any other value out. */
export function raftPostedBySlot(postedBy: string | null | undefined): RaftMessageHeaderSlot[] {
  if (!postedBy) return [];
  return [{ key: "posted_by", value: postedBy, legal: HEADER_POSTED_BY_RE.test(postedBy), whenIllegal: "omit" }];
}

/**
 * Whether a text holds a character a reader breaks a line on
 * (RAFT_FRAME_BREAKS). The one test of it: a writer that must also leave out
 * what it builds from such a value (an inbox row's commands) asks here, and
 * prints through raftOneLineValue.
 */
export function raftHoldsLineBreak(text: string): boolean {
  // The wire is untyped JSON: whatever came is tested as the text it prints as.
  for (const char of String(text)) if (RAFT_FRAME_BREAKS.has(char.codePointAt(0)!)) return true;
  return false;
}

/**
 * A value for one of Raft's own lines outside a message header (a target in
 * the catch-up line, in a Worker line; in today's writing an attachment's id,
 * a task's number, status and assignee, a task ref, the lineage id): the
 * value, or `?` when it holds a line break, which would let the rest of it
 * start a line of its own. The wire is untyped JSON: a value that is not a
 * string is tested as the text it prints as, and returned as it came.
 */
export function raftOneLineValue<T>(value: T): T | typeof RAFT_HEADER_UNPRINTABLE {
  return raftHoldsLineBreak(value as string) ? RAFT_HEADER_UNPRINTABLE : value;
}

/**
 * A value in the header of a row (formatRaftRowHeader): the value, or `?`
 * when it holds a line break or names the marker's field (`frames=`), so no
 * row says `frames=1` unless Raft marked it.
 */
export function raftRowHeaderValue(value: string): string {
  return raftHoldsLineBreak(value) || value.includes(`${RAFT_MESSAGE_FRAMES_FIELD}=`) ? RAFT_HEADER_UNPRINTABLE : value;
}

/**
 * The header of a row that is not a message line: a row of a read page
 * (`[1/5 seq=7 msg=<id> time=… type=human]`) or of a thread context
 * (`[msg=… time=… type=human]`), from its finished `key=value` fields (each
 * value through raftRowHeaderValue, the time too: a timestamp that does not
 * parse is printed as it came). `frames`: the row is printed with
 * attached frames under it, and its header says so with `frames=1`, last. The
 * marker is printed only on a header that is one bracket on one line; any
 * other keeps today's writing (`framed` false), and so does the row.
 */
export function formatRaftRowHeader(fields: readonly string[], frames: boolean): { header: string; framed: boolean } {
  const inner = fields.join(" ");
  const framed = frames && !inner.includes("]") && !raftHoldsLineBreak(inner) && !inner.includes(`${RAFT_MESSAGE_FRAMES_FIELD}=`);
  return { header: renderHeader(framed ? [inner, RAFT_MESSAGE_FRAMES_MARKER] : [inner]), framed };
}

export type RaftMessageHeader = {
  /** `[target=… msg=… time=… type=… …]`, without the space that follows it. */
  header: string;
  /** The header says `frames=1`: the message under it is printed with attached frames. */
  framed: boolean;
  /** What the header's failing slots held, for `value` frames. Empty unless `framed`. */
  values: RaftValueFrame[];
};

function renderHeader(fields: readonly string[]): string {
  return `[${fields.join(" ")}]`;
}

/**
 * A message header from its slots, in order.
 *
 * `frames` (the caller's switch): every slot that fails its type prints
 * `key=?`; if the header then reads as RAFT_MESSAGE_HEADER_RE with the marker
 * added last, that is the header, and the failed values are returned for
 * `value` frames. Otherwise (and with `frames` off) the header is today's:
 * each failing slot by its `whenIllegal`. Two guards hold in both writings,
 * so that no line this function did not mark reads as a marked header: a
 * failing value that holds a line break prints `?` (the rest of it would
 * start a line of its own, a whole forged header if it likes); and if
 * today's header would itself read as marked (a target or a type that holds
 * ` frames=1`), it is printed with its failing slots as `?` instead.
 */
export function formatRaftMessageHeader(slots: readonly RaftMessageHeaderSlot[], frames: boolean): RaftMessageHeader {
  const checked = slots.map((slot) => `${slot.key}=${slot.legal ? slot.value : RAFT_HEADER_UNPRINTABLE}`);
  if (frames) {
    const marked = renderHeader([...checked, RAFT_MESSAGE_FRAMES_MARKER]);
    if (raftMessageHeaderHasFrames(`${marked} `)) {
      return { header: marked, framed: true, values: slots.filter((slot) => !slot.legal).map((slot) => ({ of: "msg", key: slot.key, text: slot.value })) };
    }
  }
  const today = renderHeader(slots.flatMap((slot) => {
    if (slot.legal || (slot.whenIllegal === "keep" && !raftHoldsLineBreak(slot.value))) return [`${slot.key}=${slot.value}`];
    if (slot.whenIllegal === "keep") return [`${slot.key}=${RAFT_HEADER_UNPRINTABLE}`];
    return slot.whenIllegal === "mask" ? [`${slot.key}=${RAFT_HEADER_UNPRINTABLE}`] : [];
  }));
  return { header: raftMessageHeaderHasFrames(`${today} `) ? renderHeader(checked) : today, framed: false, values: [] };
}

/** A task under a message, as a writer hands it over. */
export type RaftTaskFrameInput = {
  /**
   * The task's ref (`#c:#7`); null when the writer has none (a task under a
   * thread message has no board to name it on). A task whose ref is not a
   * canonical task ref has no frame: its message keeps today's writing whole
   * (raftMessageCanBeFramed).
   */
  ref: string | null;
  status: string;
  /**
   * `handle`: the assignee's `@name`. `none`: no assignee. `unresolved`: an
   * assignee Raft cannot name; `original`, when given, is what today's
   * writing prints for it.
   */
  assignee: { kind: "handle"; handle: string } | { kind: "none" } | { kind: "unresolved"; original?: string };
};

export type RaftAttachedFramesInput = {
  /** The header's failed values (formatRaftMessageHeader). */
  values?: readonly RaftValueFrame[];
  /** The sender's own description: `who` is the handle the message line prints. */
  about?: { who: string; description: string } | null;
  attachments?: ReadonlyArray<{ id: string; filename: string }> | null;
  tasks?: readonly RaftTaskFrameInput[] | null;
  /** The task conversation the message is in: printed as the `Reply:` sentence when it is a canonical task ref. */
  replyRef?: string | null;
  style?: RaftHintStyle;
};

function contentLines(text: string): string[] {
  // The wire is untyped JSON: whatever came is printed as its text.
  return splitRaftFrameLines(String(text)).map(formatRaftFrameContentLine);
}

function valueFrame(value: RaftValueFrame): string[] {
  const n = positiveInteger(value.n);
  const header = formatRaftFrameHeader(RAFT_FRAME_KINDS.value, [["of", value.of], ["key", value.key], ...(n ? [["n", n] as const] : [])]);
  return header ? [header, ...contentLines(value.text)] : [];
}

/**
 * The task a pre-task-v2 message or a `source_tasks` entry names, for a task
 * frame: its ref on the board of `conversationTarget`, and its assignee
 * (`assigneeId` without a name is an assignee Raft cannot name).
 */
export function raftTaskFrameInput(input: {
  ref: string | null;
  number: unknown;
  status: string;
  assigneeId?: string | null;
  assigneeName?: string | null;
  /**
   * The Server's mark: the assignee's name is not a live account's own (a deleted or retired person's, a deleted
   * agent's, a stand-in for no name). It is then an assignee Raft cannot name, like one with no name at all:
   * `assignee_kind=unresolved`, and the name is printed nowhere, not in a `value` frame either.
   */
  assigneeNoCurrentHandle?: boolean | null;
  /** What today's writing prints for an assignee without a name, when it prints anything but `<unresolved>`. */
  assigneeOriginal?: string;
}): RaftTaskFrameInput {
  const assignee: RaftTaskFrameInput["assignee"] = !input.assigneeId
    ? { kind: "none" }
    : input.assigneeName && input.assigneeNoCurrentHandle !== true
      ? { kind: "handle", handle: `@${input.assigneeName}` }
      : { kind: "unresolved", ...(input.assigneeOriginal ? { original: input.assigneeOriginal } : {}) };
  return { ref: input.ref, status: input.status, assignee };
}

/**
 * Whether a message (or a row) can be printed with attached frames. It
 * cannot, and keeps today's writing whole, without `frames=1`, when it has a
 * description but its sender is not a handle (a reader shows a description
 * only under the sender's own handle), or when one of its tasks has no
 * canonical task ref (a reader drops such a frame, so the task would be
 * lost), or when it prints an edited task's current text and that task has
 * no canonical ref. No `ref=?` task or task-edit frame is ever printed.
 */
export function raftMessageCanBeFramed(input: { about?: { who: string } | null; tasks?: readonly RaftTaskFrameInput[] | null; /** The edited task whose current text is printed under the message, when there is one. */ taskEdit?: { ref: string | null } | null }): boolean {
  if (input.about && !isRaftFrameHandle(input.about.who)) return false;
  // An edited task's current text names its task: with no canonical ref for it the message is not framed, like a task with none.
  if (input.taskEdit && (typeof input.taskEdit.ref !== "string" || !isRaftFrameTaskRef(input.taskEdit.ref))) return false;
  return (input.tasks ?? []).every((task) => typeof task.ref === "string" && isRaftFrameTaskRef(task.ref));
}

/**
 * The lines under a message's body in the new writing, in their fixed order.
 * Empty when the message has none. Call it only for a message whose header
 * says `frames=1` (formatRaftMessageHeader's `framed`, formatRaftRowHeader's)
 * and that raftMessageCanBeFramed accepts.
 *
 * Every header slot is tested here: a failing one prints `key=?` and its text
 * goes into a `value` frame (`of` the frame's kind) directly after the frame
 * it belongs to (after an attachment's `Download:` sentence, which a reader
 * takes only right under its frame). The message header's own `value` frames
 * come first, right after the body. A task's `assignee=` is printed only for
 * a handle; otherwise `assignee_kind=none` or `assignee_kind=unresolved`.
 * Two things have no frame, and the caller keeps such a message in today's
 * writing instead (raftMessageCanBeFramed): an `about` whose `who` is not a
 * handle, and a task whose ref is not a canonical task ref.
 */
export function formatRaftAttachedFrames(input: RaftAttachedFramesInput): string[] {
  const style = input.style ?? "cli";
  const lines: string[] = (input.values ?? []).flatMap(valueFrame);
  /** One frame, then the `value` frames of its own failed slots. */
  const push = (header: string | null, rest: string[], values: RaftValueFrame[]) => {
    if (header) lines.push(header, ...rest);
    lines.push(...values.flatMap(valueFrame));
  };
  if (input.about && isRaftFrameHandle(input.about.who)) {
    push(formatRaftFrameHeader(RAFT_FRAME_KINDS.about, [["who", input.about.who], ["by", "self"]]), contentLines(input.about.description), []);
  }
  for (const attachment of input.attachments ?? []) {
    const id = String(attachment.id);
    const legal = RAFT_FRAME_ATTACHMENT_ID_RE.test(id);
    push(
      formatRaftFrameHeader(RAFT_FRAME_KINDS.attachment, [["id", legal ? id : RAFT_HEADER_UNPRINTABLE]]),
      [...contentLines(attachment.filename), `${RAFT_FRAME_DOWNLOAD_LABEL}${formatHint(RAFT_HINTS.attachmentFetch(legal ? id : undefined), style)}`],
      legal ? [] : [{ of: RAFT_FRAME_KINDS.attachment, key: "id", text: id }],
    );
  }
  for (const task of input.tasks ?? []) {
    if (typeof task.ref !== "string" || !isRaftFrameTaskRef(task.ref)) continue;
    const values: RaftValueFrame[] = [];
    const status = String(task.status);
    const statusLegal = RAFT_FRAME_TASK_STATUS_RE.test(status);
    if (!statusLegal) values.push({ of: RAFT_FRAME_KINDS.task, key: "status", text: status });
    const fields: Array<[string, string]> = [
      ["ref", task.ref],
      ["status", statusLegal ? status : RAFT_HEADER_UNPRINTABLE],
    ];
    if (task.assignee.kind === "handle" && isRaftFrameHandle(task.assignee.handle)) fields.push(["assignee", task.assignee.handle]);
    else if (task.assignee.kind === "none") fields.push(["assignee_kind", "none"]);
    else {
      fields.push(["assignee_kind", "unresolved"]);
      const original = task.assignee.kind === "handle" ? task.assignee.handle : task.assignee.original;
      if (original) values.push({ of: RAFT_FRAME_KINDS.task, key: "assignee", text: original });
    }
    push(formatRaftFrameHeader(RAFT_FRAME_KINDS.task, fields), [], values);
  }
  if (input.replyRef && isRaftFrameTaskRef(input.replyRef)) {
    lines.push(`${RAFT_FRAME_REPLY_LABEL}${formatHint(RAFT_HINTS.taskReply(input.replyRef), style)}`);
  }
  return lines;
}

/** One emoji's reactions, as a writer hands them over: the total, and the reactors' names as the Server sent them (no `@`; the writer prints a handle). */
export type RaftReactionFrameInput = { emoji: string; count: number; names: readonly string[] };

export type RaftUnderFramesInput = {
  /** A card message's own text; `revision` is printed when it is a positive integer. */
  card?: { text: string; revision?: unknown } | null;
  /**
   * The message's generated view (messageUi.ts AgentMessageUiMarker): how it
   * keeps what readers do in it, where people see it, and whether the reader
   * sent it. Printed as a header alone; a value that is not a bare lowercase
   * word (RAFT_FRAME_UI_WORD_RE) prints no frame.
   */
  ui?: { view: string; shown?: string | null; own?: boolean } | null;
  /**
   * An action card's state. The Server words it for people (`on hold`, `needs
   * confirming again`, a state it does not know as itself), so it is content:
   * the first line under the frame (`state`: one line), `detail` after it.
   * `viewId`: the 8 hex id of the reader's own card, for the `View:` sentence.
   */
  cardStatus?: { state: string; detail?: string | null; viewId?: string | null } | null;
  /**
   * An edited task's current text. `ref`: the task's canonical ref (the
   * caller keeps a message without one in today's writing:
   * raftMessageCanBeFramed). `editor`: who edited it, when known.
   */
  taskEdit?: {
    ref: string;
    revision?: unknown;
    editor?: { kind: "handle"; handle: string } | { kind: "system" } | null;
    time?: unknown;
    /** Where the original text stands: above this frame. */
    original: "above";
    title: string;
    description?: string | null;
  } | null;
  /** What a Worker left when it ended. */
  note?: { worker: string; endedAt: unknown; text: string } | null;
  /** The reactions, one entry per emoji, with how many emoji and how many names per emoji are printed. */
  reactions?: { groups: readonly RaftReactionFrameInput[]; groupsShown: number; namesShown: number } | null;
  style?: RaftHintStyle;
};

function positiveInteger(value: unknown): string | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? String(value) : null;
}

/**
 * The frames that follow a message's attached frames (formatRaftAttachedFrames)
 * in the new writing, in their fixed order: `card`, `ui`, `task-edit` with `title`
 * and `description`, `note`, one `reaction` frame per emoji, then
 * `card-status` and its `View:` sentence, last. Empty when the message has none. Call it
 * only for a message whose header says `frames=1`.
 *
 * Nothing someone else wrote stands on a line of Raft's: a card's text, a
 * card's state and detail, a title, a description and a note are content
 * lines, cut at every break character and otherwise unchanged. A header slot
 * holds a closed value or `?`, the failing text then in a `value` frame right
 * after the frame: a Worker's id (`w` and digits), a time
 * (`YYYY-MM-DDTHH:MM:SSZ`; left out when it does not parse), a handle, an
 * emoji (isRaftFrameEmoji), a count. A reactor is listed in `reactors=` only
 * as a handle (`@name`, as every frame writes one); any other reactor is
 * counted in `more=`. A `ui` frame's slots are closed words: one that is not
 * prints no frame at all (no `?`, no `value` frame).
 */
export function formatRaftUnderFrames(input: RaftUnderFramesInput): string[] {
  const style = input.style ?? "cli";
  const lines: string[] = [];
  const push = (kind: string, fields: Array<[string, string]>, rest: string[], values: RaftValueFrame[] = []) => {
    const header = formatRaftFrameHeader(kind, fields);
    if (header) lines.push(header, ...rest);
    lines.push(...values.flatMap(valueFrame));
  };

  if (input.card) {
    const revision = positiveInteger(input.card.revision);
    push(RAFT_FRAME_KINDS.card, revision ? [["revision", revision]] : [], contentLines(input.card.text));
  }

  if (input.ui) {
    const { view, shown, own } = input.ui;
    const word = (value: unknown): value is string => typeof value === "string" && RAFT_FRAME_UI_WORD_RE.test(value);
    if (word(view) && (shown == null || word(shown))) {
      const fields: Array<[string, string]> = [["view", view]];
      if (shown != null) fields.push(["shown", shown]);
      if (own === true) fields.push(["own", RAFT_FRAME_UI_OWN_VALUE]);
      push(RAFT_FRAME_KINDS.ui, fields, []);
    }
  }

  if (input.taskEdit && isRaftFrameTaskRef(input.taskEdit.ref)) {
    const edit = input.taskEdit;
    const fields: Array<[string, string]> = [["ref", edit.ref]];
    const values: RaftValueFrame[] = [];
    const revision = positiveInteger(edit.revision);
    if (revision) fields.push(["revision", revision]);
    if (edit.editor?.kind === "system") fields.push(["editor_kind", "system"]);
    else if (edit.editor?.kind === "handle") {
      const legal = isRaftFrameHandle(edit.editor.handle);
      fields.push(["editor", legal ? edit.editor.handle : RAFT_HEADER_UNPRINTABLE]);
      if (!legal) values.push({ of: RAFT_FRAME_KINDS.taskEdit, key: "editor", text: edit.editor.handle });
    }
    const time = formatRaftFrameTime(edit.time);
    if (time) fields.push(["time", time]);
    fields.push(["original", edit.original]);
    push(RAFT_FRAME_KINDS.taskEdit, fields, [], values);
    push(RAFT_FRAME_KINDS.title, [["of", RAFT_FRAME_KINDS.taskEdit]], contentLines(edit.title));
    if (edit.description != null) push(RAFT_FRAME_KINDS.description, [["of", RAFT_FRAME_KINDS.taskEdit]], contentLines(edit.description));
  }

  if (input.note) {
    const worker = String(input.note.worker);
    const legal = RAFT_FRAME_WORKER_ID_RE.test(worker);
    const fields: Array<[string, string]> = [["from", legal ? worker : RAFT_HEADER_UNPRINTABLE]];
    const ended = formatRaftFrameTime(input.note.endedAt);
    if (ended) fields.push(["ended", ended]);
    push(RAFT_FRAME_KINDS.note, fields, contentLines(input.note.text), legal ? [] : [{ of: RAFT_FRAME_KINDS.note, key: "from", text: worker }]);
  }

  if (input.reactions) {
    const { groups, groupsShown, namesShown } = input.reactions;
    for (const group of groups.slice(0, groupsShown)) {
      const emoji = String(group.emoji);
      const legal = isRaftFrameEmoji(emoji);
      const reactors = group.names.flatMap((name) => (typeof name === "string" && isRaftFrameHandle(`@${name}`) ? [`@${name}`] : [])).slice(0, namesShown);
      // `count` is the total; never fewer than the handles printed.
      // A total past the safe integers prints as the largest one: a decimal integer either way.
      const total = typeof group.count === "number" && Number.isFinite(group.count) ? Math.min(Math.floor(group.count), Number.MAX_SAFE_INTEGER) : 0;
      const count = Math.max(total, reactors.length);
      const fields: Array<[string, string]> = [["emoji", legal ? emoji : RAFT_HEADER_UNPRINTABLE], ["count", String(count)]];
      if (reactors.length > 0) fields.push(["reactors", reactors.join(",")]);
      if (count > reactors.length) fields.push(["more", String(count - reactors.length)]);
      push(RAFT_FRAME_KINDS.reaction, fields, [], legal ? [] : [{ of: RAFT_FRAME_KINDS.reaction, key: "emoji", text: emoji }]);
    }
    if (groups.length > groupsShown) push(RAFT_FRAME_KINDS.reaction, [["more", String(groups.length - groupsShown)]], []);
  }
  // Last: a reader from before the `View:` sentence was one stops at that line, and so loses no frame after it.
  if (input.cardStatus) {
    const { state, detail, viewId } = input.cardStatus;
    const view = typeof viewId === "string" && HEADER_MSG_RE.test(viewId) ? [`${RAFT_FRAME_VIEW_LABEL}${formatHint(RAFT_HINTS.actionView(viewId), style)}`] : [];
    push(RAFT_FRAME_KINDS.cardStatus, [], [...contentLines(state), ...(detail ? contentLines(detail) : []), ...view]);
  }
  return lines;
}

/**
 * What a client built with these writers declares in its
 * `X-Raft-Client-Capabilities` (and a Computer in its `ready` capabilities):
 * MESSAGE_FRAMES_CAPABILITY while the writers' switch
 * (RAFT_MESSAGE_FRAMES_WRITING) is on, nothing while it is off. One
 * derivation, so a build never declares a writing it does not print.
 */
export function messageFramesClientCapabilities(): string[] {
  return RAFT_MESSAGE_FRAMES_WRITING ? [MESSAGE_FRAMES_CAPABILITY] : [];
}
