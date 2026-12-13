import { useCallback, useId } from "react";
import { useIntl } from "react-intl";
import { ChevronsUpDown, UserRound } from "lucide-react";
import { PrivateIcon } from "@botiverse/ricons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuItemCount,
  DropdownMenuItemLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  SidebarItemCount,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import { currentTimeMs } from "@botiverse/raft-shared";
import { AgentLoungeIcon, useOpenAgentDm, useOpenAgentLounge } from "../../components/agent/agentLounge";
import { AgentConversationAvatar } from "../../components/agent/LoungeAvatar";
import { trackConversationHeaderAction } from "../../analytics/entries";
import Tooltip from "../../components/ui/Tooltip";
import { focusLost } from "../../utils/focusGuard";
import type { AgentConversationSide } from "./AgentConversationHeading";
import { agentConversationAudience } from "./agentConversationAudience";
import { openHeaderProfile } from "./openHeaderProfile";
import { useAgentOtherSideUnread } from "./useAgentOtherSideUnread";

/**
 * The button: the face and its chevron on one hover shape, 4px around the face (the hover fill of a small control,
 * raft-ui AvatarGroupButton's figures), pulled back by that inset so the face stays on the head's margin and the head
 * keeps its height. On touch it is at least 44px tall (the face's 35 and its insets make 43).
 */
const TRIGGER_CLASS = [
  "relative -my-1 -ms-1 flex shrink-0 items-center gap-1.5 rounded-chip p-1 pe-1.5 outline-none pointer-coarse:min-h-11",
  "hover:bg-fill-medium active:bg-fill-medium open-popup:bg-fill-medium focus-visible:shadow-focus",
].join(" ");

/**
 * A side just chosen from the menu. That conversation's head is a new one (another route, or the window's panel
 * drawn again), so the button that was pressed is gone: the new head's button takes the focus back, unless
 * something else has taken it by then (the composer does, with a mouse on a desktop). Only for a moment: a choice
 * that never arrived (the open failed, or it raised another window) must not hand focus to a head opened later.
 */
let chosen: { agentId: string; side: AgentConversationSide; at: number } | null = null;
const CHOSEN_ARRIVES_WITHIN_MS = 5000;

/**
 * The avatar in an agent DM's and its Lounge's head (Agent Lounge v0, #proj-chat:#39 "B1"): the agent's face with a
 * corner mark for the side that is open (the Lounge's mark, or a lock) and a chevron beside it, one button that opens
 * a menu of the agent's two conversations, each with who can see it and the open one checked, and under them View
 * profile, which is what the avatar itself opens in every other head.
 *
 * Choosing the other side goes to that conversation: the Lounge (POST /agents/:id/lounge makes it the first time;
 * conversation_header_action_selected open_lounge) or your DM with the agent (opened if you have none; open_dm).
 * ChatPanel keeps the side it shows as the one the agent's sidebar row reopens (agentConversationSideMemory).
 *
 * The other conversation's unread (what the sidebar's row still counts after you open one side) is the count on its
 * item and, on the closed button, the same count sticker on the face's top corner (the sidebar row's, raft-ui
 * SidebarItemCount), said in words on hover and focus and to a screen reader: "Private chat has 1 unread"
 * (#proj-desktop:#59: from an App bot's empty Lounge, where its notices are).
 */
