// RFC 081 (D4, D12, D16): the text of one `inbox read` page and of an
// `inbox dismiss`, shared by the CLI (`raft inbox read` / `raft inbox
// dismiss`) and the SDK (`inbox.read`), so an agent reads the same page
// either way. `style` picks how the next commands are written: as CLI
// commands, or as tool calls.

import type {
  AgentApiInboxDismissResponse,
  AgentApiInboxReadEntry,
  AgentApiInboxReadResponse,
} from "./agentApiContract";
import { AGENT_INBOX_READ_MAX_BYTES } from "./agentApiContract";
import { formatAgentReadPageCutReason, formatAgentReadWholeCommand, onlyBodyCut } from "./agentReadPage";
import { isRaftFrameEmoji, RAFT_MESSAGE_FRAMES_WRITING } from "./agentText/attachedFrames";
import { raftHoldsLineBreak, raftOneLineValue } from "./agentText/attachedFramesWrite";
import { AGENT_ROW_UNPRINTABLE, agentRowHandle, formatAgentRowTexts, hasAgentRowText, isAgentRowTarget } from "./agentText/rowText";
import { AGENT_SYSTEM_APP_EVENT_FULL_DATA_LEAD, foldAgentOneLineText, formatAgentMessageLine, formatAgentMessageTarget, formatAgentReactorName, formatAgentSystemAppEventLine, type AgentMessageLike } from "./agentMessageText";
import { formatHint, RAFT_HINTS, type RaftHint, type RaftHintStyle } from "./agentOps/hint";
import { toAgentMessageLike } from "./agentOps/message";
import { isMeasuredInFrames } from "./knowledgeContext";
import { agentInboxAppNameRepeatsKey } from "./agentInboxItemRow";
import { agentInboxAppItemDismissTarget, formatAgentInboxAppItemLines, type AgentInboxAppItem } from "./agentInboxApp";
import {
  isUnnamedReactionNoticeReactor,
  messageIdOfReactionNoticeInboxTarget,
  REACTION_NOTICE_WITHDRAWN_SENTENCE,
  reactionNoticeOfAppEvent,
  type ReactionAgentNotice,
} from "./reactionAgentNotice";

export type AgentInboxReadEntry = AgentApiInboxReadEntry & AgentMessageLike;

export type AgentInboxReadInput = {
  response: AgentApiInboxReadResponse;
  /** The page's entries as message lines take them (the CLI and the SDK map the envelopes the same way). */
  entries: readonly AgentInboxReadEntry[];
  /** Now, for the reaction view's times (dated when not today, UTC); defaults to the clock. */
  nowMs?: number;
};

const APP_READ_KINDS: ReadonlySet<string> = new Set(["app", "app_fallback", "event"]);

/**
 * A conversation page's entries are history rows with only `channelId`, so
 * their own fields can't name the conversation: each takes the page's
 * canonical `target`, for its `[target=…]` header and for whatever the client
 * records as seen. A reminder page's entries are its fires, addressed by the
 * reminder (`reminder:<id>`). App and event entries carry their own
 * `agent-event:<id>` and are returned as they are.
 */
