// Canonical mention text for agent-facing output (moved verbatim from the
// CLI's commands/mention/_format.ts; the CLI wraps these in its axSurface
// registrations and pins the bytes with its snapshot tests).

import type { SenderMentionDeliveryOutcome, SenderMentionDeliveryReasonCategory } from "../agentApiContract";
import { formatAgentReplyAffordance } from "../agentInbox";
import { formatHint, formatHintFlag, formatHintName, RAFT_HINTS, shellWord, type RaftHintStyle } from "../agentOps/hint";
import { foldAgentOneLineText, replaceAgentLineBreaks } from "../agentMessageText";
import { raftHoldsLineBreak } from "./attachedFramesWrite";
import { IM_MEMBER_MENTIONS_PER_MESSAGE_MAX } from "../externalMemberMentions";
import { formatNotStartedAgentLine, formatNotStartedTaskAssigneeLine, formatRetiredRuntimeAgentLine } from "./server";

export type AgentMentionActionKind = "notify" | "add";

/** Pending-mention reason for an agent mentioned in a top-level message of another agent's lounge: never deliverable. */
export const AGENT_LOUNGE_EXCLUDED_MENTION_REASON = "lounge_agent_excluded";

export interface AgentPendingMentionAction {
  resolutionId: string;
  messageId: string;
  targetType: string;
  targetHandle: string;
  reason: string;
  availableActions: string[];
  expiresAt?: string | null;
}

export interface AgentSenderPendingMentionAction {
  resolutionId: string;
  messageId: string;
  targetHandle: string;
  status: "not_queued";
  reason: "not_in_conversation";
  consequence: "This @mention did not notify anyone.";
  expiresAt: string | null;
  recoveryCommand: string | null;
}

export interface AgentSenderUnresolvedMentionWarning {
  targetHandle: string;
  status: "not_queued";
  reason: "unknown_or_not_visible";
  consequence: "This @mention did not notify anyone.";
  expiresAt: null;
  recoveryCommand: null;
}

export type AgentMentionActionResultStatus =
  | "queued"
  | "delivered"
  | "dropped"
  | "stale"
  | "expired"
  | "no_permission"
  | "not_found"
  | "ambiguous";

export interface AgentMentionActionResult {
  resolutionId: string;
  status: AgentMentionActionResultStatus;
  action?: AgentMentionActionKind | null;
  messageId?: string | null;
  channelId?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  targetHandle?: string | null;
  message?: string | null;
  reason?: string | null;
  dedupedResolutionIds?: string[];
}

export function normalizeAgentMentionAction(action: string): AgentMentionActionKind | null {
  if (action === "notify" || action === "notify_only") return "notify";
  if (action === "add" || action === "invite") return "add";
  return null;
}

function actionVerbs(action: AgentPendingMentionAction): AgentMentionActionKind[] {
  const verbs = action.availableActions
    .map(normalizeAgentMentionAction)
    .filter((verb): verb is AgentMentionActionKind => verb !== null);
  return Array.from(new Set(verbs));
}

function formatActionCommands(action: AgentPendingMentionAction, style: RaftHintStyle): string[] {
  return actionVerbs(action).map((verb) => `  ${verb}: ${formatHint(RAFT_HINTS.mentionAction(verb, action.resolutionId), style)}`);
}

/** A field of the Server's answer (a handle, a reason, an id), on one line: the receipts below print each on a line of Raft's. */
function one(value: unknown): string {
  return replaceAgentLineBreaks(String(value), " ");
}

function formatAuthoredMentionToken(targetHandle: string): string {
  return targetHandle.startsWith("@") ? targetHandle : `@${targetHandle}`;
}

const PENDING_MENTION_ACTION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Per-token mention recovery command line; null when the id is not a UUID (fail closed). */
export function formatAgentMentionNotifyRecoveryCommand(resolutionId: string, style: RaftHintStyle = "cli"): string | null {
  return PENDING_MENTION_ACTION_ID_RE.test(resolutionId)
    ? formatHint(RAFT_HINTS.mentionAction("notify", resolutionId), style)
    : null;
}

