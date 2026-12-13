import { formatWorkerInboxReadEntry, formatWorkerInboxRow } from "@botiverse/raft-shared/src/agentText/workers";
import { formatWorkerProgressPart, WORKER_ROW_PROGRESS_MAX_CHARS } from "@botiverse/raft-shared/src/agentText/workerCli";
import {
  AGENT_INBOX_REMINDER_TARGET_PREFIX,
  agentInboxItemRowFromPendingTarget,
  agentInboxItemRowNamesReadCommand,
  agentInboxReadCommand,
  foldAgentOneLineText,
  formatAgentInboxAppItems as sharedFormatAgentInboxAppItems,
  formatAgentInboxDismissedText,
  formatAgentInboxItemRow,
  formatAgentInboxReadText,
  formatAgentInboxPeopleWaitingShort,
  formatAgentInboxWaitSince,
  formatHint,
  groupAgentInboxRows,
  isAgentInboxWaitingRow,
  layoutAgentInboxRowGroups,
  isThirdPartyEventsTarget,
  RAFT_HINTS,
  raftOneLineValue,
} from "@botiverse/raft-shared/src/agentCliSurface";
export type {
  AgentInboxTargetRow as InboxTargetRow,
  AgentInboxAppItem as InboxAppItem,
  AgentInboxItem as InboxItem,
} from "@botiverse/raft-shared";

import { axSurface } from "../../core/renderer";
import { formatMessageLine, type MessageLike } from "../message/_format";
import type {
  AgentApiInboxConversation,
  AgentApiInboxDismissResponse,
  AgentApiInboxItemRow,
  AgentApiInboxListResponse,
  AgentApiInboxReadEntry,
  AgentApiInboxReadResponse,
  AgentApiInboxView,
  AgentInboxAppItem,
  AgentInboxItemRow,
  AgentInboxSourceSeal,
  AgentInboxTargetRow,
} from "@botiverse/raft-shared";

// The shared inbox projections render both here and inside daemon inbox
// notices; on the CLI side they are reply surfaces in their own right.
export const formatAgentInboxAppItems = axSurface(
  "App-sourced inbox item rows.",
  sharedFormatAgentInboxAppItems,
  {
    examples: [
      { args: [[{ source: "app", itemId: "it-1", appId: "reminder", notificationClass: "fire", sourceRef: { kind: "reminder", id: "76d9397d" }, primaryAction: { kind: "run_command", commandId: "reminder.ack" }, actionCli: "raft reminder log", retention: "until_explicit_ack", title: "Reminder fired" }]] },
      {
        title: "a Computer-local item the agent may dismiss (the Cleaner's)",
        args: [[{ source: "app", itemId: "714fbfc6-2d3e-5a1b-a9c4-0f6e8d7c5b3a", appId: "system.cleaner", notificationClass: "disk_space_hint", sourceRef: { kind: "backup_ignore_hint", id: "agent-1" }, primaryAction: { kind: "run_command", commandId: "cleaner.disk_guidance" }, actionCli: 'raft manual get agent --intent "Keep your workspace migratable" --reason "Cleaner reminder about .raftbackupignore"', retention: "transient", title: "Review .raftbackupignore", summary: "Over half the move size limit (60%). Largest folders that still move: checkouts/, archive/." }]],
      },
    ],
  },
);

// ---------------------------------------------------------------------------
// `raft inbox check`: the agent's Activity panel.
//
// One entry point, no required flags. The server list is the durable unread
// set (newest activity first, keyset-paged); a managed runner's daemon snapshot
// only annotates it ("N new, not yet delivered") and contributes app items and
// the seal registry. Every row carries its one `read:` command and the output
// ends with exactly one `Next:` line.
// ---------------------------------------------------------------------------

/** A `worker:<name>` row of the daemon's snapshot. */
export type WorkerInboxRow = { target: string; unread: number; object: string; summary: string };

export type InboxCheckInput = {
  view: AgentApiInboxView;
  before?: number;
  list: AgentApiInboxListResponse;
  /** Managed runners only: the daemon's pending (not yet delivered) targets. */
  pendingRows?: readonly AgentInboxTargetRow[];
  appItems?: readonly AgentInboxAppItem[];
  seals?: readonly AgentInboxSourceSeal[];
  /** Worker v1, managed runners: one row per `worker:<name>` with unread items (its Workers' ends and reports), from the daemon. */
  workerRows?: readonly WorkerInboxRow[];
  /** Managed runner whose daemon snapshot could not be read. */
  daemonError?: string;
  /**
   * No daemon at all (external agent): say app items/seals are unavailable.
   * Conversation-only list only: with inbox items the server lists app items
   * and reminders itself.
   */
  appItemsUnavailable?: boolean;
  nowMs: number;
};

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** `next`: null for a row with nothing to run (inbox items on, the grouped pre-launch events row). */
/** `unreadable`: the row names no read command of its own (a target it cannot print), so the page has no `Next:` to give for it. */
type RenderedRow = { lines: string[]; next: string | null; unreadable?: true };

/**
 * The rows in the inbox order (shared groupAgentInboxRows, as the wake-up
 * notice lists them): people waiting on the agent first, the longest wait
 * first, then everything else in list order; the two labels only when both
 * groups have rows. `rendered`: every row, in that order (for `Next:`).
 */
function renderGroupedRows(rows: readonly AgentInboxItemRow[], nowMs: number, inboxRead: boolean): { lines: string[]; rendered: RenderedRow[]; waiting: number; labelled: boolean } {
  const groups = groupAgentInboxRows(rows);
  const renderedByRow = new Map(rows.map((row) => [row, renderRow(row, nowMs, inboxRead)] as const));
  const lines = layoutAgentInboxRowGroups(groups, (row) => renderedByRow.get(row)!.lines);
  return {
    lines,
    rendered: [...groups.waiting, ...groups.others].map((row) => renderedByRow.get(row)!),
    waiting: groups.waiting.length,
    labelled: groups.waiting.length > 0 && groups.others.length > 0,
  };
}

