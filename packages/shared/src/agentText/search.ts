// Canonical search-result text for agent-facing output (moved verbatim from
// the CLI's commands/message/_format.ts; the CLI wraps this in its axSurface
// registration and pins the bytes with its snapshot tests).

import { AGENT_API_MESSAGE_SEARCH_DEFAULT_LIMIT, AGENT_API_MESSAGE_SEARCH_MAX_LIMIT } from "../agentApiContract";
import { RAFT_HEADER_UNPRINTABLE } from "./attachedFrames";
import { RAFT_DELEGATED_BY_UNRESOLVED, raftDelegatedBySlot, raftOneLineValue } from "./attachedFramesWrite";
import { AGENT_BODY_CONTINUATION_PREFIX, foldAgentOneLineText, replaceAgentLineBreaks, formatAgentExternalSenderText, formatAgentFormerSender, formatAgentPostedByHeaderField, formatAgentTaskCurrentProjection, indentAgentBodyContinuationLines, parseAgentExternalSender, type AgentMessageTaskCurrentProjectionLike } from "../agentMessageText";
import { formatHint, formatHintFlag, RAFT_HINTS, type RaftHintStyle } from "../agentOps/hint";
import { RAFT_MENTION_LEFT_BOUNDARY_PATTERN, RAFT_REF_CHANNEL_NAME_PATTERN, RAFT_REF_USER_NAME_PATTERN } from "../raftRefs";

export interface AgentSearchResultLike {
  id: string;
  seq: number;
  createdAt?: string;
  channelType?: string;
  channelName?: string;
  parentChannelType?: string;
  parentChannelName?: string;
  /** In an Agent Lounge (or a thread under one): its agent's current name. */
  loungeAgentName?: string | null;
  senderName?: string;
  /** The author is not a Raft account (shared AgentExternalSender); `Sender:` then reads `slack:"Cindy Z"`. */
  external_sender?: unknown;
  senderType?: string;
  /** `true`: the Server says the sender's name is not a live account's own name: `Sender:` reads the fixed word of formatAgentFormerSender, never the name. */
  senderNoCurrentHandle?: boolean;
  sender_no_current_handle?: boolean;
  /** RFC 077: an assistant sent this for its owner (the sender); shown as on message lines. Not shown for one the Server marks `no_current_handle`. */
  delegated_by?: { name: string; no_current_handle?: boolean } | null;
  /** Raft voice calls: posted in the sender agent's name by something else (`voice_call`). */
  posted_by?: string | null;
  content?: string;
  snippet?: string;
  threadId?: string;
  taskStatus?: string | null;
  taskNumber?: number | null;
  taskCurrentProjection?: AgentMessageTaskCurrentProjectionLike | null;
  [key: string]: unknown;
}

export interface AgentSearchData {
  results?: AgentSearchResultLike[];
  /** Required by the contract; optional here because an older Server can omit it (third state: unknown). */
  hasMore?: boolean;
  /** The search stopped at its scan budget before the page filled: not all the matches. */
  incomplete?: boolean;
  /** Pass back as the cursor to continue (recent-sort text search, or a text-free search in a channel). */
  nextCursor?: string;
  nextOffset?: number;
  /** incomplete only: the oldest message time searched. */
  searchedThrough?: string;
  /** incomplete only: how many messages were read before the search stopped. */
  searchedMessages?: number;
  /** No message matched every word; matching any word was skipped (too many match). */
  relaxedSkipped?: "too_broad";
  /** The plan's history window hid matches; historyLimitMessage says how many. */
  historyLimited?: boolean;
  historyLimitMessage?: string;
  /** How many matches the window hid (up to 100; capped past it). */
  olderHidden?: { count: number; capped: boolean };
  /** Relevance only: too many matches to rank, so the results are newest first. */
  relevanceFallback?: "too_broad";
}

/** The line a search carries when the plan's history window hid matches (task #proj-commercial:#24, F). */
function searchHistoryLimitLine(data: AgentSearchData): string | null {
  if (data.historyLimited !== true) return null;
  return data.historyLimitMessage?.trim() || "Older matches are hidden by this plan's message history limit, so don't say nothing older exists.";
}

/** The caller's own filters, repeated in the continue command. */
export interface AgentSearchContinueFilters {
  target?: string;
  sender?: string;
  after?: string;
  before?: string;
}

