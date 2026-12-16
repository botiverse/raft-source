/**
 * Attached frames: the lines Raft writes under a message once nothing but the
 * sender's text shares a line with it (message format slice 1a, #wg-ax:#90).
 * This module is the one definition of that writing: the readers
 * (raftDeliveryParse.ts, the daemon's parseMessageChunks) read through it now,
 * and the writers (attachedFramesWrite.ts) print through the same constants,
 * behind one switch, RAFT_MESSAGE_FRAMES_WRITING, which is on.
 *
 *   [target=#c msg=abcd1234 time=2026-11-27 11:39:29Z type=human frames=1] @bob: first body line
 *     │ last body line
 *   [raft about who=@bob by=self]
 *   │ Bob's own description
 *   [raft attachment id=ab12cd34]
 *   │ report.pdf
 *   Download: raft attachment view --id ab12cd34 --output <path>
 *   [raft task ref=#c:#7 status=todo assignee=@x]
 *   Reply: raft task reply "#c:#7"
 *
 * A line is one of three things, decided in this order:
 * 1. a content line: its first character is `│` (column 0). One space after
 *    it is dropped; `│` alone is an empty line (trailing spaces are trimmed in
 *    transit). Whatever follows is someone's text and is never read as
 *    anything else.
 * 2. a frame header: the whole line is `[raft <kind> key=value …]`, a value
 *    holding no whitespace, `]` or `=`. A line that starts `[raft ` and does
 *    not read this way is not Raft's line: no field is taken from it.
 * 3. a sentence: a `Download: …` line right under an attachment frame, a
 *    `View: …` line right under a card-status frame, or a `Reply: …` line. The text after the label is a command hint, whose form
 *    depends on how the agent calls Raft (a CLI command, a tool call), so a
 *    reader takes the line by its label; the task ref is read only from
 *    `Reply: raft task reply "<ref>"`. A run of frames starts at a header or
 *    at that exact reply sentence, never at a label alone.
 * Headers and sentences are recognised at column 0 only. A message's body
 * lines start `  │ ` (two spaces), so they are none of the three.
 *
 * One more line form stands outside the frames, and in one place only:
 * directly under the header line of a `type=system` message (or of an event
 * of one of Raft's own system apps, `type=third_party_app`) that says
 * `frames=1`, before its first frame, a line that starts `  ↳ ` (two spaces,
 * U+21B3, one space: AGENT_RAFT_LINE_PREFIX, agentMessageText.ts) is the next
 * line of Raft's own text for that message (agentText/systemParts.ts). It
 * holds no break character, no `│`, no control and no bidi character
 * (raftLineTextIsUnsafe). Anywhere else (in a body, in a frame, under another
 * header, after a frame or a body line) the lead means nothing and the line
 * is read as it always was (raftMessageHeaderTakesRaftLines).
 *
 * Which writing a message is in is said by its header and by nothing else:
 * the closed field `frames=1` (raftMessageHeaderHasFrames). Under a header
 * with the field, the lines above are read as the message's frames. Under a
 * header without it nothing is: the message is in the writing from before
 * the switch (these modules call it "today's writing": the description on
 * the header line, the suffixes after the body), and a `[raft …]` line under
 * it is not attached to it.
 *
 * The field is as trustworthy as column 0 is. Raft quotes every body line it
 * prints (`  │ `), so no sender's text starts a line; a context recorded
 * before bodies were quoted can hold a sender's line at column 0, and there a
 * whole forged header, marked or not, has always read as a message.
 */

import { formatHint, RAFT_HINTS } from "../agentOps/hint";
import { NAME_REGEX } from "../nameRegex";
import { RAFT_FRAME_BREAKS, RAFT_FRAME_GUTTER, RAFT_LINE_UNSAFE_CLASS, raftLineIsUnsafe, raftLineTextIsUnsafe, raftTextHoldsBreak } from "./raftLineText";
import { isRaftSystemPartKey, RAFT_SYSTEM_PART_FRAME_OF, type RaftSystemPartKey } from "./systemParts";
import { isRaftFrameTaskRef } from "./taskRefParse";

/**
 * A received message's header exactly as the CLI and the daemon print it:
 * `[target=… msg=<8 hex> time=YYYY-MM-DD HH:MM:SSZ type=<sender kind>`, then
 * optional ` key=value` fields, then `] `. A line that starts like a header
 * but isn't one is not a message. Column 0 only.
 */
