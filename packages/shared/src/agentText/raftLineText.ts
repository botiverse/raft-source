/**
 * The characters no line of Raft's own holds: the break table, the gutter,
 * and what a later line of Raft's own text may not hold. A leaf module (it
 * imports nothing), so the frame grammar (attachedFrames.ts), the reader of a
 * system message's parts (systemParts.ts) and the builder (systemText.ts) all
 * test a text against the one table.
 */

/** Every character a universal-newline reader breaks a line on (lean/RaftFrame `BREAKS`): a writer cuts content at each of them. */
export const RAFT_FRAME_BREAKS: ReadonlySet<number> = new Set([0x0a, 0x0d, 0x0b, 0x0c, 0x1c, 0x1d, 0x1e, 0x85, 0x2028, 0x2029]);

/** The first character of a content line. */
export const RAFT_FRAME_GUTTER = "│";

/** The break table and the gutter as the inside of a regex character class, built from the table so the two cannot drift. */
export const RAFT_LINE_UNSAFE_CLASS = [...RAFT_FRAME_BREAKS, RAFT_FRAME_GUTTER.codePointAt(0)!].map((code) => `\\u{${code.toString(16)}}`).join("");
const RAFT_LINE_UNSAFE_RE = new RegExp(`[${RAFT_LINE_UNSAFE_CLASS}]`, "u");
/** Whether a line holds a break character or the gutter: no line Raft writes does (lean/RaftFrame `lineSafe`), so a reader takes no header or sentence from one. */
export function raftLineIsUnsafe(line: string): boolean {
  return RAFT_LINE_UNSAFE_RE.test(line);
}

/**
 * What no later line of Raft's own text under a system message holds, and no
 * token of one (systemText.ts): a break character or the gutter (the table
 * above, the one definition of a break), a C0 or C1 control character, a
 * bidi override or isolate (U+202A-U+202E, U+2066-U+2069), or a bidi mark
 * (U+200E, U+200F, U+061C: it reorders nothing by itself, but in a terminal
 * it moves the neutral characters around it, a bracket, a colon, digits).
 */
const RAFT_LINE_TEXT_UNSAFE_RE = new RegExp(`[${RAFT_LINE_UNSAFE_CLASS}\\u{0}-\\u{1f}\\u{7f}-\\u{9f}\\u{202a}-\\u{202e}\\u{2066}-\\u{2069}\\u{200e}\\u{200f}\\u{61c}]`, "u");
export function raftLineTextIsUnsafe(text: string): boolean {
  return RAFT_LINE_TEXT_UNSAFE_RE.test(text);
}

/** Whether a text holds a break character (RAFT_FRAME_BREAKS). */
export function raftTextHoldsBreak(text: string): boolean {
  for (let index = 0; index < text.length; index++) if (RAFT_FRAME_BREAKS.has(text.charCodeAt(index))) return true;
  return false;
}
