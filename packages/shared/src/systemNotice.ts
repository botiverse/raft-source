/**
 * The generic notice of a person-visible system message
 * (docs/contracts/system-notice.md): a system row's `actionMetadata` that
 * carries the row's words, line by line, in every display locale Raft has
 * them in, so a client shows the row in its reader's language with no
 * catalog of its own and no client release per new notice.
 *
 * The row's `content` stays the record: one English body (agents,
 * notifications, search and older clients read it), line i the English of
 * `lines[i]` with its params filled in (systemNoticeEnglishContent). Never a
 * second language in `content`.
 *
 * A line is the action card's Msg (actionCardSpec.ts, ActionCardSpecMsg):
 * `{key, text: {en, zh-cn?, ...}, params?}`, `{name}` placeholders, `{{` and
 * `}}` literal braces. Its text comes only from the shared copy table
 * (systemNoticeMessages.ts, built by systemNoticeLine), never from server
 * free text; data (a computer's name, a code) is a string param. Beyond the
 * card's params (a string, an integer, an entity reference) a line's param
 * may be a typed value the client formats in its own locale and time zone:
 * `{type: "duration", ms}` and `{type: "time", epochMs}`.
 *
 * Its own `kind`, never `action-card`: this is no card, and the action
 * card's parser (which does not take the typed params) never reads it.
 *
 * `version` changes only for a change an older reader must not misread; a
 * reader shows `content` for any other version, for a line it cannot read,
 * and for a kind it does not know (readSystemNotice returns null). A new
 * optional field does not change it.
 */
import { actionCardTemplateTokens as templateTokens, type ActionCardSpecEntityRef, type ActionCardSpecMsg } from "./actionCardSpec";
import { DISPLAY_LOCALES, DISPLAY_LOCALE_INFO, type DisplayLocale } from "./displayLocales";

/** `actionMetadata.kind` of a generic system notice (the stored spelling; never rename it). */
export const SYSTEM_NOTICE_KIND = "system-notice";
/** The metadata shape this reader knows. */
export const SYSTEM_NOTICE_VERSION = 1;

/** Limits a reader enforces (a notice past them reads as invalid: the client shows `content`). */
export const SYSTEM_NOTICE_LIMITS = {
  maxLines: 8,
  maxParams: 8,
  /** Code points of one locale's template. */
  maxTemplateLength: 500,
  /** Code points of a string param, and of an entity reference's fallback. */
  maxStringParamLength: 500,
} as const;

/** A length of time, formatted by the client in the reader's locale. */
export interface SystemNoticeDurationParam {
  type: "duration";
  /** Milliseconds, a non-negative integer. */
  ms: number;
}

/** A moment, formatted by the client in the reader's locale and time zone. */
export interface SystemNoticeTimeParam {
  type: "time";
  /** Epoch milliseconds, a non-negative integer. */
  epochMs: number;
}

/**
 * A line's param: the action card's (a string, an integer, an entity
 * reference by `kind`) or a typed value (by `type`).
 */
export type SystemNoticeMsgParam = string | number | ActionCardSpecEntityRef | SystemNoticeDurationParam | SystemNoticeTimeParam;

/** One display line: the action card's Msg, whose params may also be typed values. */
export interface SystemNoticeLine extends Omit<ActionCardSpecMsg, "params"> {
  params?: Record<string, SystemNoticeMsgParam>;
}

export interface SystemNoticeMetadata {
  kind: typeof SYSTEM_NOTICE_KIND;
  version: typeof SYSTEM_NOTICE_VERSION;
  /** One per display line, at least one: line i is `content` line i in the reader's language. */
  lines: SystemNoticeLine[];
}

// ---------------------------------------------------------------------------
// Reading.