/** Local wall-clock rendering with offset, as the CLI prints search hit times. */
export function formatLocalTimeWithOffset(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  const offsetMinutes = -d.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absOffset = Math.abs(offsetMinutes);
  const offset = `${sign}${pad(Math.floor(absOffset / 60))}:${pad(absOffset % 60)}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${offset}`;
}

function renderSearchSource(result: AgentSearchResultLike): string {
  if (result.channelType === "thread") {
    const shortId = typeof result.channelName === "string" && result.channelName.startsWith("thread-")
      ? result.channelName.slice(7)
      : (typeof result.threadId === "string" && result.threadId ? result.threadId.slice(0, 8) : result.channelName);
    if (result.parentChannelType === "dm") {
      return `dm:${neutralizeAgentRaftRefLiterals(result.parentChannelName ?? "unknown")}:${shortId}`;
    }
    if (result.loungeAgentName) return `lounge:${neutralizeAgentRaftRefLiterals(result.loungeAgentName)}:${shortId}`;
    return `thread:${neutralizeAgentRaftRefLiterals(result.parentChannelName ?? "unknown")}:${shortId}`;
  }
  if (result.channelType === "dm") {
    return `dm:${neutralizeAgentRaftRefLiterals(result.channelName ?? "unknown")}`;
  }
  if (result.loungeAgentName) return `lounge:${neutralizeAgentRaftRefLiterals(result.loungeAgentName)}`;
  return `channel:${neutralizeAgentRaftRefLiterals(result.channelName ?? "unknown")}`;
}

const PREVIEW_BEFORE_CHARS = 80;
const PREVIEW_AFTER_CHARS = 120;
const PREVIEW_FALLBACK_CHARS = PREVIEW_BEFORE_CHARS + PREVIEW_AFTER_CHARS;

export interface SearchMatchRange {
  start: number;
  end: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findSearchMatch(content: string, query: string): SearchMatchRange | null {
  const normalizedQuery = query.trim();
  if (!normalizedQuery) return null;

  const exactIndex = content.toLowerCase().indexOf(normalizedQuery.toLowerCase());
  if (exactIndex >= 0) {
    return { start: exactIndex, end: exactIndex + normalizedQuery.length };
  }

  const terms = normalizedQuery.match(/"([^"]+)"|\S+/g) ?? [];
  for (const rawTerm of terms) {
    const term = rawTerm.replace(/^"|"$/g, "").trim();
    if (!term) continue;
    const match = new RegExp(escapeRegExp(term), "i").exec(content);
    if (match?.index !== undefined) {
      return { start: match.index, end: match.index + match[0].length };
    }
  }

  return null;
}

// The ref grammar of raftRefs.ts (Unicode letters and digits), so `@庄天翼`,
// `#频道` and `dm:@庄天翼` are neutralised like ASCII refs. A handle starts
// with a letter or digit and a channel with a letter, as before: `#5` and
// `@_x` stay text.
const USER_NAME = String.raw`(?=[\p{L}\p{N}])${RAFT_REF_USER_NAME_PATTERN}`;
const CHANNEL_NAME = String.raw`(?=\p{L})${RAFT_REF_CHANNEL_NAME_PATTERN}`;
// Not RAFT_REF_DM_PEER_PATTERN: that is ASCII (`\w`), so `dm:@庄天翼` is no DM
// ref, but its `@庄天翼` is a live mention (createRaftUserRefRegex), so the
// whole peer is neutralised with the user-name grammar.
const DM_PEER = String.raw`${USER_NAME}(?:~(?:agent|human))?`;
// `\b` sits before the ASCII `dm` / `task`, so a non-ASCII character before
// them still counts as a boundary (more is neutralised, never less).
// Before `@` / `#`: the left boundary of the live mention grammar
// (createRaftUserRefRegex), so everything it would route is neutralised:
// `a,@x`, `**@x**`, `cc:@x`, `/@x`, `<@x>`, `，@庄天翼`. A letter or digit
// before `@` is no mention (`a@b.com`, `草案@庄天翼`) and is left as it is.
const REF_PREFIX = RAFT_MENTION_LEFT_BOUNDARY_PATTERN;
// Global: `replace` and `matchAll` each start from 0 (matchAll on a copy).
const DM_REF_RE = new RegExp(String.raw`\bdm:@(${DM_PEER})`, "gu");
const TASK_REF_RE = new RegExp(String.raw`\btask #([0-9]+)\b`, "gu");
const USER_REF_RE = new RegExp(String.raw`${REF_PREFIX}@(${USER_NAME})`, "gu");
const CHANNEL_REF_RE = new RegExp(String.raw`${REF_PREFIX}#(${CHANNEL_NAME})`, "gu");

