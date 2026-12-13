
import {
  createRaftBareTaskRefRegex,
  createRaftChannelRefRegex,
  createRaftChannelTaskRefRegex,
  createRaftChannelThreadRefRegex,
  createRaftDmRefRegex,
  createRaftDmTaskRefRegex,
  createRaftDmThreadRefRegex,
  createRaftLoungeRefRegex,
  createRaftLoungeTaskRefRegex,
  createRaftLoungeThreadRefRegex,
  createRaftMalformedDmKindRefRegex,
  createRaftMalformedLoungeRefRegex,
  createRaftMessageRefRegex,
  createRaftStructuredUserRefRegex,
  createRaftUserRefRegex,
  formatRaftRefTarget,
  parseRaftRefTarget,
  resolveRaftMentionHandle,
} from "@botiverse/raft-shared";
import type { RaftRefTarget } from "@botiverse/raft-shared";
import type { Channel } from "../../store/channelStore";
import type { Agent } from "../../store/agentStore";

import type { Task } from "../../store/taskStore";
import {
  highlightSearchHitInTree,
  highlightThreadSearchInTree,
} from "./threadSearch";
import {
  messageTokenNode,
  plainTextOf,
  replaceLinksInTree,
  replaceSourceSpansInTree,
  replaceTokensInTree,
} from "./remarkMessageTokens";
import type { SourceSpanToken, TextTokenMatcher } from "./remarkMessageTokens";
import type { ExternalMentionSpan } from "./externalMentionSpans";
import { repairGeneratedMarkdown, unwrapDmKindStrikethrough } from "./repairGeneratedMarkdown";
import type { Root as MdastRoot } from "mdast";
import type { VFile } from "vfile";
import { findDmByPeer, taskRefKey } from "../../utils/refTarget";
import { findLoungeByAgentName } from "../../utils/loungeRef";
import type { LoungeRefAgent, ResolvedLounge } from "../../utils/loungeRef";
import { createLoungeMessageRefRegex } from "../../utils/messageReferencePatterns";
import { mentionVisibleLabel } from "./mentionLabel";
import { messageMarkdownSlotMatcher, writeMessageMarkdownSlotsAsText } from "./messageMarkdownSlots";
import type { MessageMarkdownSlots } from "./messageMarkdownSlots";
import { channelRefText } from "../../utils/channelSigil";

export function getRaftRefProp(node: { properties?: Record<string, unknown> } | undefined, prop: string): string | undefined {
  const value = node?.properties?.[prop] ?? node?.properties?.[`data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`];
  return typeof value === "string" ? value : undefined;
}

/** A name a message body may mention, and who it is. */
export interface MentionEntry {
  displayName: string;
  /** `external` = linked provider member — never linkable, renders as text. */
  type: "agent" | "user" | "external";
  id: string;
  agent?: Agent;
}

const mentionIdentityMapCache = new WeakMap<Map<string, MentionEntry>, Map<string, MentionEntry>>();

function buildMentionIdentityMap(mentionMap: Map<string, MentionEntry>): Map<string, MentionEntry> {
  const cached = mentionIdentityMapCache.get(mentionMap);
  if (cached) return cached;
  const map = new Map<string, MentionEntry>();
  for (const entry of mentionMap.values()) {
    map.set(`${entry.type}:${entry.id}`, entry);
  }
  mentionIdentityMapCache.set(mentionMap, map);
  return map;
}

// `<computer:…>` / `<app:…>` belonged to the dropped composer resource refs
// (composer_resource_references_v0). Such text, well-formed or not, reads as
// exactly what was typed: never a link, chip or mention.
export function isRetiredResourceRef(target: string): boolean {
  return /^\s*(?:computer|app):/i.test(target);
}

/** `#` is markup, not translatable copy. */
export function taskNumberSigil(taskNumber: number): string {
  return `#${taskNumber}`;
}

