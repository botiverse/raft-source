import { agentSystemPartsHoldPlaceholderText, cutSystemTextParts, raftTextHoldsBreak, storedSystemTextParts, systemTextIsRaftLine, type AgentSystemPart, type SystemText } from "@botiverse/raft-shared";
import { and, eq, inArray, isNotNull } from "drizzle-orm";

import { getDb } from "../db/index";
import { UUID_RE } from "../lib/messageId";
import { messages } from "../db/schema";

import * as agentPermalinkRenderService from "./agentPermalinkRenderService";
import { AGENT_REMINDER_SYSTEM_SUBTYPE } from "./agentPrivateSurfaces";

// A system message's `system_parts`, as an agent reads them: the one place
// the stored spans (`messages.system_parts`, shared systemText.ts) become the
// wire field. Every envelope builder that sends an agent a message goes
// through here, so each sends the same parts.
//
// The stored string is cut at its spans FIRST. What the Server does to a
// message's text on its way to an agent (agent-readable permalinks, the
// delivery note appended for the targeted agents) is then done to Raft's own
// segments only: no offset is ever read against a rewritten string, and a
// quoted value reaches the agent as it was stored. `content` on the wire is
// still the whole string, transformed as it always was, for a reader that
// does not know the field.
//
// The string that is cut is the stored string, always: the spans and the
// stored `content` are read together by the row's id, and a row whose
// `content` is not that string any more (a read hid a quoted message the
// reader may not see, a joint projection or any later step rewrote it) gets
// no parts and prints from its `content` as before. The stored string is not
// cut in its place: what a projection took out must not come back in a value.
//
// A message whose own segments (Raft's) already read as a placeholder
// (`<title>` in a display name) gets no parts either: shared
// agentSystemPartsHoldPlaceholderText.
//
// Raft's own later lines. A stored list may also hold line marks (the
// reserved key `raft_line`, shared systemText.ts): the cut turns each into
// the `line` flag of the segment of Raft's that starts at it, on every path
// here, and the key itself is never sent. A flag comes from a stored mark
// only: `content` is never split at its line breaks to make one. The delivery
// note is not stored, so it has no mark: it is a flagged line only when it is
// itself a text built as one (systemTextIsRaftLine). All or nothing for the
// message: a note that is not such a line, or a row whose own segments hold a
// line break that is not flagged, and nothing of the message is flagged.

/**
 * The columns of a message row this reads. The spans are read by `id` with
 * the stored `content`, one query for all the system rows of a call, whether
 * the row has a `systemParts` key (a row from the insert) or not (a row read
 * for history: messageReadColumns leaves the column out, so nothing that
 * spreads a row sends it). The row's own `systemParts` says one thing only:
 * null there means the row has none, and nothing is read for it.
 */
export type AgentSystemPartsRow = {
  id: string;
  content: string;
  messageType?: string | null;
  systemSubtype?: string | null;
  systemParts?: unknown;
};

const CLIENT_KEY_RE = /^[a-z][a-z0-9-]{2,63}$/;

/**
 * Raft's own line before a reminder an app wrote (`agent.reminder_due`): its
 * stored content is the app's string and nothing else, so the words that say
 * what it is and which app wrote it are made here, from the row's kind and
 * the client key stored with the span, never stored as text. The key is of a
 * closed type (CLIENT_KEY_REGEX); one that is not names no app.
 */
function appReminderLead(app: unknown): string {
  return typeof app === "string" && CLIENT_KEY_RE.test(app) ? `Reminder from the app ${app}: ` : "Reminder from an app: ";
}

/**
 * The row's stored string cut into Raft's segments and its quoted values, in
 * order, before any transform; null for a row with no (valid) spans or one
 * that is not a system message.
 */
