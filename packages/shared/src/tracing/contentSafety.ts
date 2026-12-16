import type {
  CompletedTraceSpan,
  TraceAttributes,
  TraceEventRecord,
  TraceLogEvent,
  TraceSink,
  TraceSpanFactRecord,
} from "./index";

/** Voice dictation caller-supplied fields that must never enter traces or logs (#wg-call:#9, #wg-call:#19). */
export const TRACE_VOICE_DICTATION_DROP_FIELD_KEYS = [
  "draft_before",
  "draftBefore",
  "draft_after",
  "draftAfter",
  "contact_hints",
  "contactHints",
] as const;

/** All B0 content-safety fields whose `contentRule` is `"drop"`. */
export const TRACE_CONTENT_SAFETY_DROP_FIELD_KEYS = [
  "raw_payload",
  "token",
  ...TRACE_VOICE_DICTATION_DROP_FIELD_KEYS,
] as const;

export const TRACE_CONTENT_SAFETY_DROP_KEYS: ReadonlySet<string> = new Set(TRACE_CONTENT_SAFETY_DROP_FIELD_KEYS);

const DROP_KEYS_LOWER: ReadonlySet<string> = new Set(
  TRACE_CONTENT_SAFETY_DROP_FIELD_KEYS.map((key) => key.toLowerCase()),
);

const VOICE_DICTATION_DROP_KEYS_LOWER: ReadonlySet<string> = new Set(
  TRACE_VOICE_DICTATION_DROP_FIELD_KEYS.map((key) => key.toLowerCase()),
);

const MAX_KEY_MATCH_CACHE_ENTRIES = 1024;
const MAX_KEY_MATCH_CACHE_KEY_LENGTH = 128;

interface KeySetMatcher {
  readonly lowerSet: ReadonlySet<string>;
  readonly cache: Map<string, boolean>;
}

const DROP_KEYS_MATCHER: KeySetMatcher = {
  lowerSet: DROP_KEYS_LOWER,
  cache: new Map(),
};

const VOICE_DICTATION_DROP_KEYS_MATCHER: KeySetMatcher = {
  lowerSet: VOICE_DICTATION_DROP_KEYS_LOWER,
  cache: new Map(),
};

function matchesKeySet(key: string, matcher: KeySetMatcher): boolean {
  const cached = matcher.cache.get(key);
  if (cached !== undefined) return cached;
  const lower = key.toLowerCase();
  let matched = matcher.lowerSet.has(lower);
  if (!matched) {
    const dot = lower.lastIndexOf(".");
    matched = dot >= 0 && matcher.lowerSet.has(lower.slice(dot + 1));
  }
  if (key.length <= MAX_KEY_MATCH_CACHE_KEY_LENGTH && matcher.cache.size < MAX_KEY_MATCH_CACHE_ENTRIES) {
    matcher.cache.set(key, matched);
  }
  return matched;
}

/** True when `key` (or its dotted leaf) is a content-safety drop attribute. */
export function isDroppedTraceContentSafetyKey(key: string): boolean {
  return matchesKeySet(key, DROP_KEYS_MATCHER);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeNestedValue(
  value: unknown,
  matcher: KeySetMatcher,
  ancestors: WeakSet<object>,
): { value: unknown; changed: boolean } {
  if (value === null || typeof value !== "object") {
    return { value, changed: false };
  }
  if (ancestors.has(value)) {
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    ancestors.add(value);
    try {
      let changed = false;
      const out = new Array<unknown>(value.length);
      for (let i = 0; i < value.length; i += 1) {
        const item = sanitizeNestedValue(value[i], matcher, ancestors);
        out[i] = item.value;
        if (item.changed) changed = true;
      }
      return { value: changed ? out : value, changed };
    } finally {
      ancestors.delete(value);
    }
  }
  if (!isPlainObject(value)) {
    return { value, changed: false };
  }
  ancestors.add(value);
  try {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const k in value) {
      if (!Object.hasOwn(value, k)) continue;
      if (matchesKeySet(k, matcher)) {
        changed = true;
        continue;
      }
      const v = value[k];
      if (v !== null && typeof v === "object") {
        const nested = sanitizeNestedValue(v, matcher, ancestors);
        if (nested.changed) changed = true;
        out[k] = nested.value;
      } else {
        out[k] = v;
      }
    }
    return { value: changed ? out : value, changed };
  } finally {
    ancestors.delete(value);
  }
}