const KEY = /^systemNotice(\.[A-Za-z0-9_]{1,64}){1,6}$/;
const PARAM_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/;
const LOCALE_KEY = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/;
const LOWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENTITY_KINDS: readonly string[] = ["user", "agent", "channel", "computer"];
const LOCALES: readonly string[] = DISPLAY_LOCALES;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const codePoints = (value: string) => Array.from(value).length;
const nonNegativeInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function readParam(value: unknown): SystemNoticeMsgParam | null {
  if (typeof value === "string") return codePoints(value) <= SYSTEM_NOTICE_LIMITS.maxStringParamLength ? value : null;
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : null;
  if (!isRecord(value)) return null;
  if (value.type === "duration") return nonNegativeInteger(value.ms) ? { type: "duration", ms: value.ms } : null;
  if (value.type === "time") return nonNegativeInteger(value.epochMs) ? { type: "time", epochMs: value.epochMs } : null;
  if (value.type !== undefined) return null; // a typed param this reader does not know
  const { kind, id, serverId, fallback } = value;
  if (typeof kind !== "string" || !ENTITY_KINDS.includes(kind)) return null;
  if (typeof id !== "string" || !LOWER_UUID.test(id)) return null;
  if (serverId !== undefined && (typeof serverId !== "string" || !LOWER_UUID.test(serverId))) return null;
  if (typeof fallback !== "string" || !fallback.trim() || codePoints(fallback) > SYSTEM_NOTICE_LIMITS.maxStringParamLength) return null;
  return { kind: kind as ActionCardSpecEntityRef["kind"], id, ...(serverId !== undefined ? { serverId } : {}), fallback };
}

/** A template is usable when it parses and every placeholder has a param. */
function usableTemplate(value: unknown, params: Record<string, SystemNoticeMsgParam>): value is string {
  if (typeof value !== "string" || !value || codePoints(value) > SYSTEM_NOTICE_LIMITS.maxTemplateLength) return false;
  const tokens = templateTokens(value);
  return tokens !== null && tokens.every((token) => !("param" in token) || Object.hasOwn(params, token.param));
}

function readLine(value: unknown): SystemNoticeLine | null {
  if (!isRecord(value)) return null;
  if (typeof value.key !== "string" || !KEY.test(value.key)) return null;
  const params: Record<string, SystemNoticeMsgParam> = {};
  if (value.params !== undefined) {
    if (!isRecord(value.params) || Object.hasOwn(value.params, "__proto__")) return null;
    const entries = Object.entries(value.params);
    if (entries.length > SYSTEM_NOTICE_LIMITS.maxParams) return null;
    for (const [name, raw] of entries) {
      const param = readParam(raw);
      if (!PARAM_NAME.test(name) || param === null) return null;
      params[name] = param;
    }
  }
  if (!isRecord(value.text)) return null;
  const rawText = value.text;
  if (!usableTemplate(rawText.en, params)) return null;
  const text: Record<string, string> = { en: rawText.en };
  for (const [locale, template] of Object.entries(rawText)) {
    if (locale === "en") continue;
    // A locale this reader does not know, or a template it cannot fill, is dropped: that reader gets English.
    if (!LOCALE_KEY.test(locale) || !LOCALES.includes(locale) || !usableTemplate(template, params)) continue;
    text[locale] = template;
  }
  return {
    key: value.key,
    text: text as SystemNoticeLine["text"],
    ...(Object.keys(params).length > 0 ? { params } : {}),
  };
}

/**
 * The notice from a system message's `actionMetadata`; null for anything
 * else, another `version`, no lines or too many, or any line it cannot read
 * (a client then shows the row's `content`). Lenient only where a reader
 * loses nothing: an unknown or unusable non-English locale is dropped, and
 * unknown keys are ignored.
 */
export function readSystemNotice(actionMetadata: unknown): SystemNoticeMetadata | null {
  if (!isRecord(actionMetadata)) return null;
  if (actionMetadata.kind !== SYSTEM_NOTICE_KIND || actionMetadata.version !== SYSTEM_NOTICE_VERSION) return null;
  const rawLines = actionMetadata.lines;
  if (!Array.isArray(rawLines) || rawLines.length === 0 || rawLines.length > SYSTEM_NOTICE_LIMITS.maxLines) return null;
  const lines: SystemNoticeLine[] = [];
  for (const raw of rawLines) {
    const line = readLine(raw);
    if (!line) return null;
    lines.push(line);
  }
  return { kind: SYSTEM_NOTICE_KIND, version: SYSTEM_NOTICE_VERSION, lines };
}

// ---------------------------------------------------------------------------
// Rendering.

/** The reader's display locale, else English. */
function displayLocaleOf(locale: string): DisplayLocale {
  return (LOCALES.includes(locale) ? locale : "en") as DisplayLocale;
}

/**
 * A duration in the reader's locale: seconds under a minute, whole minutes
 * under 90 minutes, else hours to one decimal ("45 seconds", "16 minutes",
 * "2.5 hours"; "16 分钟").
 */
