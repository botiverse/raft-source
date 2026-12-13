/**
 * Lives next to the formatters it reads (agentInbox.ts, idleTaskReminder.ts)
 * so a format change that the parser does not follow fails in the same PR:
 * the daemon's round-trip tests (agentRuntimeInput.deliveryParse.test.ts)
 * parse what the real formatters write (#wg-ax:#19).
 *
 * What Raft put into a user message (the daemon's turn input,
 * packages/daemon/src/agentRuntimeInput.ts), read back into notices for the
 * View Context timeline (AgentContextViewContent). Pure: a text in, its
 * segments out, each a range of the text, so the card can show the original
 * text of each notice and search can number matches in the text as it is.
 *
 * Formats read (each starts a line):
 * - `[Raft inbox notice:` … a line `]`, then the reading guidance line
 *   (formatInboxUpdateRuntimeInput, formatAgentInboxDelta in
 *   packages/shared/src/agentInbox.ts): `Inbox update: N messages pending …`,
 *   then per target `<target>  pending: N messages · … · latest sender @x · …`
 *   and an optional `  latest @x: "<JSON string>" (preview; …)` line; and
 *   RFC 081's rows (`inboxRowV2`), which read alongside: contexts recorded
 *   before keep the old ones.
 * - `[Raft inbox notice: <header>` … a line `]` (formatAgentInboxNotice in
 *   inboxNotice.ts; `inboxWithHeader`): the opener itself says why the notice
 *   came, the rows follow, and nothing follows the bracket.
 * - `[Raft task notice: N tasks are waiting on you.` (or `…; M you created
 *   have no assignee.`, or `M tasks you created have no assignee.`) … `No change → no reply
 *   needed.]` (formatIdleTaskReminderNotice in
 *   packages/shared/src/agentText/idleTaskReminder.ts), one task per line:
 *   `<ref> [<status>] <title> — <why>`.
 * - The same two notices in the frames writing (rowText.ts, behind
 *   RAFT_MESSAGE_FRAMES_WRITING): a row's own line holds no text of someone
 *   else's, and each such text stands under it on lines that start `  │ `,
 *   some under a label line (`  title:`). Such a line is never a row, a
 *   header, a message or the notice's end, whatever it holds. An inbox row's
 *   preview is its quoted lines with no label or under `  preview:`; a task
 *   reads `<ref> [<status>] — <why>` with its title on the quoted lines
 *   under it.
 * - A message header `[target=… msg=… time=… type=…] @sender: body`, the
 *   body's continuation lines prefixed `  │ ` (formatIncomingMessage).
 *   Directly under a `type=system` header that says `frames=1`, before its
 *   first frame, a line that starts `  ↳ ` is the next line of Raft's own
 *   text (agentText/systemParts.ts): a line of `body`, without the lead.
 *   Anywhere else the lead is text like any other.
 *   An author that is not a Raft account stands as `slack:"Cindy Z"` where
 *   `@sender` would, in a header and in an inbox row's latest sender.
 *   A sender the Server marked as not a live account is written with no
 *   handle: `former agent: body` / `former member: body` in a header, and
 *   `latest sender former member` / `latest former agent: "…"` in an inbox
 *   row (formatAgentFormerSender). This parser reads no sender there (null):
 *   in a header the fixed word stays at the start of the body.
 *   Under the body, attached frames (attachedFrames.ts: a frame of every
 *   kind in RAFT_FRAME_KINDS, from `[raft about …]` to `[raft card-status]`,
 *   their `│` content lines and the `Download:` / `Reply:` / `View:`
 *   sentences) are the message's own: read into
 *   `attached`, never into the body, and only under a header that says
 *   `frames=1` (raftMessageHeaderHasFrames). Writers print both behind
 *   RAFT_MESSAGE_FRAMES_WRITING, which is on (attachedFramesWrite.ts). A
 *   message whose header does not say it reads as it always has: its
 *   description and suffixes inside `body`, and so is any `[raft …]` line
 *   under it.
 * - Any other line starting `[Raft …]` (thread context, follow restored, a
 *   non-member notice, or a format this build doesn't know): a generic notice.
 * A known prefix whose body doesn't read as its format is a generic notice
 * too, never text inline. Everything between notices (the envelope's "New
 * message received:", "Respond as appropriate…") is a text segment.
 *
 * Nothing inside one of Raft's own blocks (raftBlocks.ts: the memory block, a
 * wake panel section, the interrupted-turn note, a standing prompt update) is
 * a notice: what stands there is quoted, so a line of it shaped like a
 * message header or a `[Raft …]` opener stays text, and no notice before a
 * block runs into it.
 */

