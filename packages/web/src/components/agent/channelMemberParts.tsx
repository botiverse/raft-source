import { useIntl } from "react-intl";
import type { AgentActivity } from "@botiverse/raft-shared";
import { useAgentDisplayState, useAppBotAgent } from "../../store/agentStore";
import type { Agent } from "../../store/agentStore";
import { formatAgentDisplayStateText } from "../../utils/activity";
import Tooltip from "../ui/Tooltip";
import { useAgentRuntimeSignInNeeded } from "./useAgentRuntimeSignInNeeded";
import { useAgentRuntimeRetired } from "./useAgentRuntimeRetired";
import type { AgentRuntimeRetired } from "./useAgentRuntimeRetired";

/**
 * Member-row parts the channel member list (ChannelMembers, loaded when the
 * members page opens) shares with rows that are always on screen: the
 * channel menu's agent rows and a thread's agent followers.
 */

// Shared by the modal/panel member list and the drawer-internal members
// page (presentation="page"), which renders the same per-agent activity
// sub-line.
export function agentStatusFallbackActivity(status: Agent["status"]): AgentActivity {
  return status === "active" ? "online" : "offline";
}

// A sign-in's status phrase, and every other line (its sentence, the activity).
const STATUS_PHRASE_CLASS = "truncate text-caption text-foreground-muted";
const STATUS_LINE_CLASS = "truncate text-caption text-foreground-hint";

/** What an agent's member row says under its name, from this one agent's state. */
function useAgentActivityLine(agentId: string, fallbackStatus: Agent["status"], serverId?: string) {
  const intl = useIntl();
  const displayState = useAgentDisplayState(agentId, { status: fallbackStatus, serverId });
  // An App bot (the agent list's record; member, follower and picker rows
  // carry only its id) has no presence (it would read "Offline" forever): its
  // row carries the App badge after the name instead (ChannelMemberRow).
  const isAppBot = useAppBotAgent(agentId) !== null;
  const activityText = formatAgentDisplayStateText(intl, displayState);
  // #triage:#494: a start waiting for the runtime's sign-in reads as that, with
  // the sentence on a line of its own in place of the daemon's (its full text
  // on hover).
  const signIn = useAgentRuntimeSignInNeeded(agentId, displayState);
  // A retired runtime reads as its next step, "Change runtime" (or "Computer
  // update required"), as in every other status place (raft-design status.md),
  // in plain text: nothing on the row changes it, so it must not look like a
  // link. Why (no longer supported) is on hover (Kirby, #triage:#710).
  const retired = useAgentRuntimeRetired(agentId, displayState);
  return { isAppBot, signIn, retired, text: activityText };
}

/** A retired runtime's next step as plain text, why on hover and for a screen reader. */
function RetiredRuntimeLine({ retired }: { retired: AgentRuntimeRetired }) {
  return (
    <>
      <Tooltip content={retired.detail}>
        <div className={STATUS_LINE_CLASS} data-testid="member-row-runtime-retired">{retired.shortText}</div>
      </Tooltip>
      <span className="sr-only">{retired.detail}</span>
    </>
  );
}

/** An agent's activity under its name, as one block (`secondary`: a thread's follower rows). */
export function AgentActivityInfo({ agentId, fallbackStatus, serverId }: {
  agentId: string;
  fallbackStatus: Agent["status"];
  /** The roster's server of the agent: another server's (a joint channel) reads its Workers as presence only. */
  serverId?: string;
}) {
  const { isAppBot, signIn, retired, text } = useAgentActivityLine(agentId, fallbackStatus, serverId);
  if (isAppBot) return null;
  if (retired) return <div className="min-w-0"><RetiredRuntimeLine retired={retired} /></div>;
  if (signIn) {
    return (
      <div className="min-w-0" data-testid="member-row-sign-in-needed">
        <div className={STATUS_PHRASE_CLASS}>{signIn.fullText}</div>
        <Tooltip content={signIn.detail}>
          <div className={STATUS_LINE_CLASS} data-testid="member-row-sign-in-detail">{signIn.detail}</div>
        </Tooltip>
      </div>
    );
  }
  return (
    <div className={STATUS_LINE_CLASS}>
      {text}
    </div>
  );
}