// Rows render through the shared formatter (RFC 081 D16), the same one the
// daemon's wake-up notice uses; this file only maps the data sources (the
// server's durable list, the daemon's not-yet-delivered snapshot) onto its
// row fields. `inboxRead`: the server lists inbox items, so every row is read
// with `raft inbox read`.
/**
 * Worker v1: a conversation one of the agent's Workers holds (the Computer's
 * proxy marks it `delegated`). It is not unread and has no read command:
 * reading it would only move the agent's own read position. Verbatim from the
 * reviewed surfaces page, with the Worker's object in brackets only when it
 * is not the row's own target (a task's source thread); the Worker's latest
 * progress line ends the row.
 */
function renderDelegatedRow(target: string, delegated: { worker: string; object: string; newCount: number; progress?: { text: string; ageMs: number } | null }): RenderedRow {
  const progress = delegated.progress ? ` · ${formatWorkerProgressPart(delegated.progress, WORKER_ROW_PROGRESS_MAX_CHARS)}` : "";
  // The target is the Server's and the object comes with it: one holding a line break is `?` (raftOneLineValue), as in the other rows, and an object that does names no `see:` command.
  const object = delegated.object.toLowerCase() === target.toLowerCase() ? "" : ` (${raftOneLineValue(delegated.object)})`;
  const head = `${raftOneLineValue(target)} · with ${delegated.worker}${object} · ${delegated.newCount} new${progress}`;
  return {
    lines: raftOneLineValue(delegated.object) === delegated.object ? [head, `  see: raft worker list "${delegated.object}"`] : [head],
    next: null,
  };
}

function renderRow(row: AgentInboxItemRow, nowMs: number, inboxRead: boolean): RenderedRow {
  if (row.delegated) return renderDelegatedRow(row.target, row.delegated);
  const lines = formatAgentInboxItemRow(row, { nowMs, inboxRead });
  const read = agentInboxReadCommand(row.target, { inboxRead });
  if (isThirdPartyEventsTarget(row.target)) {
    // `message check` is gone where items are listed (RFC 081 D10): these
    // pre-launch events can't be read, so the Next step is another row's.
    return { lines, next: inboxRead ? null : "fetch the third-party app events above: raft message check" };
  }
  // `Next:` names a row's read command only when the row does: a row leaves
  // it out for a target it cannot print (in either writing), and the command
  // built from that target here would put the target's own lines on the page.
  if (!agentInboxItemRowNamesReadCommand(row)) return { lines, next: null, unreadable: true };
  return { lines, next: inboxRead ? `read the first item above: ${read}` : `read the first conversation above: ${read}` };
}

/** The fields a conversation row has that a server without inbox items does not send. */
function conversationRowDefaults(target: string): Pick<AgentApiInboxItemRow, "target" | "kind" | "preview" | "previewTruncated" | "firstUnreadAt" | "preLaunch"> {
  return { target, kind: "conversation", preview: null, previewTruncated: false, firstUnreadAt: null, preLaunch: false };
}

/**
 * A conversation row's latest sender as the item row carries it. The Server names its kind (`latestSenderType`) beside
 * the name: an agent reads `@name (agent)`, as on an item row. From a Server that sends no kind (or sent it only with
 * the mark) the sender reads as a person's, as before. Its mark (`latestSenderNoCurrentHandle`: the name is not a live
 * account's own handle) picks the fixed word the row prints instead of `@name`.
 */
function latestSenderOf(name: string | null | undefined, row?: { latestSenderType?: unknown; latestSenderNoCurrentHandle?: unknown }): AgentApiInboxItemRow["latestSender"] {
  if (!name) return null;
  return {
    name,
    type: row?.latestSenderType === "agent" ? "agent" : "user",
    ...(row?.latestSenderNoCurrentHandle === true ? { no_current_handle: true } : {}),
  };
}

function conversationRow(item: AgentApiInboxConversation, pending: AgentInboxTargetRow | undefined): AgentInboxItemRow {
  return {
    ...conversationRowDefaults(item.target),
    title: typeof item.title === "string" ? item.title : null,
    unread: item.unread,
    mentions: item.mentions,
    notDelivered: pending?.pendingCount ?? 0,
    // The grouped app-events row is named from the daemon's pending row when it has a name (nullish, as before the mark: an empty one is kept).
    latestSender: isThirdPartyEventsTarget(item.target) && pending?.latestSenderName != null
      ? latestSenderOf(pending.latestSenderName)
      : latestSenderOf(item.latestSenderName, item),
    latestAt: item.latestAt,
    ...(item.delegated ? { delegated: item.delegated } : {}),
    ...(typeof item.waitingSince === "string" ? { waitingSince: item.waitingSince } : {}),
    ...(item.waiting ? { waiting: item.waiting } : {}),
  };
}

// A daemon-pending target maps through the shared row mapping, the one the
// daemon's wake-up notice uses too (RFC 081 D16).
const pendingOnlyRow = (row: AgentInboxTargetRow): AgentInboxItemRow => agentInboxItemRowFromPendingTarget(row);

/**
 * The header counts the server's totals plus the daemon-pending conversations
 * the server's list does not show yet (`extraPending`: pendingNotListed in the
 * `"unread"` view, so the mentions view's "of N unread conversations" is the
 * unread view's N). Without them the header said "0 unread conversations"
 * above a row saying "1 new, not yet delivered".
 *
 * `hasOtherItems`: app or reminder rows follow, so "nothing unread" would be
 * wrong; it says there are no unread conversations instead.
 */