import { AGENT_BODY_CONTINUATION_PREFIX, AGENT_BODY_LINE_SEPARATOR, AGENT_EXTERNAL_SENDER_SOURCES, agentRaftLineText, parseAgentExternalSender, type AgentExternalSender } from "../agentMessageText";
import { raftMessageHeaderHasFrames, raftMessageHeaderTakesRaftLines, readRaftAttached, type RaftAttached } from "./attachedFrames";
import { linesInsideRaftBlocks, RAFT_BLOCK_TAG_LINE_RE } from "./raftBlocks";

export type RaftInboxTarget = {
  target: string;
  pending: number | null;
  latestSender: string | null;
  /** The latest sender when it is not a Raft account (`latestSender` is then null: it has no handle); absent otherwise. */
  latestExternalSender?: AgentExternalSender;
  /** The latest message's preview, as the notice quoted it (unquoted here). */
  preview: string | null;
  mentioned: boolean;
};

export type RaftTaskItem = { ref: string; status: string; title: string; why: string | null };

export type RaftField = { key: string; value: string };

type Range = { start: number; end: number };

export type RaftNoticeSegment = Range & (
  | { kind: "text" }
  | {
    kind: "inbox";
    pendingTotal: number | null;
    targets: RaftInboxTarget[];
    /** Only a notice whose opener carries its header: why it came (`idle`: nothing new). */
    reason?: "new" | "away" | "idle";
    /** Its `Older unread:` line, null when it has none. */
    older?: { messages: number; targets: number } | null;
  }
  | { kind: "task"; count: number | null; tasks: RaftTaskItem[] }
  | {
    kind: "message";
    /** The header's fields as written (target, msg, time, type, …). */
    fields: RaftField[];
    target: string | null;
    time: string | null;
    sender: string | null;
    /** The sender when it is not a Raft account (`sender` is then null: it has no handle); absent otherwise. */
    externalSender?: AgentExternalSender;
    /** The body as the sender wrote it (continuation prefixes removed). */
    body: string;
    /** What the attached frames under the body say; absent when the header does not say `frames=1` (today's writing) or no frame follows. */
    attached?: RaftAttached;
  }
  | { kind: "generic"; label: string }
);

export type RaftNoticeKind = Exclude<RaftNoticeSegment["kind"], "text">;

/** A text Raft delivered: its segments in order, and how many of them are notices (at least one). */
export type RaftDelivery = { segments: RaftNoticeSegment[]; notices: number };

type Line = { start: number; text: string };

function splitLines(text: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  for (;;) {
    const newline = text.indexOf("\n", start);
    if (newline === -1) {
      lines.push({ start, text: text.slice(start) });
      return lines;
    }
    lines.push({ start, text: text.slice(start, newline) });
    start = newline + 1;
  }
}

function lineEnd(line: Line): number {
  return line.start + line.text.length;
}

/** How far one notice may run: a notice without its closing line is read no further than this, so unclosed openers cost a bounded scan each. */
const MAX_NOTICE_LINES = 2_000;
const MAX_NOTICE_CHARS = 64 * 1024;

/**
 * The text, its lines, for each line the next line that opens a notice or
 * belongs to one of Raft's blocks (or `lines.length`), and which lines belong
 * to a block (its tag lines included).
 */
type Scan = { text: string; lines: readonly Line[]; texts: readonly string[]; nextOpener: readonly number[]; inBlock: readonly boolean[] };

/**
 * The last line a notice opened at line `index` may reach: before the next
 * line that opens one, within MAX_NOTICE_LINES lines and MAX_NOTICE_CHARS
 * characters of its start.
 */
function noticeLimit(scan: Scan, index: number): number {
  const { lines } = scan;
  const start = lines[index]!.start;
  const cap = Math.min(scan.nextOpener[index]! - 1, index + MAX_NOTICE_LINES - 1, lines.length - 1);
  let last = index;
  while (last < cap && lines[last + 1]!.start - start <= MAX_NOTICE_CHARS) last++;
  return last;
}

