/**
 * The parts of a system message, as an agent's reader gets them
 * (`system_parts` on a message) and prints them.
 *
 * A system message's text is one stored string: Raft's sentence with values
 * in it that a member, an agent or an app wrote (a task's title, a reason, a
 * Worker's note). The Server records which spans those values are when it
 * writes the row (systemText.ts) and sends the string cut at them: Raft's
 * segments and the quoted values, in order. `content` stays the whole string,
 * so a reader that does not know the field prints what it always did.
 *
 * In the frames writing a reader that knows the field prints Raft's sentence
 * with a placeholder where each value stood, and each value under the message
 * as a `[raft value of=msg key=<key>]` frame, its text behind `│`:
 *
 *   [target=#proj:#51 msg=ab12cd34 time=… type=system frames=1] @system: 📌 Otter assigned #51 "<title>" to @xxchan: <reason>
 *   [raft value of=msg key=title]
 *   │ Fix the export job
 *   [raft value of=msg key=reason]
 *   │ needs your review of the retry path
 *
 * A key that stands more than once is numbered, in the sentence and on its
 * frames alike: `<title 1>`, `<title 2>` and `key=title n=1`, `key=title n=2`.
 *
 * The keys are a closed set. A message with a part this build does not know
 * (a kind or a key from a newer Server) is not printed this way at all: its
 * `content`, the whole string, is printed as before the field existed.
 *
 * So is a message where Raft's own segments already hold text that reads as
 * one of these placeholders (a display name `Bob <reason>` stands in Raft's
 * sentence): a reader could not tell it from the place of a value. The
 * Server sends no parts for such a message and the printer checks again
 * (agentSystemPartsHoldPlaceholderText).
 *
 * Raft's own later lines. A system message may be several lines of Raft's
 * (a sentence, then the command that reads the card). The Server flags a
 * segment of Raft's that begins such a line: `{ kind: "raft", line: true,
 * text: "\nRead the card: …" }`. The text keeps the line break it begins
 * with, so a reader that does not know the flag joins the segments into the
 * string it always printed. A reader that knows it prints the line directly
 * under the header line, behind `  ↳ ` instead of the body gutter:
 *
 *   [target=#proj msg=ab12cd34 time=… type=system frames=1] @system: @otter @ana closed your question card ab12cd34 without answering. …
 *     ↳ Read the card: raft message read --target "#proj" --around ab12cd34
 *
 * The Server flags a line only from a mark stored with the row, and a row
 * stores marks only when every later line of it is Raft's own words with
 * nothing in them but quoted values (placeholders here) and validated tokens
 * (systemText.ts). All or nothing: a message prints every later line behind
 * `  ↳ `, or none.
 *
 * An app event. The event of one of Raft's own system apps
 * (`type=third_party_app`, its envelope carrying the `system_app` marker the
 * Server sets from the event's row) may carry the same field: its text up to
 * the end of its summary, cut the same way, which the Server rebuilt from the
 * stored event (it stores no marks for an event). A reader prints such an
 * event from its parts only under that marker (agentSystemAppEventPartsPrint;
 * agentMessageText.ts formatAgentSystemAppEventLine holds the rest of the
 * conditions): an external App's event is never printed from parts.
 */

import { raftLineTextIsUnsafe, raftTextHoldsBreak } from "./raftLineText";
import type { RaftValueFrame } from "./attachedFramesWrite";

/**
 * What a quoted value of a system message can be: the closed set a reader
 * knows. A reader built before a key was added prints a message that holds
 * it from `content`.
 */
export const RAFT_SYSTEM_PART_KEYS = ["title", "reason", "note", "answer", "question", "app_text"] as const;
export type RaftSystemPartKey = (typeof RAFT_SYSTEM_PART_KEYS)[number];

const KEYS: ReadonlySet<string> = new Set(RAFT_SYSTEM_PART_KEYS);

export function isRaftSystemPartKey(value: unknown): value is RaftSystemPartKey {
  return typeof value === "string" && KEYS.has(value);
}

/** The `of` of a system message's value frames: the message itself, as a header slot's value is. */
export const RAFT_SYSTEM_PART_FRAME_OF = "msg";

/**
 * One segment of a system message's text on the wire (`system_parts`), in
 * order: `raft` is Raft's own words, `quoted` a value someone else wrote,
 * named by its key. `kind` and `key` are strings so a later one still parses;
 * a reader checks them (agentSystemPartsPrint).
 */