function formatHeader(input: InboxCheckInput, extraPending: readonly AgentInboxTargetRow[], hasOtherItems = false): string {
  // The grouped app-events row is not a conversation.
  const pending = extraPending.filter((row) => !isThirdPartyEventsTarget(row.target));
  const totals = {
    conversations: input.list.totals.conversations + pending.length,
    dms: input.list.totals.dms + pending.filter((row) => row.flags.includes("dm")).length,
    mentions: input.list.totals.mentions + pending.filter((row) => row.flags.includes("mention")).length,
  };
  const nothing = hasOtherItems || extraPending.length > 0 ? "Inbox: no unread conversations." : "Inbox: nothing unread.";
  const breakdown = `${plural(totals.dms, "DM")}, ${totals.mentions} with mentions`;
  if (input.view === "mentions") {
    if (totals.mentions === 0) {
      return totals.conversations === 0
        ? nothing
        : `Inbox: no unread mentions (${plural(totals.conversations, "unread conversation")} in total).`;
    }
    return `Inbox: ${plural(totals.mentions, "conversation")} with unread mentions (of ${plural(totals.conversations, "unread conversation")}).`;
  }
  if (totals.conversations === 0) return nothing;
  const waiting = formatWaitingHeaderPart(input, pending);
  if (waiting) return `Inbox: ${plural(totals.conversations, "unread conversation")}; ${waiting}.`;
  return `Inbox: ${plural(totals.conversations, "unread conversation")} (${breakdown}).`;
}

/**
 * `people waiting on you in 3 conversations, longest 1h 12m`: the Server's count of
 * conversations where a person is waiting (first page), plus the
 * daemon-pending ones it does not list yet; null when nobody is waiting (or
 * a Server that does not tell, with nothing pending waiting).
 */
function formatWaitingHeaderPart(input: InboxCheckInput, pendingNotListedRows: readonly AgentInboxTargetRow[]): string | null {
  if (input.before !== undefined) return null;
  const pending = pendingNotListedRows.filter((row) => isAgentInboxWaitingRow({ target: row.target, waitingSince: row.waitingSince }));
  const count = (input.list.waiting?.conversations ?? 0) + pending.length;
  if (count === 0) return null;
  const since = [input.list.waiting?.longestSince, ...pending.map((row) => row.waitingSince)]
    .filter((value): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)))
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const longest = since ? formatAgentInboxWaitSince(since, input.nowMs) : null;
  return `${formatAgentInboxPeopleWaitingShort(count)}${longest ? `, longest ${longest}` : ""}`;
}

function formatSealRegistryText(seals: readonly AgentInboxSourceSeal[], items: readonly AgentInboxAppItem[]): string {
  if (seals.length === 0) return "";
  const lines = seals.map((seal) => {
    const sameSource = items.filter((item) =>
      item.appId === seal.appId
      && item.notificationClass === seal.notificationClass
      && item.sourceRef.kind === seal.sourceRef.kind
      && item.sourceRef.id === seal.sourceRef.id,
    );
    const exact = seal.sourceRef.revision !== undefined
      && sameSource.some((item) => item.sourceRef.revision === seal.sourceRef.revision);
    let status: string;
    if (seal.sourceRef.revision === undefined) {
      status = "DETACHED(id-only)";
    } else if (exact) {
      status = "SEALED(exact)";
    } else if (sameSource.length > 0) {
      const live = [...new Set(sameSource.map((item) => item.sourceRef.revision ?? "(none)"))].sort().join(",");
      status = `STALE(sealed-specimen-mutated) registered_revision=${seal.sourceRef.revision} live_revision=${live}`;
    } else {
      status = `DETACHED(no-live-item) registered_revision=${seal.sourceRef.revision}`;
    }
    return `seal app=${seal.appId} · class=${seal.notificationClass} · source=${seal.sourceRef.kind}:${seal.sourceRef.id} · status=${status} · owner=${seal.owner} · unseal_when=${seal.until}`;
  });
  return `Seal registry:\n${lines.join("\n")}`;
}

/**
 * Rows that are newest activity there is: daemon pending targets the durable list does not show yet (chain lag). First page only.
 * `view`: the mentions view lists only those that mention the agent; its header still counts all of them (`"unread"`).
 */
function pendingNotListed(input: InboxCheckInput, listed: ReadonlySet<string>, view: AgentApiInboxView = input.view): AgentInboxTargetRow[] {
  if (input.before !== undefined) return [];
  return (input.pendingRows ?? []).filter((row) =>
    row.pendingCount > 0
    && !listed.has(row.target)
    && (view === "unread" || row.flags.includes("mention")));
}

/** `More:` and the one `Next:` line; none when there is nothing to do. */
function formatTrailer(input: InboxCheckInput, rows: readonly RenderedRow[]): string[] {
  const { list, view } = input;
  const viewFlag = view === "mentions" ? " --view mentions" : "";
  const trailer: string[] = [];
  if (list.hasMore && list.nextBeforeSeq !== null) {
    trailer.push(`More: raft inbox check${viewFlag} --before ${list.nextBeforeSeq}`);
  }
  const firstNext = rows.find((row) => row.next !== null)?.next;
  if (firstNext) {
    trailer.push(`Next: ${firstNext}`);
  } else if (rows.some((row) => row.unreadable)) {
    // A row whose target cannot be printed has no command to name, and the lines below are not about it.
  } else if (rows.length > 0) {
    trailer.push("Next: nothing to read; those app events expire within 7 days.");
  } else if (input.before !== undefined && (list.totals.conversations > 0)) {
    trailer.push(`Next: no older ${view === "mentions" ? "mentions" : "unread conversations"}; run raft inbox check${viewFlag} for the newest.`);
  } else if (view === "mentions" && list.totals.conversations > 0) {
    trailer.push("Next: run raft inbox check to list all unread conversations.");
  }
  // Nothing to do: the header already says nothing is unread.
  return trailer;
}