/** The index of the `]` closing the `[` at `from`, before `until`; -1 when none does. */
function closingBracket(text: string, from: number, until: number): number {
  let depth = 0;
  const end = Math.min(until, from + MAX_NOTICE_CHARS);
  for (let index = from; index < end; index++) {
    const char = text[index];
    if (char === "[") depth++;
    else if (char === "]" && --depth === 0) return index;
  }
  return -1;
}

/** The line holding `offset`, from `first` on. */
function lineAt(lines: readonly Line[], first: number, offset: number): number {
  let index = first;
  while (index + 1 < lines.length && lines[index + 1]!.start <= offset) index++;
  return index;
}

type Found = { segment: RaftNoticeSegment; next: number };

/** A bracketed `[Raft …]` from line `index` as a generic notice: to the end of the line its bracket closes on (its own line when it doesn't close within its limit). */
function generic(scan: Scan, index: number): Found {
  const { text, lines } = scan;
  const line = lines[index]!;
  const close = closingBracket(text, line.start, lineEnd(lines[noticeLimit(scan, index)]!));
  const last = close === -1 ? index : lineAt(lines, index, close);
  const label = /^\[Raft ([^:\]]+)/.exec(line.text)?.[1]?.trim() ?? "";
  return { segment: { kind: "generic", label, start: line.start, end: lineEnd(lines[last]!) }, next: last + 1 };
}

const INBOX_HEADER = /^Inbox update: (?:(\d+) messages? pending)?/;
const INBOX_ROW = /^(\S.*?) {2}pending: (\d+) messages?(.*)$/;
const INBOX_PREVIEW = /^ {2}latest(?: @([^:]+))?: ("(?:[^"\\]|\\.)*")/;
/**
 * An author that is not a Raft account, as formatAgentExternalSenderText
 * writes one: `slack:"Cindy Z"` (the source, then the display name as a JSON
 * string). A formatter older than that field wrote `@+slack:Cindy Z` (`@`, then
 * the sender name formatAgentExternalSenderName writes; the display name holds
 * no colon). Both read as the structured author, never as a handle.
 */
const EXTERNAL_SOURCE = `(?:${AGENT_EXTERNAL_SENDER_SOURCES.join("|")})`;
const EXTERNAL_SENDER_SOURCE = `(${EXTERNAL_SOURCE}:"(?:[^"\\\\]|\\\\.)*")`;
const EXTERNAL_SENDER_PLAIN = `@\\+(${EXTERNAL_SOURCE}:[^:]+?)`;
const INBOX_PREVIEW_EXTERNAL = new RegExp(`^ {2}latest (?:${EXTERNAL_SENDER_SOURCE}|${EXTERNAL_SENDER_PLAIN}): ("(?:[^"\\\\]|\\\\.)*")`);
const INBOX_LATEST_EXTERNAL = new RegExp(`(?:^| · | )latest (?:sender )?(?:${EXTERNAL_SENDER_SOURCE}|${EXTERNAL_SENDER_PLAIN}(?= · |$))`);

/** `slack:"Cindy Z"` (`quoted`) or the `slack:Cindy Z` of an older `@+slack:Cindy Z` (`plain`), as the author they name. */
function externalSenderOf(quoted: string | undefined, plain?: string): AgentExternalSender | null {
  const text = quoted ?? plain;
  if (!text) return null;
  const colon = text.indexOf(":");
  const name = quoted ? unquote(text.slice(colon + 1)) : text.slice(colon + 1);
  return name === null ? null : parseAgentExternalSender({ source: text.slice(0, colon), display_name: name });
}

/**
 * RFC 081 rows (#13788, behind its flag): `<target> · <part> · <part>…`, parts
 * in order and only when present: `N unread`, `mentions you` / `mentions you
 * Nx`, `N new, not yet delivered`, `latest @x` (contexts recorded before
 * 2026-11-20 also carry `first msg=<8>`, `N suppressed (not delivered)` and
 * `attention_hint=<json>`, which read as parts that count for nothing); a
 * task's target reads `task #ch:#7`; the third-party row `Third-party app
 * events · N pending · …`, with inbox items on `… · N not in this list · …`
 * (#13807).
 * Under a row: `  "<JSON>" (preview)` / `(truncated preview)`, `  read: …`,
 * `  hint: …` (an attention hint) and an indented `[Raft notice: …]` for a
 * non-member mention.
 */
const INBOX_ROW_V2 = /^(\S[^·]*?) · (.+)$/;
const INBOX_PREVIEW_V2 = /^ {2}("(?:[^"\\]|\\.)*") \((?:truncated )?preview\)/;

