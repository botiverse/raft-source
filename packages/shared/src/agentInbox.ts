import type { AttentionHint } from "./attentionDependencyOracle";
import type { OpenCardHint } from "./openCardHint";
import { formatHint, RAFT_HINTS } from "./agentOps/hint";
import { parseAgentTaskRef } from "./agentText/taskRef";
import { raftHoldsLineBreak, raftOneLineValue } from "./agentText/attachedFramesWrite";
import { foldAgentOneLineText, formatAgentFormerSender, formatAgentSenderRef, type AgentExternalSender, type AgentFormerSender } from "./agentMessageText";

const NON_MEMBER_MENTION_REPLY_GUIDANCE =
  "[Raft notice: You were notified as a non-member, so you cannot reply in that channel. If no reply is needed, no action is required. Otherwise, DM the person who mentioned you or join the channel to participate.]";

export type AgentReplyFacts = {
  non_member_mention?: boolean;
};

export type AgentReplyAffordance = Readonly<{
  kind: "non_member_mention";
  guidance: string;
}>;

export function projectAgentReplyAffordance(facts: AgentReplyFacts): AgentReplyAffordance | null {
  if (facts.non_member_mention !== true) return null;
  return {
    kind: "non_member_mention",
    guidance: NON_MEMBER_MENTION_REPLY_GUIDANCE,
  };
}

export function formatAgentReplyAffordance(facts: AgentReplyFacts): string {
  return projectAgentReplyAffordance(facts)?.guidance ?? "";
}

export function formatAgentReplyAffordanceSuffix(facts: AgentReplyFacts): string {
  const guidance = formatAgentReplyAffordance(facts);
  return guidance ? `\n${guidance}` : "";
}

/**
 * The one definition of the inbox flag set. Everything else -- the wire schema in
 * daemonApiContract.ts, the daemon projection, the renderer -- derives from this.
 *
 * It is a runtime array, not a bare type union, because the wire schema needs the
 * VALUES at runtime. When those two were written out by hand separately, they drifted:
 * #4822 (2026-07-18) taught the daemon to emit `non_member_mention` and did not update
 * the contract, so for seven weeks any inbox snapshot containing that flag was rejected
 * whole -- taking every other pending target and every app item down with it.
 */
const UNKNOWN_FLAG_DISPLAY_LIMIT = 40;

export const AGENT_INBOX_FLAGS = ["mention", "non_member_mention", "thread", "dm", "task"] as const;

export type AgentInboxFlag = (typeof AGENT_INBOX_FLAGS)[number];

export type AgentInboxTargetRow = {
  target: string;
  channelId?: string;
  channelType?: string;
  pendingCount: number;
  firstPendingMsgId?: string;
  firstPendingSeq?: number;
  latestMsgId?: string;
  latestSeq?: number;
  latestSenderName?: string;
  /** The latest sender is not a Raft account (the message's `external_sender`); printed `slack:"Cindy Z"`, never `@…`. */
  latestExternalSender?: AgentExternalSender;
  latestSenderType?: "human" | "agent" | "system" | "third_party_app";
  /**
   * The Server marked the latest message's sender as not a live account
   * (`sender_no_current_handle` on the delivered message): the row prints the
   * fixed word (`former agent` / `former member`), never `@name`. Set from a
   * delivered message; the Server's own inbox rows carry the mark themselves
   * (`latestSender.no_current_handle`, a conversation row's `latestSenderNoCurrentHandle`).
   */
  latestSenderNoCurrentHandle?: boolean;
  /**
   * A person is waiting on the agent here: the timestamp (ISO) of the oldest
   * held message whose sender is a person and that is in a DM (or a DM
   * thread) or @mentions the agent (`mentioned`). Absent: nobody waits.
   */
  waitingSince?: string;
  flags: AgentInboxFlag[];
  attentionHint?: AttentionHint;
  /** Open-card hints of the held messages (openCardHint.ts), oldest first: lines under the wake-up notice's row. */
  openCardHints?: OpenCardHint[];
  /**
   * How many notifications for this target were SUPPRESSED (muted, unfollowed
   * thread) rather than delivered.
   *
   * Suppression is currently recorded only in a server-side trace event, which
   * the agent cannot read. Without this an agent cannot tell "nothing was sent
   * to me" from "things were sent and withheld" -- two states calling for
   * opposite actions. A count is deliberately enough: the agent does not need
   * the withheld content, it needs to know withheld content EXISTS.
   */
  suppressedCount?: number;
};

export const AGENT_INBOX_TARGET_ROW_KEYS = [
  "target",
  "channelId",
  "channelType",
  "pendingCount",
  "firstPendingMsgId",
  "firstPendingSeq",
  "latestMsgId",
  "latestSeq",
  "latestSenderName",
  "latestExternalSender",
  "latestSenderType",
  "latestSenderNoCurrentHandle",
  "waitingSince",
  "flags",
  "suppressedCount",
  "attentionHint",
  "openCardHints",
] as const satisfies readonly (keyof AgentInboxTargetRow)[];

