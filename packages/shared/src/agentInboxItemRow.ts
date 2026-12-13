import type { AgentApiInboxItemRow } from "./agentApiContract";
import { formatHint, RAFT_HINTS, type RaftHint, type RaftHintStyle } from "./agentOps/hint";
import { foldAgentOneLineText, formatAgentFormerSender, formatAgentSenderRef, parseAgentExternalSender } from "./agentMessageText";
import {
  formatAgentReplyAffordance,
  isThirdPartyEventsTarget,
  THIRD_PARTY_EVENTS_LABEL,
  type AgentInboxTargetRow,
} from "./agentInbox";
import type { AttentionHint } from "./attentionDependencyOracle";
import { formatOpenCardHintRowLines, type OpenCardHint } from "./openCardHint";
import { parseAgentTaskRef } from "./agentText/taskRef";
import { formatAgentInboxWaitSince, isAgentInboxWaitingRow } from "./agentInboxWaiting";
import { RAFT_MESSAGE_FRAMES_WRITING } from "./agentText/attachedFrames";
import { raftHoldsLineBreak, raftOneLineValue } from "./agentText/attachedFramesWrite";
import { AGENT_ROW_UNPRINTABLE, agentRowHandle, formatAgentRowTexts, hasAgentRowText, isAgentRowPlainSentence, isAgentRowTarget, type AgentRowText } from "./agentText/rowText";

/**
 * RFC 081 D16: the one row an inbox item renders as, wherever the agent sees
 * the list (`raft inbox check` in the CLI, the wake-up notice in the daemon).
 * Both feed the contract's item row (`inbox check` with `items=true`) to
 * `formatAgentInboxItemRow`, so the two lists cannot drift apart again.
 *
 * A row only lists: it never carries a message body. The preview is one
 * folded line, labelled as a preview.
 */
export type AgentInboxItemRow = AgentApiInboxItemRow & {
  /**
   * Managed runners, conversation rows: messages the daemon holds that have
   * not reached the agent yet. Shown beside the unread count, never in place
   * of it.
   */
  notDelivered?: number;
  /**
   * The wake-up notice's own details (the daemon fills them; `inbox check`
   * leaves them unset): a `  hint:` line under the row (the attention hint's
   * sentence and its command, formatAttentionHintLine),
   */
  attentionHint?: AttentionHint;
  /** the open-card hints of the held messages, a `  hint:` line each (formatOpenCardHintRowLines), */
  openCardHints?: OpenCardHint[];
  /** and the non-member guidance on its own line under the row. */
  nonMemberMention?: true;
  /**
   * Conversation rows, set by the Computer only: the Server gave no unread
   * number for this conversation right now (it had no row for it, or was not
   * reached). The row then prints no count at all, because "0 unread" would
   * be a claim nobody made.
   */
  unreadUnknown?: true;
  /**
   * App rows (RFC 081 §15.6, §15.10 note 4): the agent's CLI has `raft thread
   * unfollow --target "app:<app>/<ref>"` and `raft inbox mute --target
   * "app:<app>"` (APP_NOTIFICATION_CHOICES_CAPABILITY), so the row names
   * them, and says when the Topic was followed again. The daemon sets it from
   * the push (`inbox_item_row.choice_commands`, which the Server sends only
   * for such a CLI); `inbox check` leaves it unset until the CLI has them.
   */
  choiceCommands?: true;
};

/**
 * RFC 081 §15.3 (#proj-apps:#101): what an App event pushed to the daemon
 * carries for the wake-up's item row (`third_party_event.inbox_item_row`),
 * snake_case as the rest of the push. The Server sends it only where
 * app_notification_wake_rules_v0 is on for the server and the event has a
 * title; its texts are one folded line, an external App's rendered inert.
 */
export type AgentInboxItemPushedRow = {
  /** What happened this time (`title`, at most 80 chars). */
  title: string;
  title_truncated: boolean;
  /** With an `object.ref` only: the Topic's name (`object.title`), when the event gave one. */
  object_title?: string;
  object_title_truncated?: boolean;
  /** This event ended the Topic (`object.state: "closed"`). */
  object_state?: "closed";
  /** This event followed its Topic again (§15.5 rule a) and woke the agent. */
  followed_again?: true;
  /** The agent's CLI has the follow/unfollow and mute commands (see AgentInboxItemRow.choiceCommands). */
  choice_commands?: true;
};

/**
 * A managed runner's daemon-pending target (messages the daemon holds for the
 * agent) as an item row: the one mapping `raft inbox check` (a pending target
 * the server list does not show yet) and the daemon's wake-up notice share,
 * so both print the same row for the same target. The daemon has no unread
 * count, task title or times for it; those stay absent. The sender's kind
 * only matters for app rows, which a pending target never is.
 */