const PAGE_TARGET_KINDS: ReadonlySet<string> = new Set(["conversation", "reminder"]);
export function inboxReadEntriesWithTarget<E extends AgentMessageLike>(response: Pick<AgentApiInboxReadResponse, "kind" | "target">, entries: readonly E[]): E[] {
  // A conversation page returns history rows (`id`, `createdAt`,
  // `senderType`, `senderName`): normalize them the way `messages.read` does,
  // so the line reads exactly as `raft message read` prints it.
  const normalized = entries.map((entry) => toAgentMessageLike(entry as never) as E);
  if (!PAGE_TARGET_KINDS.has(response.kind)) return normalized;
  return normalized.map((entry) => (entry.display_target ? entry : { ...entry, display_target: response.target }));
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function formatLeft(response: AgentApiInboxReadResponse): string {
  return `${response.remaining}${response.remainingCapped ? "+" : ""} left`;
}

/**
 * `From GitHub, about #proj:#232.` for an app item; null when the server named
 * neither. A name that only repeats the item's `app:<key>` address (Stamp for
 * `app:stamp/…`) is left out, as on the list row.
 */
function formatReadSource(response: AgentApiInboxReadResponse): string | null {
  if (!APP_READ_KINDS.has(response.kind)) return null;
  const from = response.app && !agentInboxAppNameRepeatsKey(response.app) ? foldAgentOneLineText(response.app.name) : "";
  // The Server's target for what the item is about: one that holds a line break is `?` (raftOneLineValue).
  const about = raftOneLineValue(response.related?.target ?? "");
  if (from) return `From ${from}${about ? `, about ${about}` : ""}.`;
  return about ? `About ${about}.` : null;
}

function formatFullDataLine(entries: readonly AgentMessageLike[], style: RaftHintStyle): string {
  const only = entries.length === 1 ? formatAgentMessageTarget(entries[0]!) : null;
  if (only?.startsWith("agent-event:") && !raftHoldsLineBreak(only)) {
    return `${AGENT_SYSTEM_APP_EVENT_FULL_DATA_LEAD}${formatHint(RAFT_HINTS.messageRead({ target: only }), style)}`;
  }
  return `Full data of one event: ${formatHint(RAFT_HINTS.messageRead({ target: "agent-event:<id>" }), style)}`;
}

/** `10:02Z` today (UTC), `2026-11-09 10:02Z` on another day; empty when the time doesn't parse. */
function formatReactedAt(iso: string, nowMs: number): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const at = new Date(ms).toISOString();
  const day = at.slice(0, 10);
  return `${day === new Date(nowMs).toISOString().slice(0, 10) ? "" : `${day} `}${at.slice(11, 16)}Z`;
}

/**
 * A reaction notices item (`app:system.reaction-notices/msg/<id>`, one per
 * reacted message) read as what it is, from each entry's `app_event`
 * (reactionAgentNotice.ts) instead of the Server's one-line summaries:
 *
 *   Reactions to your message in #proj-x (3f2a1c9e), new since you last read (each line starts "  · ", so an emoji can't pass for a header):
 *     · ✅ tygg · 10:02Z
 *     · 👍 Remy (agent) · 10:05Z
 *     "Deploy plan for v1.21.63 is ready…"
 *   Next: reply in its thread: raft message send --target "#proj-x:3f2a1c9e" <<<'<your reply>'
 *
 * Reactors by handle without `@` (an agent marked `(agent)`); every emoji,
 * name and the excerpt folded to one line, each line indented so none starts
 * at column 0. Null (the generic page) for any other item, and when an entry
 * has no `app_event` or one that doesn't parse (an older Server, another
 * app's event).
 */
function formatReactionNoticeReadText(
  response: AgentApiInboxReadResponse,
  entries: readonly AgentMessageLike[],
  style: RaftHintStyle,
  nowMs: number,
  frames: boolean,
): string | null {
  if (entries.length === 0 || messageIdOfReactionNoticeInboxTarget(response.target) === null) return null;
  const notices: ReactionAgentNotice[] = [];
  for (const entry of entries) {
    const notice = reactionNoticeOfAppEvent(entry.app_event);
    if (!notice) return null;
    notices.push(notice);
  }
  if (frames) return formatFramedReactionNoticeReadText(response, notices, style, nowMs);
  // Every entry is about the one message; the newest names its conversation as it is now.
  const { message } = notices[notices.length - 1]!;
  const id8 = foldAgentOneLineText(message.id).slice(0, 8);
  const conversation = message.conversation ? foldAgentOneLineText(message.conversation) : null;
  const where = conversation ?? (response.related?.target ? foldAgentOneLineText(response.related.target) : null);
  const lines = [`Reactions to your message${where ? ` in ${where}` : ""} (${id8}), new since you last read:`];
  for (const notice of notices) {
    const time = formatReactedAt(notice.reactedAt, nowMs);
    lines.push(`  · ${foldAgentOneLineText(notice.emoji)} ${formatAgentReactorName(notice.reactor.name)}${notice.reactor.kind === "agent" ? " (agent)" : ""}${time ? ` · ${time}` : ""}`);
  }
  const excerpt = foldAgentOneLineText(message.excerpt);
  if (excerpt) lines.push(`  "${excerpt}${message.excerptTruncated ? "…" : ""}"`);
  const replyTarget = message.replyTarget ? foldAgentOneLineText(message.replyTarget) : null;
  if (response.remaining > 0 && !response.consumed) {
    lines.push(`Next: run the same command for the rest: ${formatHint(RAFT_HINTS.inboxRead({ target: response.target }), style)}`);
  } else if (replyTarget) {
    lines.push(`Next: reply in its thread: ${formatHint(RAFT_HINTS.messageReply({ target: replyTarget }), style)}`);
  } else if (conversation) {
    lines.push(`Next: ${formatHint(RAFT_HINTS.messageRead({ target: conversation, around: { shown: id8, id: message.id } }), style)}`);
  }
  return lines.join("\n");
}