function inboxRowV2(line: string): RaftInboxTarget | null {
  const row = INBOX_ROW_V2.exec(line);
  if (!row) return null;
  const parts = row[2]!.split(" · ");
  const count = (pattern: RegExp): number | null => {
    for (const part of parts) {
      const match = pattern.exec(part);
      if (match) return Number(match[1]);
    }
    return null;
  };
  const external = INBOX_LATEST_EXTERNAL.exec(row[2]!);
  const latestExternalSender = external ? externalSenderOf(external[1], external[2]) : null;
  const latest = latestExternalSender
    ? undefined
    : parts.map((part) => /^latest @(\S+)(?: \(agent\))?$/.exec(part)?.[1]).find((sender) => sender !== undefined);
  return {
    target: row[1]!.replace(/^task /, ""),
    pending: count(/^(\d+) unread$/) ?? count(/^(\d+) new, not yet delivered$/) ?? count(/^(\d+) pending$/) ?? count(/^(\d+) not in this list$/) ?? count(/^(\d+) messages? below$/),
    latestSender: latest ?? null,
    ...(latestExternalSender ? { latestExternalSender } : {}),
    preview: null,
    mentioned: parts.some((part) => /^mentions you(?: \d+x)?$/.test(part)),
  };
}

/** A Computer-local app item's address alone on its line: `app:system.cleaner/714fbfc6`. */
const APP_ITEM_ADDRESS = /^app:\S+$/;

/** A label line under a row in the frames writing: `  title:`, `  latest event:`. */
const ROW_TEXT_LABEL = /^ {2}([a-z][A-Za-z ,]*):$/;
/** The frames writing's part for an outside sender on a row's line: `latest slack sender`, `latest slack sender 5m ago`. */
const ROW_OUTSIDE_SENDER = new RegExp(`(?:^| · )latest (${EXTERNAL_SOURCE}) sender(?: |$| · )`);

/**
 * The texts under one row in the frames writing, read a line at a time: a
 * quoted line (`  │ …`) belongs to the label line above it, or to no label.
 * `take` answers whether the line was a quoted one and, when the text it
 * belongs to is the row's preview (no label, or `preview`), adds it.
 */
function rowTextReader(): { take(text: string, row: RaftInboxTarget | null): boolean; reset(rowLine?: string): void } {
  let label: string | null = null;
  // The source of the row's outside sender, when its line names one; the name is the text under `  sender:`.
  let outside: string | null = null;
  let outsideName: string | null = null;
  // The row's preview so far came from quoted lines: a preview today's writing gave (one JSON string) takes no more lines.
  let quoted = false;
  return {
    reset(rowLine) {
      label = null;
      quoted = false;
      outside = rowLine === undefined ? null : ROW_OUTSIDE_SENDER.exec(rowLine)?.[1] ?? null;
      outsideName = null;
    },
    take(text, row) {
      if (!text.startsWith(CONTINUATION)) {
        label = ROW_TEXT_LABEL.exec(text)?.[1] ?? null;
        return false;
      }
      if (row && label === "sender" && outside !== null) {
        // A name is printed on one line (the writer folds it).
        const line = text.slice(CONTINUATION.length);
        outsideName = outsideName === null ? line : `${outsideName}\n${line}`;
        const sender = parseAgentExternalSender({ source: outside, display_name: outsideName });
        if (sender) Object.assign(row, { latestSender: null, latestExternalSender: sender });
        return true;
      }
      if (row && (label === null || label === "preview") && (row.preview === null || quoted)) {
        const line = quotedLineText(text);
        row.preview = row.preview === null ? line : `${row.preview}\n${line}`;
        quoted = true;
      }
      return true;
    },
  };
}

/**
 * A quoted line's text. A writer keeps every break character of a text and
 * puts the prefix after each (indentAgentBodyContinuationLines); this reader
 * cuts lines at the line feed alone, so a text's other break characters stay
 * inside one line here, each with that prefix behind it. The prefix is the
 * writer's, not the text's: it is taken out, and the text reads back as it
 * was written.
 */
const QUOTED_BREAK_PREFIX = new RegExp(`(${AGENT_BODY_LINE_SEPARATOR.source})${AGENT_BODY_CONTINUATION_PREFIX}`, "g");
function quotedLineText(line: string): string {
  return line.slice(CONTINUATION.length).replace(QUOTED_BREAK_PREFIX, "$1");
}