export function agentInboxItemRowFromPendingTarget(
  row: AgentInboxTargetRow,
  preview?: { text: string; truncated: boolean } | null,
  /**
   * How the pending count reads. `inbox check` (default): an extra "not yet
   * delivered" note beside the server's unread count. The wake-up (`unread`):
   * the notice is that delivery, and under RFC 081 D1 the pending count is the
   * unread count (Sage, #wg-ax:#19).
   */
  options: { as?: "not_delivered" | "unread" } = {},
): AgentInboxItemRow {
  const asUnread = options.as === "unread";
  return {
    target: row.target,
    kind: "conversation",
    unread: asUnread ? row.pendingCount : 0,
    mentions: row.flags.includes("mention") ? 1 : 0,
    notDelivered: asUnread ? 0 : row.pendingCount,
    latestSender: pendingLatestSender(row),
    preview: preview ? preview.text : null,
    previewTruncated: preview?.truncated === true,
    firstUnreadAt: null,
    latestAt: null,
    preLaunch: false,
    ...(row.waitingSince ? { waitingSince: row.waitingSince } : {}),
  };
}

/**
 * The held latest message's sender as the item row carries it. A sender the
 * Server marked on the delivered message as not a live account keeps the mark
 * (`no_current_handle: true`, as the Server's own rows carry it), so no
 * writing prints its name as a handle.
 */
function pendingLatestSender(row: AgentInboxTargetRow): AgentInboxItemRow["latestSender"] {
  const marked = row.latestSenderNoCurrentHandle === true;
  if (!row.latestSenderName && !marked) return null;
  const sender: NonNullable<AgentInboxItemRow["latestSender"]> = {
    name: row.latestSenderName ?? "",
    type: pendingSenderType(row.latestSenderType),
    ...(row.latestExternalSender ? { external_sender: row.latestExternalSender } : {}),
    ...(marked ? { no_current_handle: true as const } : {}),
  };
  return sender;
}

/**
 * A row's latest sender in today's writing: `@name`, `slack:"Cindy Z"`, and
 * ` (agent)` when asked for; the fixed word alone for a sender marked
 * `no_current_handle` (formatAgentFormerSender); null when there is no one
 * to name.
 */
function plainLatestSender(sender: AgentInboxItemRow["latestSender"], options: { agentSuffix: boolean }): string | null {
  if (!sender) return null;
  const former = formatAgentFormerSender(hasNoCurrentHandle(sender), sender.type);
  if (former) return former;
  if (!sender.name) return null;
  const ref = formatAgentSenderRef(foldAgentOneLineText(sender.name), parseAgentExternalSender(sender.external_sender));
  return options.agentSuffix && sender.type === "agent" ? `${ref} (agent)` : ref;
}

/** The held message's sender kind as the item row names it (a person is `user`); unknown reads as a person, as before. */
function pendingSenderType(type: AgentInboxTargetRow["latestSenderType"]): NonNullable<AgentApiInboxItemRow["latestSender"]>["type"] {
  switch (type) {
    case "agent":
      return "agent";
    case "system":
      return "system";
    case "third_party_app":
      return "app";
    default:
      return "user";
  }
}

export type AgentInboxItemRowOptions = {
  /** For "5m ago"; without it the row shows no age. */
  nowMs?: number;
  /**
   * For a waiting row's "waiting 1h 12m" only (the wake-up notice prints no
   * ages but does print waits); defaults to `nowMs`. Without either a
   * waiting row says "waiting" with no length.
   */
  waitingNowMs?: number;
  /** `cli` (default) prints `raft ...` commands; `tool` prints tool calls (SDK). */
  hints?: RaftHintStyle;
  /**
   * RFC 081: read with `raft inbox read --target <item>` (a server that lists
   * inbox items). Off: the conversation's own read (`message read --unread`,
   * `task read --unread`), for a server that does not.
   */
  inboxRead?: boolean;
  /**
   * The writing (default: the writers' switch, RAFT_MESSAGE_FRAMES_WRITING).
   * On: the row's own line holds only closed values, and every text someone
   * else wrote (a preview, a task's title, an App's name, a hand-over's
   * reason) stands on its own lines under it, behind `  │ ` (rowText.ts).
   */
  frames?: boolean;
};

/** A hint with no SDK operation yet keeps the CLI form in the tool style, rather than printing "no tool for this". */
function formatCliOnlyHint(hint: RaftHint, style: RaftHintStyle): string {
  return formatHint(hint, hint.op ? style : "cli");
}

/**
 * The command that reads an item's unread entries. The one place that
 * decides it.
 */
export function agentInboxReadCommand(
  target: string,
  { style = "cli", inboxRead = false }: { style?: RaftHintStyle; inboxRead?: boolean } = {},
): string {
  // Both reads are operations (`inbox.read`; a task conversation's
  // `--unread` read is `tasks.read`), so the tool style names the tool.
  const hint = inboxRead ? RAFT_HINTS.inboxRead({ target }) : RAFT_HINTS.messageRead({ target, unread: true });
  return formatCliOnlyHint(hint, style);
}