function* findRaftRefLiteralRanges(content: string): Generator<SearchMatchRange> {
  for (const re of [DM_REF_RE, TASK_REF_RE]) {
    for (const match of content.matchAll(re)) {
      if (match.index !== undefined) yield { start: match.index, end: match.index + match[0].length };
    }
  }
  for (const re of [USER_REF_RE, CHANNEL_REF_RE]) {
    for (const match of content.matchAll(re)) {
      if (match.index === undefined) continue;
      const prefix = match[1] ?? "";
      yield { start: match.index + prefix.length, end: match.index + match[0].length };
    }
  }
}

/** Widen a match to the whole `@handle` / `#channel` / `dm:@peer` / `task #N` literal it touches, so it is neutralised whole. */
export function expandSearchMatchToRefLiteral(content: string, match: SearchMatchRange): SearchMatchRange {
  // Every literal it touches, not only the first found: a match across `@a in dm:@b` covers both.
  let { start, end } = match;
  for (const refRange of findRaftRefLiteralRanges(content)) {
    if (match.start < refRange.end && match.end > refRange.start) {
      start = Math.min(start, refRange.start);
      end = Math.max(end, refRange.end);
    }
  }
  return { start, end };
}

function trimPreviewWindow(content: string, start: number, end: number): { start: number; end: number } {
  let trimmedStart = start;
  let trimmedEnd = end;
  while (trimmedStart > 0 && /\s/.test(content[trimmedStart] ?? "")) trimmedStart += 1;
  while (trimmedEnd < content.length && /\s/.test(content[trimmedEnd - 1] ?? "")) trimmedEnd -= 1;
  return {
    start: Math.max(0, Math.min(trimmedStart, content.length)),
    end: Math.max(0, Math.min(trimmedEnd, content.length)),
  };
}