export function AgentConversationMenu({ agentId, agentName, side, compact, onSelectSide, onOpenProfile }: {
  agentId: string;
  agentName: string;
  side: AgentConversationSide;
  /** The head is folded (conversation_header_action_selected `compact`). */
  compact: boolean;
  /** Optional override for switching sides inside an object window without navigating the main window. */
  onSelectSide?: (side: AgentConversationSide) => void;
  /** Optional override for View profile inside an object window, which shows the profile in the main window. */
  onOpenProfile?: (kind: "agent", id: string) => void;
}) {
  const { formatMessage } = useIntl();
  const otherUnread = useAgentOtherSideUnread(agentId, side);
  const openLounge = useOpenAgentLounge();
  const openDm = useOpenAgentDm();
  const choose = useCallback((next: AgentConversationSide) => {
    if (next === side) return;
    chosen = { agentId, side: next, at: currentTimeMs() };
    if (next === "lounge") {
      trackConversationHeaderAction("open_lounge", "header", "dm", compact);
      if (onSelectSide) onSelectSide(next);
      else void openLounge(agentId);
    } else {
      // From the Lounge (a channel, as conversation_header_action_selected counts it).
      trackConversationHeaderAction("open_dm", "header", "channel", compact);
      if (onSelectSide) onSelectSide(next);
      else void openDm(agentId);
    }
  }, [agentId, compact, onSelectSide, openDm, openLounge, side]);
  const viewProfile = useCallback(() => {
    const conversation = side === "lounge" ? "channel" : "dm";
    if (!onOpenProfile) {
      openHeaderProfile("agent", agentId, conversation, compact);
      return;
    }
    trackConversationHeaderAction("open_profile", "title", conversation, compact);
    onOpenProfile("agent", agentId);
  }, [agentId, compact, onOpenProfile, side]);

  // The button as it mounts (a ref callback: the old head's button is already gone by then, and the focus with it).
  const takeFocusBack = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    const arrived = chosen?.agentId === agentId && chosen.side === side && currentTimeMs() - chosen.at < CHOSEN_ARRIVES_WITHIN_MS;
    chosen = null;
    if (arrived && focusLost(button)) button.focus({ preventScroll: true });
  }, [agentId, side]);

  const unreadId = useId();
  const unreadOn = (item: AgentConversationSide) => (item !== side ? otherUnread : 0);
  const otherUnreadText = otherUnread > 0
    ? formatMessage({ id: side === "lounge" ? "agent.lounge.switch.trigger.privateUnread" : "agent.lounge.switch.trigger.loungeUnread" }, { count: otherUnread })
    : null;
  const trigger = (
    <DropdownMenuTrigger
      ref={takeFocusBack}
      render={<button type="button" />}
      className={TRIGGER_CLASS}
      aria-label={side === "lounge"
        ? formatMessage({ id: "agent.lounge.switch.trigger.lounge" }, { name: agentName })
        : formatMessage({ id: "agent.lounge.switch.trigger.private" }, { name: agentName })}
      aria-describedby={otherUnread > 0 ? unreadId : undefined}
      data-testid="agent-conversation-menu-trigger"
      data-side={side}
    >
      <span className="relative flex shrink-0">
        <AgentConversationAvatar agentId={agentId} side={side} context="panel-header" />
        {otherUnread > 0 ? (
          // On the face's top end corner, as a count on an app icon; the corner mark keeps the bottom one.
          <SidebarItemCount aria-hidden className="pointer-events-none absolute -end-2 -top-1.5" data-testid="agent-conversation-menu-trigger-count">
            {capUnread(otherUnread)}
          </SidebarItemCount>
        ) : null}
      </span>
      <ChevronsUpDown aria-hidden className="size-3.5 text-foreground-muted" />
      {otherUnreadText ? (
        <span id={unreadId} className="sr-only" data-testid="agent-conversation-menu-trigger-unread">{otherUnreadText}</span>
      ) : null}
    </DropdownMenuTrigger>
  );
  return (
    <DropdownMenu>
      {/* Always wrapped, so the button is not drawn anew (and its focus lost) when the count comes or goes. */}
      <Tooltip content={otherUnreadText} disabled={!otherUnreadText}>{trigger}</Tooltip>
      <DropdownMenuContent
        align="start"
        className="w-[min(20rem,calc(100vw-24px))]"
        aria-label={formatMessage({ id: "agent.lounge.switch.label" }, { name: agentName })}
        data-testid="agent-conversation-menu"
      >
        <DropdownMenuRadioGroup value={side} onValueChange={choose}>
          <DropdownMenuRadioItem value="lounge" data-testid="agent-conversation-menu-lounge">
            <AgentLoungeIcon aria-hidden />
            <SideText label={formatMessage({ id: "agent.lounge.label" })} audience={agentConversationAudience(formatMessage, "lounge", agentName)} />
            <SideUnread count={unreadOn("lounge")} />
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="private" data-testid="agent-conversation-menu-private">
            <PrivateIcon aria-hidden />
            <SideText label={formatMessage({ id: "agent.lounge.switch.privateChat" })} audience={agentConversationAudience(formatMessage, "private", agentName)} />
            <SideUnread count={unreadOn("private")} />
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={viewProfile} data-testid="agent-conversation-menu-profile">
          <UserRound aria-hidden />
          <DropdownMenuItemLabel>{formatMessage({ id: "agent.lounge.switch.viewProfile" })}</DropdownMenuItemLabel>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * A side's two lines in its item: its name, then who can see it (helper text: the audience), which wraps. raft-ui's
 * DropdownMenu has no description part, so the second line is raft-ui's muted Text under the item's label.
 */
function SideText({ label, audience }: { label: string; audience: string }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <DropdownMenuItemLabel className="flex-none">{label}</DropdownMenuItemLabel>
      <Text.Sans render={<span />} size="caption" variant="muted" className="font-normal">
        {helperText(audience, { why: "audience", about: "conversation" })}
      </Text.Sans>
    </span>
  );
}

const capUnread = (count: number) => (count > 99 ? "99+" : count);

/** A side's unread at the end of its item, pink like every unread count (DS › States; as TabBar's menu), the count in words for a screen reader. Nothing at 0. */
function SideUnread({ count }: { count: number }) {
  const { formatMessage } = useIntl();
  if (count <= 0) return null;
  return (
    <DropdownMenuItemCount variant="accent" data-testid="agent-conversation-menu-unread">
      <span aria-hidden>{count}</span>
      <span className="sr-only">{formatMessage({ id: "agent.lounge.switch.unread" }, { count })}</span>
    </DropdownMenuItemCount>
  );
}