function sanitizeAttrsWithSet(
  attrs: TraceAttributes | undefined,
  matcher: KeySetMatcher,
): TraceAttributes | undefined {
  if (!attrs) return attrs;
  let ancestors: WeakSet<object> | undefined;
  let out: TraceAttributes | undefined;

  const ensureOut = (stopBeforeKey: string): TraceAttributes => {
    if (out) return out;
    out = {};
    for (const prevKey in attrs) {
      if (!Object.hasOwn(attrs, prevKey)) continue;
      if (prevKey === stopBeforeKey) break;
      out[prevKey] = attrs[prevKey];
    }
    return out;
  };

  try {
    for (const key in attrs) {
      if (!Object.hasOwn(attrs, key)) continue;
      if (matchesKeySet(key, matcher)) {
        ensureOut(key);
        continue;
      }
      const value = attrs[key];
      if (value !== null && typeof value === "object") {
        if (!ancestors) {
          ancestors = new WeakSet<object>();
          ancestors.add(attrs);
        }
        const nested = sanitizeNestedValue(value, matcher, ancestors);
        if (nested.changed) {
          const target = ensureOut(key);
          target[key] = nested.value;
          continue;
        }
      }
      if (out) {
        out[key] = value;
      }
    }
  } finally {
    ancestors?.delete(attrs);
  }
  if (!out) return attrs;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Strip every content-safety `drop` key (`raw_payload`, `token`, `draft_before`,
 * `draftBefore`, `draft_after`, `draftAfter`, `contact_hints`, `contactHints`)
 * from trace attributes, including nested plain objects and arrays. Returns the
 * original object when nothing needed redaction.
 */
export function sanitizeTraceContentSafetyAttrs(
  attrs: TraceAttributes | undefined,
): TraceAttributes | undefined {
  return sanitizeAttrsWithSet(attrs, DROP_KEYS_MATCHER);
}

/**
 * Strip voice dictation caller-context keys (`draft_before`, `draftBefore`,
 * `draft_after`, `draftAfter`, `contact_hints`, `contactHints`) at the tracer
 * producer boundary.
 */
export function sanitizeVoiceDictationTraceAttrs(
  attrs: TraceAttributes | undefined,
): TraceAttributes | undefined {
  return sanitizeAttrsWithSet(attrs, VOICE_DICTATION_DROP_KEYS_MATCHER);
}

function withSanitizedAttrs<T extends { attrs?: TraceAttributes }>(item: T): T {
  const attrs = sanitizeTraceContentSafetyAttrs(item.attrs);
  if (attrs === item.attrs) return item;
  if (attrs === undefined) {
    const { attrs: _dropped, ...rest } = item;
    return rest as T;
  }
  return { ...item, attrs };
}

function sanitizeCompletedSpan(span: CompletedTraceSpan): CompletedTraceSpan {
  const replaced = withSanitizedAttrs(span);
  let eventsChanged = false;
  const events = span.events.map((event) => {
    const next = withSanitizedAttrs(event);
    if (next !== event) eventsChanged = true;
    return next;
  });
  return eventsChanged ? { ...replaced, events } : replaced;
}

/**
 * TraceSink wrapper that enforces B0 content-safety `drop` rules across every
 * span, span event, span fact, and standalone log event before export.
 */
export class ContentSafetyTraceSink implements TraceSink {
  constructor(private readonly sink: TraceSink) {}

  record(span: CompletedTraceSpan): void {
    this.sink.record(sanitizeCompletedSpan(span));
  }

  recordEvent(record: TraceEventRecord): void {
    this.sink.recordEvent?.({
      ...record,
      span: withSanitizedAttrs(record.span),
      event: withSanitizedAttrs(record.event),
    });
  }

  recordSpanFact(record: TraceSpanFactRecord): void {
    this.sink.recordSpanFact?.({
      ...record,
      span: sanitizeCompletedSpan(record.span),
    });
  }

  recordLogEvent(event: TraceLogEvent): void {
    this.sink.recordLogEvent?.(withSanitizedAttrs(event));
  }
}
