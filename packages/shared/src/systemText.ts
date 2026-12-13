/**
 * The text of a system message, built with the record of which parts of it
 * someone else wrote.
 *
 * A system message is one stored string (`messages.content`): Raft's sentence
 * with a member's, an agent's or an app's text in it (a task's title, a
 * reason, a Worker's note). The string stays the record: people, push, search
 * and the code that parses a line read it as it is. Beside it the Server
 * stores the spans of the string that are such values (`messages.system_parts`),
 * so an agent's reader can print them apart from Raft's words
 * (agentText/systemParts.ts).
 *
 * A writer builds both at once, through `systemText`, so the two cannot get
 * out of step:
 *
 *   systemText`📌 ${actorName} assigned #${number} "${quoted("title", summary)}" to @${handle}`
 *
 * A plain string or number in the template is Raft's own text; `quoted(key,
 * value)` is a value someone else wrote; another `SystemText` is put in whole,
 * its spans moved. The result's `content` is exactly the string the template
 * would have made without the tag.
 *
 * A span is `{ key, start, end }`: UTF-16 offsets into `content` (a JS
 * string's own indexes; only the Server reads them). Where the string shows a
 * value in another form than it was written (a multi-line answer indented
 * under its arrow), the span also carries the value as written (`text`), and
 * that is what an agent reads. A shortened value (a title cut to 80
 * characters) has no `text`: the agent reads what the line shows.
 *
 * Only the Server builds parts, and only from values it stored or was handed
 * by its own code: no client or app supplies them.
 *
 * Raft's own later lines. A message of several lines may also store which of
 * its line breaks begin a line of Raft's own: one mark per break, a span over
 * the `\n` under the reserved key `raft_line`, in order with the quoted
 * spans. An agent's reader then prints such a line behind `  ↳ ` instead of
 * the body gutter (agentText/systemParts.ts), so the line must be Raft's, all
 * of it. A message stores marks only when both hold:
 *
 * - every line break outside a quoted value is a `\n` that stands in a
 *   template's own text or is a join's separator (never in an interpolated
 *   string, never another break character of RAFT_FRAME_BREAKS);
 * - after the first line, nothing stands in the text but a template's own
 *   words, `quoted(…)` values and tokens (`RaftToken`: a channel's name, a
 *   task ref, a message's id, a reminder's id, a target, a runtime's name
 *   from the catalog, a `raft …` command or a URL of the app built from
 *   tokens), each made by a constructor here that validates it. A plain
 *   string interpolated in a later line, or a plain-string item of a join,
 *   marks nothing.
 *
 * All or nothing: one line that does not qualify, and the message stores no
 * mark at all and prints as it did before the marks (its quoted values still
 * stored). The first line is not part of this: names stand in it as before.
 * `raftLine` is the template for a later line: its interpolations are typed,
 * so a plain string in one does not compile.
 *
 * The builder trusts no object's shape. A template's own text, a `quoted(…)`
 * value, a token and a built text are each known by a module-private
 * registry (a WeakSet or WeakMap filled only by the function that makes
 * one); anything else handed to it (a look-alike object that escaped the
 * types through `any`, JSON or a cast) is plain text and marks nothing. So
 * is a value that is not a string where the types say `string` (an object
 * with a `toString`, a `String` object): its string form is read once
 * (stringOnce), no constructor accepts it, and it is never a template's own
 * text.
 *
 * A refused value unmarks even when nothing of it stands in the string: a
 * token whose value its constructor refused, a look-alike object, a value
 * that is not a string, each with an empty text, in a later line. The line
 * would else be Raft's own with a hole where the value was refused ("Sign in
 * to  on that computer."). Only an empty plain string of the writer's own
 * (`${reason ? systemText`…` : ""}`) is nothing.
 *
 * The reserved key is refused where a value is made (`quoted`), where a foreign
 * text's spans are copied (`build`) and where the list is written
 * (`storedSystemTextParts`).
 */

import { isRaftFrameTaskRef } from "./agentText/attachedFrames";
import { RAFT_FRAME_BREAKS, raftLineTextIsUnsafe } from "./agentText/raftLineText";
import { isRaftSystemPartKey, type AgentSystemPart, type RaftSystemPartKey } from "./agentText/systemParts";
import { NAME_MAX_LENGTH } from "./handleValidation";
import { NAME_REGEX } from "./nameRegex";
import { validateServerSlugReferenceReason } from "./serverSlugValidation";
import { parseRaftRefTarget } from "./raftRefs";
import { EXTERNAL_AGENT_RUNTIME_DISPLAY_NAME, EXTERNAL_AGENT_RUNTIME_ID, RUNTIMES } from "./runtimeCatalog";