function formatDaemonSections(input: InboxCheckInput, appItems: readonly AgentInboxAppItem[]): string[] {
  const sections: string[] = [];
  // Worker v1: each Worker's items are one row, like an app notice (read with `raft inbox read --target worker:<name>`).
  if (input.workerRows?.length) sections.push(input.workerRows.flatMap((row) => formatWorkerInboxRow(row)).join("\n"));
  const appPart = formatAgentInboxAppItems(appItems);
  if (appPart) sections.push(appPart);
  // Seals are checked against every live daemon item, reminders included.
  const sealPart = formatSealRegistryText(input.seals ?? [], input.appItems ?? []);
  if (sealPart) sections.push(sealPart);
  return sections;
}

function formatDaemonError(input: InboxCheckInput): string | null {
  return input.daemonError
    ? `Daemon pending buffer unavailable (${input.daemonError}); not-yet-delivered counts and app items are not shown.`
    : null;
}

/** `layout`: what renderGroupedRows printed; its labels say the order when both groups are there. */
function formatPageHeader(input: InboxCheckInput, header: string, rows: readonly RenderedRow[], layout: { waiting: number; labelled: boolean }): string {
  if (rows.length === 0) return header;
  if (layout.labelled) return header;
  if (layout.waiting > 0) return `${header} Longest wait first.`;
  return header + (input.before === undefined ? " Newest activity first." : ` Activity before seq ${input.before}, newest first.`);
}

/** A server without inbox items (or with them off): the conversation-only list. */
function formatLegacyInboxCheckText(input: InboxCheckInput): string {
  const { list } = input;
  const pendingByTarget = new Map((input.pendingRows ?? []).map((row) => [row.target, row]));
  const listed = new Set(list.items.map((item) => item.target));
  const extraPending = pendingNotListed(input, listed);
  const layout = renderGroupedRows([
    ...extraPending.map(pendingOnlyRow),
    ...list.items.map((item) => conversationRow(item, pendingByTarget.get(item.target))),
  ], input.nowMs, false);
  const rows = layout.rendered;

  const sections: string[] = [formatPageHeader(input, formatHeader(input, pendingNotListed(input, listed, "unread"), Boolean(input.workerRows?.length)), rows, layout)];
  if (rows.length > 0) sections.push(layout.lines.join("\n"));
  const trailer = formatTrailer(input, rows);
  if (trailer.length > 0) sections.push(trailer.join("\n"));
  sections.push(...formatDaemonSections(input, input.appItems ?? []));
  if (input.appItemsUnavailable) sections.push("App items and reminder seals: not available for external agents.");
  const daemonError = formatDaemonError(input);
  if (daemonError) sections.push(daemonError);
  return sections.join("\n\n");
}

/** Reminder app items now come from the server as `reminder:` rows; the daemon's copy would list them twice. */
const REMINDER_APP_ID = "system.reminder";

/** The reminder ids the server lists (full ids from `ack`, and the id in the target, which may be short). */
function listedReminderIdsOf(rows: readonly AgentApiInboxItemRow[]): string[] {
  const ids: string[] = [];
  for (const row of rows) {
    if (row.kind !== "reminder") continue;
    ids.push(row.target.slice(AGENT_INBOX_REMINDER_TARGET_PREFIX.length));
    for (const ack of row.ack ?? []) ids.push(ack.id);
  }
  return ids.filter((id) => id.length > 0);
}

/** Ids may be full or an 8-character short id on either side. */
function isListedReminder(id: string, listed: readonly string[]): boolean {
  return listed.some((other) => other.startsWith(id) || id.startsWith(other));
}

/** ` 2 app items, 1 reminder.` (with what was left out), or "" when there are none. */
function formatOtherItemsCount(rows: readonly AgentApiInboxItemRow[], omitted: AgentApiInboxListResponse["omitted"]): string {
  const apps = rows.filter((row) => row.kind === "app" || row.kind === "app_fallback").length + (omitted?.app ?? 0);
  const reminders = rows.filter((row) => row.kind === "reminder").length + (omitted?.reminder ?? 0);
  const parts = [
    ...(apps > 0 ? [plural(apps, "app item")] : []),
    ...(reminders > 0 ? [plural(reminders, "reminder")] : []),
  ];
  return parts.length > 0 ? ` ${parts.join(", ")}.` : "";
}

/** `N items predate <date>; dismiss without reading: raft inbox dismiss --before <date>` (RFC 081 D12). */
function formatPreLaunchLine(preLaunch: AgentApiInboxListResponse["preLaunch"]): string | null {
  if (!preLaunch || preLaunch.count <= 0) return null;
  const verb = preLaunch.count === 1 ? "predates" : "predate";
  return `${plural(preLaunch.count, "item")} ${verb} ${preLaunch.before}; dismiss without reading: ${formatHint(RAFT_HINTS.inboxDismiss({ before: preLaunch.before }))}`;
}

/** `Not listed: 3 more app items and 1 more reminder; read the ones above first.` */
function formatOmittedLine(omitted: AgentApiInboxListResponse["omitted"]): string | null {
  if (!omitted) return null;
  const parts = [
    ...(omitted.app > 0 ? [`${omitted.app} more ${omitted.app === 1 ? "app item" : "app items"}`] : []),
    ...(omitted.reminder > 0 ? [`${omitted.reminder} more ${omitted.reminder === 1 ? "reminder" : "reminders"}`] : []),
  ];
  return parts.length > 0 ? `Not listed: ${parts.join(" and ")}; read the ones above first.` : null;
}