export function toAgentSenderPendingMentionAction(action: AgentPendingMentionAction): AgentSenderPendingMentionAction {
  return {
    resolutionId: action.resolutionId,
    messageId: action.messageId,
    targetHandle: formatAuthoredMentionToken(action.targetHandle),
    status: "not_queued",
    reason: "not_in_conversation",
    consequence: "This @mention did not notify anyone.",
    expiresAt: action.expiresAt ?? null,
    recoveryCommand: formatAgentMentionNotifyRecoveryCommand(action.resolutionId),
  };
}

export function toAgentSenderUnresolvedMentionWarning(targetHandle: string): AgentSenderUnresolvedMentionWarning {
  return {
    targetHandle: formatAuthoredMentionToken(targetHandle),
    status: "not_queued",
    reason: "unknown_or_not_visible",
    consequence: "This @mention did not notify anyone.",
    expiresAt: null,
    recoveryCommand: null,
  };
}

function formatPendingReason(reason: string): string {
  if (reason === "not_member") {
    return "not in the conversation at send time, so the @mention was not delivered";
  }
  return reason;
}

export function normalizeAgentPendingMentionActions(data: unknown): AgentPendingMentionAction[] {
  const value = data as { pendingMentionActions?: unknown; actions?: unknown; results?: unknown } | null;
  const raw = Array.isArray(value?.pendingMentionActions)
    ? value.pendingMentionActions
    : Array.isArray(value?.actions)
      ? value.actions
      : Array.isArray(value?.results)
        ? value.results
        : [];

  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      resolutionId: one(item.resolutionId ?? item.id ?? ""),
      messageId: one(item.messageId ?? ""),
      targetType: one(item.targetType ?? "unknown"),
      targetHandle: one(item.targetHandle ?? ""),
      reason: one(item.reason ?? "Mention target was not notified at send time."),
      availableActions: Array.isArray(item.availableActions)
        ? item.availableActions.map(one)
        : [],
      expiresAt: typeof item.expiresAt === "string" ? one(item.expiresAt) : null,
    }))
    .filter((item) => item.resolutionId.length > 0);
}

export function normalizeAgentUnresolvedMentionHandles(data: unknown): string[] {
  const value = data as { unresolvedMentionHandles?: unknown } | null;
  if (!Array.isArray(value?.unresolvedMentionHandles)) return [];
  return Array.from(new Set(
    value.unresolvedMentionHandles
      .filter((handle): handle is string => typeof handle === "string")
      .map((handle) => one(handle).trim())
      .filter(Boolean),
  ));
}

/** How many recipients the send receipt names before "and N more". */
const DELIVERED_AGENTS_SHOWN = 10;

/**
 * The agent handles a send response says it was delivered to
 * (`deliveredToAgents`), deduplicated, in the Server's order; [] when it
 * reached none, null when the Server did not count (Joint channel, older Server).
 */
export function normalizeAgentDeliveredToAgents(data: unknown): string[] | null {
  const value = data as { deliveredToAgents?: unknown } | null;
  if (!Array.isArray(value?.deliveredToAgents)) return null;
  return Array.from(new Set(
    value.deliveredToAgents
      .filter((name): name is string => typeof name === "string")
      .map((name) => name.trim())
      .filter(Boolean),
  ));
}

/**
 * The send receipt's line naming the agents this message was delivered to,
 * by plain name (no @, so copying it mentions no one). Empty when it reached
 * none, or when the Server did not count.
 */
export function formatAgentDeliveredToAgentsLine(names: readonly string[] | null): string {
  if (!names || names.length === 0) return "";
  const shown = names.slice(0, DELIVERED_AGENTS_SHOWN).join(", ");
  const more = names.length > DELIVERED_AGENTS_SHOWN ? ` and ${names.length - DELIVERED_AGENTS_SHOWN} more` : "";
  return `Delivered to ${names.length} ${names.length === 1 ? "agent" : "agents"}: ${shown}${more}.`;
}

/** An agent a write reached that can't start (`notStartedAgents`, `AgentApiNotStartedAgent`). */
export interface AgentNotStartedAgent {
  name: string;
  reason: string;
  runtime: string;
}

/**
 * The agents a response says it reached but that can't start
 * (`notStartedAgents`), deduplicated by name, in the Server's order; [] when
 * none or from an older Server.
 */