function unquote(value: string): string | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The opener of a notice that carries its header (formatAgentInboxNotice):
 * `[Raft inbox notice: new since your last notice, in 2 targets`,
 * `… unread from while you were away, in 1 target`, and
 * `… nothing new[, N task(s) waiting on you][, K reminder(s) not acked]`.
 */
const INBOX_OPENER = /^\[Raft inbox notice: (?:(new since your last notice|unread from while you were away), in \d+ targets?(?:; (?:a person is waiting on you in 1 conversation|people are waiting on you in \d+ conversations))?|nothing new(?:, \d+ tasks? waiting on you)?(?:, \d+ reminders? not acked)?)$/;
const INBOX_OLDER = /^Older unread: (\d+) messages? in (\d+) targets?\./;
/** The notice's own lines between rows (agentInboxWaiting.ts): the two group labels and the line for waiting conversations it does not list. */
const INBOX_NOT_A_ROW = /^(?:Waiting on you, longest first:|Everything else, newest first:|\d+ more conversations? where (?:a person is|people are) waiting: .*)$/;

/**
 * A notice whose opener carries its header. Up to the first blank line every
 * line that starts at column 0 is a row, with or without ` · ` parts (a row
 * the Server gave no number for is its label alone), and the indented lines
 * under it are its details: the preview is read, the rest (`read:`, `hint:`,
 * a message printed under its row) only stays inside the notice. After a
 * blank line comes the Computer's own app items section, read as before (a
 * line with ` · ` parts is a row). The notice ends at its `]` line.
 */
function inboxWithHeader(scan: Scan, index: number, opener: RegExpExecArray): Found {
  const { lines } = scan;
  const limit = noticeLimit(scan, index);
  let close = -1;
  for (let at = index + 1; at <= limit; at++) {
    if (lines[at]!.text === "]") {
      close = at;
      break;
    }
  }
  if (close === -1) return generic(scan, index);
  const targets: RaftInboxTarget[] = [];
  let older: { messages: number; targets: number } | null = null;
  let localSection = false;
  // The row the indented lines belong to; none under an app item that is not read as a row.
  let current: RaftInboxTarget | null = null;
  const rowTexts = rowTextReader();
  for (let at = index + 1; at < close; at++) {
    const text = lines[at]!.text;
    if (text.trim() === "") {
      localSection = true;
      continue;
    }
    if (text.startsWith(" ")) {
      if (rowTexts.take(text, current)) continue;
      const preview = current ? INBOX_PREVIEW_V2.exec(text) : null;
      if (preview && current) current.preview = unquote(preview[1]!);
      continue;
    }
    const olderLine = INBOX_OLDER.exec(text);
    if (olderLine) {
      older = { messages: Number(olderLine[1]), targets: Number(olderLine[2]) };
      continue;
    }
    if (INBOX_NOT_A_ROW.test(text)) {
      current = null;
      continue;
    }
    // A row with no ` · ` parts is its label alone; in the app items section only an item's bare address is one (the frames writing prints it alone).
    const bare = !localSection || APP_ITEM_ADDRESS.test(text);
    current = inboxRowV2(text) ?? (bare ? { target: text.replace(/^task /, ""), pending: null, latestSender: null, preview: null, mentioned: false } : null);
    rowTexts.reset(text);
    if (current) targets.push(current);
  }
  const reason = opener[1] === undefined ? "idle" : opener[1].startsWith("new") ? "new" : "away";
  return {
    segment: { kind: "inbox", pendingTotal: null, targets, reason, older, start: lines[index]!.start, end: lineEnd(lines[close]!) },
    next: close + 1,
  };
}

function inbox(scan: Scan, index: number): Found {
  const { lines } = scan;
  const opener = INBOX_OPENER.exec(lines[index]!.text);
  if (opener) return inboxWithHeader(scan, index, opener);
  const limit = noticeLimit(scan, index);
  let close = -1;
  for (let at = index + 1; at <= limit; at++) {
    if (lines[at]!.text.trim() === "]") {
      close = at;
      break;
    }
  }
  const header = close === -1 ? null : INBOX_HEADER.exec(lines[index + 1]?.text ?? "");
  if (close === -1 || !header) return generic(scan, index);
  const targets: RaftInboxTarget[] = [];
  const rowTexts = rowTextReader();
  for (let at = index + 2; at < close; at++) {
    // A quoted line under a row (the frames writing) is that row's text, never a row.
    if (lines[at]!.text.startsWith(" ") && rowTexts.take(lines[at]!.text, targets.at(-1) ?? null)) continue;
    const row = INBOX_ROW.exec(lines[at]!.text);
    if (row) {
      rowTexts.reset(lines[at]!.text);
      const details = row[3] ?? "";
      const external = INBOX_LATEST_EXTERNAL.exec(details);
      const latestExternalSender = external ? externalSenderOf(external[1], external[2]) : null;
      targets.push({
        target: row[1]!,
        pending: Number(row[2]),
        latestSender: latestExternalSender ? null : / latest sender @(\S+)/.exec(details)?.[1] ?? null,
        ...(latestExternalSender ? { latestExternalSender } : {}),
        preview: null,
        mentioned: details.includes("you were mentioned"),
      });
      continue;
    }
    const rowV2 = inboxRowV2(lines[at]!.text);
    if (rowV2) {
      rowTexts.reset(lines[at]!.text);
      targets.push(rowV2);
      continue;
    }
    const previewV2 = INBOX_PREVIEW_V2.exec(lines[at]!.text);
    if (previewV2 && targets.length > 0) {
      targets.at(-1)!.preview = unquote(previewV2[1]!);
      continue;
    }
    const externalPreview = INBOX_PREVIEW_EXTERNAL.exec(lines[at]!.text);
    if (externalPreview && targets.length > 0) {
      const row = targets.at(-1)!;
      row.preview = unquote(externalPreview[3]!);
      const previewSender = row.latestExternalSender ?? externalSenderOf(externalPreview[1], externalPreview[2]);
      if (previewSender) Object.assign(row, { latestSender: null, latestExternalSender: previewSender });
      continue;
    }
    const preview = INBOX_PREVIEW.exec(lines[at]!.text);
    const last = targets.at(-1);
    if (preview && last) {
      last.preview = unquote(preview[2]!);
      last.latestSender ??= preview[1]?.trim() ?? null;
    }
  }
  // The reading guidance under the bracket is the notice's too.
  // RFC 081 rewords it around `raft inbox read --target <item>`.
  const guidance = lines[close + 1]?.text ?? "";
  const last = guidance.startsWith("These messages have not been read") || guidance.includes("raft inbox read --target <item>") ? close + 1 : close;
  return {
    segment: { kind: "inbox", pendingTotal: header[1] ? Number(header[1]) : null, targets, start: lines[index]!.start, end: lineEnd(lines[last]!) },
    next: last + 1,
  };
}

// `N task(s) waiting on you`, `N task(s) you created has/have no assignee`, or
// both (`…waiting on you; M you created has/have no assignee`): the count is all listed.
const TASK_HEADER = /^\[Raft task notice: (?:(\d+) tasks? (?:is|are) waiting on you(?:; (\d+) you created (?:has|have) no assignee)?|(\d+) tasks? you created (?:has|have) no assignee)\./;
const TASK_LINE = /^(\S*#\d+) \[([a-z_]+)\] (.*?)(?: — (.*))?$/;
/** A task's line in the frames writing: no title on it, only why it is listed (which holds no ` — `). */
const TASK_LINE_FRAMED = /^(\S*#\d+) \[([a-z_]+)\] — (.*)$/;

function task(scan: Scan, index: number): Found {
  const { text, lines } = scan;
  const limit = noticeLimit(scan, index);
  // The notice's last line; a title with an unpaired bracket can't move it.
  let last = -1;
  for (let at = index; at <= limit; at++) {
    // A quoted line (a title in the frames writing) is never the notice's end.
    if (lines[at]!.text.startsWith(CONTINUATION)) continue;
    if (/no reply needed\.\]\s*$/.test(lines[at]!.text)) {
      last = at;
      break;
    }
  }
  if (last === -1) {
    const close = closingBracket(text, lines[index]!.start, lineEnd(lines[limit]!));
    if (close !== -1) last = lineAt(lines, index, close);
  }
  const header = TASK_HEADER.exec(lines[index]!.text);
  const tasks: RaftTaskItem[] = [];
  for (let at = index + 1; last !== -1 && at <= last; at++) {
    const item = TASK_LINE.exec(lines[at]!.text);
    if (!item) continue;
    // The frames writing: the title is the quoted lines under the task's line.
    const quoted: string[] = [];
    while (at + 1 <= last && lines[at + 1]!.text.startsWith(CONTINUATION)) quoted.push(quotedLineText(lines[++at]!.text));
    const framed = TASK_LINE_FRAMED.exec(lines[at - quoted.length]!.text);
    // Today's writing always ends a task's line with ` — <why>`, so a line whose rest holds no second dash is the frames writing's (a title that is one dash reads `— — <why>` today).
    if (framed && (quoted.length > 0 || (!framed[3]!.includes(" — ") && !framed[3]!.startsWith("—")))) tasks.push({ ref: framed[1]!, status: framed[2]!, title: quoted.join("\n"), why: framed[3]! });
    else tasks.push({ ref: item[1]!, status: item[2]!, title: item[3]!, why: item[4] ?? null });
  }
  if (last === -1 || (!header && tasks.length === 0)) return generic(scan, index);
  return {
    segment: { kind: "task", count: header ? Number(header[1] ?? 0) + Number(header[2] ?? 0) + Number(header[3] ?? 0) : null, tasks, start: lines[index]!.start, end: lineEnd(lines[last]!) },
    next: last + 1,
  };
}

const HEADER = /^\[(target=[^\]]*)\] ?(.*)$/;
/**
 * The sender handle formatSenderHandleText writes: `@name`, ` (timezone)`,
 * then either ` — description: body` or `: body`. A description is free text
 * and may hold ": " itself, so where there is one the split is ambiguous: the
 * body is then the rest of the line from the description on, never a guess.
 */
const SENDER = /^@([^\s:]+)(?: \([^)]*\))?(?: — (.*)|: ?(.*))$/;
/** The same, for an author that is not a Raft account: `slack:"Cindy Z"` stands where `@name` would. */
const SENDER_EXTERNAL = new RegExp(`^${EXTERNAL_SENDER_SOURCE}(?: \\([^)]*\\))?(?: — (.*)|: ?(.*))$`);
/** The older `@+slack:Cindy Z: body`: the display name holds no colon, so it ends at the first one. */
const SENDER_EXTERNAL_PLAIN = new RegExp(`^${EXTERNAL_SENDER_PLAIN}: ?(.*)$`);
const CONTINUATION = AGENT_BODY_CONTINUATION_PREFIX;

/** `key=value` pairs; a value runs to the next ` key=` (a time holds a space). */
function headerFields(source: string): RaftField[] {
  const fields: RaftField[] = [];
  const pattern = /(\w+)=(.*?)(?= \w+=|$)/g;
  for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) fields.push({ key: match[1]!, value: match[2]! });
  return fields;
}