export function formatSystemNoticeDuration(ms: number, locale: string): string {
  const tag = DISPLAY_LOCALE_INFO[displayLocaleOf(locale)].tag;
  const unit = (value: number, name: "second" | "minute" | "hour") =>
    new Intl.NumberFormat(tag, { style: "unit", unit: name, unitDisplay: "long", maximumFractionDigits: 1 }).format(value);
  if (ms < 60_000) return unit(Math.max(1, Math.round(ms / 1000)), "second");
  const minutes = Math.round(ms / 60_000);
  if (minutes < 90) return unit(minutes, "minute");
  return unit(Math.round(minutes / 6) / 10, "hour");
}

/** A moment in the reader's locale and time zone (`timeZone`: the reader's, default the runtime's). */
export function formatSystemNoticeTime(epochMs: number, locale: string, options: { timeZone?: string } = {}): string {
  const tag = DISPLAY_LOCALE_INFO[displayLocaleOf(locale)].tag;
  return new Intl.DateTimeFormat(tag, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...(options.timeZone ? { timeZone: options.timeZone, timeZoneName: "short" } : {}),
  }).format(new Date(epochMs));
}

/**
 * A rendered line: text (a string param, an integer as base-10 digits),
 * entity references, and typed values (a duration or a time) for the client
 * to format in its reader's locale (formatSystemNoticeDuration,
 * formatSystemNoticeTime). Adjacent text is merged and empty text dropped.
 */
export type SystemNoticeSegment =
  | { text: string }
  | { ref: ActionCardSpecEntityRef }
  | { value: SystemNoticeDurationParam | SystemNoticeTimeParam };

/** The template a reader reads: their display locale's, else English. */
export function pickSystemNoticeTemplate(line: SystemNoticeLine, locale: string): string {
  const text: Record<string, string | undefined> = line.text;
  return (Object.hasOwn(text, locale) ? text[locale] : undefined) ?? line.text.en;
}

/**
 * A line in `locale` (a display locale; any other reads English) with its
 * params filled in, as segments. A placeholder with no param (only in a line
 * that was never read) stays as written.
 */
export function renderSystemNoticeLine(line: SystemNoticeLine, locale: string): SystemNoticeSegment[] {
  const template = pickSystemNoticeTemplate(line, locale);
  const segments: SystemNoticeSegment[] = [];
  const pushText = (text: string) => {
    if (!text) return;
    const last = segments[segments.length - 1];
    if (last && "text" in last) last.text += text;
    else segments.push({ text });
  };
  for (const token of templateTokens(template) ?? [{ text: template }]) {
    if ("text" in token) { pushText(token.text); continue; }
    const param = line.params && Object.hasOwn(line.params, token.param) ? line.params[token.param] : undefined;
    if (param === undefined) pushText(`{${token.param}}`);
    else if (typeof param === "string") pushText(param);
    else if (typeof param === "number") pushText(String(param));
    else if ("type" in param) segments.push({ value: { ...param } });
    else segments.push({ ref: { ...param } });
  }
  return segments;
}

/**
 * A line as plain text: each reference named by `nameOf` (default: its
 * fallback), durations and times formatted in `locale` (times in `timeZone`,
 * default the runtime's).
 */
export function systemNoticeLineText(
  line: SystemNoticeLine,
  locale: string,
  options: { timeZone?: string; nameOf?: (ref: ActionCardSpecEntityRef) => string } = {},
): string {
  const nameOf = options.nameOf ?? ((ref: ActionCardSpecEntityRef) => ref.fallback);
  return renderSystemNoticeLine(line, locale).map((segment) => {
    if ("text" in segment) return segment.text;
    if ("ref" in segment) return nameOf(segment.ref);
    return segment.value.type === "duration"
      ? formatSystemNoticeDuration(segment.value.ms, locale)
      : formatSystemNoticeTime(segment.value.epochMs, locale, options);
  }).join("");
}

/**
 * The row's `content` for these lines: each line's English, references by
 * their fallback, times in UTC (the record names its zone), one per line.
 */
export function systemNoticeEnglishContent(lines: readonly SystemNoticeLine[]): string {
  return lines.map((line) => systemNoticeLineText(line, "en", { timeZone: "UTC" })).join("\n");
}

/** The metadata for these lines (built from the copy table: systemNoticeMessages.ts, systemNoticeLine). */
export function systemNoticeMetadata(lines: SystemNoticeLine[]): SystemNoticeMetadata {
  if (lines.length === 0 || lines.length > SYSTEM_NOTICE_LIMITS.maxLines) {
    throw new RangeError(`A system notice has 1-${SYSTEM_NOTICE_LIMITS.maxLines} lines, not ${lines.length}`);
  }
  return { kind: SYSTEM_NOTICE_KIND, version: SYSTEM_NOTICE_VERSION, lines };
}
