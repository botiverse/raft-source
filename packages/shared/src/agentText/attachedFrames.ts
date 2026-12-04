/**
 * Attached frames: the lines Raft writes under a message once nothing but the
 * sender's text shares a line with it (message format slice 1a, #wg-ax:#90).
 * This module is the one definition of that writing: the readers
 * (raftDeliveryParse.ts, the daemon's parseMessageChunks) read through it now,
 * and the writers (attachedFramesWrite.ts) print through the same constants,
 * behind one switch, RAFT_MESSAGE_FRAMES_WRITING, which is off.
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
 * Which writing a message is in is said by its header and by nothing else:
 * the closed field `frames=1` (raftMessageHeaderHasFrames). Under a header
 * with the field, the lines above are read as the message's frames. Under a
 * header without it nothing is: the message is today's writing, and a
 * `[raft …]` line under it is not attached to it.
 *
 * The field is as trustworthy as column 0 is. Raft quotes every body line it
 * prints (`  │ `), so no sender's text starts a line; a context recorded
 * before bodies were quoted can hold a sender's line at column 0, and there a
 * whole forged header, marked or not, has always read as a message.
 */

import { NAME_REGEX } from "../nameRegex";
import { parseAgentTaskRef } from "./taskRef";

/**
 * A received message's header exactly as the CLI and the daemon print it:
 * `[target=… msg=<8 hex> time=YYYY-MM-DD HH:MM:SSZ type=<sender kind>`, then
 * optional ` key=value` fields, then `] `. A line that starts like a header
 * but isn't one is not a message. Column 0 only.
 */
export const RAFT_MESSAGE_HEADER_RE = /^\[target=\S+ msg=[0-9a-f]{8} time=\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z type=(?:human|agent|system|third_party_app)(?: [^\]\n]*)?\] /;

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
 * `frames=1`. Off: every writer prints today's writing. Each writer takes it
 * as a parameter whose default is this constant, so nothing else (an
 * environment variable, a per-agent setting) selects the writing. It is
 * turned on only after every reader that can meet a newer writer's text is
 * released (the web View Context panel; daemons since computer-v1.0.58-rc.1
 * already read the marked header as a message).
 */
export const RAFT_MESSAGE_FRAMES_WRITING: boolean = false;

/** Every character a universal-newline reader breaks a line on (lean/RaftFrame `BREAKS`): a writer cuts content at each of them. */
export const RAFT_FRAME_BREAKS: ReadonlySet<number> = new Set([0x0a, 0x0d, 0x0b, 0x0c, 0x1c, 0x1d, 0x1e, 0x85, 0x2028, 0x2029]);

/** The first character of a content line, and the space a writer puts after it. */
export const RAFT_FRAME_GUTTER = "│";
export const RAFT_FRAME_CONTENT_PREFIX = `${RAFT_FRAME_GUTTER} `;

/** The break table and the gutter as the inside of a regex character class, built from the table so the two cannot drift. */
const RAFT_LINE_UNSAFE_CLASS = [...RAFT_FRAME_BREAKS, RAFT_FRAME_GUTTER.codePointAt(0)!].map((code) => `\\u{${code.toString(16)}}`).join("");
const RAFT_LINE_UNSAFE_RE = new RegExp(`[${RAFT_LINE_UNSAFE_CLASS}]`, "u");
/** Whether a line holds a break character or the gutter: no line Raft writes does (lean/RaftFrame `lineSafe`), so a reader takes no header or sentence from one. */
function raftLineIsUnsafe(line: string): boolean {
  return RAFT_LINE_UNSAFE_RE.test(line);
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
 * The kinds a writer prints, in the order it prints them under a message. The
 * first four are read for what they name (readRaftAttached). The rest (a
 * card's text, an edited task's current title and description, a Worker's
 * note, the reactions, an action card's state; #wg-ax:#101) are for the
 * agent: a reader keeps each with its message, content lines included, and
 * takes nothing from it. `card-status` is last because its `View:` sentence
 * ends the run for a reader from before that sentence was one.
 */
export const RAFT_FRAME_KINDS = {
  about: "about",
  attachment: "attachment",
  task: "task",
  value: "value",
  card: "card",
  taskEdit: "task-edit",
  title: "title",
  description: "description",
  note: "note",
  reaction: "reaction",
  cardStatus: "card-status",
} as const;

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
 * tested here, when it is printed.
 */
export function isRaftFrameEmoji(value: string): boolean {
  return NAMED_EMOJI_RE.test(value) || (RGI_EMOJI_RE !== null && RGI_EMOJI_RE.test(value));
}

/** A task ref as a frame or the reply sentence names one: what parseAgentTaskRef reads, written the canonical way. */
export function isRaftFrameTaskRef(value: string): boolean {
  return parseAgentTaskRef(value)?.ref === value;
}

/** A task under the message: `ref` a task ref, `assignee` a handle or null (isRaftFrameTaskRef, isRaftFrameHandle). */
export type RaftAttachedTask = { ref: string; status: string; assignee: string | null };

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
  /** The kinds of frames not read: a kind this build doesn't know, a known one without a field it needs or with a value outside its grammar, an `about` naming someone other than the sender, or a second `about`. */
  skipped: string[];
};

/** One frame or one sentence of a run: the lines `[start, end)` it takes. */
export type RaftAttachedUnit = { start: number; end: number };

export type RaftAttachedRun = { attached: RaftAttached; units: RaftAttachedUnit[]; end: number };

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
 * What a frame names is returned only when it reads as what it must be: a
 * task's `ref` and the reply sentence's ref as task refs, an `assignee` and a
 * `who` as handles, and `who` as the sender's own. A frame that fails is
 * dropped whole (its kind in `skipped`); its lines are still the run's.
 */
export function readRaftAttached(lines: readonly string[], from: number, options: ReadRaftAttachedOptions): RaftAttachedRun | null {
  const until = options.until ?? lines.length;
  if (from >= until || !startsRaftAttached(lines[from]!)) return null;
  const attached: RaftAttached = options.into ?? { about: null, attachments: [], tasks: [], replyRef: null, values: [], skipped: [] };
  const units: RaftAttachedUnit[] = [];
  // The sentence the unit right above may have under it: `Download:` under an attachment frame, `View:` under a card-status frame.
  let sentenceAbove: string | null = null;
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
    const field = (key: string) => header.fields.get(key) ?? null;
    const who = field("who");
    const id = field("id");
    const ref = field("ref");
    const status = field("status");
    const assignee = field("assignee");
    const key = field("key");
    if (header.kind === RAFT_FRAME_KINDS.about && attached.about === null && who !== null && isRaftFrameHandle(who) && who === options.sender && field("by") === "self") {
      attached.about = { who, description: content.join("\n") };
    } else if (header.kind === RAFT_FRAME_KINDS.attachment && id !== null && RAFT_FRAME_ATTACHMENT_ID_RE.test(id) && content.length > 0) {
      attached.attachments.push({ id, filename: content.join("\n") });
    } else if (header.kind === RAFT_FRAME_KINDS.task && ref !== null && isRaftFrameTaskRef(ref) && status !== null && RAFT_FRAME_TASK_STATUS_RE.test(status) && (assignee === null || isRaftFrameHandle(assignee))) {
      attached.tasks.push({ ref, status, assignee });
    } else if (header.kind === RAFT_FRAME_KINDS.value && key !== null) {
      attached.values.push({ key, text: content.join("\n") });
    } else {
      attached.skipped.push(header.kind);
    }
  }
  return { attached, units, end: at };
}