const CATCHUP_SKIPPED_EARLIER_LINE = /^\d+ earlier messages? here weren't sent and now counts? as read\./;

function startsNotice(line: string): boolean {
  return line.startsWith("[target=") || line.startsWith("[Raft ");
}

function message(scan: Scan, index: number): Found | null {
  const { lines, inBlock } = scan;
  const line = lines[index]!;
  const header = HEADER.exec(line.text);
  if (!header) return null;
  let last = index;
  while (last + 1 < lines.length) {
    const next = lines[last + 1]!.text;
    if (next.trim() === "" || inBlock[last + 1] || startsNotice(next) || next.startsWith("Respond as appropriate") || CATCHUP_SKIPPED_EARLIER_LINE.test(next)) break;
    last++;
  }
  const fields = headerFields(header[1]!);
  const field = (key: string) => fields.find((entry) => entry.key === key)?.value ?? null;
  const rest = header[2] ?? "";
  const external = SENDER_EXTERNAL.exec(rest);
  const plain = external ? null : SENDER_EXTERNAL_PLAIN.exec(rest);
  const externalSender = external ? externalSenderOf(external[1]) : plain ? externalSenderOf(undefined, plain[1]) : null;
  const sender = externalSender ? null : SENDER.exec(rest);
  const externalBody = external ? external[2] ?? external[3] ?? "" : plain ? plain[2] ?? "" : null;
  const bodyLines = [externalSender && externalBody !== null ? externalBody : sender ? (sender[2] ?? sender[3] ?? "") : rest];
  let attached: RaftAttached | undefined;
  // The header alone says whether the lines under it may be frames.
  const framed = raftMessageHeaderHasFrames(line.text);
  // Inside the pretty-printed JSON under `payload:`: `{`, then indented lines. Any other line (its `}` too) is outside it.
  let payload: "label" | "open" | null = null;
  // A later line of Raft's own (`  ↳ `) is read as one only directly under a framed `type=system` header, before any frame or other line: it is a line of the body, without its lead.
  let raftLines = raftMessageHeaderTakesRaftLines(line.text);
  for (let at = index + 1; at <= last;) {
    // No frame stands inside a payload's JSON. A run stops at the first line that is not a frame's; that line is body.
    const run = framed && payload !== "open" ? readRaftAttached(scan.texts, at, { sender: sender ? `@${sender[1]!}` : null, until: last + 1, into: attached }) : null;
    if (run) {
      attached = run.attached;
      at = run.end;
      payload = null;
      raftLines = false;
      continue;
    }
    const text = lines[at]!.text;
    const raftLine = raftLines ? agentRaftLineText(text) : null;
    if (raftLine !== null) {
      bodyLines.push(raftLine);
      at++;
      continue;
    }
    raftLines = false;
    if (payload === "label" && text === "{") payload = "open";
    else if (payload === "open" && text.startsWith("  ")) payload = "open";
    else payload = text === "payload:" ? "label" : null;
    bodyLines.push(text.startsWith(CONTINUATION) ? text.slice(CONTINUATION.length) : text);
    at++;
  }
  return {
    segment: {
      kind: "message",
      fields,
      target: field("target"),
      time: field("time"),
      sender: sender ? sender[1]! : null,
      ...(externalSender ? { externalSender } : {}),
      body: bodyLines.join("\n"),
      ...(attached ? { attached } : {}),
      start: line.start,
      end: lineEnd(lines[last]!),
    },
    next: last + 1,
  };
}