export type AgentSystemPart =
  | {
    kind: "raft";
    text: string;
    /**
     * This segment begins a later line of Raft's own text: `text` starts with
     * the one `\n` that begins it, and nothing but Raft's words, placeholders
     * and validated tokens stands on the line. Only ever `true`, and only on
     * a segment of Raft's.
     */
    line?: true;
  }
  | { kind: "quoted"; key: RaftSystemPartKey | (string & {}); text: string };

/** What stands in Raft's sentence where a quoted value was: `<title>`, or `<title 2>` when the key stands more than once. */
export function raftSystemPartPlaceholder(key: RaftSystemPartKey, ordinal: number | null): string {
  return ordinal === null ? `<${key}>` : `<${key} ${ordinal}>`;
}

const PLACEHOLDER_TEXT_RE = new RegExp(`<(?:${RAFT_SYSTEM_PART_KEYS.join("|")})(?: [0-9]+)?>`);

/**
 * Whether Raft's own segments hold text that reads as a placeholder for a
 * known key (`<title>`, `<reason 2>`): then the message is not printed from
 * its parts at all. Segments of Raft's that stand next to each other are read
 * as one text. Anything that is not a `raft` segment with a string ends a run
 * (the printer decides what else it accepts).
 */
export function agentSystemPartsHoldPlaceholderText(parts: readonly unknown[]): boolean {
  let run = "";
  for (const part of [...parts, null]) {
    const { kind, text } = (part && typeof part === "object" ? part : {}) as { kind?: unknown; text?: unknown };
    if (kind === "raft" && typeof text === "string") {
      run += text;
      continue;
    }
    if (PLACEHOLDER_TEXT_RE.test(run)) return true;
    run = "";
  }
  return false;
}

export type AgentSystemPartsPrint = {
  /** Raft's sentence, a placeholder where each quoted value stood. With `lines`, it is the first line only and holds no line break. */
  sentence: string;
  /** Raft's own later lines, in order, without their line breaks: each is printed behind `  ↳ ` (formatAgentSystemBody). Empty for a message with none. */
  lines: string[];
  /** The quoted values, in order, for `value` frames under the message. */
  values: RaftValueFrame[];
};

/** The one line break a flagged segment's text begins with on the wire. */
const RAFT_LINE_BREAK = "\n";

/**
 * A system message's `system_parts` as the frames writing prints them, or
 * null when the message is printed from its `content` as before: the field is
 * absent, the sender is not `system`, or anything in it is not what this
 * build knows (not a list, a kind or a key outside the closed set, a text
 * that is not a string, a `line` that is not `true` on a segment of Raft's,
 * neither a quoted value nor a flagged line at all), or Raft's own segments
 * hold text that reads as a placeholder. Never half: one unknown part and the
 * whole message keeps the old printing. A property this build does not know
 * is not read.
 *
 * A flagged line is printed as one (`lines`) only when it is what Raft
 * writes: its text begins with the one `\n`, is not empty after it, and the
 * line holds no break character, no `│`, no control and no bidi character
 * (raftLineTextIsUnsafe; the Server's permalink render ran on it after the
 * cut). One flagged line that fails and the whole message is printed from
 * `content`.
 *
 * All or nothing for the message: when a segment of Raft's holds a line
 * break that is not flagged, no line is printed as Raft's. The flags are then
 * not read and the message prints as it did before them: its values in
 * frames, every later line behind the body gutter.
 *
 * The caller prints this only under a header that says `frames=1`.
 */
export function agentSystemPartsPrint(parts: unknown, senderType: unknown): AgentSystemPartsPrint | null {
  return senderType === "system" ? printSystemParts(parts, false) : null;
}

/** A Raft system app's key, as the envelope of its event names it: `system.<id>`. */
const RAFT_SYSTEM_APP_KEY_RE = /^system\.[a-z][a-z0-9-]{0,62}$/;

/** Whether `value` is the key of a Raft system app (`system.artifacts`): the form of the envelope's `system_app` marker. */
export function isRaftSystemAppKey(value: unknown): value is string {
  return typeof value === "string" && RAFT_SYSTEM_APP_KEY_RE.test(value);
}

/** An event's parts as they print, and the text they were cut from (their texts joined), which the caller holds against the event's `content`. */
export type AgentSystemAppEventPartsPrint = AgentSystemPartsPrint & { text: string };

