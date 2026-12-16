// A regex whose match must follow some text, as a leading lookbehind says
// (`(?<![A-Za-z0-9_])sk_…`, `(?<=\\n|")…`), without lookbehind syntax.
//
// Why: Safari / iOS WebKit before 16.4 cannot parse a lookbehind. As a regex
// literal it is a SyntaxError for the whole module, as a `new RegExp` string it
// throws where it is compiled; in the web bundle either one is a white page
// (#proj-mobile:#624, docs/frontend/browser-support.md). The web build fails on
// any lookbehind it ships (packages/web/scripts/check-safari-floor.ts).
//
// Same matches as the lookbehind form, and the same cost: each alternative of
// the left context is its own finder, `(?:alternative)(?=pattern)`, which
// consumes the text before a match and tries the pattern right after it, so
// the engine still tries the pattern only where the context allows a match
// (what keeps the redaction rules linear on hostile text). The match itself is
// then read with the pattern alone, anchored there, so its groups and
// backreferences are numbered as in the lookbehind form.

/** What may come right before a match: what the leading lookbehind allowed. */
export interface LeftContext {
  /**
   * Alternatives for the text that ends where a match starts, each a regex
   * source matching a fixed number of characters, at most MAX_CONTEXT_UNITS
   * code units, and holding no capture group (contextUnits, checked when a
   * LeftContextRegExp is built). One may end in a lookahead that peeks into
   * the match.
   */
  readonly after: readonly string[];
  /** A match may start at the start of the text. */
  readonly atStart: boolean;
}

/** The most code units one `after` alternative spans. */
export const MAX_CONTEXT_UNITS = 8;

/** `(?<![chars])`: a match starts the text or follows a character outside `chars` (a class body). */
export function notAfter(chars: string): LeftContext {
  return { after: [`[^${chars}]`], atStart: true };
}

/** Either context. */
export function eitherContext(...contexts: readonly LeftContext[]): LeftContext {
  return { after: contexts.flatMap((context) => context.after), atStart: contexts.some((context) => context.atStart) };
}

/** Where the class starting at `i` (`[`) ends, past its `]`. */
function classEnd(source: string, i: number): number {
  for (let j = i + 1; j < source.length; j += 1) {
    if (source[j] === "\\") j += 1;
    else if (source[j] === "]") return j + 1;
  }
  throw new Error(`LeftContextRegExp: unclosed class in ${source}`);
}

/** Where the group starting at `i` (`(`) ends, past its `)`. */
function groupEnd(source: string, i: number): number {
  let depth = 0;
  for (let j = i; j < source.length; j += 1) {
    if (source[j] === "\\") j += 1;
    else if (source[j] === "[") j = classEnd(source, j) - 1;
    else if (source[j] === "(") depth += 1;
    else if (source[j] === ")" && --depth === 0) return j + 1;
  }
  throw new Error(`LeftContextRegExp: unclosed group in ${source}`);
}

/** Where the escape starting at `i` (a backslash) ends; a backreference or an assertion has no fixed width here. */
function escapeEnd(source: string, i: number): number {
  const next = source[i + 1] ?? "";
  if (/[1-9kbB]/.test(next)) throw new Error(`LeftContextRegExp: \\${next} in a context alternative (${source})`);
  if (/[pPu]/.test(next) && source[i + 2] === "{") return source.indexOf("}", i) + 1 || source.length;
  if (next === "u") return i + 6;
  if (next === "x") return i + 4;
  if (next === "c") return i + 3;
  return i + 2;
}

/**
 * The most code units the context alternative `after` can span. It must be a
 * fixed run of characters (literals, escapes, classes, each at most with a
 * `{n}`), with lookaheads anywhere: the scan rewinds by MAX_CONTEXT_UNITS and
 * takes the first hit as the earliest, which a wider or variable-length
 * alternative would break (a context missed: a rule that redacts less).
 */