/**
 * RFC 081 inbox items (`items=true` answered with `rows`): conversations, app
 * items and reminders in the server's order, each read with `raft inbox read`.
 */
function formatItemsInboxCheckText(input: InboxCheckInput, itemRows: readonly AgentApiInboxItemRow[]): string {
  const { list } = input;
  const pendingByTarget = new Map((input.pendingRows ?? []).map((row) => [row.target, row]));
  const listed = new Set([...itemRows.map((row) => row.target), ...list.items.map((item) => item.target)]);
  const extraPending = pendingNotListed(input, listed);
  const layout = renderGroupedRows([
    ...extraPending.map(pendingOnlyRow),
    ...itemRows.map((row): AgentInboxItemRow => (row.kind === "conversation" ? { ...row, notDelivered: pendingByTarget.get(row.target)?.pendingCount ?? 0 } : row)),
  ], input.nowMs, true);
  const rows = layout.rendered;

  const others = formatOtherItemsCount(itemRows, list.omitted);
  const header = formatHeader(input, pendingNotListed(input, listed, "unread"), others !== "" || Boolean(input.workerRows?.length)) + others;
  const sections: string[] = [formatPageHeader(input, header, rows, layout)];
  if (rows.length > 0) sections.push(layout.lines.join("\n"));
  const trailer = formatTrailer(input, rows);
  const preLaunch = formatPreLaunchLine(list.preLaunch);
  if (preLaunch) trailer.push(preLaunch);
  const omitted = formatOmittedLine(list.omitted);
  if (omitted) trailer.push(omitted);
  if (trailer.length > 0) sections.push(trailer.join("\n"));
  // Daemon-local app items still show here, except reminders the server
  // already lists as `reminder:` rows. A reminder that fired before inbox
  // items launched is not an item (it stays on the old path), so the
  // daemon's copy is the only place the agent sees it and its ack command.
  const listedReminderIds = listedReminderIdsOf(itemRows);
  sections.push(...formatDaemonSections(input, (input.appItems ?? []).filter((item) =>
    item.appId !== REMINDER_APP_ID || !isListedReminder(item.sourceRef.id, listedReminderIds))));
  const daemonError = formatDaemonError(input);
  if (daemonError) sections.push(daemonError);
  return sections.join("\n\n");
}

function formatInboxCheckText(input: InboxCheckInput): string {
  const rows = input.list.rows;
  return Array.isArray(rows) ? formatItemsInboxCheckText(input, rows) : formatLegacyInboxCheckText(input);
}

const EXAMPLE_NOW_MS = Date.parse("2026-09-25T12:00:00.000Z");

const EXAMPLE_REMINDER_ID = "76d9397d-1111-4222-8333-444455556666";

/** RFC 081 inbox items: one row of each kind, and a task the agent holds (`waiting`). */
const EXAMPLE_ITEM_ROWS: AgentApiInboxItemRow[] = [
  { target: "#general:#7", kind: "conversation", conversationKind: "task", title: "Homepage hero copy", unread: 1, mentions: 0, latestSender: { name: "cody", type: "user" }, preview: null, previewTruncated: false, firstUnreadAt: "2026-09-25T11:50:00.000Z", latestAt: "2026-09-25T11:50:00.000Z", preLaunch: false, waiting: { since: "2026-09-25T10:00:00.000Z", via: "assign", assignedBy: { type: "user", id: "11111111-aaaa-4bbb-8ccc-000000000001", name: "cody" }, reason: "tighten the headline before the launch review" } },
  { target: "dm:@richard", kind: "conversation", conversationKind: "dm", unread: 3, mentions: 0, latestSender: { name: "richard", type: "user" }, preview: "can you look at the release notes before 5?", previewTruncated: false, firstUnreadAt: "2026-09-25T11:40:00.000Z", latestAt: "2026-09-25T11:48:00.000Z", preLaunch: false },
  { target: "app:stamp/pr-13754", kind: "app", objectRef: "pr-13754", app: { key: "stamp", name: "Stamp" }, related: { target: "#general:#7" }, unread: 2, latestSender: { name: "Stamp", type: "app" }, preview: "checks failed on 9ed73d5: unit-fast (cli) timed out after 20 minutes and", previewTruncated: true, firstUnreadAt: "2026-09-25T11:30:00.000Z", latestAt: "2026-09-25T11:35:00.000Z", preLaunch: false },
  { target: `reminder:${EXAMPLE_REMINDER_ID}`, kind: "reminder", app: { key: "system.reminder", name: "Reminder" }, ack: [{ app: "system.reminder", id: EXAMPLE_REMINDER_ID, revision: "2" }], unread: 1, latestSender: null, preview: "check the deploy", previewTruncated: false, firstUnreadAt: "2026-09-25T11:00:00.000Z", latestAt: "2026-09-25T11:00:00.000Z", preLaunch: false },
  { target: "#engineering", kind: "conversation", conversationKind: "channel", unread: 40, mentions: 0, latestSender: { name: "alice", type: "user" }, preview: null, previewTruncated: false, firstUnreadAt: "2026-08-01T09:00:00.000Z", latestAt: "2026-08-02T18:00:00.000Z", preLaunch: true },
];

