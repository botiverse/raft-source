// `raft context search` and `raft context read` (#wg-ax:#15): what a model
// was given when it wrote one message, as the agent who asks reads it. The
// answer comes from the Computer that holds the transcript, through the
// Server; nearly all of it is text someone else wrote (a stored system
// prompt, a tool's name and description, messages, tool results).
//
// Today's writing is moved here verbatim from the CLI's commands/context
// (the CLI builds the next-step commands and passes them in). The frames
// writing (RAFT_MESSAGE_FRAMES_WRITING on, #wg-ax:#107) is below it.

import type { AgentContextQueryAnswerBody, AgentContextReadEntry, AgentContextSearchMatch } from "../agentContextEntries";
import { AGENT_CONTEXT_SEARCH_DEFAULT_LIMIT } from "../agentContextEntries";
import { AGENT_BODY_CONTINUATION_PREFIX, foldAgentOneLineText, indentAgentBodyContinuationLines, quoteAgentBodyLines } from "../agentMessageText";
import { RAFT_FRAME_BREAKS, RAFT_MESSAGE_FRAMES_WRITING } from "./attachedFrames";
import { AGENT_ROW_UNPRINTABLE, formatAgentRowTexts, type AgentRowText } from "./rowText";
import { FRAMED_ID_RE, framedList, framedText } from "./server";

/** A next-step command line, its values quoted for a shell: built by the caller (the CLI's `contextCommand`). */
export type AgentContextCommand = (action: "search" | "read", messageId: string, flags: Array<[string, string | number]>) => string;

function answerHeader(messageId: string, body: AgentContextQueryAnswerBody): string {
  const runtime = [foldAgentOneLineText(body.runtime), ...(body.model ? [foldAgentOneLineText(body.model)] : [])].join(", ");
  return `Context of message ${foldAgentOneLineText(messageId)} (${runtime}; ${body.entryCount} ${body.entryCount === 1 ? "entry" : "entries"})`;
}

/**
 * `raft context read`. `frames` (default: the writers' switch,
 * RAFT_MESSAGE_FRAMES_WRITING): the frames writing below.
 */