const MESSAGE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The reaction notices page in the frames writing (#wg-ax:#102):
 *
 *   Reactions to your message in #proj-x (3f2a1c9e), new since you last read:
 *     · ✅ @tygg · 10:02Z
 *     · 👍 @Remy (agent) · 10:05Z
 *     · 👍 a person · 10:06Z
 *     │ Deploy plan for v1.21.63 is ready
 *     (excerpt cut)
 *   Next: reply in its thread: raft message send --target "#proj-x:3f2a1c9e" <<<'<your reply>'
 *
 * Every line but the excerpt's is Raft's and holds closed values only, as a
 * `reaction` frame does: one emoji of the closed set (isRaftFrameEmoji), a
 * reactor as a handle with `@`. A reactor the Server marked
 * `no_current_handle`, one whose name is the Server's stand-in word (a
 * notice from before the mark: isUnnamedReactionNoticeReactor), or one whose
 * name is not a handle, is never named: its line says `a person` or `an
 * agent`, so it is still counted. An emoji that
 * is not of the set is `?` on the line and stands under it as a text
 * (`  emoji:`); the excerpt then has its label line too (`  excerpt:`). The
 * conversation, the message's id and the reply target are printed, and a
 * command is built from them, only when each is what it should be.
 */
function formatFramedReactionNoticeReadText(
  response: AgentApiInboxReadResponse,
  notices: readonly ReactionAgentNotice[],
  style: RaftHintStyle,
  nowMs: number,
): string {
  const { message } = notices[notices.length - 1]!;
  const fullId = MESSAGE_ID_RE.test(message.id) ? message.id : null;
  const id8 = fullId ? fullId.slice(0, 8) : null;
  const conversation = isAgentRowTarget(message.conversation) ? message.conversation : null;
  const where = conversation ?? (isAgentRowTarget(response.related?.target) ? response.related!.target : null);
  const lines = [`Reactions to your message${where ? ` in ${where}` : ""}${id8 ? ` (${id8})` : ""}, new since you last read:`];
  let emojiTexts = false;
  for (const notice of notices) {
    const time = formatReactedAt(notice.reactedAt, nowMs);
    const emoji = isRaftFrameEmoji(notice.emoji) ? notice.emoji : AGENT_ROW_UNPRINTABLE;
    const agent = notice.reactor.kind === "agent";
    const handle = isUnnamedReactionNoticeReactor(notice.reactor) ? null : agentRowHandle(notice.reactor.name);
    const who = handle ? `${handle}${agent ? " (agent)" : ""}` : agent ? "an agent" : "a person";
    lines.push(`  · ${emoji} ${who}${time ? ` · ${time}` : ""}`);
    if (emoji === AGENT_ROW_UNPRINTABLE && hasAgentRowText(notice.emoji)) {
      emojiTexts = true;
      lines.push(...formatAgentRowTexts([{ label: "emoji", text: notice.emoji }]));
    }
  }
  lines.push(...formatAgentRowTexts([{ label: "excerpt", text: message.excerpt, cut: message.excerptTruncated === true }], emojiTexts ? "always" : "several"));
  const replyTarget = isAgentRowTarget(message.replyTarget) ? message.replyTarget : null;
  if (response.remaining > 0 && !response.consumed) {
    // The page's own target, as it was tested (trimmed): `app:system.reaction-notices/msg/<uuid>`.
    lines.push(`Next: run the same command for the rest: ${formatHint(RAFT_HINTS.inboxRead({ target: response.target.trim() }), style)}`);
  } else if (replyTarget) {
    lines.push(`Next: reply in its thread: ${formatHint(RAFT_HINTS.messageReply({ target: replyTarget }), style)}`);
  } else if (conversation && fullId && id8) {
    lines.push(`Next: ${formatHint(RAFT_HINTS.messageRead({ target: conversation, around: { shown: id8, id: fullId } }), style)}`);
  }
  return lines.join("\n");
}

