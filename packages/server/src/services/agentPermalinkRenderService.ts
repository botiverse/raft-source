import { parseRaftPermalink, replaceOutsideMarkdownCode } from "@botiverse/raft-shared";
import { alias } from "drizzle-orm/pg-core";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { getDb } from "../db/index";
import { channels, messages } from "../db/schema";
import { getLoungeAgentNames } from "./agentLoungeService";
import * as channelService from "./channelService";
import * as serverService from "./serverService";
import { isMessageShortId, messageIdShortPrefixConditions } from "../lib/messageId";
import { getAppPermalinkHostnames } from "../config/appUrl";
import { errorClassOf, safeAddTraceEvent } from "../tracing/semanticTrace";

const CJK_URL_BOUNDARY_PUNCTUATION = "，。、；：！？）》」』】》〉”’（《「『【〈“‘";
const URL_PATTERN = new RegExp(`https?:\\/\\/[^\\s<>"'${CJK_URL_BOUNDARY_PUNCTUATION}]+`, "g");
const TRAILING_PUNCTUATION = /[),.!?;:，。！？；：]+$/;
const FULL_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface MessagePermalinkRow {
  messageId: string;
  channelName: string;
  // `task` (task v2 conversation): no parent message, so no thread-form ref
  // here; the agent-facing `#channel/N` task ref arrives with the agent surface.
  channelType: "channel" | "private" | "joint" | "dm" | "thread" | "task";
  parentMessageId: string | null;
  parentChannelName: string | null;
  parentChannelType: "channel" | "private" | "joint" | "dm" | "thread" | "task" | null;
  /** The message is in an Agent Lounge (or a thread under one): its agent's current name (`lounge:@agent`). */
  loungeAgentName?: string | null;
}

interface ParsedMatch {
  rawUrl: string;
  parsed: NonNullable<ReturnType<typeof parseRaftPermalink>>;
}

export function formatCanonicalAgentMessageRef(row: MessagePermalinkRow): string | null {
  const msgShort = row.messageId.slice(0, 8);

  if (row.channelType === "channel" && row.loungeAgentName) return `lounge:@${row.loungeAgentName} msg=${msgShort}`;
  if (row.channelType === "channel" || row.channelType === "private" || row.channelType === "joint") {
    return `#${row.channelName} msg=${msgShort}`;
  }

  if (row.channelType === "dm") {
    return `dm:@${row.channelName} msg=${msgShort}`;
  }

  if (!row.parentMessageId || !row.parentChannelName || !row.parentChannelType) {
    return null;
  }

  const parentShort = row.parentMessageId.slice(0, 8);
  const threadTarget = row.parentChannelType === "dm"
    ? `dm:@${row.parentChannelName}:${parentShort}`
    : row.parentChannelType === "channel" && row.loungeAgentName
      ? `lounge:@${row.loungeAgentName}:${parentShort}`
      : `#${row.parentChannelName}:${parentShort}`;
  return `${threadTarget} msg=${msgShort}`;
}

function collectParsedMatches(text: string, serverSlug: string): ParsedMatch[] {
  if (!text.includes("http")) return [];

  const allowedHostnames = getAppPermalinkHostnames();
  const matches: ParsedMatch[] = [];
  for (const match of text.matchAll(URL_PATTERN)) {
    const raw = match[0];
    const trailing = raw.match(TRAILING_PUNCTUATION)?.[0] ?? "";
    const candidate = trailing ? raw.slice(0, -trailing.length) : raw;
    const parsed = parseRaftPermalink(candidate, allowedHostnames);
    if (!parsed || parsed.serverSlug !== serverSlug) continue;
    matches.push({ rawUrl: candidate, parsed });
  }
  return matches;
}

function replacePermalinkMatches(text: string, replacements: Map<string, string>): string {
  return text.replace(URL_PATTERN, (match) => {
    const trailing = match.match(TRAILING_PUNCTUATION)?.[0] ?? "";
    const candidate = trailing ? match.slice(0, -trailing.length) : match;
    const rendered = replacements.get(candidate);
    return rendered ? `${rendered}${trailing}` : match;
  });
}