export function normalizeAgentNotStartedAgents(data: unknown): AgentNotStartedAgent[] {
  const value = data as { notStartedAgents?: unknown } | null;
  if (!Array.isArray(value?.notStartedAgents)) return [];
  const byName = new Map<string, AgentNotStartedAgent>();
  for (const item of value.notStartedAgents) {
    if (!item || typeof item !== "object") continue;
    const { name, reason, runtime } = item as Record<string, unknown>;
    if (typeof name !== "string" || typeof reason !== "string" || typeof runtime !== "string") continue;
    // Printed at the start of a line: folded, so a line break in it starts none.
    const handle = foldAgentOneLineText(name);
    if (!handle || byName.has(handle)) continue;
    byName.set(handle, { name: handle, reason, runtime: foldAgentOneLineText(runtime) });
  }
  return [...byName.values()];
}

/**
 * One line per agent a write reached that can't start, so the sender does not
 * wait on it: for a retired runtime, the same line as server info
 * (`formatRetiredRuntimeAgentLine`); for a reason this client does not know, a
 * generic line, never silence. Empty when there is none.
 */
export function formatAgentNotStartedAgentsLines(agents: readonly AgentNotStartedAgent[]): string {
  return agents
    .map((agent) => agent.reason === "runtime_retired"
      ? formatRetiredRuntimeAgentLine(agent.name, agent.runtime)
      : formatNotStartedAgentLine(agent.name))
    .join("\n");
}

/**
 * After task assign / create --assignee: one line per assignee that can't
 * start, ending with the next step (give the task to someone else) rather than
 * "what you send waits unread". Empty when there is none.
 */
export function formatAgentNotStartedTaskAssigneeLines(agents: readonly AgentNotStartedAgent[], taskRef: string | null): string {
  return agents
    .map((agent) => formatNotStartedTaskAssigneeLine(agent.name, agent.reason === "runtime_retired" ? agent.runtime : null, taskRef))
    .join("\n");
}

/** Where a receipt's IM member lines point for the channel's members: the send's own target, in the agent's style. */
export interface AgentImMemberMentionLineOptions {
  /** The conversation the message was sent to, as the sender named it; a placeholder when absent. */
  membersTarget?: string | null;
  style?: RaftHintStyle;
}

/**
 * A send receipt's delivery lines: the agents it was delivered to, then one
 * line per agent it reached that can't start. Empty when there is neither.
 */
export function formatAgentSendDeliveryLines(data: unknown, options: AgentImMemberMentionLineOptions = {}): string {
  return [
    formatAgentDeliveredToAgentsLine(normalizeAgentDeliveredToAgents(data)),
    formatAgentNotStartedAgentsLines(normalizeAgentNotStartedAgents(data)),
    formatAgentImMemberMentionLines(normalizeAgentImMemberMentions(data), options),
  ].filter(Boolean).join("\n");
}

/**
 * Where each `@` of a Slack/Feishu member in the sender's own send landed
 * (`imMemberMentions`, design #botiverse-raft-IM-bridge:#82): told to the
 * sender only. A member is named by display name (the projection id stays in
 * the data, not the line), never by the IM's own id.
 */
export type AgentImMemberMention =
  | { label: string; status: "notified"; provider: "slack" | "feishu"; member: { projectionId: string; displayName: string } }
  | {
    label: string;
    status: "not_notified";
    reason: "write_marked_form" | "no_current_member" | "ambiguous" | "per_message_limit" | "not_bridged_to_provider" | "label_not_in_message" | "old_label";
    /** The provider this channel is bridged to (every reason but `ambiguous`; absent from older Servers). */
    provider?: "slack" | "feishu";
    candidates?: Array<{ projectionId: string; displayName: string }>;
    /** `old_label`: the `@名字（Slack）` to write instead, when the name fits one current member. */
    write?: string;
  };

const IM_PROVIDER_NAMES = { slack: "Slack", feishu: "Feishu" } as const;
const IM_OTHER_PROVIDER = { slack: "feishu", feishu: "slack" } as const;
/** `--im-query` takes at most this many characters (`raft channel members`). */
const IM_QUERY_MAX = 80;

/** The provider by name, or "Slack/Feishu" when the receipt does not say which (Sage c6: never "IM"). */
function imProviderName(provider: "slack" | "feishu" | undefined): string {
  return provider ? IM_PROVIDER_NAMES[provider] : "Slack/Feishu";
}

