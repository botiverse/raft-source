/**
 * The `served_ahead` follow-ups of Activity's in-place audit
 * (#raft-architecture:#67, as mobile#6626): a check whose answer was ahead of
 * the row and differed waits here for the next answer that covers its row
 * (`served_ahead_followup`), or ends `served_ahead_expired` after
 * SERVED_AHEAD_FOLLOWUP_TTL_MS, when the page is hidden, or on a server
 * switch. inboxInPlaceUnread judges and emits; this module keeps the waiting
 * checks and their timers.
 */
import { currentTimeMs } from "@botiverse/raft-shared";
import { compareActivitySeq } from "./activitySeq";
import { isPageHidden, onPageVisibilityChange } from "../utils/visiblePoll";

/**
 * Which axis a drift is on (`inbox.inplace.field`): `unread` (the count or
 * the @), `position` (the row's place: its order, its position seq, or
 * whether it is listed), `both`. Null: no drift.
 */
export type InPlaceDriftField = "position" | "unread" | "both";

export function inPlaceDriftField(drift: readonly string[]): InPlaceDriftField | null {
  const unread = drift.some((kind) => kind === "unread" || kind === "mention");
  const position = drift.some((kind) => kind === "order" || kind === "position" || kind === "absent" || kind === "appeared");
  return unread && position ? "both" : unread ? "unread" : position ? "position" : null;
}

/** How long a `served_ahead` check waits for an answer that covers its row (then `served_ahead_expired`). */
export const SERVED_AHEAD_FOLLOWUP_TTL_MS = 5 * 60_000;

/**
 * A `served_ahead` check waiting for the next answer that covers its row: what
 * its follow-up (or expiry) repeats, the check id, field and sample rate
 * included. `targetSeq`: the served position it saw; an answer behind it does
 * not cover the row. `expire` emits its `served_ahead_expired`.
 */
/** What a served_ahead, its follow-up and its expiry emit through (inboxInPlaceUnread's emitCheck). */
export type ServedAheadCheck = {
  outcome: "noop" | "conflict";
  result: "served_ahead" | "served_ahead_followup" | "served_ahead_expired";
  detail: string;
  sampleRate: number;
  backend: string | null;
  scope: "list" | "row";
  field: InPlaceDriftField;
  checkId: string;
  notJudgedCause?: ServedAheadExpiryCause;
  converged?: boolean;
};
/**
 * Why a `served_ahead` ended without a follow-up: `local_ahead` when the last
 * answer that had its row was behind the row shown here (a newer live message
 * the answer had not caught up with, so it could not judge), else
 * `followup_missing` (no answer had the row at all).
 */
export type ServedAheadExpiryCause = "followup_missing" | "local_ahead";
/** Marks the checks made under the rule "an answer behind the row shown waits on" (so they count apart from earlier ones). */
export const SERVED_AHEAD_FOLLOWUP_RULE = ";followup_rule=2";
export type ServedAheadEmit<E> = (expected: E, now: number, entityId: string, check: ServedAheadCheck) => void;

export type ServedAheadFollowup<E> = {
  checkId: string;
  entityId: string;
  expected: E;
  field: InPlaceDriftField;
  targetSeq: string | null;
  sampleRate: number;
  scope: "list" | "row";
  expire: (now: number, cause: ServedAheadExpiryCause) => void;
};

type Waiting = ServedAheadFollowup<unknown> & { until: number; timer: ReturnType<typeof setTimeout>; localAhead: boolean };

function expire(followup: Waiting, now: number): void {
  followup.expire(now, followup.localAhead ? "local_ahead" : "followup_missing");
}

const waiting = new Map<string, Waiting>();
let stopHideListener: (() => void) | null = null;
let hideListenerDocument: unknown = null;

