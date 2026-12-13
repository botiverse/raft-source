// The message-change notice's summary rebuilt with its marks, from what its
// event stored (#wg-ax:#81, step 3): the app's `agentNotice.summaryText`
// (platform/apps.ts), which core runs when it builds the event's message for
// an agent (services/systemAppEventText.ts). A pure function of the stored
// `app_event`: nothing is looked up.
import type { SystemText } from "@botiverse/raft-shared";
import { messageChangeNoticeText, type MessageChangeNoticeSummaryFields } from "@botiverse/raft-shared/src/agentText/index";
import { z } from "zod";
import { APP_EVENT_SUMMARY_FIELDS_KEY } from "../../platform/appEventSummary";

const actedOn = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("reply"), messageId: z.string(), target: z.string() }).strict(),
  z.object({ kind: z.literal("forward"), messageId: z.string(), target: z.string() }).strict(),
  z.object({ kind: z.literal("task"), ref: z.string() }).strict(),
  z.object({ kind: z.literal("reminder"), id: z.string() }).strict(),
]);

/**
 * What a notice's summary was written from, besides the message's id and the
 * change (which `app_event` already holds): the conversation as the receiving
 * agent addressed it, the time, the author's name and the agent's own actions,
 * each as it was when the summary was written. Stored with the event
 * (APP_EVENT_SUMMARY_FIELDS_KEY) so the summary's marks are rebuilt from the
 * event alone, with no lookup of a name or a target as it is now.
 */
const summaryFields = z.object({
  target: z.string(),
  at: z.string(),
  /** The author's name, without `@`; null when the Server had none. */
  author: z.string().nullable(),
  actedOn: z.array(actedOn),
}).strict() satisfies z.ZodType<MessageChangeNoticeSummaryFields>;

/** What the formatter reads of an event's stored `app_event`: the message, the change, and the summary's fields. An event stored before the fields were kept does not parse. */
const storedNotice = z.object({
  messageId: z.string().uuid(),
  change: z.enum(["edited", "deleted"]),
  [APP_EVENT_SUMMARY_FIELDS_KEY]: summaryFields,
});

/** The same text the writer stored (queueMessageChangeNotices: formatMessageChangeNotice of these values), every later line marked as Raft's own; null when the event did not store them or a value has no token. */
export function messageChangeSummaryText(appEvent: Readonly<Record<string, unknown>>): SystemText | null {
  const stored = storedNotice.safeParse(appEvent);
  if (!stored.success) return null;
  const { messageId, change } = stored.data;
  const { target, at, author, actedOn: actions } = stored.data[APP_EVENT_SUMMARY_FIELDS_KEY];
  const base = { messageId, target, at, author: { name: author ?? undefined }, actedOn: actions };
  return messageChangeNoticeText(change === "edited" ? { ...base, change, content: "" } : { ...base, change });
}

