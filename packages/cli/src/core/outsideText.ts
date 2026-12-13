// Text of someone else's inside an error of Raft's (#wg-ax:#81). The text
// error envelope prints a sentence and a next step line by line as they are
// (formatErrorEnvelope), because Raft's own may hold a command on a later
// line. So whoever puts an outside value into one builds the sentence here:
//
//   new CliError({ message: outside`failed to write ${outsidePath(path)}: ${exceptionText(error)}` })
//
// The tag returns the finished sentence with the place of each outside value
// in it. The error keeps the raw string (`err.message`, `--json`, anything
// else that reads the error are as they were) and the list of places; the
// text envelope shows each place safely: an exception's text and a path with
// every later line behind `  │ `, a one-line value with its breaks as spaces.
// Nothing is searched for: a value is replaced where the tag put it, so a
// value that is only a line break can't touch a line break of Raft's own.
// Guard: columnZeroGuard.test.ts.
import { AGENT_BODY_CONTINUATION_PREFIX, indentAgentBodyContinuationLines, replaceAgentLineBreaks } from "@botiverse/raft-shared/src/agentCliSurface";

/** One outside value in a sentence: `raw` stands at `at`, and text output shows `shown` there. */
export interface OutsidePlace {
  readonly at: number;
  readonly raw: string;
  readonly shown: string;
}

/** An outside value on its way into a sentence (the tag below reads it). As a string it is the raw value. */
export class OutsideValue {
  constructor(readonly raw: string, readonly shown: string) {}
  toString(): string {
    return this.raw;
  }
}

/**
 * A finished sentence or next step and where its outside values stand. It is
 * not a string on purpose: it can't be sliced, trimmed or concatenated on the
 * way to the error, which would move the places. As a string it is the raw
 * text, with nothing named.
 */
export class OutsideSentence {
  constructor(readonly raw: string, readonly places: readonly OutsidePlace[]) {}
  toString(): string {
    return this.raw;
  }
}

/** Text of several lines that is not Raft's, as text output shows it: every line after the first behind `  │ `. One line is unchanged. */
export function laterLinesQuoted(text: string): string {
  return indentAgentBodyContinuationLines(String(text));
}

/** A value that belongs on one line, as text output shows it: each line break becomes a space. A value without a break is unchanged. */
export function oneLineValue(value: string): string {
  return replaceAgentLineBreaks(String(value), " ");
}

/** An exception's text: never a command of Raft's, so its later lines are shown behind `  │ `. */
export function exceptionText(cause: unknown): OutsideValue {
  const raw = cause instanceof Error ? cause.message : String(cause);
  return new OutsideValue(raw, laterLinesQuoted(raw));
}

/** A path as the file system or the Server gave it: shown like an exception's text. */
export function outsidePath(path: string): OutsideValue {
  return new OutsideValue(String(path), laterLinesQuoted(path));
}

/** A block of text that is not Raft's and stands on lines of its own (a saved draft's body): shown with every line behind `  │ `, the first too. */
export function outsideBlock(text: string): OutsideValue {
  return new OutsideValue(String(text), `${AGENT_BODY_CONTINUATION_PREFIX}${laterLinesQuoted(text)}`);
}

/** An id or a name from the Server or an App: shown on one line. */
export function outsideOneLine(value: string): OutsideValue {
  return new OutsideValue(String(value), oneLineValue(value));
}

/**
 * The tag that builds a sentence: literal parts and plain values are Raft's
 * own and stay as they are; an OutsideValue is recorded at its place; another
 * OutsideSentence keeps its places.
 */
export function outside(strings: TemplateStringsArray, ...values: readonly unknown[]): OutsideSentence {
  let raw = strings[0] ?? "";
  const places: OutsidePlace[] = [];
  values.forEach((value, index) => {
    if (value instanceof OutsideValue) {
      if (value.shown !== value.raw) places.push({ at: raw.length, raw: value.raw, shown: value.shown });
      raw += value.raw;
    } else if (value instanceof OutsideSentence) {
      for (const place of value.places) places.push({ ...place, at: place.at + raw.length });
      raw += value.raw;
    } else {
      raw += String(value);
    }
    raw += strings[index + 1] ?? "";
  });
  return new OutsideSentence(raw, places);
}