/** The name a label writes, without `@` and the `（Slack）` / `（飞书）` marker: what `--im-query` looks for. */
function imLabelName(label: string): string {
  return foldAgentOneLineText(label).trim().replace(/^@/u, "").replace(/[（(][^（）()]*[）)]$/u, "").trim();
}
const IM_MENTION_REASONS = new Set(["write_marked_form", "no_current_member", "ambiguous", "per_message_limit", "not_bridged_to_provider", "label_not_in_message", "old_label"]);

function imMemberOf(value: unknown): { projectionId: string; displayName: string } | null {
  const member = value as { projectionId?: unknown; displayName?: unknown } | null;
  return typeof member?.projectionId === "string" && typeof member.displayName === "string"
    ? { projectionId: member.projectionId, displayName: member.displayName }
    : null;
}

export function normalizeAgentImMemberMentions(data: unknown): AgentImMemberMention[] {
  const value = data as { imMemberMentions?: unknown } | null;
  if (!Array.isArray(value?.imMemberMentions)) return [];
  return value.imMemberMentions.flatMap((item): AgentImMemberMention[] => {
    const entry = item as Record<string, unknown> | null;
    if (!entry || typeof entry.label !== "string") return [];
    if (entry.status === "notified" && (entry.provider === "slack" || entry.provider === "feishu")) {
      const member = imMemberOf(entry.member);
      return member ? [{ label: entry.label, status: "notified", provider: entry.provider, member }] : [];
    }
    if (entry.status === "not_notified" && typeof entry.reason === "string" && IM_MENTION_REASONS.has(entry.reason)) {
      const candidates = Array.isArray(entry.candidates) ? entry.candidates.flatMap((candidate) => imMemberOf(candidate) ?? []) : [];
      return [{
        label: entry.label,
        status: "not_notified",
        reason: entry.reason as Extract<AgentImMemberMention, { status: "not_notified" }>["reason"],
        ...(entry.provider === "slack" || entry.provider === "feishu" ? { provider: entry.provider } : {}),
        ...(candidates.length > 0 ? { candidates } : {}),
        ...(typeof entry.write === "string" && entry.write ? { write: entry.write } : {}),
      }];
    }
    return [];
  });
}

/** The label as inert text on one line: in code, so copying the line mentions no one. */
function inertLabel(label: string): string {
  return `\`${foldAgentOneLineText(label).replace(/`/gu, "'")}\``;
}

/**
 * An IM member's display name, quoted on one line (Tenny #82 review): someone
 * else's free text, so a line break or `"` in it cannot write a line of its
 * own into the receipt the agent reads.
 */
export function quotedImName(name: string): string {
  return `"${foldAgentOneLineText(name).replace(/"/gu, "'")}"`;
}