export function formatAgentContextRead(messageId: string, around: string, body: AgentContextQueryAnswerBody, command: AgentContextCommand, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  if (body.answer.kind !== "read") throw new Error("not a read answer");
  if (frames) return framedContextRead(messageId, around, body, command);
  const header = answerHeader(messageId, body);
  if (!body.answer.found) {
    return `${header}: no entry ${around} in this context.\n`
      + `Find entry ids with: ${command("search", messageId, [["--query", "<text>"]])}\n`;
  }
  const { entries, omitted } = body.answer;
  const lines = [`${header}, around ${around}:`];
  for (const entry of entries) {
    lines.push(`${entry.id} ${entry.role}/${foldAgentOneLineText(entry.type)}${entry.pages > 1 ? ` (page ${entry.page}/${entry.pages})` : ""}${entry.id === around ? " <- around" : ""}`);
    lines.push(`${AGENT_BODY_CONTINUATION_PREFIX}${indentAgentBodyContinuationLines(entry.text)}`);
  }
  if (omitted > 0) {
    lines.push(`${omitted} ${omitted === 1 ? "entry" : "entries"} of this window left out to keep the answer small: read nearer ones with a smaller --limit, or move --around to them.`);
  }
  for (const entry of entries) {
    if (entry.page < entry.pages) {
      lines.push(`Rest of ${entry.id}: ${command("read", messageId, [["--around", entry.id], ["--limit", 1], ["--page", entry.page + 1]])}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * `raft context search`. `frames` (default: the writers' switch,
 * RAFT_MESSAGE_FRAMES_WRITING): the frames writing below.
 */
export function formatAgentContextSearch(messageId: string, query: string, offset: number, limit: number, body: AgentContextQueryAnswerBody, command: AgentContextCommand, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  if (body.answer.kind !== "search") throw new Error("not a search answer");
  if (frames) return framedContextSearch(messageId, query, offset, limit, body, command);
  const { total, matches } = body.answer;
  const quoted = JSON.stringify(query);
  const lines = [`${answerHeader(messageId, body)}:`];
  if (total === 0) {
    lines.push(`No entry matches ${quoted}. The search is literal and ignores case; try a shorter or different word.`);
    return `${lines.join("\n")}\n`;
  }
  if (matches.length === 0) {
    lines.push(`${total} ${total === 1 ? "entry matches" : "entries match"} ${quoted}, none at --offset ${offset}.`);
    lines.push(`From the first: ${command("search", messageId, [["--query", query]])}`);
    return `${lines.join("\n")}\n`;
  }
  lines.push(`${total} ${total === 1 ? "entry matches" : "entries match"} ${quoted}; showing ${offset + 1}-${offset + matches.length}:`);
  for (const match of matches) {
    lines.push(`${match.id} ${match.role}/${foldAgentOneLineText(match.type)} (${match.hits} ${match.hits === 1 ? "hit" : "hits"}): ${foldAgentOneLineText(match.line)}`);
  }
  if (offset + matches.length < total) {
    lines.push(`More: ${command("search", messageId, [["--query", query], ...(limit !== AGENT_CONTEXT_SEARCH_DEFAULT_LIMIT ? [["--limit", limit] as [string, number]] : []), ["--offset", offset + matches.length]])}`);
  }
  lines.push(`Read one with the entries around it: ${command("read", messageId, [["--around", matches[0]!.id]])}`);
  return `${lines.join("\n")}\n`;
}

// ---- The frames writing (RAFT_MESSAGE_FRAMES_WRITING on, #wg-ax:#107)
//
// A line of Raft's holds closed values only: an entry's id, its role, a type
// that is a kind (`text`), a tool's name that is an id, or `tool_use <id>` /
// `tool_result <id>`; a runtime and a model that are ids; whole numbers. An
// entry's text and a hit's line stand under the entry's own line, every line
// behind `  │ `, unchanged (a hit's line is no longer folded onto Raft's). A
// type, a runtime or a model that is not of its closed type is `?` on Raft's
// line and stands quoted under a label. The message id and the query are the
// caller's own arguments: the id is printed, and a next-step command built
// from it, only when it is one; the query as today, with every line break in
// it escaped.

/** An entry's id as the answer's check reads one (`s0`, `t2`, `m4.p0`), with a length. */
const FRAMED_ENTRY_ID_RE = /^(?:s\d{1,9}|t\d{1,9}|m\d{1,9}\.p\d{1,9})$/;
const FRAMED_ENTRY_ROLES: ReadonlySet<string> = new Set(["system", "tool_definition", "user", "assistant", "tool"]);
/** A part's kind that carries a tool's name after it. */
const FRAMED_NAMED_KIND_RE = /^(?:tool_use|tool_result) /;
/** The breaks JSON.stringify leaves as they are (it escapes every other one). */
const FRAMED_UNESCAPED_BREAKS = /[\x85\u{2028}\u{2029}]/gu;

function framedWhole(value: unknown, min = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

function framedCount(value: unknown, min = 0): string {
  return framedWhole(value, min) ? String(value) : AGENT_ROW_UNPRINTABLE;
}

function framedEntryId(id: unknown): string | null {
  return typeof id === "string" && FRAMED_ENTRY_ID_RE.test(id) ? id : null;
}

/** A type on Raft's line: one id (a kind, a tool's name), or `tool_use` / `tool_result` and one id. */
function framedEntryType(type: unknown): string | null {
  if (typeof type !== "string") return null;
  if (FRAMED_ID_RE.test(type)) return type;
  return FRAMED_NAMED_KIND_RE.test(type) && FRAMED_ID_RE.test(type.replace(FRAMED_NAMED_KIND_RE, "")) ? type : null;
}

/** `<id> <role>/<type>` and, for a type that is not of its closed type, the type as a text under the line. */
function framedEntryHead(entry: { id?: unknown; role?: unknown; type?: unknown } | null | undefined): { id: string | null; label: string; texts: AgentRowText[] } {
  const id = framedEntryId(entry?.id);
  const role: unknown = entry?.role;
  const type = framedEntryType(entry?.type);
  return {
    id,
    label: `${id ?? AGENT_ROW_UNPRINTABLE} ${typeof role === "string" && FRAMED_ENTRY_ROLES.has(role) ? role : AGENT_ROW_UNPRINTABLE}/${type ?? AGENT_ROW_UNPRINTABLE}`,
    texts: type === null ? framedText("type", entry?.type) : [],
  };
}

/** The first line's words, and under it a runtime or a model that is not an id. */
function framedAnswerHeader(messageId: string, body: AgentContextQueryAnswerBody): { line: string; texts: string[]; messageId: string | null } {
  const closed = (value: unknown): value is string => typeof value === "string" && FRAMED_ID_RE.test(value);
  const runtime: unknown = body.runtime;
  const model: unknown = body.model;
  // Today's writing leaves out a model the answer does not have.
  const named = [closed(runtime) ? runtime : AGENT_ROW_UNPRINTABLE, ...(model ? [closed(model) ? model : AGENT_ROW_UNPRINTABLE] : [])].join(", ");
  const count: unknown = body.entryCount;
  return {
    messageId: closed(messageId) ? messageId : null,
    line: `Context of message ${closed(messageId) ? messageId : AGENT_ROW_UNPRINTABLE} (${named}; ${framedCount(count)} ${count === 1 ? "entry" : "entries"})`,
    texts: formatAgentRowTexts([...(closed(runtime) ? [] : framedText("runtime", runtime)), ...(!model || closed(model) ? [] : framedText("model", model))]),
  };
}

/**
 * A next-step line, for a message id that is one (`messageId` null: no
 * command names the message, so none is printed). Its command is built from
 * closed values and the caller's own query; it is left out when the query
 * holds a line break, which no shell quoting keeps on the line.
 */
function framedNext(label: string, messageId: string | null, build: (messageId: string) => string): string[] {
  if (messageId === null) return [];
  const line: unknown = build(messageId);
  if (typeof line !== "string" || line.length === 0) return [];
  for (const char of line) if (RAFT_FRAME_BREAKS.has(char.codePointAt(0)!)) return [];
  return [`${label}: ${line}`];
}

/**
 * What stands under an entry's or a hit's own line: its type when that is
 * not of its closed type, then its text, always (an empty one as an empty
 * quoted line, as today), under `label` when the type stands there too.
 */
function framedEntryTexts(typeTexts: readonly AgentRowText[], label: string, text: unknown): string[] {
  const typed = formatAgentRowTexts(typeTexts);
  if (typeof text !== "string") return typed;
  return [...typed, ...(typed.length > 0 ? [`  ${label}:`] : []), quoteAgentBodyLines(text)];
}

function framedContextRead(messageId: string, around: string, body: AgentContextQueryAnswerBody, command: AgentContextCommand): string {
  if (body.answer.kind !== "read") throw new Error("not a read answer");
  const header = framedAnswerHeader(messageId, body);
  const anchor = framedEntryId(around);
  if (!body.answer.found) {
    return `${[
      `${header.line}: no entry ${anchor ?? AGENT_ROW_UNPRINTABLE} in this context.`,
      ...header.texts,
      ...framedNext("Find entry ids with", header.messageId, (id) => command("search", id, [["--query", "<text>"]])),
    ].join("\n")}\n`;
  }
  const entries = framedList<AgentContextReadEntry | null>(body.answer.entries);
  const omitted: unknown = body.answer.omitted;
  const lines = [`${header.line}, around ${anchor ?? AGENT_ROW_UNPRINTABLE}:`, ...header.texts];
  const rest: string[] = [];
  for (const entry of entries) {
    const head = framedEntryHead(entry);
    const page: unknown = entry?.page;
    const pages: unknown = entry?.pages;
    const paged = framedWhole(pages, 2) ? ` (page ${framedCount(page, 1)}/${pages})` : "";
    lines.push(`${head.label}${paged}${head.id !== null && head.id === anchor ? " <- around" : ""}`);
    lines.push(...framedEntryTexts(head.texts, "text", entry?.text));
    if (head.id !== null && framedWhole(page, 1) && framedWhole(pages, 1) && page < pages) {
      const entryId = head.id;
      rest.push(...framedNext(`Rest of ${entryId}`, header.messageId, (id) => command("read", id, [["--around", entryId], ["--limit", 1], ["--page", page + 1]])));
    }
  }
  if (framedWhole(omitted, 1)) {
    lines.push(`${omitted} ${omitted === 1 ? "entry" : "entries"} of this window left out to keep the answer small: read nearer ones with a smaller --limit, or move --around to them.`);
  }
  return `${[...lines, ...rest].join("\n")}\n`;
}

function framedContextSearch(messageId: string, query: string, offset: number, limit: number, body: AgentContextQueryAnswerBody, command: AgentContextCommand): string {
  if (body.answer.kind !== "search") throw new Error("not a search answer");
  const total: unknown = body.answer.total;
  const matches = framedList<AgentContextSearchMatch | null>(body.answer.matches);
  // The caller's own words, as today; a break JSON leaves as it is, is escaped too.
  const quoted = JSON.stringify(String(query)).replace(FRAMED_UNESCAPED_BREAKS, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const header = framedAnswerHeader(messageId, body);
  const lines = [`${header.line}:`, ...header.texts];
  if (total === 0) {
    lines.push(`No entry matches ${quoted}. The search is literal and ignores case; try a shorter or different word.`);
    return `${lines.join("\n")}\n`;
  }
  const matching = `${framedCount(total)} ${total === 1 ? "entry matches" : "entries match"} ${quoted}`;
  if (matches.length === 0) {
    lines.push(`${matching}, none at --offset ${framedCount(offset)}.`);
    lines.push(...framedNext("From the first", header.messageId, (id) => command("search", id, [["--query", query]])));
    return `${lines.join("\n")}\n`;
  }
  // The last one shown is a whole number too: an offset near the largest one has no page after it.
  const paged = framedWhole(offset) && framedWhole(offset + matches.length);
  lines.push(`${matching}; showing ${paged ? `${offset + 1}-${offset + matches.length}` : AGENT_ROW_UNPRINTABLE}:`);
  let first: string | null = null;
  for (const match of matches) {
    const head = framedEntryHead(match);
    first ??= head.id;
    const hits: unknown = match?.hits;
    lines.push(`${head.label} (${framedCount(hits, 1)} ${hits === 1 ? "hit" : "hits"}):`);
    lines.push(...framedEntryTexts(head.texts, "line", match?.line));
  }
  if (paged && framedWhole(total) && offset + matches.length < total) {
    lines.push(...framedNext("More", header.messageId, (id) => command("search", id, [["--query", query], ...(limit !== AGENT_CONTEXT_SEARCH_DEFAULT_LIMIT && framedWhole(limit, 1) ? [["--limit", limit] as [string, number]] : []), ["--offset", offset + matches.length]])));
  }
  if (first !== null) {
    const entryId = first;
    lines.push(...framedNext("Read one with the entries around it", header.messageId, (id) => command("read", id, [["--around", entryId]])));
  }
  return `${lines.join("\n")}\n`;
}