/** Sentences (or plain text of Raft's) joined with Raft's own separator. */
export function joinOutside(parts: ReadonlyArray<OutsideSentence | string>, separator: string): OutsideSentence {
  return parts.reduce<OutsideSentence>((joined, part, index) => (index === 0 ? outside`${part}` : outside`${joined}${separator}${part}`), outside``);
}

/**
 * `text` with each place shown safely. A place whose raw text is not where
 * the list says (the text was changed after it was built, which the types
 * above are there to prevent) makes the whole text outside text: every later
 * line behind the gutter, so nothing in it starts a line.
 */
export function shownAtPlaces(text: string, places: readonly OutsidePlace[]): string {
  const ordered = [...places].sort((a, b) => a.at - b.at);
  let out = "";
  let from = 0;
  for (const place of ordered) {
    if (place.at < from || !text.startsWith(place.raw, place.at)) return laterLinesQuoted(text);
    out += text.slice(from, place.at) + place.shown;
    from = place.at + place.raw.length;
  }
  return out + text.slice(from);
}

/**
 * The places of a sentence read back from a journal (a continuation's step result): only those whose `shown` is one of
 * the two safe forms of its `raw` are kept as written; any other is shown with its later lines behind the gutter.
 */
export function placesFromJournal(value: unknown): OutsidePlace[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((place): OutsidePlace[] => {
    if (!place || typeof place !== "object") return [];
    const { at, raw, shown } = place as { at?: unknown; raw?: unknown; shown?: unknown };
    if (typeof at !== "number" || !Number.isInteger(at) || at < 0 || typeof raw !== "string") return [];
    return [{ at, raw, shown: shown === oneLineValue(raw) ? shown : laterLinesQuoted(raw) }];
  });
}

type Carrier = { message?: unknown; suggestedNextAction?: unknown; cause?: unknown; outside?: { message?: readonly OutsidePlace[]; suggestedNextAction?: readonly OutsidePlace[] } };

/**
 * An error's sentence or next step as the text envelope prints it: its own
 * places, and those of the errors it wraps (`cause`), where the wrapper
 * carries the wrapped sentence or next step whole inside its own.
 */
export function envelopeText(err: unknown, field: "message" | "suggestedNextAction"): string {
  const carrier = err as Carrier;
  const text = typeof carrier[field] === "string" ? carrier[field] as string : "";
  const places: OutsidePlace[] = [...(carrier.outside?.[field] ?? [])];
  const taken = (at: number, length: number) => places.some((place) => at < place.at + place.raw.length && place.at < at + length);
  const seen = new Set<unknown>([err]);
  let lost = false;
  for (let cause = carrier.cause as Carrier | undefined, depth = 0; cause && typeof cause === "object" && !seen.has(cause) && depth < 8; cause = cause.cause as Carrier | undefined, depth += 1) {
    seen.add(cause);
    for (const inner of ["message", "suggestedNextAction"] as const) {
      const innerPlaces = cause.outside?.[inner];
      const innerText = cause[inner];
      if (!innerPlaces || innerPlaces.length === 0 || typeof innerText !== "string" || innerText === "") continue;
      const at = text.indexOf(innerText);
      if (at < 0 || taken(at, innerText.length)) {
        // The wrapped sentence of this same field is not here as it was written (the wrapper cut, trimmed or reworded
        // it): its outside values can't be found, so the whole text is treated as outside text below.
        if (at < 0 && inner === field) lost = true;
        continue;
      }
      for (const place of innerPlaces) places.push({ ...place, at: place.at + at });
    }
  }
  if (lost) return laterLinesQuoted(text);
  return places.length === 0 ? text : shownAtPlaces(text, places);
}