/**
 * The daemon groups every third-party app event for an agent under one
 * transport-only DM target (the server names the channel
 * `third-party-agent-events:<agentId>`). It is not a conversation:
 * `raft message read` on it fails with "Channel not found", and its raw name
 * means nothing to the agent. The events are fetched with `raft message check`
 * (each then carries its own `agent-event:<id8>`, keyed by the event id, which
 * this grouped row does not have). Every surface that shows
 * a pending target (inbox notices here, `raft inbox check` in the CLI) labels
 * this one through these helpers, so none of them hands the agent a target it
 * cannot open.
 */
export const THIRD_PARTY_EVENTS_TARGET_PREFIX = "dm:@third-party-agent-events:";

export const THIRD_PARTY_EVENTS_LABEL = "Third-party app events";

export function isThirdPartyEventsTarget(target: string): boolean {
  return target.startsWith(THIRD_PARTY_EVENTS_TARGET_PREFIX);
}

/** A row's first words: its target, or `?` for one that holds a line break (raftOneLineValue), whose rest would start lines of its own. */
function formatAgentInboxRowTarget(row: AgentInboxTargetRow): string {
  return isThirdPartyEventsTarget(row.target) ? THIRD_PARTY_EVENTS_LABEL : raftOneLineValue(row.target);
}

export function formatAgentInboxSnapshot(rows: readonly AgentInboxTargetRow[]): string {
  if (rows.length === 0) return "Inbox: empty";
  // A suppressed-only target is a THIRD state -- "there is something, and it was
  // not given to you" -- and it must impersonate neither of the other two.
  // Counting it as pending promises messages the agent will not find; omitting it
  // restores the invisibility this whole field exists to remove. So the header
  // carries both numbers and neither stands in for the other.
  const pending = rows.filter((row) => row.pendingCount > 0).length;
  const suppressedOnly = rows.filter((row) => row.pendingCount === 0 && (row.suppressedCount ?? 0) > 0).length;
  const header = suppressedOnly > 0
    ? `Inbox: ${pending} pending target${pending === 1 ? "" : "s"} · ${suppressedOnly} target${suppressedOnly === 1 ? "" : "s"} with suppressed items`
    : `Inbox: ${rows.length} pending target${rows.length === 1 ? "" : "s"}`;
  return [
    header,
    "",
    ...rows.flatMap((row) => [
      formatAgentInboxRowTarget(row),
      formatAgentInboxRowDetails(row),
      "",
    ]),
  ].join("\n").trimEnd();
}

export function formatAgentInboxDelta(
  rows: readonly AgentInboxTargetRow[],
  options: {
    totalPendingMessages?: number;
    /** Task #387: latest-message previews by target (managed runtime notice only). */
    previews?: ReadonlyMap<string, { senderName?: string; externalSender?: AgentExternalSender; former?: AgentFormerSender; text: string; truncated: boolean }>;
  } = {},
): string {
  const totalPendingMessages = options.totalPendingMessages;
  const header = formatAgentInboxDeltaHeader(rows.length, totalPendingMessages);
  if (rows.length === 0) return typeof totalPendingMessages === "number" ? header : "Inbox update: no pending targets";
  return [
    header,
    ...rows.flatMap((row) => {
      const line = `${formatAgentInboxRowTarget(row)}  ${formatAgentInboxRowDetails(row)}`;
      const preview = isThirdPartyEventsTarget(row.target) ? undefined : options.previews?.get(row.target);
      return preview ? [line, formatAgentInboxPreviewLine(row.target, preview)] : [line];
    }),
  ].join("\n");
}

/** The first line of an inbox update: the pending total and how many targets changed. */
export function formatAgentInboxDeltaHeader(changedTargets: number, totalPendingMessages?: number): string {
  return typeof totalPendingMessages === "number"
    // "pending your read across all conversations", not "unread ... total": this number
    // is totalPendingMessages, the SAME measure the rows below call `pending`, summed over
    // every conversation. `raft inbox check` uses the word "unread" for a DIFFERENT measure
    // (the RW-backed read cursor), so this header must not borrow that word. Two agents
    // misread this line on 2026-10-10: one mapped the total onto the single row beneath it,
    // the other mapped `inbox check`'s unread onto the rows' pending. Keep the two words apart.
    ? `Inbox update: ${totalPendingMessages} message${totalPendingMessages === 1 ? "" : "s"} pending your read across all conversations; ${changedTargets === 0 ? "no" : changedTargets} changed target${changedTargets === 1 ? "" : "s"}`
    : `Inbox update: ${changedTargets} changed target${changedTargets === 1 ? "" : "s"}`;
}