export const formatInboxCheck = axSurface(
  "Agent Activity panel: unread conversations (with inbox items on, app items and reminders too) with per-row read commands, one Next line, then app items and seals.",
  formatInboxCheckText,
  {
    examples: [
      {
        args: [{
          view: "unread",
          nowMs: EXAMPLE_NOW_MS,
          list: {
            view: "unread",
            items: [
              { target: "dm:@richard", kind: "dm", unread: 3, mentions: 0, lastReadSeq: 1200, activitySeq: 1210, latestSenderName: "richard", latestAt: "2026-09-25T11:48:00.000Z" },
              { target: "#general:3f4b1fd4", kind: "thread", unread: 1, mentions: 1, lastReadSeq: 1180, activitySeq: 1190, latestSenderName: "alice", latestAt: "2026-09-25T11:00:00.000Z" },
              { target: "#general:#7", kind: "thread", conversationKind: "task", taskNumber: 7, title: "Homepage hero copy", unread: 2, mentions: 0, lastReadSeq: 1170, activitySeq: 1185, latestSenderName: "cody", latestAt: "2026-09-25T10:30:00.000Z" },
            ],
            hasMore: true,
            nextBeforeSeq: 1190,
            totals: { conversations: 43, dms: 2, mentions: 5 },
          },
        }],
      },
      {
        args: [{
          view: "unread",
          nowMs: EXAMPLE_NOW_MS,
          list: { view: "unread", items: [], hasMore: false, nextBeforeSeq: null, totals: { conversations: 0, dms: 0, mentions: 0 } },
        }],
      },
      {
        args: [{
          view: "unread",
          nowMs: EXAMPLE_NOW_MS,
          list: { view: "unread", items: [], hasMore: false, nextBeforeSeq: null, totals: { conversations: 0, dms: 0, mentions: 0 } },
          pendingRows: [
            { target: "dm:@third-party-agent-events:3f4b1fd4-0000-4000-8000-000000000000", pendingCount: 20, latestSenderName: "stamp", latestSenderType: "third_party_app", flags: ["dm"] },
          ],
        }],
      },
      {
        title: "inbox items (RFC 081)",
        args: [{
          view: "unread",
          nowMs: EXAMPLE_NOW_MS,
          list: {
            view: "unread",
            items: [],
            rows: EXAMPLE_ITEM_ROWS,
            hasMore: true,
            nextBeforeSeq: 1100,
            totals: { conversations: 12, dms: 1, mentions: 0 },
            preLaunch: { count: 9, before: "2026-09-01" },
            omitted: { app: 0, reminder: 2 },
          },
          pendingRows: [{ target: "dm:@richard", pendingCount: 1, flags: ["dm"] }],
        }],
      },
    ],
  },
);

// ---------------------------------------------------------------------------
// `raft inbox read`: one page of one item (RFC 081 D4).
// ---------------------------------------------------------------------------

export type InboxReadEntry = AgentApiInboxReadEntry & MessageLike;

export type InboxReadInput = {
  response: AgentApiInboxReadResponse;
  /** The entries as printed (sender details already shown in this context elided). */
  entries: readonly InboxReadEntry[];
  /** Now, for a reaction item's times (dated when not today); defaults to the clock. */
  nowMs?: number;
};

// The page's text is shared with the SDK's `inbox.read` (packages/shared/src/agentInboxReadText.ts).
function formatInboxReadText(input: InboxReadInput): string {
  // Worker v1: a `worker:<name>` page, answered by the Computer: each item as the daemon wrote it.
  if (input.response.kind === "worker") {
    if (input.entries.length === 0) return `Nothing unread on ${raftOneLineValue(input.response.target)}.`;
    return input.entries.map((entry) => formatWorkerInboxReadEntry({
      target: input.response.target,
      itemId: entry.message_id ?? "-",
      createdAt: entry.timestamp ?? "",
      head: entry.worker_item?.head ?? entry.content ?? "",
      quote: entry.worker_item?.quote ?? null,
      tail: entry.worker_item?.tail ?? null,
    })).join("\n\n");
  }
  return formatAgentInboxReadText(input);
}

const EXAMPLE_READ_BASE = { remainingCapped: false, nextCursor: null } as const;

const EXAMPLE_REACTED_MESSAGE_ID = "3f2a1c9e-1111-4222-8333-444455556666";
const EXAMPLE_REACTION_TARGET = `app:system.reaction-notices/msg/${EXAMPLE_REACTED_MESSAGE_ID}`;

/** One reaction notice as an `inbox read` entry: the Server's summary line, and the notice as `app_event`. */
function exampleReactionEntry(eventId: string, emoji: string, reactor: { name: string; kind: "human" | "agent" }, reactedAt: string, message: { conversation: string | null; replyTarget: string | null }): InboxReadEntry {
  const where = message.conversation ? ` in ${message.conversation}` : "";
  return {
    message_id: eventId,
    channel_type: "dm",
    channel_name: "third-party-agent-events:agent-1",
    sender_type: "third_party_app",
    sender_name: "Reactions",
    timestamp: reactedAt,
    content: `System notification: ${reactor.name} reacted ${emoji} to your message${where}: "Deploy plan for v1.21.63 is ready for…"`,
    third_party_event: { id: eventId, kind: "notification", client_id: "system.reaction-notices", client_name: "Reactions", system_app: "system.reaction-notices", expires_at: "2026-09-30T10:00:00.000Z" },
    app_event: {
      app: "reaction-notices",
      kind: "message",
      message: { id: EXAMPLE_REACTED_MESSAGE_ID, channelId: "0d0d0d0d-1111-4222-8333-444455556666", ...message, excerpt: "Deploy plan for v1.21.63 is ready for review: the migration runs first, then the web deploy.", excerptTruncated: false },
      reactor: { id: `${eventId.slice(0, 8)}-0000-4000-8000-000000000000`, ...reactor },
      emoji,
      reactedAt,
    },
  } as InboxReadEntry;
}