/** What the message refs plugin reads (MessageMarkdownBody's inputs). */
export interface MessageRefsPluginOptions {
  channels: Channel[];
  mentionMap: Map<string, MentionEntry>;
  structuredMentionMap: Map<string, MentionEntry>;
  taskContextChannelId?: string;
  taskByChannelNumber?: ReadonlyMap<string, Task>;
  resolveTaskRefChannelId: (ref: { channelName?: string; peerName?: string; loungeAgentName?: string }) => string | null;
  /** The agents a `lounge:@<agent>` ref may name (useLoungeRefAgents); absent: no Lounge ref resolves. */
  loungeAgents?: readonly LoungeRefAgent[];
  localTaskRefLabel: (target: RaftRefTarget & { kind: "task" }) => string;
  threadRefAuthorityUnavailable: boolean;
  refAuthorityServerSlug?: string;
  currentServerSlug?: string;
  threadSearchHighlightQuery?: string;
  markedSearchHitQuery?: string;
  /** Structured inline parts the caller draws (messageMarkdownSlots). */
  slots?: MessageMarkdownSlots;
  /**
   * Where a Slack-bridged body names a Slack member picked in Slack
   * (externalMentionSpans.ts), as offsets into the text drawn. Only for the
   * message's own body: any other text (a translation, a hand-off reason)
   * has none.
   */
  externalMentionSpans?: readonly ExternalMentionSpan[];
}

/**
 * Task #762: every ref below is recognised on the parsed markdown tree
 * (remarkMessageTokens), so code, links and escapes are skipped by the
 * parser itself. Matchers run in this order; each sees only the text the
 * earlier ones left alone, which is the precedence the old placeholders
 * enforced (thread refs before mentions, `dm:@peer` before `@peer`).
 * A caller's slots come first: their placeholders are never part of a ref.
 */
