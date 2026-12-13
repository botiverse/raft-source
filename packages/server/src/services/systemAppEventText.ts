// The marks of a Raft system app's event (#wg-ax:#81, step 3): which later
// lines of its text are Raft's own, and which values someone else wrote, as
// an agent's reader gets them (`system_parts` on the event's message, shared
// agentText/systemParts.ts).
//
// An event's row stores its summary as one string and no marks. They are
// recomputed here, every time the event's message is built
// (buildThirdPartyAgentMessage, the one place every event message is built):
//
// 1. The formatter is found by the row's system app (`system_app` set, no
//    OAuth client: the same two columns the envelope's `system_app` marker
//    is set from), in the Server's own registry of first-party apps. Never
//    by a field inside the event, the App's key or name, or anything an App
//    sends: an external App's row has no formatter, whatever its payload
//    says it is.
// 2. The formatter runs on the row's stored `app_event` and constants only
//    (platform/apps.ts `agentNotice.summaryText`): nothing is looked up.
// 3. The marks go out only when the rebuilt string is the stored summary,
//    byte for byte. Anything else, and the event is sent as it always was:
//    its content the whole string, no marks.
// 4. All or nothing: every later line of the text is a line of Raft's own,
//    or the event has no marks (an agent's reader prints an event from its
//    marks only when every later line is flagged).
// 5. The mechanism does not trust a formatter to keep someone's text off
//    Raft's lines: a text that holds an interpolated plain string anywhere,
//    its first line included, has no marks (systemTextHoldsPlainText). A
//    marked text is a template's own words, tokens that passed their
//    constructor, numbers and `quoted(…)` values, and nothing else. A name
//    a formatter interpolates as a string is so never printed as Raft's.
//
// The text is the summary. What the Server writes around it in the content
// is not in the row: the lead (`System <kind>: `) is put before the first
// segment here, and the lines after the summary (`event_id:`,
// `payload_hash:`, `resource:`) are in no segment, so a reader that prints
// the event from its marks prints none of them.
import {
  agentSystemPartsHoldPlaceholderText,
  cutSystemTextParts,
  raftTextHoldsBreak,
  storedSystemTextParts,
  systemTextHoldsPlainText,
  type AgentSystemPart,
  type SystemText,
} from "@botiverse/raft-shared";

import { firstPartyAppOfSystemApp } from "../apps/firstPartyApps";
import type { thirdPartyAgentEvents } from "../db/schema";
import type { FirstPartyApp } from "../platform/apps";
import { systemAppEventTextRecomputeTotal } from "../metrics";

type EventRow = Pick<typeof thirdPartyAgentEvents.$inferSelect, "systemApp" | "clientId" | "kind" | "summary" | "payload">;

/** What the Server writes before a system app event's summary, in its content and in its first segment. */
export function systemAppEventLead(kind: string): string {
  return `System ${kind}: `;
}

/** A system app event's content up to the end of its summary: the lead and the stored summary, as stored. */
export function systemAppEventSummaryContent(event: Pick<EventRow, "kind" | "summary">): string {
  return `${systemAppEventLead(event.kind)}${event.summary}`;
}

/** What became of an event's marks, as the counter's `outcome` label says it: a closed set. */
export const SYSTEM_APP_EVENT_TEXT_OUTCOMES = ["marked", "mismatch", "plain_text", "unmarked", "redelivered"] as const;
export type SystemAppEventTextOutcome = (typeof SYSTEM_APP_EVENT_TEXT_OUTCOMES)[number];

type SummaryText = NonNullable<NonNullable<FirstPartyApp["agentNotice"]>["summaryText"]>;

export type SystemAppEventSystemPartsOptions = {
  /** The message is a re-delivery's, whose content begins with notes the marks do not cover: none are computed, and the event is counted `redelivered`. */
  redelivered?: boolean;
  /** The formatter of a system app (default: the registry's, by the app's key). */
  summaryTextOf?: (systemApp: string) => SummaryText | undefined;
};

/**
 * The event's `system_parts`, or null when it has none: an external App's
 * row, a system app with no formatter, an event that did not store what its
 * text needs, a text that is not the stored summary, a text with an
 * interpolated plain string in it, a later line that is not Raft's own.
 * Counted per system app, once per message built, for an app that has a
 * formatter (systemAppEventTextRecomputeTotal), by what went out: `marked`
 * (the marks), `mismatch` (none: the rebuilt string is not the stored one),
 * `plain_text` (none: the formatter interpolated a plain string, a fault of
 * the formatter), `redelivered` (none: the message is a re-delivery's),
 * `unmarked` (none, for every other reason).
 */
export function systemAppEventSystemParts(event: EventRow, options: SystemAppEventSystemPartsOptions = {}): AgentSystemPart[] | null {
  // Raft's own system app, read from the row: the condition the envelope's `system_app` marker is set by.
  if (!event.systemApp || event.clientId !== null) return null;
  const summaryText = (options.summaryTextOf ?? ((systemApp) => firstPartyAppOfSystemApp(systemApp)?.agentNotice?.summaryText))(event.systemApp);
  if (!summaryText) return null;
  const outcome = (name: SystemAppEventTextOutcome) => systemAppEventTextRecomputeTotal.inc({ system_app: event.systemApp!, outcome: name });
  if (options.redelivered) {
    outcome("redelivered");
    return null;
  }
  const appEvent = (event.payload as Record<string, unknown> | null)?.app_event;
  let text: SystemText | null = null;
  if (typeof appEvent === "object" && appEvent !== null && !Array.isArray(appEvent)) {
    try {
      text = summaryText(appEvent as Record<string, unknown>);
    } catch {
      text = null;
    }
  }
  if (!text) {
    outcome("unmarked");
    return null;
  }
  if (text.content !== event.summary) {
    outcome("mismatch");
    return null;
  }
  // Nothing in a marked text but a template's own words, tokens, numbers and quoted values: a plain string a formatter interpolated
  // (a name, a title) would be printed as Raft's own, on the first line or a later one.
  if (systemTextHoldsPlainText(text)) {
    outcome("plain_text");
    return null;
  }
  const cut: AgentSystemPart[] = cutSystemTextParts(text.content, storedSystemTextParts(text)) ?? [{ kind: "raft", text: text.content }];
  const lead = systemAppEventLead(event.kind);
  const [first, ...rest] = cut;
  const parts: AgentSystemPart[] = first && first.kind === "raft" && first.line !== true
    ? [{ kind: "raft", text: `${lead}${first.text}` }, ...rest]
    : [{ kind: "raft", text: lead }, ...cut];
  // A line break of Raft's that is not a flagged line's, or Raft's words reading as a value's placeholder: no marks.
  if (parts.some((part) => part.kind === "raft" && part.line !== true && raftTextHoldsBreak(part.text)) || agentSystemPartsHoldPlaceholderText(parts)) {
    outcome("unmarked");
    return null;
  }
  outcome("marked");
  return parts;
}