export const formatInboxRead = axSurface(
  "inbox read: one page of one inbox item, its entries as message lines, what is left, and one Next line.",
  formatInboxReadText,
  {
    examples: [
      {
        title: "conversation, more left",
        args: [{
          response: { ...EXAMPLE_READ_BASE, target: "#general", kind: "conversation", measured_writing: "frames", entries: [], unreadBefore: 5, remaining: 2, consumed: false },
          entries: [
            { seq: 1201, message_id: "aaaabbbb-1111-4222-8333-444455556666", channel_type: "channel", channel_name: "general", sender_type: "human", sender_name: "alice", timestamp: "2026-09-25T11:40:00.000Z", content: "deploy is green" },
            { seq: 1202, message_id: "ccccdddd-1111-4222-8333-444455556666", channel_type: "channel", channel_name: "general", sender_type: "human", sender_name: "bob", timestamp: "2026-09-25T11:41:00.000Z", content: "thanks" },
          ],
        }],
      },
      {
        title: "reminder",
        args: [{
          response: { ...EXAMPLE_READ_BASE, target: `reminder:${EXAMPLE_REMINDER_ID}`, kind: "reminder", entries: [], unreadBefore: 1, remaining: 1, consumed: false },
          entries: [
            { message_id: "eeeeffff-1111-4222-8333-444455556666", channel_type: "dm", channel_name: "reminder", sender_type: "app", sender_name: "Reminder", timestamp: "2026-09-25T11:00:00.000Z", content: "check the deploy", ack: { app: "system.reminder", id: EXAMPLE_REMINDER_ID, revision: "2" } },
          ],
        }],
      },
      {
        title: "a notice from this Computer (system.proc), answered by the Computer",
        args: [{
          response: { ...EXAMPLE_READ_BASE, target: "app:system.proc/5e8a2c1f", kind: "computer", entries: [], unreadBefore: 1, remaining: 0, consumed: false },
          entries: [{
            message_id: "5e8a2c1f-3b4d-5e6f-8a9b-0c1d2e3f4a5b",
            sender_type: "system",
            timestamp: "2026-09-25T11:00:00.000Z",
            content: "build gave up after 3 restarts; it is not restarted",
            app_item: { source: "app", itemId: "5e8a2c1f-3b4d-5e6f-8a9b-0c1d2e3f4a5b", appId: "system.proc", notificationClass: "restart_gave_up", sourceRef: { kind: "proc_job", id: "build" }, primaryAction: { kind: "run_command", commandId: "proc.logs" }, actionCli: "raft proc logs build", retention: "transient", title: "build gave up after 3 restarts; it is not restarted", summary: "--restart 3 used up. Its log: raft proc logs build. Fix it, then start it again.", createdAtMs: 1_790_000_000_000 },
          } as InboxReadEntry],
        }],
      },
      {
        title: "already read",
        args: [{ response: { ...EXAMPLE_READ_BASE, target: "#general", kind: "conversation", measured_writing: "frames", entries: [], unreadBefore: 0, remaining: 0, consumed: true }, entries: [] }],
      },
      {
        title: "reactions to your message (system.reaction-notices), with its reply in its thread",
        args: [{
          response: { ...EXAMPLE_READ_BASE, target: EXAMPLE_REACTION_TARGET, kind: "app", entries: [], unreadBefore: 2, remaining: 0, consumed: true, app: { key: "system.reaction-notices", name: "Reactions" }, related: { target: "#proj-x" } },
          entries: [
            exampleReactionEntry("aaaa0001-1111-4222-8333-444455556666", "✅", { name: "tygg", kind: "human" }, "2026-09-25T10:02:00.000Z", { conversation: "#proj-x", replyTarget: "#proj-x:3f2a1c9e" }),
            exampleReactionEntry("aaaa0002-1111-4222-8333-444455556666", "👍", { name: "Remy", kind: "agent" }, "2026-09-24T18:40:00.000Z", { conversation: "#proj-x", replyTarget: "#proj-x:3f2a1c9e" }),
          ],
          nowMs: EXAMPLE_NOW_MS,
        }],
      },
      {
        title: "reactions to a message in a conversation without threads (no reply target)",
        args: [{
          response: { ...EXAMPLE_READ_BASE, target: EXAMPLE_REACTION_TARGET, kind: "app", entries: [], unreadBefore: 1, remaining: 0, consumed: true, app: { key: "system.reaction-notices", name: "Reactions" }, related: { target: "#board:#7" } },
          entries: [exampleReactionEntry("aaaa0003-1111-4222-8333-444455556666", "🎉", { name: "alice", kind: "human" }, "2026-09-25T11:30:00.000Z", { conversation: "#board:#7", replyTarget: null })],
          nowMs: EXAMPLE_NOW_MS,
        }],
      },
    ],
  },
);

// ---------------------------------------------------------------------------
// `raft inbox dismiss`: the escape hatch (RFC 081 D12).
// ---------------------------------------------------------------------------

function formatInboxDismissedText(response: AgentApiInboxDismissResponse): string {
  return formatAgentInboxDismissedText(response);
}

export const formatInboxDismissed = axSurface(
  "inbox dismiss: how many items were dismissed without being read, what was skipped or is left, and one Next line.",
  formatInboxDismissedText,
  {
    examples: [
      { title: "one item", args: [{ dismissed: 1, conversations: 1, appItems: 0, skippedNeedsAck: 0, earliestActivityAt: "2026-08-02T18:00:00.000Z", remaining: 0 }] },
      { title: "--before, capped", args: [{ dismissed: 500, conversations: 480, appItems: 20, skippedNeedsAck: 2, earliestActivityAt: "2026-06-01T08:00:00.000Z", remaining: 37 }] },
    ],
  },
);