/**
 * The same, in the member list's slots (ChannelMemberRow `status` and
 * `statusDetail`), so the row's Sign in (`AgentRuntimeSignInRowAction`, its
 * `statusAction`) follows the status text (Kirby, #triage:#710): the status
 * line ("Sign-in needed for Kimi Code", or the activity)...
 */
export function AgentActivityStatus({ agentId, fallbackStatus, serverId }: {
  agentId: string;
  fallbackStatus: Agent["status"];
  serverId?: string;
}) {
  const { isAppBot, signIn, retired, text } = useAgentActivityLine(agentId, fallbackStatus, serverId);
  if (isAppBot) return null;
  if (retired) return <RetiredRuntimeLine retired={retired} />;
  if (signIn) return <div className={STATUS_PHRASE_CLASS} data-testid="member-row-sign-in-needed">{signIn.fullText}</div>;
  return <div className={STATUS_LINE_CLASS}>{text}</div>;
}

/** ...and the line under it: a sign-in's sentence (whole on hover); nothing otherwise. */
export function AgentActivityStatusDetail({ agentId, fallbackStatus, serverId }: {
  agentId: string;
  fallbackStatus: Agent["status"];
  serverId?: string;
}) {
  const { isAppBot, signIn, retired } = useAgentActivityLine(agentId, fallbackStatus, serverId);
  if (isAppBot || !signIn || retired) return null;
  return (
    <Tooltip content={signIn.detail}>
      <div className={STATUS_LINE_CLASS} data-testid="member-row-sign-in-detail">{signIn.detail}</div>
    </Tooltip>
  );
}

/** The other servers a member of the viewed server is also in, in roster
 *  order, as quiet text after the name: "Also in Raft, Acme Corp", the same
 *  grey as the server name written after someone from another server
 *  (MemberRowName), so a member list has one way of saying a server (cindyz,
 *  2026-11-13, #wg-rbac:38225c7c; it was a blue chip per server). `sourceOf`,
 *  when given (computed joint rosters, where each label is one of that
 *  person's sources), gives the text the sentence "{name} is also a member of
 *  {servers}": spoken instead of the short form, and shown as a hover tooltip.
 *  Without it (an agent's row) the text is the same, with no tooltip or
 *  sentence. The text gives way before the
 *  name does (it shrinks 999 to the name's 1) and ends in an ellipsis. */
export function JointServerBadges({ labels, sourceOf }: { labels: readonly string[]; sourceOf?: string }) {
  const { formatMessage, formatList } = useIntl();
  if (labels.length === 0) return null;
  const quiet = "min-w-0 max-w-1/2 shrink-[999] truncate text-caption font-normal text-foreground-hint";
  const alsoIn = formatMessage({ id: "channel.membersPage.alsoIn" }, { servers: labels.join(", ") });
  // Always "Also in": server names alone after a name are how someone from
  // another server is written (MemberRowName), and these rows are ours.
  if (sourceOf === undefined) {
    return <span className={quiet} data-testid="member-row-also-in">{alsoIn}</span>;
  }
  // The text sits inside the row's profile button, which a tooltip can't
  // reach by keyboard, touch or screen reader: the sentence is also the
  // text's spoken form, so it joins the row's accessible name; the hover
  // tooltip is an extra (DS accessibility: focus shows what hover shows).
  const sentence = formatMessage({ id: "channel.membersPage.sourceTagTooltip" }, { name: sourceOf, server: formatList([...labels], { type: "conjunction" }) });
  return (
    <Tooltip content={sentence}>
      <span className={quiet} data-testid="member-row-also-in">
        <span aria-hidden>{alsoIn}</span>
        <span className="sr-only">{sentence}</span>
      </span>
    </Tooltip>
  );
}
