/**
 * The one rule for a free-text name Raft prints into text agents read (a
 * Computer's, a server's, a person's display name, an App's): one line of
 * visible text, at most a given number of characters (code points).
 *
 * A line break in such a name would let whoever sets it add a line that reads
 * as Raft's own (`Next: raft message send ...`), and an invisible or
 * direction-changing character would make one name look like another.
 *
 * - A name a person (or their agent) types that breaks the rule is refused
 *   (oneLineNameRefusal, or oneLineNameBreakRefusal where a caller keeps its
 *   own length sentence): Raft never silently changes what someone chose.
 * - A name that comes from somewhere no one can be asked (a client naming
 *   itself, an identity provider's profile, an App's name copied onto its
 *   bot) is cleaned instead (sanitizeOneLineName).
 *
 * computerName.ts is this rule for Computers.
 */

/**
 * Control characters (C0, DEL, C1, which include line breaks), the line and
 * paragraph separators, the bidirectional marks and overrides that reorder
 * what follows them on screen, and the characters that show nothing.
 */
export function isHiddenNameCharacter(code: number): boolean {
  if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  if (code === 0x2028 || code === 0x2029) return true;
  if (code === 0x061c || code === 0x200e || code === 0x200f) return true;
  if (code >= 0x202a && code <= 0x202e) return true;
  if (code >= 0x2066 && code <= 0x2069) return true;
  // Invisible in a name, so two names could look the same: zero-width space, word joiner, byte order mark,
  // soft hyphen. Not the zero-width (non-)joiners U+200C/U+200D: emoji sequences and some scripts need them.
  if (code === 0x200b || code === 0x2060 || code === 0xfeff || code === 0x00ad) return true;
  // Also blank: the Hangul fillers, the Mongolian vowel separator, the invisible math operators, the combining
  // grapheme joiner. Not the tag characters U+E0020-E007F: subdivision flag emoji need them.
  if (code === 0x115f || code === 0x1160 || code === 0x3164 || code === 0xffa0 || code === 0x180e || code === 0x034f) return true;
  if (code >= 0x2061 && code <= 0x2064) return true;
  return false;
}

/** Whether a name holds a character the rule keeps out of a name (isHiddenNameCharacter). */
export function hasHiddenNameCharacter(name: string): boolean {
  for (const ch of name) {
    if (isHiddenNameCharacter(ch.codePointAt(0)!)) return true;
  }
  return false;
}

/** The length the rule counts: characters (code points), not UTF-16 units. */
export function oneLineNameLength(name: string): number {
  return Array.from(name).length;
}

export interface OneLineNameKind {
  /** The name's owner as the refusal sentence starts: "A Computer's name", "A server's name". */
  noun: string;
  /** At most this many characters (code points). */
  maxLength: number;
}

/**
 * The sentence refusing a name with a line break or an invisible character,
 * or null when it has none. For a caller that keeps its own empty and length
 * sentences.
 */
export function oneLineNameBreakRefusal(name: string, noun: string): string | null {
  return hasHiddenNameCharacter(name) ? `${noun} must be one line, without line breaks or invisible characters` : null;
}

/**
 * Why a name a person typed can't be used, as the sentence the refusal shows;
 * null when it can. Leading and trailing spaces are the caller's to trim
 * first.
 */
export function oneLineNameRefusal(name: string, kind: OneLineNameKind): string | null {
  if (!name) return "Name is required";
  const notOneLine = oneLineNameBreakRefusal(name, kind.noun);
  if (notOneLine) return notOneLine;
  if (oneLineNameLength(name) > kind.maxLength) return `${kind.noun} can be at most ${kind.maxLength} characters`;
  return null;
}

/**
 * A name no one can be asked about, made to follow the rule: line breaks and
 * tabs become spaces (`box\nNext` reads `box Next`, not `boxNext`), other
 * hidden characters are dropped, runs of whitespace collapse to one space,
 * and the result is trimmed and cut to `maxLength` characters without a
 * trailing space. Null when nothing is left.
 */
export function sanitizeOneLineName(raw: string | null | undefined, maxLength: number): string | null {
  if (!raw) return null;
  const spaced = raw.replace(/[\t\n\v\f\r\u0085\u2028\u2029]/g, " ");
  const kept = Array.from(spaced).filter((ch) => !isHiddenNameCharacter(ch.codePointAt(0)!)).join("").replace(/\s+/g, " ").trim();
  if (!kept) return null;
  return Array.from(kept).slice(0, maxLength).join("").trimEnd();
}