export function createMessageRefsPlugin({
  channels, mentionMap, structuredMentionMap, taskContextChannelId, taskByChannelNumber,
  resolveTaskRefChannelId, localTaskRefLabel, threadRefAuthorityUnavailable,
  refAuthorityServerSlug, currentServerSlug, threadSearchHighlightQuery, markedSearchHitQuery, slots,
  loungeAgents, externalMentionSpans,
}: MessageRefsPluginOptions) {
  const channelNameSet = new Set(channels.map((c) => c.name.toLowerCase()));
  const crossServerAuthority = !!refAuthorityServerSlug
    && !!currentServerSlug
    && refAuthorityServerSlug !== currentServerSlug;
  let mentionIdentityMap: Map<string, MentionEntry> | null = null;
  const resolveMentionByIdentity = (type: "agent" | "user" | "external", id: string) => {
    mentionIdentityMap ??= buildMentionIdentityMap(mentionMap);
    return mentionIdentityMap.get(`${type}:${id}`);
  };
  const plain = (text: string) => messageTokenNode("span", text);
  const raftRefAnchor = (target: RaftRefTarget, label: string, labelled = false) =>
    messageTokenNode("a", label, {
      dataRaftRefKind: target.kind,
      dataRaftRefTarget: formatRaftRefTarget(target),
      ...(labelled ? { dataRaftRefLabelled: "true" } : {}),
    });
  // An agent's name is per server: a Lounge ref by another server's author
  // names nothing here.
  const findLounge = (agentName: string) =>
    crossServerAuthority ? null : resolveLoungeRef(loungeAgents, channels, agentName);
  // A Lounge ref that names no Lounge here (unknown or renamed agent, or a
  // task in a Lounge the reader's stores don't hold) claims its whole token as the text written, as an unknown
  // `dm:@peer` does, so the mention matcher never chips `@agent` out of it.
  const loungeRef = (text: string, target: RaftRefTarget, agentName: string, inThread: boolean) => {
    if (inThread && threadRefAuthorityUnavailable) return plain(text);
    const lounge = findLounge(agentName);
    // A task needs its Lounge's id to be found; a Lounge not known yet is found when followed.
    if (!lounge || (target.kind === "task" && !lounge.channelId)) return plain(text);
    return raftRefAnchor(target, text);
  };
  const mentionAnchor = (name: string, entry: MentionEntry) => {
    const resolvedMention = resolveMentionByIdentity(entry.type, entry.id);
    const visibleLabel = mentionVisibleLabel(name, resolvedMention?.displayName);
    return messageTokenNode("a", visibleLabel, {
      dataMention: name,
      dataMentionType: entry.type,
      dataMentionId: entry.id,
    });
  };

  // A Slack member picked in Slack: a chip at the exact place the bridge
  // wrote the member's label, matched by position (never by its text, which
  // anyone can type) and never through the `@` grammar. It opens the Slack
  // member's profile (an `external` mention), never a Raft one.
  const externalMentionSpanTokens: SourceSpanToken[] = (externalMentionSpans ?? []).map((span) => ({
    start: span.start,
    end: span.end,
    source: span.label,
    replace: (visibleText) => messageTokenNode("a", visibleText, {
      dataMention: span.label,
      dataMentionType: "external",
      dataMentionId: span.id,
    }),
  }));

  const matchers: TextTokenMatcher[] = [
    ...(slots ? [messageMarkdownSlotMatcher(slots)] : []),
    // `<target>` refs. `\<target>` is the escape: it stays literal text and
    // no later matcher may claim part of it.
    {
      pattern: /<([^<>\n]+)>/g,
      replace: (match, { escaped, inQuote }) => {
        if (isRetiredResourceRef(match[1])) return plain(match[0]);
        const target = parseRaftRefTarget(match[1]);
        if (!target) return false;
        if (escaped || (inQuote && target.kind === "user")) return plain(match[0]);
        return raftRefAnchor(target, formatRaftRefTarget(target));
      },
    },
    {
      pattern: createRaftMessageRefRegex(),
      replace: (match) => {
        const [, channelName, threadParentShortId, messageId] = match;
        const target = parseRaftRefTarget(
          `${channelRefText(channelName, threadParentShortId)} msg=${messageId}`,
        );
        return target ? raftRefAnchor(target, formatRaftRefTarget(target)) : false;
      },
    },
    // Lounge refs (`lounge:@agent`, its message, task and thread) run before
    // `dm:@peer`, mentions and bare `#N`, each of which would claim a part.
    {
      pattern: createLoungeMessageRefRegex(),
      replace: (match) => {
        const [text, agentName, threadParentShortId, messageId] = match;
        const target: RaftRefTarget = { kind: "lounge-message", agentName, messageId, threadParentShortId: threadParentShortId ?? null };
        return loungeRef(text, target, agentName, !!threadParentShortId);
      },
    },
    {
      pattern: createRaftLoungeTaskRefRegex(),
      replace: (match) => {
        const [text, agentName, taskNumber] = match;
        return loungeRef(text, { kind: "task", loungeAgentName: agentName, taskNumber: Number(taskNumber) }, agentName, false);
      },
    },
    {
      pattern: createRaftLoungeThreadRefRegex(),
      replace: (match) => {
        const [text, agentName, threadShortId] = match;
        return loungeRef(text, { kind: "lounge-thread", agentName, threadShortId }, agentName, true);
      },
    },
    {
      pattern: createRaftLoungeRefRegex(),
      replace: (match) => {
        const [text, agentName] = match;
        return loungeRef(text, { kind: "lounge", agentName }, agentName, false);
      },
    },
    // `lounge:@ops.x`, `lounge:@ops~agent`: no Lounge ref, and not `@ops` either.
    { pattern: createRaftMalformedLoungeRefRegex(), replace: (match) => plain(match[0]) },
    // Thread refs MUST run before the mention matchers: `dm:@peer(:shortId)?`
    // contains `@peer`, and letting mentions claim it first breaks the ref
    // into `dm:` + mention chip (+ `:shortId`) — the production regression
    // where `dm:@artin:1f1def75` stopped being clickable.
    {
      pattern: createRaftChannelThreadRefRegex(),
      replace: (match) => {
        const [text, chanName, shortId] = match;
        if (threadRefAuthorityUnavailable) return plain(text);
        if (!channelNameSet.has(chanName.toLowerCase()) && !crossServerAuthority) return false;
        const chan = channels.find((c) => c.name.toLowerCase() === chanName.toLowerCase() && (c.type === "channel" || c.type === "private" || c.type === "joint"));
        return messageTokenNode("a", channelRefText(chanName, shortId), {
          dataThreadRef: shortId,
          dataThreadParent: crossServerAuthority ? "" : chan?.id || "",
          dataThreadParentName: chanName,
        });
      },
    },
    {
      pattern: createRaftDmThreadRefRegex(),
      replace: (match) => {
        const [text, peerName, shortId] = match;
        if (threadRefAuthorityUnavailable) return plain(text);
        const dm = findDmByPeer(channels, peerName);
        // Unresolvable refs must read identically to the source — claim the
        // whole token as plain text instead of letting the mention matcher
        // chip `@peer` out of it.
        if (!dm && !crossServerAuthority) return plain(text);
        return messageTokenNode("a", `dm:@${peerName}:${shortId}`, {
          dataThreadRef: shortId,
          dataThreadParent: crossServerAuthority ? "" : dm?.id || "",
          dataThreadParentName: crossServerAuthority ? peerName : dm?.name || peerName,
          dataThreadParentType: "dm",
        });
      },
    },
    // Task refs qualified by their conversation (`#proj:#7`, `dm:@peer:#7`)
    // run before `dm:@peer`, mentions, bare `#N` and `#channel`, which
    // would otherwise split them (`#proj` link + `/7`). A channel the
    // reader cannot see claims the token as plain text.
    {
      pattern: createRaftChannelTaskRefRegex(),
      replace: (match) => {
        const [text, channelName, taskNumber] = match;
        const target = { kind: "task" as const, channelName, taskNumber: Number(taskNumber) };
        if (!resolveTaskRefChannelId(target)) return plain(text);
        return raftRefAnchor(target, localTaskRefLabel(target));
      },
    },
    {
      pattern: createRaftDmTaskRefRegex(),
      replace: (match) => {
        const [text, peerName, taskNumber] = match;
        const target: RaftRefTarget = { kind: "task", peerName, taskNumber: Number(taskNumber) };
        if (!resolveTaskRefChannelId(target)) return plain(text);
        return raftRefAnchor(target, text);
      },
    },
    // Bare `dm:@peer` refs: claim the whole token (same preemption rule) and
    // render through the raft-ref anchor path, which navigates to the DM.
    {
      pattern: createRaftDmRefRegex(),
      replace: (match) => {
        const [text, peerName] = match;
        if (!findDmByPeer(channels, peerName)) return plain(text);
        return raftRefAnchor({ kind: "dm", peerName }, text);
      },
    },
    // `dm:@name~bot` (unknown peer kind) is not a ref: keep it plain text so
    // neither `dm:@name` nor the mention matcher turns it into another target.
    { pattern: createRaftMalformedDmKindRefRegex(), replace: (match) => plain(match[0]) },
    // A selected mention is an identity-backed entity, not a fresh username
    // guess. Keep it mentionable after left-boundary edits such as
    // `草案@Mona` and before CJK suffixes such as `@Mona的`; a Latin right
    // boundary still prevents a stale `@Mona` entity from claiming `@Monica`.
    ...[...structuredMentionMap].flatMap(([name, entry]): TextTokenMatcher[] => {
      const pattern = createRaftStructuredUserRefRegex(name);
      return pattern ? [{ pattern, replace: (_match, { inQuote }) => !inQuote && mentionAnchor(name, entry) }] : [];
    }),
    // Free text still uses the conservative grammar so emails/package-like
    // strings never become notifications merely because a directory name
    // happens to match.
    {
      pattern: createRaftUserRefRegex(),
      replace: (match, { inQuote }) => {
        // A quoted `@name` is someone else's words, not a mention.
        if (inQuote) return false;
        const [, prefix, token] = match;
        const resolved = resolveRaftMentionHandle(
          token,
          (name) => structuredMentionMap.has(name) || mentionMap.has(name),
        );
        if (!resolved) return false; // Not a known name — keep as plain text
        const entry = structuredMentionMap.get(resolved.handle) ?? mentionMap.get(resolved.handle);
        if (!entry) return false;
        return [
          { type: "text", value: prefix },
          mentionAnchor(resolved.handle, entry),
          { type: "text", value: resolved.suffix },
        ];
      },
    },
    // "task #205" always links; bare "#205" only if it's a known task of
    // the conversation being read (the channel the click resolves in).
    {
      pattern: createRaftBareTaskRefRegex(),
      replace: (match) => {
        const [, prefix, taskKeyword, taskNumber] = match;
        // A text read in no conversation (an Artifact comment) has no task a bare number names.
        if (!taskContextChannelId) return false;
        if (
          !taskKeyword
          && !(taskContextChannelId && taskByChannelNumber?.has(taskRefKey(taskContextChannelId, Number(taskNumber))))
        ) return false;
        return [
          { type: "text", value: `${prefix}${taskKeyword ?? ""}` },
          messageTokenNode("a", `#${taskNumber}`, { dataTaskRef: taskNumber }),
        ];
      },
    },
    // #channel refs: only a known channel becomes a link.
    {
      pattern: createRaftChannelRefRegex(),
      replace: (match) => {
        const [, name] = match;
        if (!channelNameSet.has(name.toLowerCase())) return false;
        return messageTokenNode("a", channelRefText(name), { dataChannel: name });
      },
    },
  ];

  return () => (tree: MdastRoot, file: VFile) => {
    repairGeneratedMarkdown(tree, file);
    unwrapDmKindStrikethrough(tree, file);
    if (slots) writeMessageMarkdownSlotsAsText(tree, slots);
    replaceLinksInTree(tree, (link, { inQuote }) => {
      // `[label](<target>)` and `<dm:@peer>`: the parser made these links,
      // and only the angle-bracket forms are refs (`[x](#general)` is not).
      const source = file.value ? String(file.value).slice(link.position?.start.offset ?? 0, link.position?.end.offset ?? 0) : "";
      const isLabelled = /\]\(<[^<>\n]+>\)$/.test(source);
      const isAutolink = source === `<${link.url}>`;
      if (!isLabelled && !isAutolink) return null;
      if (isRetiredResourceRef(link.url)) return plain(source);
      const target = parseRaftRefTarget(link.url);
      if (!target) return null;
      if (inQuote && target.kind === "user") return plain(source);
      return raftRefAnchor(target, isLabelled ? plainTextOf(link) : formatRaftRefTarget(target), isLabelled);
    });
    replaceSourceSpansInTree(tree, file, externalMentionSpanTokens);
    // Split soft breaks while text still has source positions. remark-breaks
    // draws the same <br> but drops the positions of both adjacent pieces.
    const withBreaks: TextTokenMatcher[] = /[\r\n]/.test(String(file.value))
      ? [...matchers, { pattern: /\r\n?|\n/g, replace: () => ({ type: "break" }) }]
      : matchers;
    replaceTokensInTree(tree, withBreaks, file);
    highlightThreadSearchInTree(tree, threadSearchHighlightQuery ?? "", file);
    if (markedSearchHitQuery) highlightSearchHitInTree(tree, markedSearchHitQuery, file);
  };
}

/**
 * The Lounge a `lounge:@<agent>` ref names in the reader's stores (see
 * findLoungeByAgentName), or null. `channels` is every conversation a ref can
 * reach: Lounge rows and agent DM rows (which carry their agent's Lounge).
 */
export function resolveLoungeRef(
  agents: readonly LoungeRefAgent[] | undefined,
  channels: readonly Channel[],
  agentName: string,
): ResolvedLounge | null {
  return agents ? findLoungeByAgentName(agents, channels, agentName) : null;
}