export function cutAgentSystemParts(row: AgentSystemPartsRow): AgentSystemPart[] | null {
  if (row.messageType !== "system" || row.systemParts == null || typeof row.content !== "string") return null;
  const parts = cutSystemTextParts(row.content, row.systemParts);
  if (!parts) return null;
  if (row.systemSubtype === AGENT_REMINDER_SYSTEM_SUBTYPE && parts.length === 1 && parts[0]!.kind === "quoted" && parts[0]!.key === "app_text") {
    const [span] = row.systemParts as Array<{ app?: unknown }>;
    return [{ kind: "raft", text: appReminderLead(span?.app) }, ...parts];
  }
  return parts;
}

/** A stored message's `content` and spans, by id. */
export type StoredSystemSpans = ReadonlyMap<string, { content: string; systemParts: unknown }>;

async function readStoredSystemSpans(ids: readonly string[]): Promise<StoredSystemSpans> {
  const rows = await getDb()
    .select({ id: messages.id, content: messages.content, systemParts: messages.systemParts })
    .from(messages)
    .where(and(inArray(messages.id, [...ids]), eq(messages.messageType, "system"), isNotNull(messages.systemParts)));
  return new Map(rows.map((row) => [row.id, { content: row.content, systemParts: row.systemParts }] as const));
}

/**
 * Each row with the spans of its stored string, or with none (null) when the
 * row's `content` is not the stored string, character for character: spans
 * are offsets into the stored string and are never read against another
 * (`dropped`: the row has a stored list that was not used for that reason).
 * One read for all the rows of a call, however many of them have a list.
 */
async function withStoredSpans(rows: readonly AgentSystemPartsRow[], readStored: (ids: readonly string[]) => Promise<StoredSystemSpans> = readStoredSystemSpans): Promise<Array<AgentSystemPartsRow & { dropped: boolean }>> {
  // Only a stored row's id is looked up: a row some reader made up (no UUID) has no spans, and must not fail the query.
  const wanted = rows.filter((row) => row.messageType === "system" && !("systemParts" in row && row.systemParts == null) && typeof row.id === "string" && UUID_RE.test(row.id)).map((row) => row.id);
  const stored: StoredSystemSpans = wanted.length > 0 ? await readStored([...new Set(wanted)]) : new Map();
  return rows.map((row) => {
    const record = stored.get(row.id);
    const same = record !== undefined && record.content === row.content;
    return { id: row.id, content: row.content, messageType: row.messageType, systemSubtype: row.systemSubtype, systemParts: same ? record.systemParts : null, dropped: record !== undefined && !same };
  });
}

/** `parts`, unless Raft's own segments in them read as a placeholder: then the message has none. */
function partsField(parts: AgentSystemPart[] | null): { system_parts?: AgentSystemPart[] } {
  return parts && !agentSystemPartsHoldPlaceholderText(parts) ? { system_parts: parts } : {};
}

/**
 * `system_parts` of a text the Server builds and sends without storing it (an
 * entry with no `messages` row: a fired reminder in `inbox read`), whose
 * `content` is sent as built, untransformed. The same cut and the same
 * placeholder rule as a stored row's: the text's own spans, as they would be
 * stored, read against its own string.
 */
export function agentSystemPartsFieldOfText(text: SystemText): { system_parts?: AgentSystemPart[] } {
  return partsField(cutAgentSystemParts({ id: "", content: text.content, messageType: "system", systemParts: storedSystemTextParts(text) }));
}

/** `system_parts` as cut, with no transform: for rows whose `content` is sent untransformed too (a thread context's rows). */
export async function agentSystemPartsFieldsAsStored(rows: readonly AgentSystemPartsRow[], options: Pick<AgentSystemPartsOptions, "readStored"> = {}): Promise<Array<{ system_parts?: AgentSystemPart[] }>> {
  return (await withStoredSpans(rows, options.readStored)).map((row) => partsField(cutAgentSystemParts(row)));
}