export function formatAgentImMemberMentionLines(mentions: readonly AgentImMemberMention[], options: AgentImMemberMentionLineOptions = {}): string {
  const target = options.membersTarget && !raftHoldsLineBreak(options.membersTarget) ? options.membersTarget : "<channel>";
  return mentions.map((mention) => {
    const label = inertLabel(mention.label);
    if (mention.status === "notified") {
      return `${label} notified ${IM_PROVIDER_NAMES[mention.provider]} member ${quotedImName(mention.member.displayName)}.`;
    }
    switch (mention.reason) {
      case "write_marked_form": {
        const name = foldAgentOneLineText(mention.label).replace(/^@/u, "");
        const marked = mention.provider === "feishu" ? [`@${name}（飞书）`] : mention.provider === "slack" ? [`@${name}（Slack）`] : [`@${name}（Slack）`, `@${name}（飞书）`];
        return `${label} notified no one: a bare @name is a Raft account first, and this one looks like a Raft account's name. To mention the ${imProviderName(mention.provider)} member, write ${marked.map(inertLabel).join(" or ")}.`;
      }
      case "ambiguous": {
        // Each candidate with the exact flag to call it (Sage #82 review): the follow-up writes the same @ again.
        // The label is someone's IM name: one single-quoted shell word, so `$(…)`, backticks or `\` in it stay text.
        const written = foldAgentOneLineText(mention.label);
        const options = (mention.candidates ?? [])
          .map((candidate) => `${quotedImName(candidate.displayName)}: --mention ${shellWord(`external:${candidate.projectionId}:${written}`)}`)
          .join("; ");
        return `${label} notified no one: several current members of this channel's ${imProviderName(mention.provider)} conversation have that name${options
          ? `. To call one, send a follow-up whose text writes ${label} again, with one of: ${options}.`
          : "."}`;
      }
      case "per_message_limit":
        return `${label} notified no one: one message mentions at most ${IM_MEMBER_MENTIONS_PER_MESSAGE_MAX} ${imProviderName(mention.provider)} members. Mention the rest in a follow-up message.`;
      case "not_bridged_to_provider":
        // `provider` is the one this channel IS bridged to; the label named the other.
        return mention.provider
          ? `${label} notified no one: this channel is not bridged to ${IM_PROVIDER_NAMES[IM_OTHER_PROVIDER[mention.provider]]} (only to ${IM_PROVIDER_NAMES[mention.provider]}). Nothing to retry here.`
          : `${label} notified no one: this channel is not bridged to the one that label names. Nothing to retry here.`;
      case "old_label": {
        // #botiverse-raft-IM-bridge:#86 (Sage): the old form is taught here, where it is used, not in the prompt.
        const provider = IM_PROVIDER_NAMES[mention.provider ?? "slack"];
        return mention.write
          ? `${label} notified no one: that is the old way of writing a ${provider} member. If you meant to call them, send a follow-up that writes ${inertLabel(mention.write)}.`
          : `${label} notified no one: that is the old way of writing a ${provider} member, and no one in this channel's ${provider} conversation has that name now. If you meant to call them, \`${formatHint(RAFT_HINTS.channelMembers(target), options.style)}\` lists who is there, each written the way to call them.`;
      }
      case "label_not_in_message":
        return `--mention ${label} notified no one: the message does not write that name as a ${imProviderName(mention.provider)} member's @ (a bare @name that is a Raft account stays that account). Write it as @name（Slack） or @name（飞书）.`;
      default: {
        // The name comes from the sender's own text: a shell word via the hint (`shellWord`), on one line.
        const name = imLabelName(mention.label);
        const query = name && [...name].length <= IM_QUERY_MAX ? name : null;
        return `${label} notified no one: no current member of this channel's ${imProviderName(mention.provider)} conversation has that name. To find the name to write: \`${formatHint(RAFT_HINTS.channelMembers(target, { imQuery: query }), options.style)}\``;
      }
    }
  }).join("\n");
}

export function normalizeAgentMentionActionResults(data: unknown): AgentMentionActionResult[] {
  const value = data as { results?: unknown; actionResults?: unknown } | null;
  const raw = Array.isArray(value?.results)
    ? value.results
    : Array.isArray(value?.actionResults)
      ? value.actionResults
      : [];

  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      resolutionId: one(item.resolutionId ?? item.id ?? ""),
      status: one(item.status ?? "not_found") as AgentMentionActionResultStatus,
      action: typeof item.action === "string" ? normalizeAgentMentionAction(item.action) : null,
      messageId: typeof item.messageId === "string" ? item.messageId : null,
      channelId: typeof item.channelId === "string" ? item.channelId : null,
      targetType: typeof item.targetType === "string" ? item.targetType : null,
      targetId: typeof item.targetId === "string" ? item.targetId : null,
      targetHandle: typeof item.targetHandle === "string" ? one(item.targetHandle) : null,
      message: typeof item.message === "string" ? one(item.message) : null,
      reason: typeof item.reason === "string" ? one(item.reason) : null,
      dedupedResolutionIds: Array.isArray(item.dedupedResolutionIds)
        ? item.dedupedResolutionIds.filter((id): id is string => typeof id === "string" && id.length > 0).map(one)
        : [],
    }))
    .filter((item) => item.resolutionId.length > 0);
}

/** Mirrors the route's own clamp; rows beyond it are unreachable, since the query contract is `{ limit }` alone. */
export const AGENT_MENTION_PENDING_MAX_LIMIT = 100;
const PENDING_DEFAULT_LIMIT = 50;