function noticeAt(scan: Scan, index: number): Found | null {
  if (scan.inBlock[index]) return null;
  const line = scan.lines[index]!.text;
  if (line.startsWith("[target=")) return message(scan, index);
  if (line.startsWith("[Raft inbox notice:")) return inbox(scan, index);
  if (line.startsWith("[Raft task notice:")) return task(scan, index);
  if (line.startsWith("[Raft ")) return generic(scan, index);
  return null;
}

/** The text's Raft notices and the text between them; null when it holds no notice (plain text). */
export function parseRaftDelivery(text: string): RaftDelivery | null {
  if (!text.includes("[target=") && !text.includes("[Raft ")) return null;
  const lines = splitLines(text);
  const texts = lines.map((line) => line.text);
  const inBlock = linesInsideRaftBlocks(texts);
  // A closing tag line with no opening one above it is Raft's line too.
  lines.forEach((line, index) => {
    if (RAFT_BLOCK_TAG_LINE_RE.test(line.text)) inBlock[index] = true;
  });
  const nextOpener = new Array<number>(lines.length);
  for (let index = lines.length - 1, next = lines.length; index >= 0; index--) {
    nextOpener[index] = next;
    if (inBlock[index] || startsNotice(lines[index]!.text)) next = index;
  }
  const scan: Scan = { text, lines, texts, nextOpener, inBlock };
  const segments: RaftNoticeSegment[] = [];
  let textStart: number | null = null;
  const flush = (until: number) => {
    if (textStart === null) return;
    let start = textStart;
    let end = until;
    while (start < end && /\s/.test(text[start]!)) start++;
    while (end > start && /\s/.test(text[end - 1]!)) end--;
    if (end > start) segments.push({ kind: "text", start, end });
    textStart = null;
  };
  let notices = 0;
  for (let index = 0; index < lines.length;) {
    const found = noticeAt(scan, index);
    if (found) {
      flush(lines[index]!.start);
      segments.push(found.segment);
      notices++;
      index = found.next;
      continue;
    }
    textStart ??= lines[index]!.start;
    index++;
  }
  flush(text.length);
  return notices > 0 ? { segments, notices } : null;
}

const deliveries = new WeakMap<object, RaftDelivery | null>();

/** A text part's delivery, read once per part however often it is shown or searched. */
export function raftDeliveryOfPart(part: { text: string }): RaftDelivery | null {
  let delivery = deliveries.get(part);
  if (delivery === undefined) {
    delivery = parseRaftDelivery(part.text);
    deliveries.set(part, delivery);
  }
  return delivery;
}

/** The segment holding `offset`, or -1. */
export function raftSegmentAt(segments: readonly RaftNoticeSegment[], offset: number): number {
  return segments.findIndex((segment) => segment.start <= offset && offset < segment.end);
}