export type AgentSystemPartsOptions = {
  /**
   * The note appended to the targeted agents' live delivery (broadcastSystemMessage's `agentDeliveryNote`): Raft's own, a last segment on its own line.
   * The built text, so this can tell whether it is a line of Raft's own words and tokens only: only then is its segment flagged `line`.
   */
  agentDeliveryNote?: SystemText;
  /** Agent-readable permalinks for a list of texts (default: the service's, for `serverId`). */
  renderPermalinks?: (texts: string[], serverId: string) => Promise<string[]>;
  /** The stored `content` and spans of the given message ids (default: read from `messages`). */
  readStored?: (ids: readonly string[]) => Promise<StoredSystemSpans>;
};

/** The break a flagged segment's text begins with (shared cutSystemTextParts). */
const LINE_BREAK = "\n";

/**
 * `system_parts` for each row, as their agent reads them on `serverId`:
 * Raft's segments with agent-readable permalinks and the delivery note, the
 * quoted values untouched. Nothing for a row that has none.
 *
 * With a delivery note that is a line of Raft's own, a system row with no
 * stored list and no line break at all is sent as its whole `content` (one
 * segment of Raft's) and the flagged note; one that holds a break gets no
 * parts, as before. A row whose stored list was not used (its `content` is
 * not the stored string) gets none either.
 */
export async function agentSystemPartsFields(
  rows: readonly AgentSystemPartsRow[],
  serverId: string,
  options: AgentSystemPartsOptions = {},
): Promise<Array<{ system_parts?: AgentSystemPart[] }>> {
  if (!rows.some((row) => row.messageType === "system")) return rows.map(() => ({}));
  const note = options.agentDeliveryNote && options.agentDeliveryNote.content.length > 0 ? options.agentDeliveryNote : null;
  const noteIsLine = note !== null && systemTextIsRaftLine(note);
  const cut = (await withStoredSpans(rows, options.readStored)).map((row): AgentSystemPart[] | null => {
    const parts = cutAgentSystemParts(row);
    if (parts || !noteIsLine || row.dropped || row.messageType !== "system" || typeof row.content !== "string" || row.content.length === 0 || raftTextHoldsBreak(row.content)) return parts;
    return [{ kind: "raft", text: row.content }];
  });
  if (cut.every((parts) => parts === null)) return rows.map(() => ({}));
  const raft = cut.flatMap((parts) => (parts ?? []).filter((part) => part.kind === "raft"));
  const render = options.renderPermalinks ?? agentPermalinkRenderService.renderAgentReadablePermalinksInTexts;
  // A flagged segment is rendered without the break it begins with, which is put back: the render sees the line.
  const rendered = await render(raft.map((part) => (part.line ? part.text.slice(LINE_BREAK.length) : part.text)), serverId);
  let next = 0;
  return cut.map((parts) => {
    if (!parts) return {};
    let out: AgentSystemPart[] = parts.map((part) => {
      if (part.kind !== "raft") return part;
      const text = rendered[next++];
      return text === undefined ? part : { ...part, text: part.line ? `${LINE_BREAK}${text}` : text };
    });
    if (note) {
      // All or nothing: the note is a flagged line only when it is one and no other line of the message stands behind the gutter.
      const flag = noteIsLine && !out.some((part) => part.kind === "raft" && !part.line && raftTextHoldsBreak(part.text));
      if (!flag) out = out.map((part) => (part.kind === "raft" && part.line ? { kind: "raft", text: part.text } : part));
      out.push({ kind: "raft", ...(flag ? { line: true as const } : {}), text: `${LINE_BREAK}${note.content}` });
    }
    return partsField(out);
  });
}

/** agentSystemPartsFields for one row. */
export async function agentSystemPartsField(
  row: AgentSystemPartsRow,
  serverId: string,
  options: AgentSystemPartsOptions = {},
): Promise<{ system_parts?: AgentSystemPart[] }> {
  return (await agentSystemPartsFields([row], serverId, options))[0]!;
}