export function replacePermalinksOutsideMarkdownCode(text: string, replacements: Map<string, string>): string {
  if (replacements.size === 0 || !text.includes("http")) return text;

  // Code is decided by the markdown parser (task #762), not by fence regexes.
  return replaceOutsideMarkdownCode(text, (chunk) => replacePermalinkMatches(chunk, replacements));
}

function parsedMatchKey(match: ParsedMatch): string {
  return [
    match.parsed.channelId,
    match.parsed.threadParentMessageId ?? "",
    match.parsed.messageId.toLowerCase(),
  ].join(":");
}

async function resolveShortMessageIdWithinParentChannelThread(
  serverId: string,
  parentChannelId: string,
  shortId: string,
): Promise<string | null> {
  if (!isMessageShortId(shortId)) return null;

  const db = getDb();
  const threadChannels = alias(channels, "thread_channels");
  const parentMessages = alias(messages, "parent_messages");
  const rows = await db
    .select({ messageId: messages.id })
    .from(messages)
    .innerJoin(threadChannels, eq(threadChannels.id, messages.channelId))
    .innerJoin(parentMessages, eq(parentMessages.id, threadChannels.parentMessageId))
    .innerJoin(channels, eq(channels.id, parentMessages.channelId))
    .where(and(
      eq(channels.serverId, serverId),
      isNull(channels.deletedAt),
      eq(parentMessages.channelId, parentChannelId),
      eq(threadChannels.type, "thread"),
      ...messageIdShortPrefixConditions(shortId),
    ))
    .limit(2);
  return rows.length === 1 ? rows[0].messageId : null;
}

async function loadResolvedMessageRefs(serverId: string, matches: ParsedMatch[]): Promise<Map<string, string>> {
  if (matches.length === 0) return new Map();

  const db = getDb();
  const messageIdsByKey = new Map<string, string>();
  const uniqueMatches = new Map<string, ParsedMatch>();
  for (const match of matches) {
    uniqueMatches.set(parsedMatchKey(match), match);
  }

  for (const [key, match] of uniqueMatches) {
    const rawMessageId = match.parsed.messageId.toLowerCase();
    if (FULL_UUID_PATTERN.test(rawMessageId)) {
      messageIdsByKey.set(key, rawMessageId);
      continue;
    }
    if (!isMessageShortId(rawMessageId)) continue;

    // User-facing permalinks often use the 8-character message id prefix.
    // Resolve that prefix inside the permalink's target channel before
    // touching UUID columns; otherwise Postgres rejects the short id as an
    // invalid UUID and the whole send path fails.
    if (!match.parsed.threadParentMessageId) {
      const rows = await db
        .select({ messageId: messages.id })
        .from(messages)
        .innerJoin(channels, eq(channels.id, messages.channelId))
        .where(and(
          eq(channels.serverId, serverId),
          isNull(channels.deletedAt),
          eq(messages.channelId, match.parsed.channelId),
          ...messageIdShortPrefixConditions(rawMessageId),
        ))
        .limit(2);
      if (rows.length === 1) {
        messageIdsByKey.set(key, rows[0].messageId);
      } else if (rows.length === 0) {
        const threadReplyId = await resolveShortMessageIdWithinParentChannelThread(
          serverId,
          match.parsed.channelId,
          rawMessageId,
        );
        if (threadReplyId) {
          messageIdsByKey.set(key, threadReplyId);
        }
      }
    }
  }

  const messageIds = [...new Set(messageIdsByKey.values())];
  if (messageIds.length === 0) return new Map();

  const parentMessages = alias(messages, "parent_messages");
  const parentChannels = alias(channels, "parent_channels");
  const rows = await db
    .select({
      messageId: messages.id,
      channelId: channels.id,
      channelName: channels.name,
      channelType: channels.type,
      parentMessageId: channels.parentMessageId,
      parentChannelId: parentChannels.id,
      parentChannelName: parentChannels.name,
      parentChannelType: parentChannels.type,
    })
    .from(messages)
    .innerJoin(channels, eq(channels.id, messages.channelId))
    .leftJoin(parentMessages, eq(parentMessages.id, channels.parentMessageId))
    .leftJoin(parentChannels, eq(parentChannels.id, parentMessages.channelId))
    .where(
      and(
        eq(channels.serverId, serverId),
        isNull(channels.deletedAt),
        inArray(messages.id, messageIds),
      ),
    );

  const resolved = new Map<string, string>();
  const refsByMessageId = new Map<string, string>();
  // Agent Lounges are named by their agent: one query for every row.
  const loungeAgentNames = await getLoungeAgentNames(rows.flatMap((row) => {
    if (row.channelType === "channel") return [row.channelId];
    return row.parentChannelType === "channel" && row.parentChannelId ? [row.parentChannelId] : [];
  }));
  for (const row of rows) {
    const loungeChannelId = row.channelType === "channel" ? row.channelId : row.parentChannelId;
    const ref = formatCanonicalAgentMessageRef({ ...row, loungeAgentName: loungeChannelId ? loungeAgentNames.get(loungeChannelId) ?? null : null });
    if (ref) refsByMessageId.set(row.messageId, ref);
  }
  for (const [key, messageId] of messageIdsByKey) {
    const ref = refsByMessageId.get(messageId);
    if (ref) resolved.set(key, ref);
  }
  return resolved;
}