export const RAFT_MESSAGE_HEADER_RE = /^\[target=\S+ msg=[0-9a-f]{8} time=\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z type=(?<type>human|agent|system|third_party_app)(?: [^\]\n]*)?\] /;

/** The header field that says a message is written with attached frames, and its one value. A writer prints it last. */
export const RAFT_MESSAGE_FRAMES_FIELD = "frames";
export const RAFT_MESSAGE_FRAMES_VALUE = "1";
export const RAFT_MESSAGE_FRAMES_MARKER = `${RAFT_MESSAGE_FRAMES_FIELD}=${RAFT_MESSAGE_FRAMES_VALUE}`;

/**
 * Whether a line is a message header carrying `frames=1`: the one thing that
 * turns attached-frame reading on for the message under it. The line must
 * read as RAFT_MESSAGE_HEADER_RE with no `]` before the one that closes it,
 * and the field must stand among the header's own fields after `type=`, once
 * (`frames=1 frames=1`, `frames=2`, `frames=` are not it), the fields one
 * space apart. Text after the closing `]` (the sender, a description, the
 * body) is never looked at. A header the strict regex does not read (`msg=-`,
 * a time that is not a full UTC timestamp) has no marker whatever it says: a
 * writer prints the field only on a header that regex reads.
 */
export function raftMessageHeaderHasFrames(line: string): boolean {
  const header = RAFT_MESSAGE_HEADER_RE.exec(line)?.[0];
  if (header === undefined || header.indexOf("]") !== header.length - 2) return false;
  // No header Raft writes holds a break character or the gutter: one that does is not marked.
  if (raftLineIsUnsafe(header)) return false;
  const fields = header.slice(1, -2).split(" ");
  const named = fields.filter((field) => field.startsWith(`${RAFT_MESSAGE_FRAMES_FIELD}=`));
  return !fields.includes("") && named.length === 1 && named[0] === RAFT_MESSAGE_FRAMES_MARKER;
}

/**
 * The one switch of the writers: whether a message whose header
 * RAFT_MESSAGE_HEADER_RE reads is printed with attached frames and
 * `frames=1`. It is on. Off, every writer prints the writing from before it
 * ("today's writing" in these modules), which a message that cannot be
 * framed still keeps. Each writer takes it as a parameter whose default is
 * this constant, so nothing else (an environment variable, a per-agent
 * setting) selects the writing. It was turned on only after every reader
 * that can meet a newer writer's text was released (the web View Context
 * panel; daemons since computer-v1.0.58-rc.1 already read the marked header
 * as a message).
 */
export const RAFT_MESSAGE_FRAMES_WRITING: boolean = true;

export { RAFT_FRAME_BREAKS, RAFT_FRAME_GUTTER, raftLineTextIsUnsafe, raftTextHoldsBreak };

/** The gutter and the space a writer puts after it: the start of a content line. */
export const RAFT_FRAME_CONTENT_PREFIX = `${RAFT_FRAME_GUTTER} `;

/**
 * Whether the lines directly under this header line may be later lines of
 * Raft's own text (`  ↳ `): the header says `frames=1` and `type=system`, or
 * `frames=1` and `type=third_party_app` (an event of one of Raft's own system
 * apps, printed from its marks: agentMessageText.ts formatAgentSystemAppEventLine;
 * no other writer puts the lead under such a header, and a body's own lines
 * stand behind the gutter). Under any other header the lead means nothing.
 */
export function raftMessageHeaderTakesRaftLines(line: string): boolean {
  // The header's own `type=` field, as the header regex reads it (its named group): no other field's value is looked at.
  if (!raftMessageHeaderHasFrames(line)) return false;
  const type = RAFT_MESSAGE_HEADER_RE.exec(line)?.groups?.type;
  return type === "system" || type === "third_party_app";
}

/** A text's lines, cut at every break character; no text is dropped (lean/RaftFrame `splitLines`). */
export function splitRaftFrameLines(text: string): string[] {
  const lines: string[] = [];
  let line = "";
  for (const char of text) {
    if (RAFT_FRAME_BREAKS.has(char.codePointAt(0)!)) {
      lines.push(line);
      line = "";
    } else line += char;
  }
  lines.push(line);
  return lines;
}

