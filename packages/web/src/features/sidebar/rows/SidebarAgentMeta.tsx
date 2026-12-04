import { SidebarItemMeta } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import { useAgentCurrentActivityState, useAgentDisplayState, useAgentStore } from "../../../store/agentStore";
import { useAgentRuntimeSignInNeeded } from "../../../components/agent/useAgentRuntimeSignInNeeded";
import { useAgentRuntimeRetired } from "../../../components/agent/useAgentRuntimeRetired";
import Tooltip from "../../../components/ui/Tooltip";
import { formatActivityText, formatAgentAttentionParts, formatRunningWorkersText, isBusyThroughWorkers, membersStatusWordActivity } from "../../../utils/activity";
import { getRuntimeDisplayName } from "@botiverse/raft-shared";

const SIDEBAR_AGENT_LIVE_META_CLASS = "min-w-0 truncate font-sans text-footnote font-normal text-foreground-muted group-data-active/sidebar-item:text-sticker-ink";

/**
 * The right side of an agent row (Raft Design System › Sidebar `rf-srow__meta`):
 * its runtime in Space Mono, or — while it works — what it is doing, in
 * Grotesk 13/18 ink-2 (`rf-srow__meta--live`). A leaf beside the avatar's
 * status pixel with the same narrow O(1) subscription (this one agent's
 * current activity), so an activity push re-renders only this span and an
 * unread change never reaches it. Busy only through its Workers, it says
 * "Working", as the members table does. External agents keep their runtime label:
 * their presence is time-derived and the raw activity can outlive it.
 * Visual only (`aria-hidden`): the row's accessible name stays the agent's
 * name, and a sentence that changes every few seconds is not announced; the
 * avatar's status pixel already carries the state for assistive tech.
 */
export function SidebarAgentMeta({ agentId, runtime, external = false }: {
  agentId: string;
  runtime: string | null | undefined;
  external?: boolean;
}) {
  const { formatMessage } = useIntl();
  const activityState = useAgentCurrentActivityState(agentId);
  const activity = activityState?.activity;
  // A paused personal assistant (#10654) says so in place of its runtime.
  // Not aria-hidden: the avatar light reads only "offline", this is the word.
  const paused = useAgentStore((s) => Boolean(s.agents.find((a) => a.id === agentId)?.assistantPausedAt));
  // A personal assistant has no runtime chip (DS Terminology): its hosted
  // runtime is the "External agent" placeholder, which its messages never
  // say. It reads as what it is, as its messages' "Personal assistant of …".
  const isAssistant = useAgentStore((s) => Boolean(s.agents.find((a) => a.id === agentId)?.assistantOwnerUserId));
  // #triage:#494: a start waiting for the runtime's sign-in says so in place
  // of the runtime ("Sign-in needed": the row has no room for the runtime's
  // name), the sentence on hover. No Sign in here: the row is itself a
  // button, and the DM's header and the member list carry it.
  const displayState = useAgentDisplayState(agentId);
  // A retired runtime: its way out ("Change runtime" / "Computer update
  // required") in place of the runtime, the sentence on hover, likewise.
  const retired = useAgentRuntimeRetired(agentId, displayState);
  const signInNeeded = useAgentRuntimeSignInNeeded(agentId, displayState);
  const signIn = retired ?? signInNeeded;
  if (signIn && !external) {
    // The sentence is also said to a screen reader (a tooltip is hover only).
    return (
      <>
        <Tooltip content={signIn.detail}>
          <SidebarItemMeta className="whitespace-nowrap" data-testid={retired ? "sidebar-agent-runtime-retired" : "sidebar-agent-sign-in-needed"}>
            {signIn.shortText}
          </SidebarItemMeta>
        </Tooltip>
        <span className="sr-only" data-testid={retired ? "sidebar-agent-runtime-retired-detail" : "sidebar-agent-sign-in-detail"}>{signIn.detail}</span>
      </>
    );
  }
  // #triage:#655: a blocked readiness or a failed start a person must fix:
  // its short title in place of the runtime, the sentence on hover and to a
  // screen reader, as the sign-in state above.
  if (displayState.attention && !external) {
    const { short, detail } = formatAgentAttentionParts(formatMessage, displayState.attention, displayState.activityDetail);
    return (
      <>
        <Tooltip content={detail}>
          <SidebarItemMeta className="whitespace-nowrap" data-testid="sidebar-agent-attention">{short}</SidebarItemMeta>
        </Tooltip>
        {detail ? <span className="sr-only" data-testid="sidebar-agent-attention-detail">{detail}</span> : null}
      </>
    );
  }
  if (paused) {
    return (
      <SidebarItemMeta className="whitespace-nowrap" data-testid="sidebar-agent-paused">
        {formatMessage({ id: "assistant.paused.chip" })}
      </SidebarItemMeta>
    );
  }
  if (!external && activityState && (activity === "working" || activity === "thinking")) {
    const text = formatActivityText(formatMessage, activityState.activity, activityState.activityDetail, activityState.detailKind);
    return (
      <span className={SIDEBAR_AGENT_LIVE_META_CLASS} data-testid="sidebar-agent-live-meta" title={text} aria-hidden="true">
        {text}
      </span>
    );
  }
  // Busy only through its Workers (its light is yellow): the members table's
  // short "Working", the sentence ("Working through 2 Workers") on hover (Kirby).
  if (!external && isBusyThroughWorkers(displayState)) {
    const title = formatRunningWorkersText(formatMessage, displayState.runningWorkers ?? 0, displayState.runningWorkersPresenceOnly === true);
    return (
      <span className={SIDEBAR_AGENT_LIVE_META_CLASS} data-testid="sidebar-agent-live-meta" title={title} aria-hidden="true">
        {formatActivityText(formatMessage, membersStatusWordActivity(displayState), "")}
      </span>
    );
  }
  if (isAssistant) {
    return (
      <SidebarItemMeta className="whitespace-nowrap" data-testid="sidebar-agent-assistant" aria-hidden="true">
        {formatMessage({ id: "layout.sidebar.assistantMeta" })}
      </SidebarItemMeta>
    );
  }
  if (!runtime) return null;
  return (
    <SidebarItemMeta className="whitespace-nowrap" data-testid="sidebar-agent-runtime" aria-hidden="true">
      {getRuntimeDisplayName(runtime)}
    </SidebarItemMeta>
  );
}
