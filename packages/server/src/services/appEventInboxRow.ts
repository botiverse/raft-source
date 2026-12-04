// RFC 081 §15.3 (#proj-apps:#101, D23): what an App item's row and read show
// of its events' title, Topic name and state, behind
// app_notification_wake_rules_v0 (D28: the new row format goes behind the
// one flag the wake rules use). Off, none of this is sent and every row,
// push and read is the one from before, byte for byte.
//
// The row itself is drawn by the one shared formatter
// (packages/shared/src/agentInboxItemRow.ts, D16), for `raft inbox check`, the
// SDK and the daemon's wake-up alike. This module only gives it the data, from
// the event columns #16611 added (no display table, §15.10 note 1):
// - the list row (`listAgentAppItems`): `latestTitle`, `objectTitle`,
//   `objectState`, `followedAgain` (appItemRowFields);
// - the push to the daemon: `third_party_event.inbox_item_row`
//   (appEventPushedRow), so the wake-up draws the same row;
// - `inbox read`: each event's title above its full text (appEventReadContent).
//
// Every text is one folded line; an external App's is rendered inert, as its
// summary and the preview are (docs/development/third-party-rendering.md).
import {
  foldAgentOneLineText,
  renderThirdPartyInertText,
  type AgentApiInboxItemRow,
  type AgentInboxItemPushedRow,
} from "@botiverse/raft-shared";
import type { thirdPartyAgentEvents } from "../db/schema";

type EventRow = typeof thirdPartyAgentEvents.$inferSelect;

/** The columns this module reads. */
export type AppEventRowColumns = Pick<
  EventRow,
  "clientId" | "summary" | "title" | "titleTruncated" | "objectRef" | "objectTitle" | "objectTitleTruncated" | "objectState" | "wakeFollow"
>;

/** An App's one-line text as the agent sees it: inert for an external App (an OAuth client's), folded. */
function shownLine(event: Pick<EventRow, "clientId">, value: string): string {
  return foldAgentOneLineText(event.clientId === null ? value : renderThirdPartyInertText({ field: "tool_result", value }));
}

/** The event's title as shown; null for an event stored without one (before #16611, or a Raft system app's). */
function shownTitle(event: AppEventRowColumns): string | null {
  const title = event.title === null ? "" : shownLine(event, event.title);
  return title || null;
}

/** The event's Topic name as shown; null without one, or without a ref (the catch-all item is no Topic). */
function shownObjectTitle(event: AppEventRowColumns): string | null {
  if (event.objectRef === null || event.objectTitle === null) return null;
  return shownLine(event, event.objectTitle) || null;
}

/**
 * The §15.3 fields of an App item's list row, from its unread events newest
 * first; empty (the row as before) when the latest one has no title. The
 * title and `closed` are the latest event's; the Topic name is the newest one
 * given (an App may send it on every event, Raft uses the latest); "followed
 * again" when any unread event followed the Topic again (§15.5).
 */
export function appItemRowFields(newestFirst: readonly AppEventRowColumns[]): Partial<AgentApiInboxItemRow> {
  const latest = newestFirst[0];
  if (!latest) return {};
  const latestTitle = shownTitle(latest);
  if (latestTitle === null) return {};
  const fields: Partial<AgentApiInboxItemRow> = { latestTitle, latestTitleTruncated: latest.titleTruncated };
  if (latest.objectRef === null) return fields;
  const named = newestFirst.find((event) => shownObjectTitle(event) !== null);
  if (named) {
    fields.objectTitle = shownObjectTitle(named)!;
    fields.objectTitleTruncated = named.objectTitleTruncated;
  }
  if (latest.objectState === "closed") fields.objectState = "closed";
  if (newestFirst.some((event) => event.wakeFollow === "refollow")) fields.followedAgain = true;
  return fields;
}

/**
 * What one pushed event gives the wake-up's row (`inbox_item_row`), or null
 * when it has no title. `choiceCommands`: the agent's CLI has the follow and
 * mute commands (agentCliHasAppChoiceCommands); only then does the row name
 * them, or say "followed again" (§15.10 note 4).
 */
export function appEventPushedRow(event: AppEventRowColumns, choiceCommands: boolean): AgentInboxItemPushedRow | null {
  const title = shownTitle(event);
  if (title === null) return null;
  const objectTitle = shownObjectTitle(event);
  return {
    title,
    title_truncated: event.titleTruncated,
    ...(objectTitle !== null ? { object_title: objectTitle, object_title_truncated: event.objectTitleTruncated } : {}),
    ...(event.objectRef !== null && event.objectState === "closed" ? { object_state: "closed" as const } : {}),
    ...(event.objectRef !== null && event.wakeFollow === "refollow" ? { followed_again: true as const } : {}),
    ...(choiceCommands ? { choice_commands: true as const } : {}),
  };
}

/**
 * Whether the event's title is only its text's start: no title of its own was
 * sent (a `summary`-only event's title is its cut start), or the event is a
 * title and nothing more (a title-only event stores its full text as
 * `summary` too). Then a read shows the text alone, as before: "a read shows
 * no second detail" (§15.2).
 */
function titleIsTextStart(event: AppEventRowColumns): boolean {
  if (event.title === null) return true;
  const title = foldAgentOneLineText(event.title);
  const text = foldAgentOneLineText(event.summary);
  return title === text || (event.titleTruncated && text.startsWith(title));
}

// What the Server writes before an event's text (buildThirdPartyAgentMessage).
const APP_EVENT_CONTENT_PREFIX = /^(?:Third-party|System) [a-z_]+: /u;

/**
 * An `inbox read` entry's content (RFC 081 §15.3, §11: every notice printed
 * whole, nothing merged or dropped): its title on the first line, after Raft's
 * `Third-party <kind>: `, and its full text indented on the next, so no App
 * text starts a line. `summaryLine` is the first line as the agent is handed
 * it (rendered inert for an external App). An event whose title is only its
 * text's start (titleIsTextStart), or one with no title, reads as before.
 */
export function appEventReadContent(summaryLine: string, event: AppEventRowColumns): string {
  if (titleIsTextStart(event)) return summaryLine;
  const title = shownTitle(event);
  const prefix = APP_EVENT_CONTENT_PREFIX.exec(summaryLine)?.[0];
  if (title === null || prefix === undefined) return summaryLine;
  const text = foldAgentOneLineText(summaryLine.slice(prefix.length));
  return `${prefix}${title}${event.titleTruncated ? "…" : ""}${text ? `\n  ${text}` : ""}`;
}