/**
 * A content line's text, or null when the line is not a content line. The
 * first character alone decides, and one space after it is dropped
 * (lean/RaftFrame `stripGutter`).
 */
export function stripRaftFrameGutter(line: string): string | null {
  if (!line.startsWith(RAFT_FRAME_GUTTER)) return null;
  return line.startsWith(RAFT_FRAME_CONTENT_PREFIX) ? line.slice(RAFT_FRAME_CONTENT_PREFIX.length) : line.slice(RAFT_FRAME_GUTTER.length);
}

/**
 * The kinds a writer prints, in the order it prints them under a message.
 * Every one is read for what it says (RAFT_FRAME_READERS, one reader per
 * kind): the first four for what they name, the rest (a card's text, that the
 * message has a generated view (`ui`: a header alone, never the view's
 * source; #proj-chat:#74), an edited task's current title and description, a
 * Worker's note, the reactions, an action card's state; #wg-ax:#101) for a
 * person reading the context in View Context. `card-status` is last because its `View:` sentence
 * ends the run for a reader from before that sentence was one.
 */
export const RAFT_FRAME_KINDS = {
  about: "about",
  attachment: "attachment",
  task: "task",
  value: "value",
  card: "card",
  ui: "ui",
  taskEdit: "task-edit",
  title: "title",
  description: "description",
  note: "note",
  reaction: "reaction",
  cardStatus: "card-status",
} as const;

export type RaftFrameKind = (typeof RAFT_FRAME_KINDS)[keyof typeof RAFT_FRAME_KINDS];

/** A header value: no whitespace, `]` or `=`, no break character and no gutter (for a regex with the `u` flag). */
export const RAFT_FRAME_VALUE_SOURCE = `[^\\s\\]=${RAFT_LINE_UNSAFE_CLASS}]+`;
/** A frame header, the whole line: `[raft <kind>`, then ` key=value` any number of times, then `]`. */
export const RAFT_FRAME_HEADER_RE = new RegExp(`^\\[raft ([a-z][a-z0-9_-]*)((?: [a-z][a-z0-9_]*=${RAFT_FRAME_VALUE_SOURCE})*)\\]$`, "u");
const RAFT_FRAME_FIELD_RE = new RegExp(`([a-z][a-z0-9_]*)=(${RAFT_FRAME_VALUE_SOURCE})`, "gu");

export type RaftFrameHeader = { kind: string; fields: ReadonlyMap<string, string> };

/** The header a line is, or null: a line of any other shape, or one naming a key twice, gives no field. */
export function parseRaftFrameHeader(line: string): RaftFrameHeader | null {
  const header = RAFT_FRAME_HEADER_RE.exec(line);
  if (!header) return null;
  const fields = new Map<string, string>();
  for (const field of header[2]!.matchAll(RAFT_FRAME_FIELD_RE)) {
    if (fields.has(field[1]!)) return null;
    fields.set(field[1]!, field[2]!);
  }
  return { kind: header[1]!, fields };
}

/** A header line as a writer prints it; null when a value could not stand in one (print it as a `value` frame instead). */
export function formatRaftFrameHeader(kind: string, fields: ReadonlyArray<readonly [key: string, value: string]>): string | null {
  const line = `[raft ${[kind, ...fields.map(([key, value]) => `${key}=${value}`)].join(" ")}]`;
  const read = parseRaftFrameHeader(line);
  return read && read.kind === kind && read.fields.size === fields.length ? line : null;
}

/** A content line as a writer prints it: an empty one is the gutter alone. */
export function formatRaftFrameContentLine(line: string): string {
  return line === "" ? RAFT_FRAME_GUTTER : `${RAFT_FRAME_CONTENT_PREFIX}${line}`;
}