function newCheckId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${currentTimeMs().toString(36)}${Math.random().toString(36).slice(2)}`;
}

export function hasServedAheadFollowups(): boolean {
  return waiting.size > 0;
}

/** The scopes with a check waiting, and the entity each was found on. */
export function servedAheadScopes(): Array<[scopeId: string, entityId: string]> {
  return [...waiting].map(([scopeId, followup]) => [scopeId, followup.entityId]);
}

/** The page hidden first: every `served_ahead` still waiting expires (a hidden page reads nothing to follow it up). */
function watchPageHide(): void {
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  if (stopHideListener && hideListenerDocument === document) return;
  stopHideListener?.();
  hideListenerDocument = document;
  stopHideListener = onPageVisibilityChange(() => {
    if (isPageHidden()) expireServedAheadFollowups();
  });
}

function drop(scopeId: string, followup: Waiting): void {
  waiting.delete(scopeId);
  clearTimeout(followup.timer);
}

function rememberServedAhead<E>(scopeId: string, followup: ServedAheadFollowup<E>, now: number, cap: number): void {
  const prior = waiting.get(scopeId);
  if (prior) {
    // Settled by the answer that found the new one, so not expected; said rather than dropped.
    drop(scopeId, prior);
    expire(prior, now);
  }
  const timer = setTimeout(() => {
    const pending = waiting.get(scopeId);
    if (pending?.checkId !== followup.checkId) return;
    waiting.delete(scopeId);
    expire(pending, currentTimeMs());
  }, SERVED_AHEAD_FOLLOWUP_TTL_MS);
  waiting.set(scopeId, { ...(followup as ServedAheadFollowup<unknown>), until: now + SERVED_AHEAD_FOLLOWUP_TTL_MS, timer, localAhead: false });
  watchPageHide();
  if (isPageHidden()) {
    expireServedAheadFollowups();
    return;
  }
  while (waiting.size > cap) {
    const [oldest, pending] = waiting.entries().next().value!;
    drop(oldest, pending);
    expire(pending, now);
  }
}

/** Every `served_ahead` still waiting ends `served_ahead_expired` (page hidden, server switch). */
export function expireServedAheadFollowups(): void {
  const now = currentTimeMs();
  const pending = [...waiting.values()];
  for (const followup of pending) clearTimeout(followup.timer);
  waiting.clear();
  for (const followup of pending) expire(followup, now);
}

/**
 * An answer that covers the row a `served_ahead` waits on (`servedSeq`, the
 * position it served): the waiting check, taken off, to be judged. Null when
 * none waits, when the answer is behind what it saw or behind the row shown
 * here (`localSeq`: a newer live message the answer has not caught up with,
 * the first check's own rule; it waits on, and an expiry says `local_ahead`),
 * or when it had already expired (its expiry is emitted here).
 */
function takeServedAheadFollowup<E>(scopeId: string, servedSeq: string | null | undefined, localSeq: string | null | undefined, now: number): ServedAheadFollowup<E> | null {
  const followup = waiting.get(scopeId);
  if (!followup) return null;
  const expired = now > followup.until;
  if (!expired && followup.targetSeq !== null && servedSeq != null && compareActivitySeq(servedSeq, followup.targetSeq) < 0) return null;
  const localAhead = servedSeq != null && localSeq != null && compareActivitySeq(localSeq, servedSeq) > 0;
  if (!expired && localAhead) {
    followup.localAhead = true;
    return null;
  }
  drop(scopeId, followup);
  if (expired) {
    expire(followup, now);
    return null;
  }
  return followup as ServedAheadFollowup<E>;
}

/**
 * A `served_ahead` found by a check: `result=served_ahead`, outcome noop, its
 * field (the drift the answer ahead showed; `position` when only a row ahead
 * of it here differs), a new check id and the check's own sample rate; its
 * row waits for its follow-up.
 */
export function recordServedAhead<E>(
  emit: ServedAheadEmit<E>,
  scopeId: string,
  expected: E,
  now: number,
  entityId: string,
  drift: readonly string[],
  targetSeq: string | null,
  check: { detail: string; sampleRate: number; backend: string | null; scope: "list" | "row" },
  cap: number,
): void {
  const field = inPlaceDriftField(drift) ?? "position";
  const checkId = newCheckId();
  const { sampleRate, scope } = check;
  emit(expected, now, entityId, {
    outcome: "noop",
    result: "served_ahead",
    detail: `${check.detail};served_ahead_drift=${drift.length > 0 ? drift.join("+") : "ahead"}`,
    sampleRate,
    backend: check.backend,
    scope,
    field,
    checkId,
  });
  const expire = (at: number, cause: ServedAheadExpiryCause) => emit(expected, at, entityId, {
    outcome: "noop", result: "served_ahead_expired", detail: `;cause=${cause}${SERVED_AHEAD_FOLLOWUP_RULE}`, sampleRate, backend: null, scope, notJudgedCause: cause, field, checkId,
  });
  rememberServedAhead(scopeId, { checkId, entityId, expected, field, targetSeq, sampleRate, scope, expire }, now, cap);
}

/**
 * The answer covering a row a `served_ahead` waits on: did the row shown
 * converge to the answer? `served_ahead_followup` with the same check id and
 * sample rate, `converged` true (noop, its field) or false (conflict, the
 * field of what still differs). `drift` null: the answer does not cover the
 * row (behind its target, or behind the accepted read): it waits on, as it
 * does when the answer is behind the row shown (`localSeq` above `servedSeq`).
 */
export function settleServedAhead<E>(
  emit: ServedAheadEmit<E>,
  scopeId: string,
  drift: readonly string[] | null,
  servedSeq: string | null | undefined,
  localSeq: string | null | undefined,
  entityId: string,
  check: { detail: string; backend: string | null; scope: "list" | "row" },
): void {
  if (drift === null) return;
  const now = currentTimeMs();
  const followup = takeServedAheadFollowup<E>(scopeId, servedSeq, localSeq, now);
  if (!followup) return;
  const converged = drift.length === 0;
  emit(followup.expected, now, entityId, {
    outcome: converged ? "noop" : "conflict",
    result: "served_ahead_followup",
    detail: `${check.detail}${SERVED_AHEAD_FOLLOWUP_RULE}`,
    sampleRate: followup.sampleRate,
    backend: check.backend,
    scope: check.scope,
    field: converged ? followup.field : inPlaceDriftField(drift) ?? followup.field,
    checkId: followup.checkId,
    converged,
  });
}

export function resetServedAheadForTests(): void {
  for (const { timer } of waiting.values()) clearTimeout(timer);
  waiting.clear();
  stopHideListener?.();
  stopHideListener = null;
  hideListenerDocument = null;
}