/**
 * The `system_parts` of an app event (`type=third_party_app`) as the frames
 * writing prints them, or null when the event is printed from its `content`
 * as before. Parts are read on an event only when its envelope
 * (`third_party_event`) carries the `system_app` marker, which only the
 * Server sets, from the event's row: an external App's event has none, and
 * its parts, whoever sent them, are not read.
 *
 * The same checks as a system message's (agentSystemPartsPrint), and one
 * more: an event's text is Raft's whole, so every line of it after the first
 * is a flagged line. One line break of Raft's that is not flagged, and the
 * event is not printed from its parts at all (a system message would still
 * print its values in frames). An event of one line with no quoted value is
 * printed from its parts too: its text is then the one segment of Raft's.
 */
export function agentSystemAppEventPartsPrint(parts: unknown, envelope: unknown): AgentSystemAppEventPartsPrint | null {
  if (!envelope || typeof envelope !== "object" || !isRaftSystemAppKey((envelope as { system_app?: unknown }).system_app)) return null;
  const print = printSystemParts(parts, true);
  return print ? { ...print, text: (parts as Array<{ text: string }>).map((part) => part.text).join("") } : null;
}

/** `whole`: the text is an app event's (agentSystemAppEventPartsPrint). */
function printSystemParts(parts: unknown, whole: boolean): AgentSystemPartsPrint | null {
  if (!Array.isArray(parts) || parts.length === 0) return null;
  const read: Array<{ raft: string; line: boolean } | { key: RaftSystemPartKey; text: string }> = [];
  const counts = new Map<RaftSystemPartKey, number>();
  let flagged = 0;
  for (const part of parts as unknown[]) {
    if (!part || typeof part !== "object") return null;
    const { kind, key, text, line } = part as { kind?: unknown; key?: unknown; text?: unknown; line?: unknown };
    if (typeof text !== "string") return null;
    if (line !== undefined && (line !== true || kind !== "raft")) return null;
    if (kind === "raft") {
      read.push({ raft: text, line: line === true });
      if (line === true) flagged++;
    } else if (kind === "quoted" && isRaftSystemPartKey(key)) {
      read.push({ key, text });
      counts.set(key, (counts.get(key) ?? 0) + 1);
    } else return null;
  }
  if (!whole && counts.size === 0 && flagged === 0) return null;
  if (agentSystemPartsHoldPlaceholderText(parts)) return null;
  // A flagged segment that does not begin with its line break is not a form this build knows.
  if (read.some((part) => "raft" in part && part.line && !part.raft.startsWith(RAFT_LINE_BREAK))) return null;
  // All or nothing: one line break of Raft's that is not flagged, and no line is printed as Raft's.
  const unflagged = read.some((part) => "raft" in part && !part.line && raftTextHoldsBreak(part.raft));
  // An event's later lines are all Raft's, or it is not printed from its parts.
  if (whole && unflagged) return null;
  const asLines = flagged > 0 && !unflagged;
  // Nothing to print apart: no quoted value, and no line that is printed as Raft's.
  if (!whole && counts.size === 0 && !asLines) return null;
  const seen = new Map<RaftSystemPartKey, number>();
  const values: RaftValueFrame[] = [];
  // The text's lines: the first is the sentence on the header line.
  const texts = [""];
  for (const part of read) {
    if ("raft" in part) {
      if (asLines && part.line) {
        const text = part.raft.slice(RAFT_LINE_BREAK.length);
        // What stands on a later line of Raft's is tested as it is printed.
        if (text.length === 0 || raftLineTextIsUnsafe(text)) return null;
        texts.push(text);
      } else {
        if (asLines && texts.length > 1 && raftLineTextIsUnsafe(part.raft)) return null;
        texts[texts.length - 1] += part.raft;
      }
      continue;
    }
    const ordinal = (seen.get(part.key) ?? 0) + 1;
    seen.set(part.key, ordinal);
    const numbered = counts.get(part.key)! > 1;
    texts[texts.length - 1] += raftSystemPartPlaceholder(part.key, numbered ? ordinal : null);
    values.push({ of: RAFT_SYSTEM_PART_FRAME_OF, key: part.key, text: part.text, ...(numbered ? { n: ordinal } : {}) });
  }
  return { sentence: texts[0]!, lines: texts.slice(1), values };
}
