import type { AgentApiInboxItemRow } from "./agentApiContract";
import { formatHint, RAFT_HINTS, type RaftHint, type RaftHintStyle } from "./agentOps/hint";
import { foldAgentOneLineText, formatAgentSenderRef, parseAgentExternalSender } from "./agentMessageText";
import {
  formatAgentReplyAffordance,
  isThirdPartyEventsTarget,
  THIRD_PARTY_EVENTS_LABEL,
  type AgentInboxTargetRow,
} from "./agentInbox";
import type { AttentionHint } from "./attentionDependencyOracle";
import { parseAgentTaskRef } from "./agentText/taskRef";
import { formatAgentInboxWaitSince, isAgentInboxWaitingRow } from "./agentInboxWaiting";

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
    latestSender: row.latestSenderName
      ? { name: row.latestSenderName, type: pendingSenderType(row.latestSenderType), ...(row.latestExternalSender ? { external_sender: row.latestExternalSender } : {}) }
      : null,
    preview: preview ? preview.text : null,
    previewTruncated: preview?.truncated === true,
    firstUnreadAt: null,
    latestAt: null,
    preLaunch: false,
    ...(row.waitingSince ? { waitingSince: row.waitingSince } : {}),
  };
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
  if (row.latestSender?.name) parts.push(`latest ${formatAgentSenderRef(foldAgentOneLineText(row.latestSender.name), parseAgentExternalSender(row.latestSender.external_sender))}`);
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
 * the agent, then the hand-over's reason. `assigned to you 2h ago by @alice`,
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
  const by = assigner && name ? ` by @${name}${assigner.type === "agent" ? " (agent)" : ""}` : "";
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
  const sender = row.latestSender?.name
    ? `${formatAgentSenderRef(foldAgentOneLineText(row.latestSender.name), parseAgentExternalSender(row.latestSender.external_sender))}${row.latestSender.type === "agent" ? " (agent)" : ""}`
    : null;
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
  if (row.related?.target) parts.push(`about ${row.related.target}`);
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
  if (row.related?.target) parts.push(`about ${row.related.target}`);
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
 */
export function formatAgentInboxItemRow(row: AgentInboxItemRow, options: AgentInboxItemRowOptions = {}): string[] {
  if (isThirdPartyEventsTarget(row.target)) return formatThirdPartyEventsRow(row, options);
  const style = options.hints ?? "cli";
  const lines = [formatSummary(row, options)];
  if (row.nonMemberMention) lines.push(`  ${formatAgentReplyAffordance({ non_member_mention: true })}`);
  // A Topic row's latest title is on its first line: it has no preview line.
  if (row.preview && !isAppTopicRow(row)) {
    const text = foldAgentOneLineText(row.preview);
    lines.push(`  ${JSON.stringify(row.previewTruncated ? `${text}…` : text)} (${row.previewTruncated ? "truncated preview" : "preview"})`);
  }
  const hasMutedPeriodUnread = row.kind === "conversation" && !row.unreadUnknown && (row.mutedPeriodUnread ?? 0) > 0 && row.unread > 0;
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
  if (row.attentionHint) {
    const hint = formatAttentionHintLine(row.attentionHint);
    if (hint) lines.push(`  hint: ${hint}`);
  }
  if (row.kind === "reminder") {
    for (const ack of row.ack ?? []) {
      lines.push(`  ack: ${formatCliOnlyHint(RAFT_HINTS.reminderAck({ id: ack.id, revision: ack.revision }), style)}`);
    }
  }
  return lines;
}

/** Rows in list order; an empty list renders as no lines. */
export function formatAgentInboxItemRows(rows: readonly AgentInboxItemRow[], options: AgentInboxItemRowOptions = {}): string {
  return rows.flatMap((row) => formatAgentInboxItemRow(row, options)).join("\n");
}