/**
 * Raft's own words for a 410 `EXPIRED` answer to `inbox read --target
 * <target>`, where it has them: a reaction notices item whose reactions were
 * all removed before it was read. Null for every other item (the caller's
 * generic sentence stands). Used by the CLI (`raft inbox read`) and the SDK
 * (`inbox.read`); `nextAction` is the CLI form of `nextHint`.
 */
export function inboxReadExpiredRefusal(target: string): { message: string; nextAction: string; nextHint: RaftHint } | null {
  if (messageIdOfReactionNoticeInboxTarget(target) === null) return null;
  const nextHint = RAFT_HINTS.inboxList();
  return { message: REACTION_NOTICE_WITHDRAWN_SENTENCE, nextAction: formatHint(nextHint), nextHint };
}

/**
 * Computer-local app items (`kind: "computer"`, answered by the daemon, never
 * the Server; several when the target is a proc job's name): what they are,
 * then each item as `raft inbox check` lists it (its `do:` and `dismiss:`
 * lines), then one Next line when there is something to do. Reading changes
 * nothing: an item leaves the list by a dismiss or an ack, as `inbox check` says.
 */
function formatComputerAppItemReadText(input: AgentInboxReadInput, style: RaftHintStyle, frames: boolean): string {
  const target = foldAgentOneLineText(input.response.target);
  const items = input.entries.map((entry) => entry.app_item as AgentInboxAppItem | undefined).filter((item): item is AgentInboxAppItem => Boolean(item));
  if (items.length === 0) return `Nothing to read on ${target}.\nNext: ${formatHint(RAFT_HINTS.inboxList(), style)}`;
  const app = foldAgentOneLineText(items[0]!.appId);
  const open = items.filter((item) => !item.seal);
  const dismissable = open.length > 0 && open.every((item) => agentInboxAppItemDismissTarget(item) !== null);
  const one = items.length === 1;
  const stays = open.length === 0
    ? (one ? "it is sealed" : "they are sealed")
    : `${one ? "it stays" : "each stays"} in raft inbox check until you ${dismissable ? "dismiss it" : "run its do: line"}`;
  const lines = [
    one
      ? `${target} is a notice from this Computer (${app}), not from the Server. Reading it changes nothing: ${stays}.`
      : `${target} names ${items.length} notices from this Computer (${app}), not from the Server. Reading them changes nothing: ${stays}.`,
    ...items.flatMap((item) => ["", ...formatAgentInboxAppItemLines(item, frames)]),
  ];
  // A sealed item has nothing to do until it is unsealed: no Next line.
  if (open.length > 0) {
    const its = one ? "its" : "each one's";
    lines.push(dismissable ? `Next: run ${its} do: line; once it is handled, its dismiss: line.` : `Next: run ${its} do: line.`);
  }
  return lines.join("\n");
}