function pendingPageVerdict(hasMore: boolean | undefined, limit: number | undefined, shown: number, style: RaftHintStyle): string {
  const limitFlag = formatHintFlag("limit", "limit", style);
  const asked = limit === undefined ? "server default 50" : `${limitFlag} ${limit}`;
  if (hasMore === true) {
    const atCap = (limit ?? PENDING_DEFAULT_LIMIT) >= AGENT_MENTION_PENDING_MAX_LIMIT;
    return atCap
      ? `shown ${shown}, ${asked} — truncated=true · more pending actions exist AND this is the `
        + `server's maximum page (${AGENT_MENTION_PENDING_MAX_LIMIT}); this route has no offset or cursor, so the `
        + `rest cannot be reached from here — resolve what you can and re-run; rows with no `
        + `available actions are not actionable here and will remain until they expire`
      : `shown ${shown}, ${asked} — truncated=true · more pending actions exist; raise ${limitFlag} `
        + `(server caps at ${AGENT_MENTION_PENDING_MAX_LIMIT}) or resolve these first and re-run`;
  }
  if (hasMore === false) return `shown ${shown}, ${asked} — truncated=false · this is the complete list`;
  return `shown ${shown}, ${asked} — truncated=unknown · server did not report has_more, so completeness is NOT asserted`;
}

/** Undelivered-mentions partial result (send) or the pending list. */
export function formatAgentPendingMentionActions(
  actions: AgentPendingMentionAction[],
  opts: {
    source?: "send" | "pending";
    unresolvedMentionHandles?: string[];
    hasMore?: boolean;
    limit?: number;
    /** How command hints render (default `cli`). */
    hints?: RaftHintStyle;
  } = {},
): string {
  const style = opts.hints ?? "cli";
  const unresolvedMentionHandles = opts.source === "send"
    ? Array.from(new Set(opts.unresolvedMentionHandles ?? []))
    : [];
  const pageNote = opts.source === "pending" ? pendingPageVerdict(opts.hasMore, opts.limit, actions.length, style) : "";

  if (actions.length === 0 && unresolvedMentionHandles.length === 0) {
    return (opts.source === "pending"
      ? `Pending mention actions\n\nNo pending mention actions. (${pageNote})\n`
      : "");
  }

  if (opts.source === "send") {
    const lines = [
      "Undelivered mentions — partial result",
      "Message effect: status=queued. Queue acceptance is the only message proof.",
      `Do not rerun \`${formatHintName(RAFT_HINTS.messageSendName(), style)}\`; the message is already queued and a retry could duplicate it.`,
      "Each row below is bound to the literal @token from your message.",
      "For a literal name rather than a recipient, wrap the @handle in inline or fenced code.",
      "",
    ];
    for (const rawAction of actions) {
      if (rawAction.reason === AGENT_LOUNGE_EXCLUDED_MENTION_REASON) {
        // Agent Lounge: a top-level message there reaches only its own agent, so nothing can be recovered.
        lines.push(`- ${formatAuthoredMentionToken(rawAction.targetHandle)} — status=not_queued`);
        lines.push(`  reason: ${AGENT_LOUNGE_EXCLUDED_MENTION_REASON}`);
        lines.push("  consequence: This @mention did not notify anyone.");
        lines.push("  pending action: none; a top-level message in an agent's lounge reaches only that lounge's own agent");
        lines.push("  recovery: none; to reach them, mention them in a reply in one of the lounge's threads, or write to them in a DM or a channel they are in.");
        continue;
      }
      const action = toAgentSenderPendingMentionAction(rawAction);
      lines.push(`- ${action.targetHandle} — status=${action.status}`);
      lines.push(`  reason: ${action.reason}`);
      lines.push(`  consequence: ${action.consequence}`);
      lines.push(`  pending action: ${action.recoveryCommand ? action.resolutionId : "[invalid pending action id]"}`);
      if (action.messageId) lines.push(`  message: ${action.messageId}`);
      lines.push(`  expires: ${action.expiresAt ?? "unknown"}`);
      if (action.recoveryCommand) {
        lines.push(`  recovery: ${style === "cli" ? action.recoveryCommand : formatAgentMentionNotifyRecoveryCommand(action.resolutionId, style)}`);
        lines.push("  note: the handle resolved, but the target was not in this conversation at send time. This does not prove the person left the server.");
        lines.push("  note: notify exits nonzero unless the target queue accepts the delivery.");
      } else {
        lines.push(`  recovery: unavailable because the pending action id is invalid; inspect \`${formatHint(RAFT_HINTS.mentionPending(), style)}\` without resending the message.`);
      }
    }
    for (const rawHandle of unresolvedMentionHandles) {
      const warning = toAgentSenderUnresolvedMentionWarning(rawHandle);
      lines.push(`- ${warning.targetHandle} — status=${warning.status}`);
      lines.push(`  reason: ${warning.reason}`);
      lines.push(`  consequence: ${warning.consequence}`);
      lines.push("  pending action: none; no visible target resolved for this token");
      lines.push("  expires: n/a");
      lines.push("  recovery: if this was a literal name or prose, wrap it in inline/fenced code; otherwise verify the exact handle and send only a corrected follow-up mention; do not resend this message.");
    }
    return (`${lines.join("\n")}\n`);
  }

  const lines = ["Pending mention actions", `(${pageNote})`, ""];
  for (const action of actions) {
    const target = action.targetHandle
      ? `${action.targetHandle} (${action.targetType})`
      : action.targetType;
    lines.push(`- ${action.resolutionId} — ${target}`);
    if (action.messageId) lines.push(`  message: ${action.messageId}`);
    lines.push(`  reason: ${formatPendingReason(action.reason)}`);
    if (action.expiresAt) lines.push(`  expires: ${action.expiresAt}`);
    const commands = formatActionCommands(action, style);
    if (commands.length > 0) {
      lines.push("  recovery commands:");
      lines.push(...commands);
      if (actionVerbs(action).includes("notify")) {
        lines.push("  note: notify exits nonzero unless the target queue accepts the delivery.");
      }
    }
  }
  return (`${lines.join("\n")}\n`);
}

