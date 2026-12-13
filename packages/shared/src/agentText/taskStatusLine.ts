// The status line a task conversation gets when a task's status changes
// ("✅ Bob moved #7 "Plan the DB migration" to Done"), worded here once: the
// Server writes it (messageService.buildTaskStatusChangeNotice, for the web,
// `raft task update` and claim alike), and the daemon reads it back
// (parseTaskStatusLine: a Worker's task closed by a person, agentText/workers.ts).
// A rewording here is a rewording of both.
//
// A move to Backlog is worded by raft-design `design/patterns/tasks.md`
// ("Martin moved #25 to Backlog: waits for the server-side record"): no glyph,
// no title, and its reason when it has one. There is no "cancelled" status:
// a cancelled task is `closed` ("Closed").

import { quoted, systemText, type SystemText } from "../systemText";

export const TASK_STATUS_LINE_EMOJI: Readonly<Record<string, string>> = { todo: "📝", in_progress: "🔄", in_review: "👀", done: "✅", closed: "🚫" };
export const TASK_STATUS_LINE_LABEL: Readonly<Record<string, string>> = { backlog: "Backlog", todo: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done", closed: "Closed" };
/** The glyph of a status without one of its own. */
const FALLBACK_EMOJI = "📝";

/**
 * `title`: as the line shows it (the Server passes its one-line summary). An unknown status is named as it is.
 * The line's `content` is the string this always was; the title and the backlog reason are its quoted
 * values (systemText.ts), so the Server can store which spans they are.
 */
export function formatTaskStatusLine(actorName: string, taskNumber: number, title: string, status: string, backlogReason?: string): SystemText {
  if (status === "backlog") {
    return backlogReason
      ? systemText`${actorName} moved #${taskNumber} to ${TASK_STATUS_LINE_LABEL.backlog!}: ${quoted("reason", backlogReason)}`
      : systemText`${actorName} moved #${taskNumber} to ${TASK_STATUS_LINE_LABEL.backlog!}`;
  }
  return systemText`${TASK_STATUS_LINE_EMOJI[status] || FALLBACK_EMOJI} ${actorName} moved #${taskNumber} "${quoted("title", title)}" to ${TASK_STATUS_LINE_LABEL[status] || status}`;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const GLYPHS = [...new Set([...Object.values(TASK_STATUS_LINE_EMOJI), FALLBACK_EMOJI])].map(escapeRegExp).join("|");
const STATUS_BY_LABEL = new Map(Object.entries(TASK_STATUS_LINE_LABEL).map(([status, label]) => [label, status]));
const LINE = new RegExp(`^(?:(?:${GLYPHS}) )?(.+?) moved #(\\d+)(?: ".*")? to (.+)$`, "su");

/**
 * A status line read back: who moved which task to what status (`done`,
 * `closed`, …; an unknown status as the line names it). Null for any other text.
 */
export function parseTaskStatusLine(content: string): { actorName: string; taskNumber: number; status: string } | null {
  const match = LINE.exec(content.trim());
  if (!match) return null;
  const to = match[3]!;
  // "Backlog: <reason>": the label is what comes before the reason.
  const label = to.startsWith(`${TASK_STATUS_LINE_LABEL.backlog}: `) ? TASK_STATUS_LINE_LABEL.backlog! : to;
  return { actorName: match[1]!, taskNumber: Number(match[2]), status: STATUS_BY_LABEL.get(label) ?? to };
}