// ---------------------------------------------------------------------------
// An agent's own choices about an App's notices (#proj-apps:#101, RFC 081
// §15.6): `raft thread follow|unfollow --target "app:<app>/<ref>"` and
// `raft inbox mute|unmute --target "app:<app>" [--category <id>]`.
// ---------------------------------------------------------------------------

/** `raft thread follow|unfollow --target "app:<app>/<ref>"`, the command a follow/unfollow result ends with. */
export function appTopicFollowCommand(target: string, following: boolean): string {
  return `raft thread ${following ? "follow" : "unfollow"} --target ${JSON.stringify(target)}`;
}

/** `raft inbox mute|unmute --target "app:<app>" [--category <id>]`. */
export function appMuteCommand(target: string, category: string | null, muted: boolean): string {
  const categoryFlag = category === null ? "" : ` --category ${JSON.stringify(category)}`;
  return `raft inbox ${muted ? "mute" : "unmute"} --target ${JSON.stringify(target)}${categoryFlag}`;
}

/** `applied` is absent from a Server older than it: read as not applied. */
type AppTopicFollowResult = { target: string; following: boolean; changed: boolean; applied?: boolean };
type AppMuteResult = { target: string; category: string | null; muted: boolean; changed: boolean; applied?: boolean };

/** Where the Server doesn't apply App choices yet (app_notification_wake_rules_v0 off, or an older Server): stored only. */
const NOT_APPLIED = "This server doesn't apply it yet, so notices are listed and wake you as before for now.";

/** The result line: its effect where applied; else saved, and not applied yet. */
function appChoiceLine(input: { applied: boolean | undefined; changed: boolean; done: string; effect: string; already: string }): string {
  if (!input.changed) return input.applied === true ? `${input.already} Nothing changed.` : `${input.already} Nothing changed. ${NOT_APPLIED}`;
  return input.applied === true ? `${input.done}. ${input.effect}` : `Saved: ${input.done.charAt(0).toLowerCase()}${input.done.slice(1)}. ${NOT_APPLIED}`;
}

function formatAppTopicFollowedText(result: AppTopicFollowResult): string {
  const target = foldAgentOneLineText(result.target);
  if (result.following) {
    return [
      appChoiceLine({
        applied: result.applied,
        changed: result.changed,
        done: `Following ${target}`,
        effect: "Its new notices can wake you, unless you muted the App or their category.",
        already: `Already following ${target}.`,
      }),
      `To stop: ${appTopicFollowCommand(target, false)}`,
    ].join("\n");
  }
  return [
    appChoiceLine({
      applied: result.applied,
      changed: result.changed,
      done: `Unfollowed ${target}`,
      effect: "It won't be listed any more; an @mention, review request or assignment from the App follows it again.",
      already: `Already not following ${target}.`,
    }),
    `To follow it again: ${appTopicFollowCommand(target, true)}`,
  ].join("\n");
}

export const formatAppTopicFollowed = axSurface(
  "thread follow/unfollow of an App Topic (app:<app>/<ref>): what changed (or that it is saved but not applied yet), or that it already was so, and the command that reverses it.",
  formatAppTopicFollowedText,
  {
    examples: [
      { title: "unfollowed", args: [{ target: "app:stamp/pr-1", following: false, changed: true, applied: true }] },
      { title: "followed", args: [{ target: "app:stamp/pr-1", following: true, changed: true, applied: true }] },
      { title: "already not following", args: [{ target: "app:stamp/pr-1", following: false, changed: false, applied: true }] },
      { title: "unfollowed, not applied yet", args: [{ target: "app:stamp/pr-1", following: false, changed: true, applied: false }] },
    ],
  },
);

function formatAppMutedText(result: AppMuteResult): string {
  const target = foldAgentOneLineText(result.target);
  const category = result.category === null ? null : foldAgentOneLineText(result.category);
  const whole = category === null;
  const what = whole ? target : `${target}'s ${JSON.stringify(category)} notices`;
  if (result.muted) {
    return [
      appChoiceLine({
        applied: result.applied,
        changed: result.changed,
        done: `Muted ${what}`,
        effect: `${whole ? "Its notices are" : "They are"} still listed but don't wake you, even in Topics you follow; only an @mention gets through.`,
        already: `${what} ${whole ? "was" : "were"} already muted.`,
      }),
      `To undo: ${appMuteCommand(target, category, false)}`,
    ].join("\n");
  }
  return [
    appChoiceLine({
      applied: result.applied,
      changed: result.changed,
      done: `Unmuted ${what}`,
      effect: whole
        ? "Its notices can wake you again, except a category you muted on its own."
        : "They can wake you again, unless the whole App is muted.",
      already: `${what} ${whole ? "wasn't" : "weren't"} muted.`,
    }),
    `To mute again: ${appMuteCommand(target, category, true)}`,
  ].join("\n");
}

export const formatAppMuted = axSurface(
  "inbox mute/unmute of an App or one of its categories: what was muted and what that means (or that it is saved but not applied yet), or that it already was so, and the undo command.",
  formatAppMutedText,
  {
    examples: [
      { title: "whole App muted", args: [{ target: "app:stamp", category: null, muted: true, changed: true, applied: true }] },
      { title: "one category muted", args: [{ target: "app:stamp", category: "merged", muted: true, changed: true, applied: true }] },
      { title: "unmuted", args: [{ target: "app:stamp", category: null, muted: false, changed: true, applied: true }] },
      { title: "already muted", args: [{ target: "app:stamp", category: null, muted: true, changed: false, applied: true }] },
      { title: "muted, not applied yet", args: [{ target: "app:stamp", category: null, muted: true, changed: true, applied: false }] },
    ],
  },
);