function formatMentionActionDetail(result: AgentMentionActionResult): string | null {
  const detail = result.message ?? result.reason ?? null;
  if (result.status === "dropped") {
    return detail
      ? `not delivered: ${detail}`
      : "not delivered";
  }
  return detail;
}

/** notify/add action outcome rows. */
export function formatAgentMentionActionResults(action: AgentMentionActionKind, results: AgentMentionActionResult[]): string {
  const lines = [`Mention ${action} results`, ""];
  if (results.length === 0) {
    lines.push("No result rows returned.");
    return (`${lines.join("\n")}\n`);
  }
  for (const result of results) {
    const target = result.targetHandle ? ` ${result.targetHandle}` : "";
    const detail = formatMentionActionDetail(result);
    const suffix = detail ? ` — ${detail}` : "";
    lines.push(`- ${result.resolutionId}${target}: ${result.status}${suffix}`);
    if (result.dedupedResolutionIds && result.dedupedResolutionIds.length > 1) {
      lines.push(`  deduped: ${result.dedupedResolutionIds.join(", ")}`);
    }
  }
  if (
    action === "notify"
    && results.some((result) => result.status === "queued" && result.reason !== "already_queued")
  ) {
    lines.push("", `Recipient guidance: ${formatAgentReplyAffordance({ non_member_mention: true })}`);
  }
  return (`${lines.join("\n")}\n`);
}

export interface AgentSenderMentionDeliveryRow {
  targetHandle: string;
  outcome: SenderMentionDeliveryOutcome;
  reasonCategory?: SenderMentionDeliveryReasonCategory;
}

function describeDelivery(row: AgentSenderMentionDeliveryRow): string {
  switch (row.outcome) {
    case "delivered":
      return "delivered";
    case "pending":
      return "still in flight — do not conclude yet";
    case "unknown":
      return "UNKNOWN — our instrument could not see this one; re-check, do not conclude";
    case "lost":
      switch (row.reasonCategory) {
        case "quota":
          return "LOST — target is rate/quota limited; it will not arrive, re-route or retry later";
        case "runtime_error":
          return "LOST — target's runtime rejected delivery; re-route";
        case "not_launched":
          return "LOST — target was not running; re-route or start it";
        case "unclassified":
          return "LOST — cause is outside the seat-availability set; re-route";
        default:
          return "LOST — server sent no category for this row (malformed); treat the cause as unknown";
      }
  }
}

/** Per-target mention delivery outcome for a message the bound agent sent. */
export function formatAgentSenderMentionDeliveries(messageId: string, deliveries: AgentSenderMentionDeliveryRow[]): string {
  if (deliveries.length === 0) {
    return `Message ${one(messageId)}\n\nNo mention deliveries recorded for this message.\n`;
  }
  const lines = [`Message ${one(messageId)} — mention delivery per target`, ""];
  for (const row of deliveries) {
    // The handle leads its line: as a handle (`@name`), on one line.
    lines.push(`  ${row.targetHandle ? formatAuthoredMentionToken(one(row.targetHandle)) : "(unknown target)"}: ${describeDelivery(row)}`);
  }
  return `${lines.join("\n")}\n`;
}