/**
 * `value` when it is a string; else its string form, read once ("" when it
 * has none). What stands in a text is always a primitive string, so what was
 * validated and measured is what is written: an object whose `toString`
 * answers differently each time cannot pass a check with one answer and
 * print another. Never throws.
 */
function stringOnce(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return String(value);
  } catch {
    return "";
  }
}

/** One quoted value of a system message's stored text (`messages.system_parts` holds a list of them, in order). */
export type SystemTextPart = {
  key: RaftSystemPartKey;
  /** UTF-16 offsets into the stored `content`: the value stands at `[start, end)`. */
  start: number;
  end: number;
  /** The value as it was written, when the string shows it in another form. */
  text?: string;
  /** An `app_text` value: the client key of the app that wrote it. */
  app?: string;
};

/**
 * The reserved key of a line mark in the stored list. It is no quoted value's
 * key (not in RAFT_SYSTEM_PART_KEYS): `quoted()` refuses it, only
 * storedSystemTextParts writes it, and the Server turns it into a segment's
 * `line` flag before the wire (cutSystemTextParts), never into a quoted part.
 */
export const RAFT_LINE_PART_KEY = "raft_line";

/** A line break that begins a later line of Raft's own: the one `\n` at `[start, start + 1)`. */
export type SystemTextLineMark = { key: typeof RAFT_LINE_PART_KEY; start: number; end: number };

/** An entry of `messages.system_parts`: a quoted value's span or a line mark. */
export type StoredSystemTextPart = SystemTextPart | SystemTextLineMark;

declare const systemTextBrand: unique symbol;

/** A system message's text and its quoted spans, from `systemText` (or `plainSystemText`) and nowhere else. */
export type SystemText = {
  readonly content: string;
  readonly parts: readonly SystemTextPart[];
  readonly [systemTextBrand]: true;
};

/**
 * What the builder knows of a text beside its spans, kept off the object (a
 * copy of one has none, and so no marks): the `\n` of Raft's own (a
 * template's text, a join's separator), and the ranges of plain strings. A
 * range may be empty (`[at, at]`): a refused value of no text, which still
 * keeps the line it stands in from being marked.
 */
type SystemTextRecord = { breaks: readonly number[]; plain: ReadonlyArray<readonly [number, number]> };
const RECORDS = new WeakMap<object, SystemTextRecord>();

/** A value someone else wrote, for a `systemText` template. */
export type QuotedSystemText = {
  readonly quoted: RaftSystemPartKey;
  /** The value as the string shows it. */
  readonly shown: string;
  readonly text?: string;
  readonly app?: string;
};

/** Every value `quoted()` made. An object that only looks like one is not in it. */
const QUOTED = new WeakSet<object>();

/**
 * A value someone else wrote, as the line shows it. `original`: the value as
 * written, when `shown` is another form of it (and only then is it kept).
 * `app`: the client key of the app that wrote an `app_text`. The key is one of
 * the closed set, checked here too: the reserved `raft_line` is not a value's.
 */
export function quoted(key: RaftSystemPartKey, shown: string, options: { original?: string; app?: string } = {}): QuotedSystemText {
  if (!isRaftSystemPartKey(key)) throw new TypeError(`quoted(): ${JSON.stringify(key)} is not a quoted value's key`);
  const value: QuotedSystemText = Object.freeze({
    quoted: key,
    // A primitive string, so the span measured over it covers exactly what is written.
    shown: stringOnce(shown),
    ...(options.original !== undefined && options.original !== shown ? { text: options.original } : {}),
    ...(options.app !== undefined ? { app: options.app } : {}),
  });
  QUOTED.add(value);
  return value;
}

declare const raftTokenBrand: unique symbol;

/**
 * A bounded value Raft itself formed, that may stand in a later line of
 * Raft's own: made only by the constructors below, each of which validates
 * its value. A constructor never throws (the message is still written): a
 * value it refuses stands in the text as it is, like a plain string, and the
 * message then stores no line marks.
 */
export type RaftToken = { readonly text: string; readonly [raftTokenBrand]: true };

/** Every token made here, with whether its value passed. A look-alike object is not in it. */
const TOKENS = new WeakMap<object, boolean>();
const RAFT_TOKEN_MAX_LENGTH = 2048;

function raftToken(value: string, valid: boolean): RaftToken {
  // Only a string is a token's value. Anything else that reached here through a cast is refused, and the token holds its
  // string form read once (stringOnce): the text checked is the text written.
  const text = stringOnce(value);
  // No token holds a break character, `│`, a control or a bidi character, whatever its kind allows.
  const token = Object.freeze({ text }) as RaftToken;
  TOKENS.set(token, valid && typeof value === "string" && text.length > 0 && text.length <= RAFT_TOKEN_MAX_LENGTH && !raftLineTextIsUnsafe(text));
  return token;
}