export function contextUnits(after: string, unicode: boolean): number {
  let units = 0;
  let i = 0;
  while (i < after.length) {
    if (after.startsWith("(?=", i) || after.startsWith("(?!", i)) {
      i = groupEnd(after, i);
      continue;
    }
    const char = after[i]!;
    if ("()|*+?{}^$.".includes(char)) throw new Error(`LeftContextRegExp: "${char}" in a context alternative (${after}): only fixed-width runs`);
    // A class or an escape may match a whole surrogate pair under `u`.
    const width = char === "\\" || char === "[" ? (unicode ? 2 : 1) : char.length;
    let end = char === "\\" ? escapeEnd(after, i) : char === "[" ? classEnd(after, i) : i + 1;
    let count = 1;
    const repeat = /^\{(\d+)\}/.exec(after.slice(end));
    if (repeat) {
      count = Number(repeat[1]);
      end += repeat[0].length;
    } else if (/^[*+?{]/.test(after.slice(end))) {
      throw new Error(`LeftContextRegExp: a variable repeat in a context alternative (${after})`);
    }
    units += count * width;
    i = end;
  }
  return units;
}

/** `index`, or the start of the surrogate pair it is inside with the `u` flag (a code point boundary). */
function pairStart(text: string, index: number, unicode: boolean): number {
  if (!unicode || index <= 0 || index >= text.length) return index;
  const high = text.charCodeAt(index - 1);
  const low = text.charCodeAt(index);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff ? index - 1 : index;
}

function stepForward(text: string, index: number, unicode: boolean): number {
  if (unicode && index + 1 < text.length) {
    const high = text.charCodeAt(index);
    const low = text.charCodeAt(index + 1);
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) return index + 2;
  }
  return index + 1;
}

/**
 * `new RegExp(lookbehind + source, flags)` for a lookbehind that leads every
 * alternative of the pattern, written as `context` and the rest. Use it
 * through `replaceMatches` (which takes a RegExp too) or `matches`.
 */
export class LeftContextRegExp {
  readonly global: boolean;
  private readonly unicode: boolean;
  private readonly rest: RegExp;
  private readonly finders: readonly RegExp[];

  constructor(
    readonly context: LeftContext,
    readonly source: string,
    readonly flags: string,
  ) {
    this.global = flags.includes("g");
    this.unicode = flags.includes("u") || flags.includes("v");
    const once = flags.replace(/[gy]/g, "");
    this.rest = new RegExp(source, `${once}y`);
    for (const after of context.after) {
      if (contextUnits(after, this.unicode) > MAX_CONTEXT_UNITS) throw new Error(`LeftContextRegExp: ${after} may span more than ${MAX_CONTEXT_UNITS} code units`);
    }
    this.finders = context.after.map((after) => new RegExp(`(?:${after})(?=${source})`, `${once}g`));
  }

  /** Every match, left to right, as `String.prototype.matchAll` (or the first one without the `g` flag). */
  *matches(text: string): Generator<RegExpExecArray> {
    // Per finder, the match start its last scan found (Infinity: none). A
    // context may lie inside the previous match (a lookbehind reads it too), so
    // a scan starts up to MAX_CONTEXT_UNITS before `from` and skips what starts
    // a match before it; scans only move forward, so each reads the text once.
    const found = this.finders.map(() => -1);
    let from = 0;
    while (from <= text.length) {
      let start = from === 0 && this.context.atStart && this.anchoredAt(text, 0) ? 0 : Infinity;
      if (start !== 0) {
        this.finders.forEach((finder, i) => {
          if (found[i] < from) {
            finder.lastIndex = pairStart(text, Math.max(0, from - MAX_CONTEXT_UNITS), this.unicode);
            let hit = finder.exec(text);
            while (hit && hit.index + hit[0].length < from) {
              finder.lastIndex = stepForward(text, hit.index, this.unicode);
              hit = finder.exec(text);
            }
            found[i] = hit ? hit.index + hit[0].length : Infinity;
          }
          start = Math.min(start, found[i]);
        });
      }
      if (start === Infinity) return;
      const match = this.anchoredAt(text, start);
      // A finder saw the pattern match there; the anchored read is the same match.
      if (!match) throw new Error(`LeftContextRegExp: no match at ${start} for /${this.source}/`);
      yield match;
      if (!this.global) return;
      from = match[0].length > 0 ? start + match[0].length : stepForward(text, start, this.unicode);
    }
  }

  private anchoredAt(text: string, index: number): RegExpExecArray | null {
    this.rest.lastIndex = index;
    return this.rest.exec(text);
  }
}

/** A function replacer, called with what `String.prototype.replace` passes it (its parameters are the caller's to type). */
type Replacer = (match: string, ...rest: never[]) => string;

/** `text.replace(re, replacer)` for a RegExp or a LeftContextRegExp (a function replacer: no `$` patterns). */
export function replaceMatches(text: string, re: RegExp | LeftContextRegExp, replacer: Replacer): string {
  const call = replacer as (match: string, ...rest: unknown[]) => string;
  if (re instanceof RegExp) return text.replace(re, call);
  let out = "";
  let last = 0;
  for (const match of re.matches(text)) {
    const rest: unknown[] = [...match.slice(1), match.index, text];
    if (match.groups !== undefined) rest.push(match.groups);
    out += text.slice(last, match.index) + call(match[0], ...rest);
    last = match.index + match[0].length;
  }
  return out + text.slice(last);
}