/**
 * One line, quoted and escaped by JSON.stringify, and labelled as a preview of
 * a message that is still unread, with the command that reads it in full: the
 * cut text must not pass for the message (task #387).
 */
function formatAgentInboxPreviewLine(
  target: string,
  preview: { senderName?: string; externalSender?: AgentExternalSender; former?: AgentFormerSender; text: string; truncated: boolean },
): string {
  // A sender the Server marked as not a live account reads as the fixed word, never `@name`.
  const sender = preview.former
    ? ` ${preview.former}`
    // The name is kept to one line: a break in it would start a line of the notice (columnZeroGuard.test.ts).
    : preview.senderName ? ` ${formatAgentSenderRef(foldAgentOneLineText(preview.senderName), preview.externalSender)}` : "";
  const quoted = JSON.stringify(preview.truncated ? `${preview.text}…` : preview.text);
  const cut = preview.truncated ? "truncated preview" : "preview";
  // A target that holds a line break names no command: it could not be typed.
  if (raftHoldsLineBreak(target)) return `  latest${sender}: ${quoted} (${cut}; still unread)`;
  // A task conversation (task v2, `#channel:#7`) is read with `raft task read`.
  const fullText = parseAgentTaskRef(target)
    ? formatHint(RAFT_HINTS.taskRead({ ref: target, unread: true }))
    : `raft message read --target ${JSON.stringify(target)} --unread`;
  return `  latest${sender}: ${quoted} (${cut}; still unread, full text: ${fullText})`;
}

function formatAgentInboxRowDetails(row: AgentInboxTargetRow): string {
  const parts = [`pending: ${row.pendingCount} message${row.pendingCount === 1 ? "" : "s"}`];
  if (row.suppressedCount) parts.push(`${row.suppressedCount} suppressed (not delivered)`);
  if (row.firstPendingMsgId) parts.push(`first msg=${shortMessageId(row.firstPendingMsgId)}`);
  // A latest sender the Server marked as not a live account reads as the fixed word, never `@name`.
  const former = formatAgentFormerSender(row.latestSenderNoCurrentHandle, row.latestSenderType);
  if (former) parts.push(`latest sender ${former}`);
  else if (row.latestSenderName) parts.push(`latest sender ${formatAgentSenderRef(foldAgentOneLineText(row.latestSenderName), row.latestExternalSender)}`);
  if (row.latestMsgId) parts.push(`latest msg=${shortMessageId(row.latestMsgId)}`);
  // The grouped third-party row rides a synthetic DM channel for transport;
  // its `dm` flag would make it read like a conversation it is not.
  const flags = isThirdPartyEventsTarget(row.target) ? row.flags.filter((flag) => flag !== "dm") : row.flags;
  parts.push(...flags.map(formatAgentInboxFlag));
  if (row.attentionHint) parts.push(`attention_hint=${formatAttentionHintField(row.attentionHint)}`);
  if (isThirdPartyEventsTarget(row.target)) parts.push("fetch with raft message check");
  return parts.join(" · ");
}

function formatAgentInboxFlag(flag: string): string {
  if (flag === "mention") return "you were mentioned";
  if (flag === "non_member_mention") return formatAgentReplyAffordance({ non_member_mention: true });
  // A flag this build has never heard of: say so rather than printing it bare. Tolerating
  // unknown values stops a newer daemon from breaking a CLI built after this change, but
  // silent tolerance would trade a loud failure for a quiet one -- so it is surfaced here.
  //
  // The value comes off the wire, so it is BOUNDED and JSON-quoted before display: an
  // unescaped newline or control character would let a flag forge extra output lines in
  // a surface whose whole job is telling the agent what is pending.
  if (!(AGENT_INBOX_FLAGS as readonly string[]).includes(flag)) {
    const bounded = flag.length > UNKNOWN_FLAG_DISPLAY_LIMIT
      ? `${flag.slice(0, UNKNOWN_FLAG_DISPLAY_LIMIT)}…`
      : flag;
    return `unknown inbox flag: ${JSON.stringify(bounded)}`;
  }
  return flag;
}

function shortMessageId(value: string): string {
  return value.slice(0, 8);
}

/**
 * `attention_hint=` value as the inbox rows print it: a fixed key order, JSON.
 * JSON.stringify leaves NEL and the Unicode line and paragraph separators as
 * they are, and a reader breaks lines on them: they are written as their
 * `\u` escapes (the same JSON), so the value stays on the row's line.
 */
export function formatAttentionHintField(hint: AttentionHint): string {
  return JSON.stringify({
    schema: hint.schema,
    trigger: hint.trigger,
    scope: hint.scope,
    suggested_command: hint.suggested_command,
    copy: hint.copy,
    copy_version: hint.copy_version,
    epoch_ms: hint.epoch_ms,
    thresholds: hint.thresholds,
  }).replace(/[\u0085\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
