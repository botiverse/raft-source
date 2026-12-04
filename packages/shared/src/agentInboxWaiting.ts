/**
 * "Waiting on you": the inbox conversations where a person is waiting on the
 * agent (a person's unread DM, or a person's unread message that @mentions
 * the agent by name), listed before everything else, the longest wait first.
 * The one order and grouping both lists use: the wake-up notice
 * (formatAgentInboxNotice, the daemon's item rows) and `raft inbox check`.
 *
 * A row says it is waiting with `waitingSince` (the time of the oldest such
 * unread message): the Server sets it on its rows, the Computer on the rows
 * of messages it holds (projectAgentInboxSnapshot).
 */

/** The label above the waiting rows, printed only when other rows follow too. */
export const AGENT_INBOX_WAITING_LABEL = "Waiting on you, longest first:";

/** The label above the other rows, printed only when waiting rows come first. */
export const AGENT_INBOX_OTHERS_LABEL = "Everything else, newest first:";

/**
 * A wait as the rows print it: `<1m`, `16m`, `1h`, `1h 12m`, `2d`, `2d 3h`.
 * Rounded down; a negative or non-finite length (a clock behind the message)
 * is `<1m`.
 */
export function formatAgentInboxWaitDuration(ms: number): string {
  const minutes = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 60_000) : 0;
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
  }
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest === 0 ? `${days}d` : `${days}d ${rest}h`;
}

/** The wait of `since` (ISO) at `nowMs`, formatted; null when `since` is not a time. */
export function formatAgentInboxWaitSince(since: string, nowMs: number): string | null {
  const at = Date.parse(since);
  return Number.isFinite(at) ? formatAgentInboxWaitDuration(nowMs - at) : null;
}

/**
 * `a person is waiting on you in 1 conversation`, `people are waiting on you
 * in 3 conversations`: the count is of conversations (one person can wait in
 * two), so the words say so.
 */
export function formatAgentInboxPeopleWaiting(count: number): string {
  return count === 1 ? "a person is waiting on you in 1 conversation" : `people are waiting on you in ${count} conversations`;
}

/** The CLI header's form: `a person waiting on you in 1 conversation`, `people waiting on you in 3 conversations`. */
export function formatAgentInboxPeopleWaitingShort(count: number): string {
  return count === 1 ? "a person waiting on you in 1 conversation" : `people waiting on you in ${count} conversations`;
}

/** `1 more conversation where a person is waiting`, `3 more conversations where people are waiting`. */
export function formatAgentInboxMoreWaiting(count: number): string {
  return count === 1 ? "1 more conversation where a person is waiting" : `${count} more conversations where people are waiting`;
}

export type AgentInboxWaitingRow = {
  target: string;
  kind?: string;
  waitingSince?: string | null;
};

/** A row a person is waiting on: a conversation row with a `waitingSince` that is a time. */
export function isAgentInboxWaitingRow(row: AgentInboxWaitingRow): boolean {
  return (row.kind === undefined || row.kind === "conversation")
    && typeof row.waitingSince === "string"
    && Number.isFinite(Date.parse(row.waitingSince));
}

export type AgentInboxRowGroups<T> = {
  /** The rows a person is waiting on, the longest wait first (ties: target ascending). */
  waiting: T[];
  /**
   * Everything else, in the order given: every list already puts fired
   * reminders first (they need an ack), then the rest newest activity first.
   */
  others: T[];
};

/**
 * THE inbox order: waiting rows first, oldest wait first; then every other
 * row in the order the list had them (reminders, then newest activity).
 */
export function groupAgentInboxRows<T extends AgentInboxWaitingRow>(rows: readonly T[]): AgentInboxRowGroups<T> {
  const waiting = rows.filter(isAgentInboxWaitingRow);
  waiting.sort((a, b) => Date.parse(a.waitingSince!) - Date.parse(b.waitingSince!) || (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
  return { waiting, others: rows.filter((row) => !isAgentInboxWaitingRow(row)) };
}

/** The groups' rows in list order. */
export function orderAgentInboxRows<T extends AgentInboxWaitingRow>(rows: readonly T[]): T[] {
  const { waiting, others } = groupAgentInboxRows(rows);
  return [...waiting, ...others];
}

/**
 * The grouped rows as lines, each row by `render`. The two labels print only
 * when both groups have rows: a list that is all waiting rows, or has none,
 * prints its rows alone.
 */
export function layoutAgentInboxRowGroups<T>(groups: AgentInboxRowGroups<T>, render: (row: T) => readonly string[]): string[] {
  const labelled = groups.waiting.length > 0 && groups.others.length > 0;
  return [
    ...(labelled ? [AGENT_INBOX_WAITING_LABEL] : []),
    ...groups.waiting.flatMap(render),
    ...(labelled ? [AGENT_INBOX_OTHERS_LABEL] : []),
    ...groups.others.flatMap(render),
  ];
}