export function formatAgentInboxAgo(iso: string | null | undefined, nowMs: number): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const seconds = Math.max(0, Math.round((nowMs - at) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** `task #proj:#7 "title"` for a task's conversation; the target itself otherwise. */
function formatItemLabel(target: string, title: string | null | undefined): string {
  const taskRef = parseAgentTaskRef(target);
  if (!taskRef) return target;
  const oneLine = foldAgentOneLineText(title ?? "");
  return oneLine ? `task ${taskRef.ref} ${JSON.stringify(oneLine)}` : `task ${taskRef.ref}`;
}

/**
 * The grouped third-party events row is not a conversation (its transport
 * target cannot be read). Without inbox items its events are fetched with
 * `raft message check`; with them, the server lists app events as items and
 * this row only counts the ones it doesn't (RFC 081 D10), so it names no command.
 */
function formatThirdPartyEventsRow(row: AgentInboxItemRow, options: AgentInboxItemRowOptions): string[] {
  const count = Math.max(row.unread, row.notDelivered ?? 0);
  // With inbox items on, the app events the server lists are items of their
  // own and `message check` is gone (RFC 081 D10); this row holds only what
  // the list can't show (events from before launch, which expire within 7
  // days), so it names no command. With items off, `message check` is still
  // how they are read.
  const parts = options.inboxRead
    ? [THIRD_PARTY_EVENTS_LABEL, `${count} not in this list`, "from before inbox items, expiring within 7 days"]
    : [THIRD_PARTY_EVENTS_LABEL, `${count} pending`];
  const latestSender = plainLatestSender(row.latestSender, { agentSuffix: false });
  if (latestSender) parts.push(`latest ${latestSender}`);
  if (!options.inboxRead) parts.push("fetch with raft message check");
  return [parts.join(" · ")];
}

function formatAgo(row: AgentInboxItemRow, options: AgentInboxItemRowOptions): string | null {
  return options.nowMs === undefined ? null : formatAgentInboxAgo(row.latestAt, options.nowMs);
}

/** `waiting 1h 12m` for a row a person is waiting on (agentInboxWaiting.ts), else null. */
function formatWaitingPart(row: AgentInboxItemRow, options: AgentInboxItemRowOptions): string | null {
  if (!isAgentInboxWaitingRow(row)) return null;
  const nowMs = options.waitingNowMs ?? options.nowMs;
  const wait = nowMs === undefined ? null : formatAgentInboxWaitSince(row.waitingSince!, nowMs);
  return wait ? `waiting ${wait}` : "waiting";
}

/** ` (full: raft task history --target "#eng" --number 7)`; empty when the row's target is not a task ref. */
function fullReasonHint(target: string, options: AgentInboxItemRowOptions): string {
  const task = parseAgentTaskRef(target);
  return task ? ` (full: ${formatCliOnlyHint(RAFT_HINTS.taskHistory(task), options.hints ?? "cli")})` : "";
}

/**
 * A task the agent holds (`waiting`, taskWaitingOnYou.ts): how it reached
 * the agent, then the hand-over's reason. `assigned to you 2h ago by @alice`
 * (`by former agent` / `by former member` for an assigner the Server marks
 * `no_current_handle`),
 * `you took it 1h ago`, `assigned to you 5m ago` (Raft gave it); no age
 * without `waitingNowMs` or `nowMs`. A cut reason ends in `…` and names
 * `raft task history`, which prints each hand-over's whole reason (`task
 * view` does not). Not "waiting on you": that is a person waiting for a reply
 * (`waitingSince`).
 */
function formatTaskHoldParts(row: AgentInboxItemRow, options: AgentInboxItemRowOptions): string[] {
  const hold = row.waiting;
  if (!hold) return [];
  // Like a wait, the wake-up notice prints it (`waitingNowMs`) though it prints no other ages.
  const nowMs = options.waitingNowMs ?? options.nowMs;
  const ago = nowMs === undefined ? null : formatAgentInboxAgo(hold.since, nowMs);
  const when = ago ? ` ${ago}` : "";
  const assigner = hold.via === "assign" ? hold.assignedBy : null;
  const name = assigner?.name ? foldAgentOneLineText(assigner.name) : "";
  // An assigner the Server marks as not a live account reads as the fixed word, never `@name`.
  const former = formatAgentFormerSender(hasNoCurrentHandle(assigner), assigner?.type);
  const by = assigner && name ? ` by ${former ?? `@${name}${assigner.type === "agent" ? " (agent)" : ""}`}` : "";
  const parts = [hold.via === "claim" ? `you took it${when}` : `assigned to you${when}${by}`];
  const reason = hold.via === "assign" ? foldAgentOneLineText(hold.reason ?? "") : "";
  if (reason) {
    parts.push(hold.reasonTruncated === true
      ? `reason: ${JSON.stringify(`${reason}…`)}${fullReasonHint(row.target, options)}`
      : `reason: ${JSON.stringify(reason)}`);
  }
  return parts;
}

/** `#general · waiting 16m · 3 unread · mentions you · 1 new, not yet delivered · latest @alice 5m ago`; an agent sender reads `latest @builder (agent)`. */
function formatConversationSummary(row: AgentInboxItemRow, options: AgentInboxItemRowOptions): string {
  const parts = [formatItemLabel(row.target, row.title)];
  const waiting = formatWaitingPart(row, options);
  if (waiting) parts.push(waiting);
  parts.push(...formatTaskHoldParts(row, options));
  const counted = !row.unreadUnknown;
  const mutedPeriodUnread = row.kind === "conversation" && (row.mutedPeriodUnread ?? 0) > 0 && row.unread > 0
    ? Math.min(row.mutedPeriodUnread!, row.unread)
    : 0;
  if (counted && (row.unread > 0 || !row.notDelivered)) {
    parts.push(mutedPeriodUnread > 0
      ? `${row.unread} unread (${mutedPeriodUnread} from while muted)`
      : `${row.unread} unread`);
  }
  const mentions = row.mentions ?? 0;
  if (mentions > 0) parts.push(mentions === 1 ? "mentions you" : `mentions you ${mentions}x`);
  if (counted && row.notDelivered && row.notDelivered > 0) parts.push(`${row.notDelivered} new, not yet delivered`);
  const sender = plainLatestSender(row.latestSender, { agentSuffix: true });
  const latest = [sender, formatAgo(row, options)].filter(Boolean).join(" ");
  if (latest) parts.push(`latest ${latest}`);
  return parts.join(" · ");
}

/**
 * An attention hint as one line: its sentence, then its command unless the
 * sentence already holds it. The hint's other fields (schema, trigger, scope,
 * copy version, time, thresholds) are for programs and are not printed.
 */
export function formatAttentionHintLine(hint: AttentionHint): string {
  const sentence = foldAgentOneLineText(hint.copy);
  const command = foldAgentOneLineText(hint.suggested_command);
  if (!command || sentence.includes(command)) return sentence;
  return sentence ? `${sentence} Run: ${command}` : `Run: ${command}`;
}

const appNameKey = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * Whether an app's display name only repeats the key its `app:<key>` address
 * already shows (`Stamp` for `stamp`, `Reaction notices` for
 * `system.reaction-notices`). Such a name is not printed again beside the
 * address (the row's `from …`, the read page's `From ….`).
 */
export function agentInboxAppNameRepeatsKey(app: { key: string; name: string }): boolean {
  const name = appNameKey(app.name);
  return name === appNameKey(app.key) || name === appNameKey(app.key.replace(/^system\./, ""));
}

/** `app:gh-7f3a/pr-13754 · 2 unread · from GitHub · about #proj:#232 · latest 5m ago`; no `from` when the name repeats the address (`app:stamp/…`, Stamp). */
function formatAppSummary(row: AgentInboxItemRow, options: AgentInboxItemRowOptions): string {
  const parts = [row.target, `${row.unread} unread`];
  const appName = row.app && !agentInboxAppNameRepeatsKey(row.app) ? foldAgentOneLineText(row.app.name) : "";
  if (appName) parts.push(`from ${appName}`);
  if (row.related?.target) parts.push(`about ${raftOneLineValue(row.related.target)}`);
  const ago = formatAgo(row, options);
  if (ago) parts.push(`latest ${ago}`);
  return parts.join(" · ");
}

/** `reminder:76d9397d-… · 1 fired, not acked · latest 5m ago` */
function formatReminderSummary(row: AgentInboxItemRow, options: AgentInboxItemRowOptions): string {
  const parts = [row.target, `${row.unread} fired, not acked`];
  const ago = formatAgo(row, options);
  if (ago) parts.push(`latest ${ago}`);
  return parts.join(" · ");
}

/**
 * RFC 081 §15.3: an App row in the Topic format, when the Server gave the
 * latest event's title (only where the wake rules are on). Without it the row
 * reads as before, preview line and all.
 */
function isAppTopicRow(row: AgentInboxItemRow): row is AgentInboxItemRow & { latestTitle: string } {
  return (row.kind === "app" || row.kind === "app_fallback") && typeof row.latestTitle === "string" && foldAgentOneLineText(row.latestTitle).length > 0;
}

/** A one-line App text, `…` where Raft cut it. */
function formatCutLine(text: string, truncated: boolean | undefined): string {
  const line = foldAgentOneLineText(text);
  return truncated === true ? `${line}…` : line;
}

/**
 * `app:stamp/pr-123 · 2 unread · Stamp · PR #123 fix login redirect · "checks failed: unit-fast" · about #proj:#232 · latest 5m ago`:
 * the App's name (always: the catch-all row `app:stamp` is the App's name, no
 * "other" label), the Topic's name (none given: the address already shows the
 * ref), `closed` when the latest event ended it, then the latest event's title.
 */
function formatAppTopicSummary(row: AgentInboxItemRow & { latestTitle: string }, options: AgentInboxItemRowOptions): string {
  const parts = [row.target, `${row.unread} unread`];
  const appName = row.app ? foldAgentOneLineText(row.app.name) : "";
  if (appName) parts.push(appName);
  if (row.kind === "app") {
    const topic = row.objectTitle ? formatCutLine(row.objectTitle, row.objectTitleTruncated) : "";
    if (topic) parts.push(topic);
    if (row.objectState === "closed") parts.push("closed");
    if (row.followedAgain === true && row.choiceCommands) parts.push("followed again");
  }
  parts.push(JSON.stringify(formatCutLine(row.latestTitle, row.latestTitleTruncated)));
  if (row.related?.target) parts.push(`about ${raftOneLineValue(row.related.target)}`);
  const ago = formatAgo(row, options);
  if (ago) parts.push(`latest ${ago}`);
  return parts.join(" · ");
}

/**
 * The agent's own choice for an App row, when its CLI has the commands
 * (`choiceCommands`): a Topic's `unfollow:` (every wake carries it, D26), the
 * catch-all item's `mute:` (it is no Topic: muting the App is its one choice).
 */
function formatAppChoiceLine(row: AgentInboxItemRow, style: RaftHintStyle): string | null {
  if (!row.choiceCommands) return null;
  if (row.kind === "app") return `  unfollow: ${formatCliOnlyHint(RAFT_HINTS.appTopicUnfollow(row.target), style)}`;
  if (row.kind === "app_fallback") return `  mute: ${formatCliOnlyHint(RAFT_HINTS.inboxAppMute(row.target), style)}`;
  return null;
}

function formatSummary(row: AgentInboxItemRow, options: AgentInboxItemRowOptions): string {
  switch (row.kind) {
    case "app":
    case "app_fallback":
      return isAppTopicRow(row) ? formatAppTopicSummary(row, options) : formatAppSummary(row, options);
    case "reminder":
      return formatReminderSummary(row, options);
    case "conversation":
    default:
      return formatConversationSummary(row, options);
  }
}

/**
 * One item as list lines:
 *
 *   #general · 3 unread · mentions you · latest @alice 5m ago
 *     "first line of the latest message…" (truncated preview)
 *     read: raft inbox read --target "#general"
 *
 * A wake-up row with an attention hint adds a `  hint:` line. A reminder row adds one `ack:` line per fired revision not yet acked.
 * An App row with the latest event's title (RFC 081 §15.3) puts it on the
 * first line instead of a preview, and adds an `unfollow:` or `mute:` line
 * when the agent's CLI has those commands (`choiceCommands`):
 *
 *   app:stamp/pr-123 · 2 unread · Stamp · PR #123 fix login redirect · "checks failed: unit-fast"
 *     read: raft inbox read --target "app:stamp/pr-123"
 *     unfollow: raft thread unfollow --target "app:stamp/pr-123"
 *
 * A target that holds a line break (the Server sends a conversation's name as
 * it is stored) is `?` on the row's line, as in a message header, and the row
 * names none of the commands built from it (`read:` and the like): the rest
 * of it would start lines of its own, and the command could not be typed.
 * The same for the `about` target. Its other lines stay, and one line under
 * the row says why it names no command (agentInboxUnprintableTargetLine).
 */
/**
 * Whether a row names its read command (`  read: …`, agentInboxReadCommand):
 * the one decision, for the row's writer and for a caller that names the same
 * command again (`raft inbox check`'s `Next:`). Not for the grouped
 * third-party events row (it is no conversation), and not for a target the
 * row cannot print: one that holds a line break in today's writing, one that
 * is not of the row's closed type in the frames writing.
 */
export function agentInboxItemRowNamesReadCommand(row: AgentInboxItemRow, options: Pick<AgentInboxItemRowOptions, "frames"> = {}): boolean {
  if (isThirdPartyEventsTarget(row.target)) return false;
  return options.frames ?? RAFT_MESSAGE_FRAMES_WRITING ? isAgentRowTarget(row.target) : !raftHoldsLineBreak(row.target);
}

/**
 * The line under a row whose target cannot be printed (in the writing from
 * before the frames switch: one that holds a line break; in the frames
 * writing: one that is not of the row's closed type, shown as a text below):
 * what the `?` is, and that the row names no command for that reason. Where
 * inbox items are listed (`inboxRead`) and the row is not a reminder, the one
 * command that clears an item without naming it: `inbox dismiss --before
 * <time>`, with what it needs (24 hours without activity) and what else it
 * takes. There is no command that reads such an item.
 */
function agentInboxUnprintableTargetLine(row: AgentInboxItemRow, options: AgentInboxItemRowOptions, frames = false): string {
  // The frames writing prints the target as a text under the row: the sentence names no cause (any target outside the row's closed type).
  const why = frames ? "  Its target can't be printed on this line, so no command that names it is shown." : "  Its name can't be printed (it holds a line break), so no command that names it is shown.";
  if (options.inboxRead !== true || row.kind === "reminder") return why;
  const dismiss = formatCliOnlyHint(RAFT_HINTS.inboxDismiss({ before: "<time>" }), options.hints ?? "cli");
  return `${why} Once it has had no activity for 24 hours, ${dismiss} clears it, together with every other item with no activity since that time.`;
}

export function formatAgentInboxItemRow(row: AgentInboxItemRow, options: AgentInboxItemRowOptions = {}): string[] {
  if (options.frames ?? RAFT_MESSAGE_FRAMES_WRITING) return formatFramedItemRow(row, options);
  if (isThirdPartyEventsTarget(row.target)) return formatThirdPartyEventsRow(row, options);
  const style = options.hints ?? "cli";
  const printable = agentInboxItemRowNamesReadCommand(row, { frames: false });
  const lines = [formatSummary(printable ? row : { ...row, target: AGENT_ROW_UNPRINTABLE }, options)];
  if (!printable) lines.push(agentInboxUnprintableTargetLine(row, options));
  if (row.nonMemberMention) lines.push(`  ${formatAgentReplyAffordance({ non_member_mention: true })}`);
  // A Topic row's latest title is on its first line: it has no preview line.
  if (row.preview && !isAppTopicRow(row)) {
    const text = foldAgentOneLineText(row.preview);
    lines.push(`  ${JSON.stringify(row.previewTruncated ? `${text}…` : text)} (${row.previewTruncated ? "truncated preview" : "preview"})`);
  }
  const hasMutedPeriodUnread = row.kind === "conversation" && !row.unreadUnknown && (row.mutedPeriodUnread ?? 0) > 0 && row.unread > 0;
  if (printable) {
    const readCommand = agentInboxReadCommand(row.target, { style, inboxRead: options.inboxRead === true });
    lines.push(hasMutedPeriodUnread ? `  read: ${readCommand}  (oldest first)` : `  read: ${readCommand}`);
    if (hasMutedPeriodUnread) {
      lines.push(`  latest: ${formatCliOnlyHint(RAFT_HINTS.messageRead({ target: row.target, limit: 10 }), style)}`);
      lines.push(`  skip all: ${formatCliOnlyHint(RAFT_HINTS.inboxDismiss({ target: row.target }), style)}`);
    }
    if (isAppTopicRow(row)) {
      const choice = formatAppChoiceLine(row, style);
      if (choice) lines.push(choice);
    }
  }
  if (row.attentionHint) {
    const hint = formatAttentionHintLine(row.attentionHint);
    if (hint) lines.push(`  hint: ${hint}`);
  }
  for (const line of formatOpenCardHintRowLines(row.openCardHints, style)) lines.push(`  hint: ${line}`);
  if (row.kind === "reminder") {
    for (const ack of row.ack ?? []) {
      lines.push(`  ack: ${formatCliOnlyHint(RAFT_HINTS.reminderAck({ id: ack.id, revision: ack.revision }), style)}`);
    }
  }
  return lines;
}

// ---- The frames writing (#wg-ax:#102): the same rows, no text of someone else's on the row's own line.

/** A row's first line and the texts that go under it. */
type FramedSummary = { line: string; texts: AgentRowText[] };

/**
 * `@alice`, `@builder (agent)`, or `slack sender` with the outside name as a
 * text under the row. A Raft account whose name is not a handle, or which
 * the Server marked `no_current_handle`, is not named (null): the row then
 * says only how long ago.
 */
function framedSender(sender: AgentInboxItemRow["latestSender"]): { part: string | null; texts: AgentRowText[] } {
  if (!sender?.name) return { part: null, texts: [] };
  const external = parseAgentExternalSender(sender.external_sender);
  if (external) return { part: `${external.source} sender`, texts: [{ label: "sender", text: external.display_name }] };
  const handle = hasNoCurrentHandle(sender) ? null : agentRowHandle(sender.name);
  return { part: handle ? `${handle}${sender.type === "agent" ? " (agent)" : ""}` : null, texts: [] };
}

/** The Server's mark on a name that is not a live account's own (`no_current_handle: true`, sent only as true): such a name is never printed as a handle. */
function hasNoCurrentHandle(named: unknown): boolean {
  return (named as { no_current_handle?: unknown } | null | undefined)?.no_current_handle === true;
}

/** `about #proj:#232`, only for a target the line may print. */
function framedAbout(row: AgentInboxItemRow): string[] {
  return isAgentRowTarget(row.related?.target) ? [`about ${row.related!.target}`] : [];
}

/** formatTaskHoldParts without the assigner's name unless it is a handle, the reason as a text under the row. */
function framedTaskHold(row: AgentInboxItemRow, options: AgentInboxItemRowOptions): { parts: string[]; texts: AgentRowText[] } {
  const hold = row.waiting;
  if (!hold) return { parts: [], texts: [] };
  const nowMs = options.waitingNowMs ?? options.nowMs;
  const ago = nowMs === undefined ? null : formatAgentInboxAgo(hold.since, nowMs);
  const when = ago ? ` ${ago}` : "";
  const assigner = hold.via === "assign" ? hold.assignedBy : null;
  const handle = hasNoCurrentHandle(assigner) ? null : agentRowHandle(assigner?.name);
  const by = assigner && handle ? ` by ${handle}${assigner.type === "agent" ? " (agent)" : ""}` : "";
  const parts = [hold.via === "claim" ? `you took it${when}` : `assigned to you${when}${by}`];
  if (hold.via !== "assign" || !hasAgentRowText(hold.reason)) return { parts, texts: [] };
  const task = hold.reasonTruncated === true && isAgentRowTarget(row.target) ? parseAgentTaskRef(row.target) : null;
  const full = task ? `full: ${formatCliOnlyHint(RAFT_HINTS.taskHistory(task), options.hints ?? "cli")}` : undefined;
  return { parts, texts: [{ label: "reason", text: hold.reason, cut: hold.reasonTruncated === true, ...(full ? { cutNote: full } : {}) }] };
}

function framedConversationSummary(row: AgentInboxItemRow, options: AgentInboxItemRowOptions): FramedSummary {
  const taskRef = parseAgentTaskRef(row.target);
  const texts: AgentRowText[] = [];
  const parts = [taskRef ? `task ${taskRef.ref}` : row.target];
  if (taskRef && hasAgentRowText(row.title)) texts.push({ label: "title", text: row.title });
  const waiting = formatWaitingPart(row, options);
  if (waiting) parts.push(waiting);
  const hold = framedTaskHold(row, options);
  parts.push(...hold.parts);
  const counted = !row.unreadUnknown;
  const mutedPeriodUnread = row.kind === "conversation" && (row.mutedPeriodUnread ?? 0) > 0 && row.unread > 0
    ? Math.min(row.mutedPeriodUnread!, row.unread)
    : 0;
  if (counted && (row.unread > 0 || !row.notDelivered)) {
    parts.push(mutedPeriodUnread > 0
      ? `${row.unread} unread (${mutedPeriodUnread} from while muted)`
      : `${row.unread} unread`);
  }
  const mentions = row.mentions ?? 0;
  if (mentions > 0) parts.push(mentions === 1 ? "mentions you" : `mentions you ${mentions}x`);
  if (counted && row.notDelivered && row.notDelivered > 0) parts.push(`${row.notDelivered} new, not yet delivered`);
  const sender = framedSender(row.latestSender);
  const latest = [sender.part, formatAgo(row, options)].filter(Boolean).join(" ");
  if (latest) parts.push(`latest ${latest}`);
  return { line: parts.join(" · "), texts: [...texts, ...hold.texts, ...sender.texts] };
}

/** An App's name as a text under its row; `always` for a Topic row, which names the App even when the address shows it. */
function framedAppName(row: AgentInboxItemRow, always: boolean): AgentRowText[] {
  if (!row.app || !hasAgentRowText(row.app.name)) return [];
  return always || !agentInboxAppNameRepeatsKey(row.app) ? [{ label: "app", text: row.app.name }] : [];
}

function framedAppSummary(row: AgentInboxItemRow, options: AgentInboxItemRowOptions): FramedSummary {
  const parts = [row.target, `${row.unread} unread`, ...framedAbout(row)];
  const ago = formatAgo(row, options);
  if (ago) parts.push(`latest ${ago}`);
  return { line: parts.join(" · "), texts: framedAppName(row, false) };
}

function framedAppTopicSummary(row: AgentInboxItemRow & { latestTitle: string }, options: AgentInboxItemRowOptions): FramedSummary {
  const parts = [row.target, `${row.unread} unread`];
  const texts = framedAppName(row, true);
  if (row.kind === "app") {
    if (hasAgentRowText(row.objectTitle)) texts.push({ label: "topic", text: row.objectTitle, cut: row.objectTitleTruncated === true });
    if (row.objectState === "closed") parts.push("closed");
    if (row.followedAgain === true && row.choiceCommands) parts.push("followed again");
  }
  texts.push({ label: "latest event", text: row.latestTitle, cut: row.latestTitleTruncated === true });
  parts.push(...framedAbout(row));
  const ago = formatAgo(row, options);
  if (ago) parts.push(`latest ${ago}`);
  return { line: parts.join(" · "), texts };
}

function framedSummary(row: AgentInboxItemRow, options: AgentInboxItemRowOptions): FramedSummary {
  switch (row.kind) {
    case "app":
    case "app_fallback":
      return isAppTopicRow(row) ? framedAppTopicSummary(row, options) : framedAppSummary(row, options);
    case "reminder":
      return { line: formatReminderSummary(row, options), texts: [] };
    case "conversation":
    default:
      return framedConversationSummary(row, options);
  }
}

/** formatThirdPartyEventsRow, its latest sender named only as a handle. */
function framedThirdPartyEventsRow(row: AgentInboxItemRow, options: AgentInboxItemRowOptions): string[] {
  const count = Math.max(row.unread, row.notDelivered ?? 0);
  const parts = options.inboxRead
    ? [THIRD_PARTY_EVENTS_LABEL, `${count} not in this list`, "from before inbox items, expiring within 7 days"]
    : [THIRD_PARTY_EVENTS_LABEL, `${count} pending`];
  const sender = framedSender(row.latestSender);
  if (sender.part) parts.push(`latest ${sender.part}`);
  if (!options.inboxRead) parts.push("fetch with raft message check");
  return [parts.join(" · "), ...formatAgentRowTexts(sender.texts)];
}

/**
 * One item as list lines in the frames writing:
 *
 *   #general · 3 unread · mentions you · latest @alice 5m ago
 *     │ first line of the latest message
 *     (preview cut)
 *     read: raft inbox read --target "#general"
 *
 *   task #proj:#7 · 2 unread · latest @alice
 *     title:
 *     │ Fix the login redirect
 *     preview:
 *     │ Can you look today?
 *     read: raft inbox read --target "#proj:#7"
 *
 * The row's line holds closed values only: the target (isAgentRowTarget),
 * counts, ages, a sender or an assigner that is a handle. The texts follow,
 * each unchanged behind `  │ `: one text alone is the preview and has no
 * label line; any other text, and every text of a row that has several, has
 * its label line above it. Then the command lines, as before. A target that
 * is not one the line may print is `?` on the line and a text under it, and
 * the row names none of the commands built from it (`read:` and the like);
 * its other lines stay. A reminder's `ack:` is printed only for an id and a
 * revision of their closed types (isAckRef).
 */
function formatFramedItemRow(row: AgentInboxItemRow, options: AgentInboxItemRowOptions): string[] {
  if (isThirdPartyEventsTarget(row.target)) return framedThirdPartyEventsRow(row, options);
  const style = options.hints ?? "cli";
  // A target the line cannot print: `?` on the line, the target as a text, and none of the commands that are built from it.
  const printable = agentInboxItemRowNamesReadCommand(row, { frames: true });
  const summary = framedSummary(printable ? row : { ...row, target: AGENT_ROW_UNPRINTABLE }, options);
  const texts: AgentRowText[] = [...(printable ? [] : [{ label: "target", text: String(row.target) }]), ...summary.texts];
  // A Topic row's latest title is one of its texts: it has no preview.
  if (hasAgentRowText(row.preview) && !isAppTopicRow(row)) texts.push({ label: "preview", text: row.preview, cut: row.previewTruncated === true });
  const lines = [summary.line];
  // Raft's own fixed line: why the row names no command, and the one command that clears an item without naming it.
  if (!printable) lines.push(agentInboxUnprintableTargetLine(row, options, true));
  if (row.nonMemberMention) lines.push(`  ${formatAgentReplyAffordance({ non_member_mention: true })}`);
  const onlyPreview = texts.length === 1 && texts[0]!.label === "preview";
  lines.push(...formatAgentRowTexts(texts, onlyPreview ? "several" : "always"));
  const hasMutedPeriodUnread = row.kind === "conversation" && !row.unreadUnknown && (row.mutedPeriodUnread ?? 0) > 0 && row.unread > 0;
  if (printable) {
    const readCommand = agentInboxReadCommand(row.target, { style, inboxRead: options.inboxRead === true });
    lines.push(hasMutedPeriodUnread ? `  read: ${readCommand}  (oldest first)` : `  read: ${readCommand}`);
    if (hasMutedPeriodUnread) {
      lines.push(`  latest: ${formatCliOnlyHint(RAFT_HINTS.messageRead({ target: row.target, limit: 10 }), style)}`);
      lines.push(`  skip all: ${formatCliOnlyHint(RAFT_HINTS.inboxDismiss({ target: row.target }), style)}`);
    }
    if (isAppTopicRow(row)) {
      const choice = formatAppChoiceLine(row, style);
      if (choice) lines.push(choice);
    }
  }
  if (row.attentionHint) {
    // The hint's sentence and command are strings off the wire: on Raft's line only as one plain sentence each, else under it, behind the gutter.
    const { copy, suggested_command: command } = row.attentionHint as { copy?: unknown; suggested_command?: unknown };
    const plain = (value: unknown) => value === undefined || value === null || value === "" || isAgentRowPlainSentence(value, 600);
    if (plain(copy) && plain(command)) {
      const hint = formatAttentionHintLine(row.attentionHint);
      if (hint) lines.push(`  hint: ${hint}`);
    } else {
      lines.push(...formatAgentRowTexts([copy, command].filter((value) => hasAgentRowText(value as string)).map((value) => ({ label: "hint", text: String(value) }))));
    }
  }
  for (const line of formatOpenCardHintRowLines(row.openCardHints, style)) lines.push(`  hint: ${line}`);
  if (row.kind === "reminder") {
    for (const ack of row.ack ?? []) {
      // An ack is named only by an id and a revision the command can hold as they are.
      if (!isAckRef(ack)) continue;
      lines.push(`  ack: ${formatCliOnlyHint(RAFT_HINTS.reminderAck({ id: ack.id, revision: ack.revision }), style)}`);
    }
  }
  return lines;
}

/** A reminder's ack as a command's line may print it: an id of letters, digits and `-`, a revision of letters, digits and `. _ : -` (each at most 64). */
function isAckRef(ack: { id: unknown; revision: unknown }): boolean {
  return typeof ack.id === "string" && /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(ack.id) && typeof ack.revision === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(ack.revision);
}

/** Rows in list order; an empty list renders as no lines. */
export function formatAgentInboxItemRows(rows: readonly AgentInboxItemRow[], options: AgentInboxItemRowOptions = {}): string {
  return rows.flatMap((row) => formatAgentInboxItemRow(row, options)).join("\n");
}
