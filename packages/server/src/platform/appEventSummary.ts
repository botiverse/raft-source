// Platform entry point: what a first-party app's notice stores so that its
// summary can be rebuilt with its marks (#wg-ax:#81, step 3).
//
// A notice's summary is one stored string (`third_party_agent_events.summary`).
// Which of its later lines are Raft's own, and which values someone else
// wrote, is not stored beside it: the Server rebuilds the text through the
// system-text builder when it builds the event's message for an agent
// (services/systemAppEventText.ts), from the event's stored `app_event` and
// nothing else, and sends the marks only when the rebuilt string is the
// stored one. An app whose summary holds a value its `app_event` did not
// carry (a handle, a conversation's target, a time, as they were when it was
// written) stores those values here, with the event, when it writes it.

/**
 * The key, inside an event's stored `app_event`, of what its summary was
 * written from: the values `agentNotice.summaryText` (platform/apps.ts)
 * rebuilds the text from. It is the Server's own record, and an agent is
 * never sent it (it reads these values in the text itself, and a reader from
 * before the marks prints the payload it always printed).
 *
 * Left out: every message built for an agent, all of which go through
 * buildThirdPartyAgentMessage (services/oauthService.ts): the push to a
 * Computer, a re-delivery, the `/events` pull, an `inbox read` page and
 * `message read --target agent-event:<id>`. Its `third_party_event.payload`
 * is appEventPayloadForAgent's, and its `app_event` is parsed by the app's
 * registered schema, which does not declare the key. The row's
 * `payload_hash` is the hash of that same payload
 * (services/systemAppAgentEvents.ts createSystemAppAgentEvent).
 *
 * Returned as stored, the key included: the people-facing detail of one event
 * (`getAgentAppEvent`, services/agentAppEventsService.ts, behind the
 * integrations router's `GET /agents/:agentId/events/:eventId`,
 * routes/integrations.ts), which shows an agent's owner the row's payload. Its
 * `payloadBytes` counts the stored payload too. The values are ones that
 * person can already read in the event's summary on the same page.
 */
export const APP_EVENT_SUMMARY_FIELDS_KEY = "summaryFields";

/** A stored payload as an agent is sent it: without the summary's fields in its `app_event`. Every other field as stored. */
export function appEventPayloadForAgent(payload: Record<string, unknown>): Record<string, unknown> {
  const appEvent = payload.app_event;
  if (typeof appEvent !== "object" || appEvent === null || Array.isArray(appEvent) || !(APP_EVENT_SUMMARY_FIELDS_KEY in appEvent)) return payload;
  const { [APP_EVENT_SUMMARY_FIELDS_KEY]: _fields, ...sent } = appEvent as Record<string, unknown>;
  return { ...payload, app_event: sent };
}
