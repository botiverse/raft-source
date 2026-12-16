/**
 * #244 position audits (inboxRowPosition.ts): the follow-up read of an
 * audit's row, and the timers that wait for it.
 *
 * An audit's row is read once more this long after its answer (plus the usual
 * ROW_REREAD_DELAY_MS), and judged in full, when that answer:
 * - was behind the row (`;followup=behind`, Tenny, #triage:#244): their count
 *   is how often the view trails a live message by more than the re-read delay;
 * - came after the row moved again (a newer live message, an answer;
 *   `;followup=moved`, #raft-architecture:#67): the audit is judged on the
 *   follow-up's answer instead of ending `not_judged` `moved`.
 * One follow-up per row at a time: a second audit of the row that asks for one
 * while it waits ends in its own check (flushRowRereads).
 */
import { recordAuditNotJudged } from "./inboxInPlaceUnread";
import type { InboxItem } from "./inboxStore";

type ConversationRow = Exclude<InboxItem, { kind: "mention_action" | "object" }>;

/**
 * Why a scheduled audit (`position_audit`) was not judged. Each is the one
 * check its audit ends in, so audits scheduled = checks with trigger
 * `position_audit`:
 * - `moved`: the row moved again before the answer (a newer live message, an answer), on the audit's read and again on its follow-up (`;followup=moved`); or on the audit's read while a follow-up of the row already waited (`;followup_dropped=1`).
 * - `superseded_by_reread`: a re-read of the row was asked for while the audit waited; it takes the audit's place.
 * - `page_hidden`: the page was hidden when the audit's read was due (a hidden page reads nothing).
 * - `read_changed`: a read changed while the audit's read was in flight (the answer may predate it).
 * - `request_failed`: the audit's read failed.
 * - `row_missing`: the answer left the row out (no longer the viewer's Activity row).
 * - `row_unlisted`: the answer had the row, but it is no longer listed here (taken off meanwhile, or a local Done holds it out).
 * - `server_switched`: the server changed before the audit's read or its answer.
 * - `answer_behind`: a follow-up read (after an audit's answer was behind the row) whose answer is still behind it.
 * - `followup_missing`: not an audit's: a `served_ahead` no answer covered within 5 minutes, or the page hid first (`served_ahead_expired`).
 * - `local_ahead`: the same expiry, when the last answer that had the row was behind the row shown here (it waited on rather than judge).
 */
export type AuditNotJudgedCause =
  | "moved"
  | "superseded_by_reread"
  | "page_hidden"
  | "read_changed"
  | "request_failed"
  | "row_missing"
  | "row_unlisted"
  | "server_switched"
  | "answer_behind"
  | "followup_missing"
  | "local_ahead";

/** Why an audit's row is read once more: its answer was behind the row, or the row moved before the answer. */
export type AuditFollowupOrigin = "behind" | "moved";
/** A follow-up an audit's answer asks for: its origin and the answer's detail (for a `moved` one the caller cannot schedule). */
export type AuditFollowup = { origin: AuditFollowupOrigin; detail: string };

export const AUDIT_FOLLOWUP_DELAY_MS = 5_000;
/** Follow-up audits waiting for their delay: each ends in one check (judged, or not_judged). */
const followupTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; row: ConversationRow; origin: AuditFollowupOrigin }>();

/** A follow-up's checks: `;followup=behind` / `;followup=moved` (AUDIT_FOLLOWUP_DELAY_MS). */
export function followupDetail(origin: AuditFollowupOrigin | undefined): string {
  return origin ? `;followup=${origin}` : "";
}

/**
 * The follow-up of an audit whose answer was behind `row` (`behind`), or whose
 * row moved before its answer (`moved`): read it once more (`due`), after
 * AUDIT_FOLLOWUP_DELAY_MS. False when one already waits for the row (nothing
 * scheduled).
 */
export function scheduleAuditFollowup(
  scopeId: string,
  row: ConversationRow,
  origin: AuditFollowupOrigin,
  due: (scopeId: string, row: ConversationRow, origin: AuditFollowupOrigin) => void,
): boolean {
  if (followupTimers.has(scopeId)) return false;
  const timer = setTimeout(() => {
    followupTimers.delete(scopeId);
    due(scopeId, row, origin);
  }, AUDIT_FOLLOWUP_DELAY_MS);
  followupTimers.set(scopeId, { timer, row, origin });
  return true;
}

/** The follow-ups still waiting end not judged, for `cause` (one check each). */
export function auditFollowupsNotJudged(cause: AuditNotJudgedCause): void {
  for (const { row, origin } of followupTimers.values()) recordAuditNotJudged(row, cause, null, followupDetail(origin));
}

export function clearAuditFollowups(): void {
  for (const { timer } of followupTimers.values()) clearTimeout(timer);
  followupTimers.clear();
}