/** An attachment's id in a header: its 8 hex short id, or the whole UUID. */
export const RAFT_FRAME_ATTACHMENT_ID_RE = /^(?:[0-9a-f]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
/** A task's status in a header: a bare lowercase word, so a status newer than this build still reads. */
export const RAFT_FRAME_TASK_STATUS_RE = /^[a-z][a-z_]*$/;
/** A value of a `ui` frame (`view=`, `shown=`): a bare lowercase word, so a value newer than this build still reads. */
export const RAFT_FRAME_UI_WORD_RE = /^[a-z][a-z0-9_-]*$/;
/** The one value of a `ui` frame's `own=`: the reader sent the view. */
export const RAFT_FRAME_UI_OWN_VALUE = "1";
export const RAFT_FRAME_DOWNLOAD_LABEL = "Download: ";
export const RAFT_FRAME_REPLY_LABEL = "Reply: ";
/** The sentence right under a `card-status` frame: the command that shows the reader's own card. */
export const RAFT_FRAME_VIEW_LABEL = "View: ";
/** The sentence a frame of this kind may have right under it (after its content lines); it is part of the frame's unit. */
const RAFT_FRAME_SENTENCE_UNDER: ReadonlyMap<string, string> = new Map([
  [RAFT_FRAME_KINDS.attachment, RAFT_FRAME_DOWNLOAD_LABEL],
  [RAFT_FRAME_KINDS.cardStatus, RAFT_FRAME_VIEW_LABEL],
]);
// A sentence is its label, then a command hint. The hint is a writer's to
// render, through RAFT_HINTS and formatHint (agentOps/hint.ts) like every
// other command Raft names, so no command text is written here.
/** The reply sentence, its task ref captured. */
export const RAFT_FRAME_REPLY_SENTENCE_RE = new RegExp(`${/^Reply: raft task reply "/.source}([^"\\s${RAFT_LINE_UNSAFE_CLASS}]+)"$`, "u");

/** A handle as a frame names one: `@`, then a name (NAME_REGEX). */
export function isRaftFrameHandle(value: string): boolean {
  return value.startsWith("@") && NAME_REGEX.test(value.slice(1));
}

/** A Worker's id as a `note` frame names it: `w`, then digits (the daemon's workerIdentity). */
export const RAFT_FRAME_WORKER_ID_RE = /^w[0-9]+$/;
/** A time in a frame header: `YYYY-MM-DDTHH:MM:SSZ`, UTC, and no other form (a header value holds no space). */
export const RAFT_FRAME_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** A timestamp as a frame header prints it (RAFT_FRAME_TIME_RE); null when it does not parse or is outside the four-digit years. */
export function formatRaftFrameTime(value: unknown): string | null {
  if (typeof value !== "string" && !(value instanceof Date)) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const time = `${date.toISOString().slice(0, 19)}Z`;
  return RAFT_FRAME_TIME_RE.test(time) ? time : null;
}

// One emoji of Unicode's own closed set (RGI_Emoji: every emoji recommended for
// interchange, sequences included), not "any emoji-like sequence": a free
// sequence can carry invisible tag characters, which would hide text on a line
// of Raft's. The set is the runtime's (a regex with the `v` flag, Node 20+); a
// runtime without it knows no Unicode emoji here, and the writer then prints
// `?` and the emoji as content.
const RGI_EMOJI_RE: RegExp | null = (() => {
  try {
    return new RegExp("^\\p{RGI_Emoji}$", "v");
  } catch {
    return null;
  }
})();
/** A named emoji: `:shipit:` (lowercase letters, digits, `_`, `+`, `-`; at most 32). */
const NAMED_EMOJI_RE = /^:[a-z0-9_+-]{1,32}:$/;

/**
 * An emoji as a `reaction` frame names one: exactly one RGI emoji, or a
 * `:name:`. The Server accepts any 16 characters without whitespace as a
 * reaction (parseReactionEmoji), which is not a closed type, so the value is
 * tested here, when it is printed, and again when a reaction frame is read.
 * A reader whose runtime knows fewer emoji than the writer's (an older
 * browser, or one with no `v` flag) does not read that frame: it is counted
 * with the frames not shown, never shown as something else.
 */
export function isRaftFrameEmoji(value: string): boolean {
  return NAMED_EMOJI_RE.test(value) || (RGI_EMOJI_RE !== null && RGI_EMOJI_RE.test(value));
}

export { isRaftFrameTaskRef };

/** A task under the message: `ref` a task ref, `assignee` a handle or null (isRaftFrameTaskRef, isRaftFrameHandle). */
export type RaftAttachedTask = { ref: string; status: string; assignee: string | null };

/**
 * An edited task's current text (`[raft task-edit …]`, then `[raft title
 * of=task-edit]` and `[raft description of=task-edit]`). `editor`: the handle
 * the frame names, null when it names none (a writer names only a live
 * account); `bySystem`: the frame says `editor_kind=system`. `title` and
 * `description` are null when no such frame follows.
 */
export type RaftAttachedTaskEdit = {
  ref: string;
  revision: number | null;
  editor: string | null;
  bySystem: boolean;
  /** `YYYY-MM-DDTHH:MM:SSZ` (RAFT_FRAME_TIME_RE). */
  time: string | null;
  title: string | null;
  description: string | null;
};

/**
 * One emoji's reactions (`[raft reaction emoji= count= reactors= more=]`).
 * `emoji` is null when the frame printed `?` for it (what it was then stands
 * in a `value` frame). `reactors` are the handles the frame names and no
 * others; `more` counts the reactors it does not name, so `count` is always
 * `reactors.length + more`.
 */
export type RaftAttachedReaction = { emoji: string | null; count: number; reactors: string[]; more: number };

/** What the frames under one message say. */
export type RaftAttached = {
  /** The sender's own description (`[raft about who=@x by=self]`), its lines joined. `who` is the handle of the message's sender. */
  about: { who: string; description: string } | null;
  attachments: Array<{ id: string; filename: string }>;
  /** Every `[raft task …]` frame, in order: a message can have several tasks under it. */
  tasks: RaftAttachedTask[];
  /** The task ref of the `Reply:` sentence (isRaftFrameTaskRef). */
  replyRef: string | null;
  /** `[raft value key=<name>]`: a value that could not stand in a header, as content. Free text under any key, checked against nothing: never a ref or a handle to act on. */
  values: Array<{ key: string; text: string }>;
  /**
   * `[raft value of=msg key=<key>]` with a key of the closed set
   * (RAFT_SYSTEM_PART_KEYS): a value someone else wrote that stood in a
   * system message's sentence (a task's title, a reason), in the order
   * printed. `n`: which one, when the frame says (`n=<int>`: the key stands
   * more than once); null otherwise. Free text, as every value is. A
   * `of=msg` value under any other key is not one of these: it stays in
   * `values`, read as nothing in particular.
   */
  quoted: Array<{ key: RaftSystemPartKey; n: number | null; text: string }>;
  /** `[raft card revision=<int>]`: a card message's own text, its lines joined. */
  card: { revision: number | null; text: string } | null;
  /**
   * `[raft ui view=<word> shown=<word> own=1]`: the message has a generated
   * view (messageUi.ts). `view`: how it keeps what readers do in it (`local`);
   * `shown`: where people see it (`web`), null when the frame does not say;
   * `own`: the reader sent it. A header alone: the view's source is never
   * printed.
   */
  ui: { view: string; shown: string | null; own: boolean } | null;
  taskEdit: RaftAttachedTaskEdit | null;
  /** `[raft note from=w<int> ended=<time>]`: what a Worker left when it ended. `worker` is null when the frame printed `?` for it. */
  note: { worker: string | null; ended: string | null; text: string } | null;
  reactions: RaftAttachedReaction[];
  /** `[raft reaction more=<int>]`: how many more emoji the message has than the frames above list; null when no such frame stands there. */
  reactionsMore: number | null;
  /**
   * `[raft card-status]`: an action card's state (the first content line) and
   * its detail (the rest, joined), both worded by the Server for people, so
   * free text. `view`: what follows the label of the `View:` sentence right
   * under the frame. `command`: it is, character for character, the command a
   * writer prints there for some card (isRaftFrameViewCommand); when it is
   * not (a writer newer than this build words it another way), the text is of
   * no closed type and a reader shows it as it shows free text. Either way it
   * is text to show, never something to run.
   */
  cardStatus: { state: string; detail: string; view: { text: string; command: boolean } | null } | null;
  /** The kinds of frames not read: a kind this build doesn't know, a known one without a field it needs or with a value outside its grammar, an `about` naming someone other than the sender, a `title` or `description` with no task edit above it, or a second frame of a kind a message has one of. */
  skipped: string[];
};

/** What the frames under a message say before any is read. */
export function emptyRaftAttached(): RaftAttached {
  return { about: null, attachments: [], tasks: [], replyRef: null, values: [], quoted: [], card: null, ui: null, taskEdit: null, note: null, reactions: [], reactionsMore: null, cardStatus: null, skipped: [] };
}

/** One frame or one sentence of a run: the lines `[start, end)` it takes. */
export type RaftAttachedUnit = { start: number; end: number };

export type RaftAttachedRun = { attached: RaftAttached; units: RaftAttachedUnit[]; end: number };

const VIEW_CARD_ID_RE = /[0-9a-f]{8}/g;
/**
 * Whether a text is the command of a `View:` sentence as a writer prints it
 * (formatRaftUnderFrames): the hint for viewing one card, named by its 8 hex
 * id, in either way an agent calls Raft, and nothing more.
 */
export function isRaftFrameViewCommand(text: string): boolean {
  return (text.match(VIEW_CARD_ID_RE) ?? []).some((id) => (["cli", "tool"] as const).some((style) => formatHint(RAFT_HINTS.actionView(id), style) === text));
}

/** A positive integer in a header (a revision, `more=`): digits with no leading zero, within the safe integers. */
function readPositiveInteger(value: string): number | null {
  if (!/^[1-9][0-9]{0,15}$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

/** What a writer prints in a header slot whose value failed its closed type and that has no id-only form to fall back to; what the value was then stands in a `value` frame. */
export const RAFT_HEADER_UNPRINTABLE = "?";

/** One frame as its reader gets it: its header's fields, its content lines, what the message's frames said so far, and the message's sender. */
type RaftFrameRead = {
  field: (key: string) => string | null;
  content: readonly string[];
  attached: RaftAttached;
  sender: string | null;
  /**
   * The task edit a `title` or a `description` here belongs to: the one read
   * from the nearest `task-edit` frame above in the same run, null when that
   * frame was not read or none stands above. It is not carried from an
   * earlier run (`into`): a title that body lines part from its task edit is
   * not read, on purpose; a writer prints the three frames together.
   */
  edit: RaftAttachedTaskEdit | null;
};

/**
 * One reader per kind a writer prints: it adds what the frame says to
 * `attached` and answers true, or takes nothing and answers false (the kind
 * then goes to `skipped`). The type makes the table whole: a kind added to
 * RAFT_FRAME_KINDS does not compile until it has a reader here. A slot is
 * taken only as its closed type; a slot this build does not know is ignored.
 */
const RAFT_FRAME_READERS: Record<RaftFrameKind, (frame: RaftFrameRead) => boolean> = {
  about({ field, content, attached, sender }) {
    const who = field("who");
    if (attached.about !== null || who === null || !isRaftFrameHandle(who) || who !== sender || field("by") !== "self") return false;
    attached.about = { who, description: content.join("\n") };
    return true;
  },
  attachment({ field, content, attached }) {
    const id = field("id");
    if (id === null || !RAFT_FRAME_ATTACHMENT_ID_RE.test(id) || content.length === 0) return false;
    attached.attachments.push({ id, filename: content.join("\n") });
    return true;
  },
  task({ field, attached }) {
    const ref = field("ref");
    const status = field("status");
    const assignee = field("assignee");
    if (ref === null || !isRaftFrameTaskRef(ref) || status === null || !RAFT_FRAME_TASK_STATUS_RE.test(status) || (assignee !== null && !isRaftFrameHandle(assignee))) return false;
    attached.tasks.push({ ref, status, assignee });
    return true;
  },
  value({ field, content, attached }) {
    const key = field("key");
    if (key === null) return false;
    if (field("of") === RAFT_SYSTEM_PART_FRAME_OF && isRaftSystemPartKey(key)) {
      // A system message's quoted value. `n` is a positive integer or the frame is not read.
      const n = field("n");
      const read = n === null ? null : readPositiveInteger(n);
      if (n !== null && read === null) return false;
      attached.quoted.push({ key, n: read, text: content.join("\n") });
      return true;
    }
    attached.values.push({ key, text: content.join("\n") });
    return true;
  },
  card({ field, content, attached }) {
    const revision = field("revision");
    const read = revision === null ? null : readPositiveInteger(revision);
    if (attached.card !== null || (revision !== null && read === null)) return false;
    attached.card = { revision: read, text: content.join("\n") };
    return true;
  },
  // A header alone: content lines under it are not the view's and are ignored.
  ui({ field, attached }) {
    const view = field("view");
    const shown = field("shown");
    const own = field("own");
    if (attached.ui !== null || view === null || !RAFT_FRAME_UI_WORD_RE.test(view)) return false;
    if (shown !== null && !RAFT_FRAME_UI_WORD_RE.test(shown)) return false;
    if (own !== null && own !== RAFT_FRAME_UI_OWN_VALUE) return false;
    attached.ui = { view, shown, own: own === RAFT_FRAME_UI_OWN_VALUE };
    return true;
  },
  "task-edit"({ field, attached }) {
    const ref = field("ref");
    const revision = field("revision");
    const editor = field("editor");
    const editorKind = field("editor_kind");
    const time = field("time");
    const readRevision = revision === null ? null : readPositiveInteger(revision);
    if (attached.taskEdit !== null || ref === null || !isRaftFrameTaskRef(ref)) return false;
    if (revision !== null && readRevision === null) return false;
    // `editor=?`: the writer could not print the name as a handle; no editor is named.
    if (editor !== null && editor !== RAFT_HEADER_UNPRINTABLE && !isRaftFrameHandle(editor)) return false;
    if (editorKind !== null && (editorKind !== "system" || editor !== null)) return false;
    if (time !== null && !RAFT_FRAME_TIME_RE.test(time)) return false;
    attached.taskEdit = { ref, revision: readRevision, editor: editor === RAFT_HEADER_UNPRINTABLE ? null : editor, bySystem: editorKind === "system", time, title: null, description: null };
    return true;
  },
  // The two texts of a task edit: each stands once, under the task-edit frame it follows, and only when that frame was read.
  title({ field, content, edit }) {
    if (field("of") !== RAFT_FRAME_KINDS.taskEdit || edit === null || edit.title !== null) return false;
    edit.title = content.join("\n");
    return true;
  },
  description({ field, content, edit }) {
    if (field("of") !== RAFT_FRAME_KINDS.taskEdit || edit === null || edit.description !== null) return false;
    edit.description = content.join("\n");
    return true;
  },
  note({ field, content, attached }) {
    const from = field("from");
    const ended = field("ended");
    if (attached.note !== null || from === null || (from !== RAFT_HEADER_UNPRINTABLE && !RAFT_FRAME_WORKER_ID_RE.test(from))) return false;
    if (ended !== null && !RAFT_FRAME_TIME_RE.test(ended)) return false;
    attached.note = { worker: from === RAFT_HEADER_UNPRINTABLE ? null : from, ended, text: content.join("\n") };
    return true;
  },
  reaction({ field, content, attached }) {
    // A reaction frame has no content lines: text under one is not a reaction's.
    if (content.length > 0) return false;
    const emoji = field("emoji");
    const count = field("count");
    const named = field("reactors");
    const more = field("more");
    const readMore = more === null ? 0 : readPositiveInteger(more);
    if (readMore === null) return false;
    if (emoji === null) {
      // `[raft reaction more=<int>]`: the emoji the frames above do not list.
      if (count !== null || named !== null || more === null || attached.reactionsMore !== null) return false;
      attached.reactionsMore = readMore;
      return true;
    }
    const reactors = named === null ? [] : named.split(",");
    // A writer prints 0 for a total it was given as none.
    const readCount = count === null ? null : count === "0" ? 0 : readPositiveInteger(count);
    if ((emoji !== RAFT_HEADER_UNPRINTABLE && !isRaftFrameEmoji(emoji)) || readCount === null || !reactors.every(isRaftFrameHandle)) return false;
    // The count is everyone: the reactors named and the ones only counted. A frame that says otherwise is not read.
    if (readCount !== reactors.length + readMore) return false;
    attached.reactions.push({ emoji: emoji === RAFT_HEADER_UNPRINTABLE ? null : emoji, count: readCount, reactors, more: readMore });
    return true;
  },
  "card-status"({ content, attached }) {
    if (attached.cardStatus !== null || content.length === 0) return false;
    attached.cardStatus = { state: content[0]!, detail: content.slice(1).join("\n"), view: null };
    return true;
  },
};
// A Map, so a kind spelled like something every object has (`constructor`) finds no reader.
const RAFT_FRAME_READER_OF: ReadonlyMap<string, (frame: RaftFrameRead) => boolean> = new Map(Object.entries(RAFT_FRAME_READERS));

/** Whether a line starts an attached run: a frame header or the reply sentence, at column 0. A content line never does. */
export function startsRaftAttached(line: string): boolean {
  if (stripRaftFrameGutter(line) !== null) return false;
  return parseRaftFrameHeader(line) !== null || RAFT_FRAME_REPLY_SENTENCE_RE.test(line);
}

export type ReadRaftAttachedOptions = {
  /** The handle (`@name`) of the message's sender, from its header; null when it has none. The only `who` an `about` frame may name. */
  sender: string | null;
  /** The line the run may not reach (default: the end of `lines`). */
  until?: number;
  /** What an earlier run under the same message said: this run adds to it. */
  into?: RaftAttached;
};

/**
 * The attached frames from line `from` on: headers, each with the content
 * lines under it, and sentences, up to the first line that is none of them
 * (or `until`). Null when line `from` starts none. Call it only for lines
 * under a header that says `frames=1` (raftMessageHeaderHasFrames): this
 * function does not know which message a line is under. Each line is tested
 * for the gutter first, so a content line is never shown to the header or
 * sentence readers, whatever it holds.
 *
 * What a frame names is returned only when it reads as what it must be
 * (RAFT_FRAME_READERS): a task's `ref` and the reply sentence's ref as task
 * refs, an `assignee`, an `editor`, a reactor and a `who` as handles, and
 * `who` as the sender's own. A frame that fails is dropped whole (its kind in
 * `skipped`); its lines are still the run's.
 */
export function readRaftAttached(lines: readonly string[], from: number, options: ReadRaftAttachedOptions): RaftAttachedRun | null {
  const until = options.until ?? lines.length;
  if (from >= until || !startsRaftAttached(lines[from]!)) return null;
  const attached: RaftAttached = options.into ?? emptyRaftAttached();
  const units: RaftAttachedUnit[] = [];
  // The sentence the unit right above may have under it: `Download:` under an attachment frame, `View:` under a card-status frame.
  let sentenceAbove: string | null = null;
  // The frame right above was read (not skipped): only then is its sentence taken for what it says.
  let readAbove = false;
  // The task edit read from the nearest task-edit frame above; a task-edit frame that is not read ends it.
  let edit: RaftAttachedTaskEdit | null = null;
  let at = from;
  while (at < until) {
    const line = lines[at]!;
    // Content with no header above it (after a sentence): not part of the run.
    if (stripRaftFrameGutter(line) !== null) break;
    const header = parseRaftFrameHeader(line);
    if (!header) {
      // A sentence Raft writes holds no break character: such a line is not one, and the run ends before it.
      if (raftLineIsUnsafe(line)) break;
      if (line.startsWith(RAFT_FRAME_REPLY_LABEL)) {
        const reply = RAFT_FRAME_REPLY_SENTENCE_RE.exec(line);
        if (reply && isRaftFrameTaskRef(reply[1]!)) attached.replyRef ??= reply[1]!;
        units.push({ start: at, end: at + 1 });
      } else if (sentenceAbove !== null && line.startsWith(sentenceAbove)) {
        // The sentence is part of its frame's unit.
        units.at(-1)!.end = at + 1;
        if (sentenceAbove === RAFT_FRAME_VIEW_LABEL && readAbove && attached.cardStatus) {
          const text = line.slice(RAFT_FRAME_VIEW_LABEL.length);
          attached.cardStatus.view = { text, command: isRaftFrameViewCommand(text) };
        }
      } else break;
      sentenceAbove = null;
      at++;
      continue;
    }
    const content: string[] = [];
    let next = at + 1;
    for (; next < until; next++) {
      const text = stripRaftFrameGutter(lines[next]!);
      if (text === null) break;
      content.push(text);
    }
    units.push({ start: at, end: next });
    at = next;
    sentenceAbove = RAFT_FRAME_SENTENCE_UNDER.get(header.kind) ?? null;
    const read = RAFT_FRAME_READER_OF.get(header.kind);
    readAbove = read !== undefined && read({ field: (key) => header.fields.get(key) ?? null, content, attached, sender: options.sender, edit });
    if (header.kind === RAFT_FRAME_KINDS.taskEdit) edit = readAbove ? attached.taskEdit : null;
    if (!readAbove) attached.skipped.push(header.kind);
  }
  return { attached, units, end: at };
}