/**
 * Permalinks into the server's own projection of a joint channel: the joint's
 * messages are stored once, in its canonical channel (a reply in one of its
 * threads), outside every server, so loadResolvedMessageRefs (pinned to the
 * server's channels) never finds them. Resolved through the server's active
 * projection (channelService resolveChannelAccessMany) and named by it, as
 * the agent addresses that conversation (`#name msg=…`, a reply
 * `#name:<parent> msg=…`), the same rule as the server's other channels; a
 * projection the server no longer has (or another server's) is left raw.
 */
async function loadJointMessageRefs(serverId: string, matches: ParsedMatch[]): Promise<Map<string, string>> {
  const channelIds = [...new Set(matches.map((match) => match.parsed.channelId).filter((id) => FULL_UUID_PATTERN.test(id)))];
  if (channelIds.length === 0) return new Map();
  const access = await channelService.resolveChannelAccessMany({ serverId, channelIds });
  const joints = new Map<string, { canonicalChannelId: string; name: string }>();
  for (const [localId, resolution] of access) {
    if (resolution.kind === "joint") joints.set(localId, { canonicalChannelId: resolution.canonicalChannelId, name: resolution.channel.name });
  }
  if (joints.size === 0) return new Map();

  const db = getDb();
  const threadChannels = alias(channels, "thread_channels");
  const parentMessages = alias(messages, "parent_messages");
  const resolved = new Map<string, string>();
  const uniqueMatches = new Map(matches.map((match) => [parsedMatchKey(match), match]));
  for (const [key, match] of uniqueMatches) {
    const joint = joints.get(match.parsed.channelId);
    if (!joint) continue;
    const rawMessageId = match.parsed.messageId.toLowerCase();
    const full = FULL_UUID_PATTERN.test(rawMessageId);
    // As for the server's own channels: a short id only without a thread parameter.
    if (!full && (!isMessageShortId(rawMessageId) || match.parsed.threadParentMessageId)) continue;
    const rows = await db
      .select({ messageId: messages.id, channelId: messages.channelId, parentMessageId: threadChannels.parentMessageId })
      .from(messages)
      .leftJoin(threadChannels, and(eq(threadChannels.id, messages.channelId), eq(threadChannels.type, "thread"), isNull(threadChannels.deletedAt)))
      .leftJoin(parentMessages, eq(parentMessages.id, threadChannels.parentMessageId))
      .where(and(
        full ? eq(messages.id, rawMessageId) : and(...messageIdShortPrefixConditions(rawMessageId)),
        or(eq(messages.channelId, joint.canonicalChannelId), eq(parentMessages.channelId, joint.canonicalChannelId)),
      ))
      .limit(2);
    if (rows.length !== 1) continue;
    const [row] = rows;
    const msgShort = row!.messageId.slice(0, 8);
    if (row!.channelId === joint.canonicalChannelId) resolved.set(key, `#${joint.name} msg=${msgShort}`);
    else if (row!.parentMessageId) resolved.set(key, `#${joint.name}:${row!.parentMessageId.slice(0, 8)} msg=${msgShort}`);
  }
  return resolved;
}