function escapeSearchComponentLiterals(text: string): string {
  return text.replace(/<\/?(?:result|preview|match)\b[^>]*>|<omit\s*\/>/gi, (tag) => tag
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;"));
}

/** Neutralise `@handle`, `#channel`, `dm:@peer`, and `task #N` literals so quoted text cannot route attention. */
export function neutralizeAgentRaftRefLiterals(text: string): string {
  return text
    .replace(DM_REF_RE, "dm:user:$1")
    .replace(TASK_REF_RE, "task:$1")
    .replace(USER_REF_RE, (_ref, prefix: string, name: string) => `${inertPrefix(prefix)}user:${name}`)
    .replace(CHANNEL_REF_RE, (_ref, prefix: string, name: string) => `${inertPrefix(prefix)}channel:${name}`);
}

// `@@x` or `@#x`: the `@` before the ref would start a live `@user` /
// `@channel` once the ref is rewritten, so a space keeps it apart (`#` too).
function inertPrefix(prefix: string): string {
  return prefix === "@" || prefix === "#" ? `${prefix} ` : prefix;
}

export function renderAgentSearchPreviewText(text: string): string {
  return neutralizeAgentRaftRefLiterals(escapeSearchComponentLiterals(text));
}

function renderSearchPreview(content: string, query: string): string {
  const foundMatch = findSearchMatch(content, query);
  const match = foundMatch ? expandSearchMatchToRefLiteral(content, foundMatch) : null;

  let start = 0;
  let end = Math.min(content.length, PREVIEW_FALLBACK_CHARS);
  if (match) {
    start = Math.max(0, match.start - PREVIEW_BEFORE_CHARS);
    end = Math.min(content.length, match.end + PREVIEW_AFTER_CHARS);
  }
  ({ start, end } = trimPreviewWindow(content, start, end));

  const leadingOmit = start > 0 ? "<omit />" : "";
  const trailingOmit = end < content.length ? "<omit />" : "";

  if (!match || match.end <= start || match.start >= end) {
    return `${leadingOmit}${renderAgentSearchPreviewText(content.slice(start, end))}${trailingOmit}`;
  }

  const before = content.slice(start, match.start);
  const matched = content.slice(match.start, match.end);
  const after = content.slice(match.end, end);
  return [
    leadingOmit,
    renderAgentSearchPreviewText(before),
    "<match>",
    renderAgentSearchPreviewText(matched),
    "</match>",
    renderAgentSearchPreviewText(after),
    trailingOmit,
  ].join("");
}

/** Search results with <match>/<omit /> preview markup. */
export function formatAgentSearchResults(
  query: string,
  data: AgentSearchData,
  offset?: number,
  sort?: string,
  limit?: number,
  style: RaftHintStyle = "cli",
  filters: AgentSearchContinueFilters = {},
): string {
  // The query is said back in the heading and in the command that continues the search: on one line, whoever calls.
  const trimmedQuery = replaceAgentLineBreaks(query, " ").trim();
  // Flags named in this prose are the operation's argument names in the tool form.
  const flag = (name: string) => formatHintFlag(name, name, style);
  const oldestShown = data.results?.length ? data.results[data.results.length - 1]?.createdAt : undefined;
  // The server's cursor continues this exact search; the command carries it once, at the end.
  // Without a query the cursor continues a channel's text-free search, so it needs the channel.
  const continueCommand = data.nextCursor && (trimmedQuery || filters.target) && (data.incomplete === true || data.hasMore === true)
    ? formatHint(RAFT_HINTS.messageSearch({ query: trimmedQuery, ...filters, limit, cursor: data.nextCursor }), style)
    : null;
  const narrowFlags = [
    ...(filters.target ? [] : [style === "cli" ? `${flag("target")} '#<channel>'` : flag("target")]),
    ...(filters.sender ? [] : [style === "cli" ? `${flag("sender")} <handle>` : flag("sender")]),
  ];
  const continueLines = !continueCommand
    ? []
    : data.incomplete === true
      ? [
        `Next (search older messages): ${continueCommand}`,
        ...(narrowFlags.length ? [`Or narrow the search: add ${narrowFlags.join(" or ")}.`] : []),
      ]
      : [`Next page: ${continueCommand}`];
  const nextPageHint = continueCommand
    ? "the Next page command below continues exactly after this page"
    : data.nextOffset !== undefined
    ? `page with ${flag("offset")} ${data.nextOffset}`
    : sort === "recent" && oldestShown
    ? `page with ${flag("before")} ${oldestShown} (pages OLDER only; NOT a complete traversal: stored times `
      + `are microsecond but this key is millisecond, so rows inside the boundary millisecond can be `
      + `skipped, and a full page sharing one timestamp can repeat indefinitely; copy the key verbatim)`
    : `page with ${flag("offset")} ${(offset ?? 0) + (data.results?.length ?? 0)}`;
  const effectiveLimit = Math.min(limit ?? AGENT_API_MESSAGE_SEARCH_DEFAULT_LIMIT, AGENT_API_MESSAGE_SEARCH_MAX_LIMIT);
  const countEqualsLimit = (data.results?.length ?? 0) === effectiveLimit;
  const limitSource = limit === undefined
    ? `the server default of ${effectiveLimit}`
    : limit > AGENT_API_MESSAGE_SEARCH_MAX_LIMIT
      ? `the server cap of ${effectiveLimit} (your ${flag("limit")} ${limit} was clamped)`
      : `the ${flag("limit")} ${effectiveLimit} that was requested`;
  const atCapRemedy = effectiveLimit < AGENT_API_MESSAGE_SEARCH_MAX_LIMIT
    ? `re-run with a higher ${flag("limit")} to tell the two apart`
    : `this is already the server's maximum page, so completeness CANNOT be determined from this `
      + `result: a higher ${flag("limit")} is clamped back to ${effectiveLimit} and paging will not reveal it; `
      + `narrow the query (add ${flag("sender")}, ${flag("target")}, ${flag("after")} or ${flag("before")}) until fewer than `
      + `${effectiveLimit} results match`;
  const searchedBack = data.searchedThrough ? `back to ${formatLocalTimeWithOffset(data.searchedThrough)}` : "";
  const searchedCount = typeof data.searchedMessages === "number" && data.searchedMessages > 0
    ? `stopped after reading ${data.searchedMessages.toLocaleString("en-US")} messages`
    : "";
  const searchedScope = [searchedCount, searchedBack].filter(Boolean).join(", ");
  const truncation = data.incomplete === true
    ? `incomplete=true · ${searchedScope ? `${searchedScope}; ` : ""}`
      + `older messages were not searched, so these are NOT all the matches`
    : data.hasMore === true
    ? `truncated=true · more results exist${continueCommand ? "; " : ", "}${nextPageHint}`
    : data.hasMore === false
      ? countEqualsLimit
        ? `truncated=unknown · server reported hasMore=false, but this page returned exactly `
          + `${limitSource}, which is also what a capped page returns; ${atCapRemedy}`
        : "truncated=false"
      : "truncated=unknown · server did not report hasMore";
  const historyLimitLine = searchHistoryLimitLine(data);
  if (!data.results || data.results.length === 0) {
    const empty = data.incomplete === true
      ? [
        `Search incomplete: no matches in the messages searched so far${searchedScope ? ` (${searchedScope})` : ""}. `
          + "Older messages were not searched, so this does NOT mean no message matches. (incomplete=true)",
        ...continueLines,
      ].join("\n")
      : data.hasMore === true
      ? [`No matches on this page. (${truncation})`, ...continueLines].join("\n")
      : data.relaxedSkipped === "too_broad"
      ? [
        "No message contains all of these words. Matching any one of them was skipped: too many messages "
          + "contain some of these words to rank them, so this does NOT mean no message matches. (relaxedSkipped=too_broad)",
        `Next: search for fewer, more specific words${narrowFlags.length ? `, or add ${narrowFlags.join(" or ")}` : ""}.`,
      ].join("\n")
      : `No search results. (${truncation})`;
    return historyLimitLine ? `${empty}\n${historyLimitLine}` : empty;
  }

  const formatted = data.results.map((result) => {
    const ref = `msg:${result.id}`;
    const content = result.content ?? result.snippet ?? "";
    // An author that is not a Raft account reads `slack:"Cindy Z"`, from the structured field only.
    const externalSender = parseAgentExternalSender(result.external_sender);
    // A sender the Server marks as not a live account reads as the fixed word: its stored name is no one's now.
    const former = formatAgentFormerSender(result.senderNoCurrentHandle === true || result.sender_no_current_handle === true, result.senderType);
    const sender = neutralizeAgentRaftRefLiterals(externalSender
      ? formatAgentExternalSenderText(externalSender)
      : former ?? foldAgentOneLineText(result.senderName ?? "unknown"));
    const senderType = result.senderType ? ` (${result.senderType})` : "";
    // A handle or `?`, as in a message header (raftDelegatedBySlot): a name with a space in it would add fields of its own to this line.
    const delegatedBy = raftDelegatedBySlot(result.delegated_by?.name, result.delegated_by?.no_current_handle)[0];
    // An assistant that is not a live account: `delegated_by=<unresolved>`, the name printed nowhere.
    const delegatedHandle = result.delegated_by?.no_current_handle === true ? RAFT_DELEGATED_BY_UNRESOLVED : `@${neutralizeAgentRaftRefLiterals(result.delegated_by?.name ?? "")}`;
    const delegated = delegatedBy ? ` delegated_by=${delegatedBy.legal ? delegatedHandle : RAFT_HEADER_UNPRINTABLE}` : "";
    const postedBy = formatAgentPostedByHeaderField(result.posted_by);
    const taskProjection = formatAgentTaskCurrentProjection(result.taskCurrentProjection, result.taskNumber, renderAgentSearchPreviewText, "below").trimStart();
    return [
      `<result ref="${ref}">`,
      // The source holds a channel's name as the Server stores it: one with a line break is `?` (raftOneLineValue).
      `Source: ${raftOneLineValue(renderSearchSource(result))}`,
      `Sender: ${sender}${senderType}${delegated}${postedBy}`,
      `Time: ${result.createdAt ? formatLocalTimeWithOffset(result.createdAt) : "-"}`,
      ...(taskProjection ? [taskProjection] : []),
      "",
      "<preview>",
      // Every preview line is quoted: a message's first line may itself look like a header.
      `${AGENT_BODY_CONTINUATION_PREFIX}${indentAgentBodyContinuationLines(renderSearchPreview(content, trimmedQuery))}`,
      "</preview>",
      "</result>",
    ].join("\n");
  }).join("\n\n");

  const resultLabel = data.results.length === 1 ? "result" : "results";
  const count = `${data.results.length} ${resultLabel} · ${truncation}`;
  return ([
    trimmedQuery
      ? `Search results for: "${trimmedQuery}" (${count})`
      : `Filtered message results (${count})`,
    ...(historyLimitLine ? [historyLimitLine] : []),
    ...(data.relevanceFallback === "too_broad"
      ? [
        "Sorted newest first, NOT by relevance: too many messages match these words to rank them. "
          + `For the most relevant matches, search for more specific words${narrowFlags.length ? `, or add ${narrowFlags.join(" or ")}` : ""}. (relevanceFallback=too_broad)`,
      ]
      : []),
    "",
    formatted,
    "",
    "If a result may be relevant but its preview is not enough, read the surrounding context for that result before answering.",
    ...continueLines,
  ].join("\n"));
}