/** Whether the token's value passed its constructor: only then may it stand in a marked line. */
export function raftTokenIsValid(token: RaftToken): boolean {
  return TOKENS.get(token) === true;
}

/** A channel's name (no `#`): NAME_REGEX, and no longer than a name may be (NAME_MAX_LENGTH). A longer one is refused. */
export function raftChannelNameToken(name: string): RaftToken {
  return raftToken(name, typeof name === "string" && name.length <= NAME_MAX_LENGTH && NAME_REGEX.test(name));
}

/** A task ref in its canonical form (`#proj:#7`, `dm:@peer:#7`). */
export function raftTaskRefToken(ref: string): RaftToken {
  return raftToken(ref, typeof ref === "string" && isRaftFrameTaskRef(ref));
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const RAFT_MESSAGE_ID_TOKEN_RE = new RegExp(`^(?:${UUID}|[0-9a-f]{8})$`);
const RAFT_UUID_TOKEN_RE = new RegExp(`^${UUID}$`);
/** A message's id as Raft forms it: its UUID, or the 8-hex short id a header and a command show. Nothing else is one (a question's id is its author's text: `quoted("question", …)`). */
export function raftMessageIdToken(id: string): RaftToken {
  return raftToken(id, typeof id === "string" && RAFT_MESSAGE_ID_TOKEN_RE.test(id));
}

/** An agent's id: a UUID. */
export function raftAgentIdToken(id: string): RaftToken {
  return raftToken(id, typeof id === "string" && RAFT_UUID_TOKEN_RE.test(id));
}

/** A reminder's id: its UUID, whole and in lower case. Nothing else is one (no short id, no upper case, no white space around it). */
export function raftReminderIdToken(id: string): RaftToken {
  return raftToken(id, typeof id === "string" && RAFT_UUID_TOKEN_RE.test(id));
}

/** The header's `time=` form, and no other: ASCII digits written out (`[0-9]`, never `\d`), single spaces, an upper-case `Z`, anchored at both ends. */
const RAFT_UTC_TIME_TOKEN_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;

/**
 * A time in UTC as a message's header prints it (`time=`):
 * `2026-11-27 09:12:00Z`, whole. Nothing else is one: no milliseconds, no
 * offset, no ISO `T`, no lower-case `z`, no digit outside ASCII, no white
 * space around it or doubled inside it. The value is not trimmed, cut or
 * rewritten: the token's text is the value. The form only: whether the day
 * or the hour exists is the caller's (a writer formats a time it parsed).
 */
export function raftUtcTimeToken(time: string): RaftToken {
  return raftToken(time, typeof time === "string" && RAFT_UTC_TIME_TOKEN_RE.test(time));
}

/**
 * A runtime's name, from its id: the `displayName` of the id's row in the
 * runtime catalog (RUNTIMES, runtimeCatalog.ts), or the external-agent
 * runtime's name for its id. The text is never the argument: it is the
 * catalog's constant, the same string getRuntimeDisplayName gives for that
 * id. An id the catalog does not hold (a display name given as an id, another
 * case, white space around it, a runtime of a later build) has no token:
 * null, and the writer's line stays a plain string, so its message stores no
 * line marks. Unlike the constructors above there is no refused token here:
 * nothing of the argument could stand in one.
 */
export function raftRuntimeNameToken(runtimeId: string): RaftToken | null {
  if (typeof runtimeId !== "string") return null;
  const name = runtimeId === EXTERNAL_AGENT_RUNTIME_ID ? EXTERNAL_AGENT_RUNTIME_DISPLAY_NAME : RUNTIMES.find((runtime) => runtime.id === runtimeId)?.displayName;
  if (typeof name !== "string") return null;
  const token = raftToken(name, true);
  return raftTokenIsValid(token) ? token : null;
}

/** The most characters of a server's slug that may stand in a line of Raft's own. Slugs have no maximum of their own; a longer one is refused here. */
export const RAFT_SERVER_SLUG_TOKEN_MAX_LENGTH = 40;

/** A server's slug, in the format a reference to a server has (serverSlugValidation.ts), up to RAFT_SERVER_SLUG_TOKEN_MAX_LENGTH characters. */
export function raftServerSlugToken(slug: string): RaftToken {
  return raftToken(slug, typeof slug === "string" && slug.length <= RAFT_SERVER_SLUG_TOKEN_MAX_LENGTH && validateServerSlugReferenceReason(slug) === null);
}

/** A conversation target a command can name (`#proj`, `dm:@peer`, a thread's, a task ref): it parses as one and holds no white space or quote. */
export function raftTargetToken(target: string): RaftToken {
  return raftToken(target, typeof target === "string" && !/[\s"'`\\$]/u.test(target) && parseRaftRefTarget(target) !== null);
}

/**
 * Whether `strings` has the shape of the object a tagged template passes its
 * tag: a frozen array of strings with a frozen `raw` of the same length. A
 * shape check and no more: JavaScript cannot tell that an array came from a
 * template literal, so a frozen look-alike handed over through a cast passes.
 * What holds the rule is the compile-time type (`TemplateStringsArray`, which
 * a string or a plain list is not); this only refuses the plain, unfrozen
 * list an untyped call would pass. `raftLine` and `systemText` do not make
 * this check: there too the type is the rule.
 */
function isTemplateObject(strings: unknown): strings is TemplateStringsArray {
  if (!Array.isArray(strings) || !Object.isFrozen(strings)) return false;
  const raw = (strings as { raw?: unknown }).raw;
  return Array.isArray(raw) && Object.isFrozen(raw) && raw.length === strings.length && strings.every((text) => typeof text === "string");
}

/**
 * A template's text with each token's text put in (through `put`); `valid`
 * only when `strings` is template-shaped (isTemplateObject) and every token
 * passed its constructor. A `put` that throws (encodeURIComponent, on a lone
 * surrogate) puts the token's text in as it is and the result is refused: a
 * constructor never throws.
 */
function tokenTemplate(strings: TemplateStringsArray, tokens: readonly RaftToken[], put: (text: string) => string): { text: string; valid: boolean } {
  const real = isTemplateObject(strings);
  const words: readonly unknown[] = Array.isArray(strings) ? strings : [strings];
  let text = "";
  let valid = real;
  words.forEach((word, index) => {
    text += stringOnce(word);
    if (index >= tokens.length) return;
    const token: unknown = tokens[index];
    if (typeof token === "object" && token !== null && TOKENS.has(token)) {
      if (!raftTokenIsValid(token as RaftToken)) valid = false;
      try {
        text += put((token as RaftToken).text);
      } catch {
        valid = false;
        text += (token as RaftToken).text;
      }
    } else {
      // Nothing the types allow: its string form, and the result is refused.
      valid = false;
      text += stringOnce(token);
    }
  });
  return { text, valid };
}

/**
 * A `raft …` command of Raft's: a tagged template whose own text is the
 * command's fixed words and whose interpolations are tokens.
 *
 *   raftCommandToken`raft channel members "#${name}"`
 *
 * No form of it takes a string, by type: the words are a template's own
 * text and a plain string interpolated does not compile. At run time a list
 * that is not frozen and template-shaped is refused too (isTemplateObject: a
 * shape check, which a forged frozen object passed through a cast passes).
 * Valid when the text starts `raft ` and every token is.
 */
export function raftCommandToken(strings: TemplateStringsArray, ...tokens: readonly RaftToken[]): RaftToken {
  const { text, valid } = tokenTemplate(strings, tokens, (token) => token);
  return raftToken(text, valid && stringOnce(Array.isArray(strings) ? strings[0] : "").startsWith("raft "));
}

declare const raftTrustedOriginBrand: unique symbol;

/** The origin of the app's own URL (scheme, host, port), from raftTrustedOrigin: what a URL of Raft's starts with. */
export type RaftTrustedOrigin = { readonly origin: string; readonly [raftTrustedOriginBrand]: true };

/** Every origin made here, with whether it is one. */
const ORIGINS = new WeakMap<object, boolean>();

/**
 * The origin of the app's URL. Give it the URL from the Server's own
 * configuration and nothing else: it is the one part of a URL token that is
 * not a token or a template's text. Only the origin is kept (no path, query,
 * credentials); a value that is no http(s) URL makes every URL built on it
 * refused.
 */
export function raftTrustedOrigin(appUrl: string): RaftTrustedOrigin {
  // Only a string is the app's URL; anything else is read once and refused.
  const given = stringOnce(appUrl);
  let parsed: URL | null = null;
  try {
    parsed = new URL(given);
  } catch {
    parsed = null;
  }
  const valid = typeof appUrl === "string" && parsed !== null && (parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.origin !== "null";
  const origin = Object.freeze({ origin: valid ? parsed!.origin : given }) as RaftTrustedOrigin;
  ORIGINS.set(origin, valid);
  return origin;
}

/**
 * A URL of the app: the trusted origin, then a path written as a tagged
 * template whose interpolations are tokens, each put in percent-encoded
 * (`encodeURIComponent`).
 *
 *   raftUrlToken(origin)`/s/${raftServerSlugToken(slug)}/agent/${raftAgentIdToken(id)}`
 *
 * No form of it takes a URL string, by type (the run-time check of the path
 * is isTemplateObject's shape check). Valid when the origin is one,
 * the path starts `/`, every token is valid, and the result is a URL that
 * reads back as itself (nothing normalized away) with no white space or quote.
 */
export function raftUrlToken(origin: RaftTrustedOrigin): (strings: TemplateStringsArray, ...tokens: readonly RaftToken[]) => RaftToken {
  const known = typeof origin === "object" && origin !== null && ORIGINS.get(origin) === true;
  const start = known ? origin.origin : stringOnce((origin as { origin?: unknown } | null)?.origin ?? origin);
  return (strings, ...tokens) => {
    const path = tokenTemplate(strings, tokens, encodeURIComponent);
    const url = `${start}${path.text}`;
    let href: string | null = null;
    try {
      href = new URL(url).href;
    } catch {
      href = null;
    }
    return raftToken(url, known && path.valid && path.text.startsWith("/") && href === url && !/[\s"'`<>\\]/u.test(url));
  };
}

/**
 * `token` when its text is exactly `text`, else `text` as a refused token
 * (it stands in the line as a plain string does, and the message stores no
 * marks). For a writer whose stored string is fixed by another function (a
 * hint's formatter, `URL`): the string stays that function's, byte for byte,
 * and the line is Raft's only when the token built here says the same.
 */
export function raftTokenMatching(token: RaftToken, text: string): RaftToken {
  return TOKENS.has(token) && token.text === text ? token : raftToken(text, false);
}

type Literal = { readonly literal: string };
type Piece = Literal | string | number | QuotedSystemText | RaftToken | SystemText;

/** Every piece of a template's own text or a join's separator, made by `literal` below. An object with a `literal` property is not one. */
const LITERALS = new WeakSet<object>();
function literal(text: string): Literal | RaftToken {
  // Only a string is a template's own text or a separator: anything else is refused as a token's value is (its string form read once,
  // plain text), and marks nothing, even when its string form is empty.
  if (typeof text !== "string") return raftToken(text, false);
  const piece: Literal = Object.freeze({ literal: text });
  LITERALS.add(piece);
  return piece;
}

/** A span copied from an object the builder did not make: only a quoted value's key, and offsets inside `length`. Null for anything else. */
function foreignPart(part: unknown, length: number): SystemTextPart | null {
  if (!part || typeof part !== "object") return null;
  const { key, start, end, text, app } = part as Record<string, unknown>;
  if (!isRaftSystemPartKey(key) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  if ((start as number) < 0 || (end as number) <= (start as number) || (end as number) > length) return null;
  return { key, start: start as number, end: end as number, ...(typeof text === "string" ? { text } : {}), ...(typeof app === "string" ? { app } : {}) };
}

function build(pieces: readonly Piece[]): SystemText {
  let content = "";
  const parts: SystemTextPart[] = [];
  const breaks: number[] = [];
  const plain: Array<readonly [number, number]> = [];
  // A plain string of the writer's: an empty one is nothing.
  const addPlain = (text: string) => {
    if (text.length > 0) plain.push([content.length, content.length + text.length]);
    content += text;
  };
  // A value that was refused (a token its constructor refused, anything that is not a string or was not made here): its text is plain,
  // and its place is recorded even when the text is empty, so the line it stands in is never marked with a hole where it was.
  const addRefused = (text: string) => {
    plain.push([content.length, content.length + text.length]);
    content += text;
  };
  for (const piece of pieces as readonly unknown[]) {
    if (typeof piece === "number") {
      // A number prints as digits, a sign, a point, an exponent or a fixed word: Raft's own.
      content += String(piece);
    } else if (typeof piece === "string") {
      addPlain(piece);
    } else if (typeof piece !== "object" || piece === null) {
      // Nothing the types allow (undefined, a boolean, a function): refused.
      addRefused(String(piece));
    } else if (LITERALS.has(piece)) {
      // A template's own text or a join's separator: its `\n` are Raft's line breaks.
      const text = (piece as Literal).literal;
      for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) breaks.push(content.length + index);
      content += text;
    } else if (TOKENS.has(piece)) {
      const token = piece as RaftToken;
      if (raftTokenIsValid(token)) content += token.text;
      else addRefused(token.text);
    } else if (QUOTED.has(piece)) {
      const value = piece as QuotedSystemText;
      // A value that shows as nothing has no span: there is nothing to quote.
      if (value.shown.length > 0) {
        parts.push({
          key: value.quoted,
          start: content.length,
          end: content.length + value.shown.length,
          ...(value.text !== undefined ? { text: value.text } : {}),
          ...(value.app !== undefined ? { app: value.app } : {}),
        });
      }
      content += value.shown;
    } else if (RECORDS.has(piece)) {
      // A text this builder made (its `parts` are frozen): its spans, its own breaks and its plain ranges move with it.
      const text = piece as SystemText;
      const record = RECORDS.get(text)!;
      for (const part of text.parts) parts.push({ ...part, start: part.start + content.length, end: part.end + content.length });
      for (const at of record.breaks) breaks.push(at + content.length);
      for (const [start, end] of record.plain) plain.push([start + content.length, end + content.length]);
      content += text.content;
    } else {
      // Nothing this module made: an object that escaped the types. All of it is plain text, so it marks nothing.
      const foreign = piece as { content?: unknown; parts?: unknown; quoted?: unknown; shown?: unknown; text?: unknown; app?: unknown; literal?: unknown };
      if (typeof foreign.content === "string" && Array.isArray(foreign.parts)) {
        // A copy of a text: its quoted spans are kept (a span is not Raft's text either), never a reserved or unknown key.
        for (const entry of foreign.parts as unknown[]) {
          const part = foreignPart(entry, foreign.content.length);
          if (part) parts.push({ ...part, start: part.start + content.length, end: part.end + content.length });
        }
        addRefused(foreign.content);
      } else if (typeof foreign.shown === "string") {
        // A copy of a quoted value: still a value someone else wrote when its key is one, plain text under any other key.
        if (isRaftSystemPartKey(foreign.quoted) && foreign.shown.length > 0) {
          parts.push({
            key: foreign.quoted,
            start: content.length,
            end: content.length + foreign.shown.length,
            ...(typeof foreign.text === "string" ? { text: foreign.text } : {}),
            ...(typeof foreign.app === "string" ? { app: foreign.app } : {}),
          });
        }
        addRefused(foreign.shown);
      } else if (typeof foreign.literal === "string") {
        addRefused(foreign.literal);
      } else {
        addRefused(stringOnce(piece));
      }
    }
  }
  const text = Object.freeze({ content, parts: Object.freeze(parts) }) as unknown as SystemText;
  RECORDS.set(text, { breaks, plain });
  return text;
}

function pieces(strings: TemplateStringsArray, values: ReadonlyArray<Exclude<Piece, Literal>>): Piece[] {
  const out: Piece[] = [];
  strings.forEach((text, index) => {
    out.push(literal(text));
    if (index < values.length) out.push(values[index]!);
  });
  return out;
}

/**
 * A system message's text from a template: Raft's words, `quoted(…)` values,
 * tokens and other `SystemText`s. A plain string is Raft's own text too, in
 * the first line; in a later line it keeps the message from storing line
 * marks (write a later line with `raftLine`).
 */
export function systemText(strings: TemplateStringsArray, ...values: ReadonlyArray<string | number | QuotedSystemText | RaftToken | SystemText>): SystemText {
  return build(pieces(strings, values));
}

declare const raftLineBrand: unique symbol;

/** A text made of Raft's own words, quoted values and tokens only (`raftLine`): what a later line of a message is built from. */
export type RaftLine = SystemText & { readonly [raftLineBrand]: true };

/**
 * A later line of Raft's own (or a piece of one) from a template. Every
 * interpolation is a `quoted(…)` value, a token, a number or another
 * `RaftLine`: a plain string does not compile here.
 */
export function raftLine(strings: TemplateStringsArray, ...values: ReadonlyArray<number | QuotedSystemText | RaftToken | RaftLine>): RaftLine {
  return build(pieces(strings, values)) as RaftLine;
}

/** Pieces of a line joined by a separator of Raft's, which must be written in place (a string literal: a `string` variable does not compile). */
export function joinRaftLine<S extends string>(items: ReadonlyArray<RaftLine | RaftToken>, separator: string extends S ? never : S): RaftLine {
  return build(items.flatMap((item, index) => (index === 0 ? [item] : [literal(separator), item]))) as RaftLine;
}

/** A message of several lines: its first line, then each later line of Raft's own, joined by `\n`. */
export function systemTextLines(first: string | SystemText, later: readonly RaftLine[]): SystemText {
  return joinSystemText([first, ...later], "\n");
}

/** A text that is all Raft's own words, given as a plain string. */
export function plainSystemText(content: string): SystemText {
  return build([content]);
}

/**
 * Texts (or plain strings) joined by a separator of Raft's, as `Array.join`
 * would. The separator is Raft's own text (its `\n` begin lines of Raft's),
 * so, as joinRaftLine's, it must be written in place: a string literal, and a
 * `string` variable does not compile. A plain-string item after the first
 * line keeps the message from storing line marks.
 */
export function joinSystemText<S extends string>(items: ReadonlyArray<string | SystemText>, separator: string extends S ? never : S): SystemText {
  return build(items.flatMap((item, index) => (index === 0 ? [item] : [literal(separator), item])));
}

/**
 * `text`, for a writer that stores `content`, a normalized form of
 * `text.content`: the same text with its spans when the two are equal, else
 * `content` with none (the spans no longer name the right characters, so the
 * message is printed as before).
 */
export function systemTextStoredAs(text: SystemText, content: string): SystemText {
  return text.content === content ? text : plainSystemText(content);
}

/** The offsets of `content` outside the spans where a break character stands (RAFT_FRAME_BREAKS: the one definition of a break). */
function breaksOutsideSpans(content: string, spans: ReadonlyArray<{ start: number; end: number }>): number[] {
  const out: number[] = [];
  let span = 0;
  for (let index = 0; index < content.length; index++) {
    while (span < spans.length && spans[span]!.end <= index) span++;
    if (span < spans.length && spans[span]!.start <= index) {
      index = spans[span]!.end - 1;
      continue;
    }
    if (RAFT_FRAME_BREAKS.has(content.charCodeAt(index))) out.push(index);
  }
  return out;
}

/**
 * The line breaks of a text that begin a later line of Raft's own, or none:
 * the rule at the top of this file, all or nothing. A marked line also
 * begins with Raft's own text (not at once with a quoted value, another
 * break or the end), so a reader has a line to print.
 */
export function systemTextLineBreaks(text: SystemText): number[] {
  const record = RECORDS.get(text);
  if (!record || record.breaks.length === 0) return [];
  const { content, parts } = text;
  const own = new Set(record.breaks);
  const found = breaksOutsideSpans(content, parts);
  // Every break outside a quoted value is one of Raft's own `\n`, and the other way round.
  if (found.length !== own.size || !found.every((at) => own.has(at) && content[at] === "\n")) return [];
  const first = found[0]!;
  // Plain text after the first line, or a refused value of no text there (an empty range, at its place): no marks.
  if (record.plain.some(([, end]) => end > first)) return [];
  for (const at of found) {
    const next = at + 1;
    if (next >= content.length || own.has(next) || parts.some((part) => part.start === next)) return [];
  }
  // What a reader refuses on a line of Raft's (raftLineTextIsUnsafe: the gutter, a control, a bidi character) the writer does not mark:
  // the reader would print such a message from `content`, without its value frames.
  let later = "";
  let from = first + 1;
  for (const stop of [...parts.filter((part) => part.end > from).map((part) => [part.start, part.end] as const), ...found.slice(1).map((at) => [at, at + 1] as const)].sort((a, b) => a[0] - b[0])) {
    later += content.slice(from, stop[0]);
    from = stop[1];
  }
  later += content.slice(from);
  if (raftLineTextIsUnsafe(later)) return [];
  return found;
}

/**
 * Whether a text is one line of Raft's own, by the same rule: no plain
 * string, no quoted value, no break, nothing a later line may not hold. What
 * a delivery note must be to be sent as a flagged line.
 */
export function systemTextIsRaftLine(text: SystemText): boolean {
  const record = RECORDS.get(text);
  return record !== undefined && record.plain.length === 0 && text.parts.length === 0 && text.content.length > 0 && !raftLineTextIsUnsafe(text.content);
}

/**
 * Whether anything stands in a text but a template's own words, tokens that
 * passed their constructor, numbers and `quoted(…)` values: an interpolated
 * plain string anywhere (the first line too), a refused token, a value that
 * is not a string, or an object this module did not make. True also for a
 * text this builder did not build. A reading of what the builder recorded;
 * no rule of the builder depends on it. For a writer whose whole text must
 * be Raft's own, first line included (a system app's event: the Server's
 * systemAppEventText.ts).
 */
export function systemTextHoldsPlainText(text: SystemText): boolean {
  const record = RECORDS.get(text);
  return !record || record.plain.length > 0;
}

/**
 * What to store with a system message (`messages.system_parts`): its quoted
 * spans and its line marks, in order; null when it has neither. With
 * readStoredSystemTextParts, the one pair that knows the stored shape. Throws
 * for a span whose key is not a quoted value's (as `quoted()` does): no text
 * this module built has one.
 */
export function storedSystemTextParts(text: SystemText): StoredSystemTextPart[] | null {
  // Only this function writes the reserved key: a span handed in under it, or under any key that is no quoted value's, is refused here too.
  for (const part of text.parts) {
    if (!isRaftSystemPartKey(part.key)) throw new TypeError(`storedSystemTextParts(): ${JSON.stringify(part.key)} is not a quoted value's key`);
  }
  const marks: StoredSystemTextPart[] = systemTextLineBreaks(text).map((at) => ({ key: RAFT_LINE_PART_KEY, start: at, end: at + 1 }));
  const stored = [...text.parts.map((part): StoredSystemTextPart => ({ ...part })), ...marks].sort((a, b) => a.start - b.start);
  return stored.length > 0 ? stored : null;
}

const STORED_KEY_RE = /^[a-z][a-z_]*$/;

/** A stored entry read back: a key this build does not know is kept as it is. */
export type ReadSystemTextPart = Omit<SystemTextPart, "key"> & { key: string };

/**
 * What `messages.system_parts` holds for `content`, read back: the entries,
 * or null when the column is null or is not a list of spans that fit the
 * string (in order, not overlapping, inside it). A key this build does not
 * know is kept as it is: the reader of the wire decides what it knows.
 *
 * A line mark (`raft_line`) is exactly one character, and that character is
 * `\n`, with nothing else on the entry: any other shape and the list is not
 * read at all (null). The marks must then be every `\n` of the string outside
 * the quoted spans, no more and no fewer, and no other break character may
 * stand there: else the row has no line marks, and its quoted spans are
 * returned alone (null when there are none).
 */
export function readStoredSystemTextParts(content: string, stored: unknown): ReadSystemTextPart[] | null {
  if (!Array.isArray(stored) || stored.length === 0) return null;
  const parts: ReadSystemTextPart[] = [];
  let from = 0;
  for (const entry of stored as unknown[]) {
    if (!entry || typeof entry !== "object") return null;
    const { key, start, end, text, app } = entry as Record<string, unknown>;
    if (typeof key !== "string" || !STORED_KEY_RE.test(key)) return null;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
    if ((start as number) < from || (end as number) <= (start as number) || (end as number) > content.length) return null;
    if (text !== undefined && typeof text !== "string") return null;
    if (app !== undefined && typeof app !== "string") return null;
    if (key === RAFT_LINE_PART_KEY && ((end as number) !== (start as number) + 1 || content[start as number] !== "\n" || text !== undefined || app !== undefined)) return null;
    parts.push({ key, start: start as number, end: end as number, ...(text !== undefined ? { text } : {}), ...(app !== undefined ? { app } : {}) });
    from = end as number;
  }
  const marks = parts.filter((part) => part.key === RAFT_LINE_PART_KEY);
  if (marks.length === 0) return parts;
  const spans = parts.filter((part) => part.key !== RAFT_LINE_PART_KEY);
  const found = breaksOutsideSpans(content, spans);
  if (found.length === marks.length && found.every((at, index) => marks[index]!.start === at && content[at] === "\n")) return parts;
  return spans.length > 0 ? spans : null;
}

/**
 * The stored string cut at its spans: Raft's segments and the quoted values,
 * in order (the wire's `system_parts`, before the Server's transforms of
 * Raft's segments). Null when there are no spans to cut at. A line mark cuts
 * Raft's text too: the segment that starts at it carries `line: true` and
 * begins with the marked `\n` (a reader that does not know the flag joins
 * the segments into the same string). The mark's key is never a part's.
 */
export function cutSystemTextParts(content: string, stored: unknown): AgentSystemPart[] | null {
  const spans = readStoredSystemTextParts(content, stored);
  if (!spans) return null;
  const parts: AgentSystemPart[] = [];
  let at = 0;
  // The segment of Raft's that starts at `at` begins a later line: it starts with the marked `\n`.
  let line = false;
  const raftUntil = (end: number) => {
    if (end > at) parts.push({ kind: "raft", ...(line ? { line: true as const } : {}), text: content.slice(at, end) });
    line = false;
  };
  for (const span of spans) {
    raftUntil(span.start);
    if (span.key === RAFT_LINE_PART_KEY) {
      // The mark is no value: the break stays in Raft's text, at the start of the segment it flags.
      at = span.start;
      line = true;
      continue;
    }
    parts.push({ kind: "quoted", key: span.key, text: span.text ?? content.slice(span.start, span.end) });
    at = span.end;
  }
  raftUntil(content.length);
  return parts;
}

export { isRaftSystemPartKey };