/** Each permalink's agent-facing ref: the server's own channels' messages, and its joint projections'. */
async function loadMessageRefs(serverId: string, matches: ParsedMatch[]): Promise<Map<string, string>> {
  if (matches.length === 0) return new Map();
  return new Map([...await loadJointMessageRefs(serverId, matches), ...await loadResolvedMessageRefs(serverId, matches)]);
}

async function loadReplacementMap(serverId: string, text: string): Promise<Map<string, string>> {
  const server = await serverService.getServer(serverId);
  if (!server?.slug) return new Map();

  const parsedMatches = collectParsedMatches(text, server.slug);
  if (parsedMatches.length === 0) return new Map();

  const resolvedRefs = await loadMessageRefs(serverId, parsedMatches);

  const replacements = new Map<string, string>();
  for (const match of parsedMatches) {
    const rendered = resolvedRefs.get(parsedMatchKey(match));
    if (rendered) replacements.set(match.rawUrl, rendered);
  }
  return replacements;
}

export async function renderAgentReadablePermalinks(text: string, serverId: string): Promise<string> {
  if (!text.includes("http")) return text;

  let replacements: Map<string, string>;
  try {
    replacements = await loadReplacementMap(serverId, text);
  } catch (err) {
    console.warn("[AgentPermalinkRender] Failed to render permalinks; preserving original content", {
      errorClass: errorClassOf(err),
    });
    // Renders run inside request-scoped trace roots (requestObservability
    // middleware); outside one this is a deliberate no-op.
    safeAddTraceEvent("agent.permalink_render.failed", () => ({
      event_kind: "permalink_render",
      outcome: "error",
      reason: "render_threw",
      error_class: errorClassOf(err),
    }));
    return text;
  }
  if (replacements.size === 0) return text;

  return replacePermalinksOutsideMarkdownCode(text, replacements);
}

export async function renderAgentReadablePermalinksInTexts(
  texts: string[],
  serverId: string,
): Promise<string[]> {
  if (texts.length === 0 || texts.every((text) => !text.includes("http"))) return texts;

  try {
    const server = await serverService.getServer(serverId);
    if (!server?.slug) return texts;

    const parsedMatchesByText = texts.map((text) => collectParsedMatches(text, server.slug));
    const resolvedRefs = await loadMessageRefs(serverId, parsedMatchesByText.flat());

    return texts.map((text, index) => {
      const matches = parsedMatchesByText[index];
      if (matches.length === 0) return text;

      const replacements = new Map<string, string>();
      for (const match of matches) {
        const rendered = resolvedRefs.get(parsedMatchKey(match));
        if (rendered) replacements.set(match.rawUrl, rendered);
      }
      if (replacements.size === 0) return text;

      return replacePermalinksOutsideMarkdownCode(text, replacements);
    });
  } catch (err) {
    console.warn("[AgentPermalinkRender] Failed to render permalink batch; preserving original content", {
      errorClass: errorClassOf(err),
    });
    // See the single-text variant: request-scoped trace event, no-op outside a root.
    safeAddTraceEvent("agent.permalink_render.failed", () => ({
      event_kind: "permalink_render",
      outcome: "error",
      reason: "render_threw",
      error_class: errorClassOf(err),
    }));
    return texts;
  }
}