/** One page of one inbox item: the entries as message lines; how many are left and the command for them only when some are. */
export function formatAgentInboxReadText(input: AgentInboxReadInput, style: RaftHintStyle = "cli", writing?: boolean): string {
  const { response } = input;
  // A conversation's page is one the Server measured (the history read's
  // page budget): it is printed in the writing the response names
  // (`measured_writing`), the writing from before when it names none. Every
  // other item is not measured in a writing and follows the writers' switch.
  const frames = writing ?? (response.kind === "conversation" ? isMeasuredInFrames(response) : RAFT_MESSAGE_FRAMES_WRITING);
  if (response.kind === "computer") return formatComputerAppItemReadText(input, style, frames);
  const entries = inboxReadEntriesWithTarget(response, input.entries);
  // The item's target is the Server's, named mid-line here: one that holds a line break is `?` (raftOneLineValue), and the commands built from it are left out.
  const typable = !raftHoldsLineBreak(response.target);
  const target = raftOneLineValue(response.target);
  const reactions = formatReactionNoticeReadText(response, entries, style, input.nowMs ?? Date.now(), frames);
  if (reactions !== null) return reactions;
  if (entries.length === 0) {
    return response.kind === "conversation" && typable
      ? [`Nothing unread on ${target}.`, `Next: to re-read it, ${formatHint(RAFT_HINTS.messageRead({ target }), style)}`].join("\n")
      : `Nothing unread on ${target}.`;
  }
  const reminder = response.kind === "reminder";
  // The count is said only when a page is left: a last page is all there is.
  const head: string[] = [];
  if (reminder) head.push(`Showing ${entries.length} fired, not acked on ${target}; it stays listed until you ack it.`);
  else if (response.remaining > 0) head.push(`Showing ${entries.length} of ${response.unreadBefore} unread on ${target}; ${formatLeft(response)}.`);
  const source = formatReadSource(response);
  if (source) head.push(source);
  const body = entries.flatMap((entry) => [
    formatAgentMessageLine(entry, style, { frames }),
    ...(entry.ack ? [`  ack: ${formatHint(RAFT_HINTS.reminderAck({ id: entry.ack.id, revision: entry.ack.revision }), style)}`] : []),
  ]);
  // App events print their summary and no payload (one line each; a Raft system
  // app that declares it, every line of it, behind the body prefix); the full
  // data of one is a single-event read away. A page of one event names it, ready to run.
  // An event printed from its marks ends with that command itself (formatAgentSystemAppEventLine): a page of such events says it once each, not again.
  const fullData = APP_READ_KINDS.has(response.kind) && !(frames && entries.every((entry) => formatAgentSystemAppEventLine(entry, style) !== null)) ? formatFullDataLine(entries, style) : null;
  let next: string | null = null;
  if (reminder) {
    next = !response.nextCursor
      ? "Next: ack each revision once handled (the ack: lines above)."
      : typable ? `Next: ${formatHint(RAFT_HINTS.inboxRead({ target, cursor: response.nextCursor }), style)}` : null;
  } else if (onlyBodyCut(entries)) {
    // Its body was cut and it stays unread, so the same read would print it
    // again: reading it whole marks it read, and the next read goes on.
    next = `Next: ${formatAgentReadWholeCommand(entries[0]!)}`;
  } else if (response.remaining > 0 && !response.consumed) {
    const reason = response.cut_for_size ? `${formatAgentReadPageCutReason(AGENT_INBOX_READ_MAX_BYTES)} ` : "";
    next = typable ? `${reason}Next: run the same command for the rest: ${formatHint(RAFT_HINTS.inboxRead({ target }), style)}` : reason.trim() || null;
  }
  const tail = [fullData, next].filter((line): line is string => line !== null);
  return [head.join("\n"), body.join("\n"), tail.join("\n")].filter((block) => block.length > 0).join("\n\n");
}

/** How many items were dismissed without being read, what was skipped or is left, one Next line. */
export function formatAgentInboxDismissedText(response: AgentApiInboxDismissResponse, style: RaftHintStyle = "cli"): string {
  const lines = [`Dismissed ${plural(response.dismissed, "item")}; not read.`];
  if (response.skippedNeedsAck > 0) {
    lines.push(`Skipped ${plural(response.skippedNeedsAck, "reminder")} that ${response.skippedNeedsAck === 1 ? "needs" : "need"} an ack.`);
  }
  if (response.remaining > 0) lines.push(`${response.remaining} more to dismiss: run the same command again.`);
  lines.push(`Next: ${formatHint(RAFT_HINTS.inboxList(), style)}`);
  return lines.join("\n");
}
