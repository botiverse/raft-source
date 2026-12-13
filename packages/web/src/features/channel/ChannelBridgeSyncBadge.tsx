import { forwardRef } from "react";
import { useIntl } from "react-intl";
import { Badge } from "@botiverse/raft-ui";
import type { Channel } from "../../store/channelStore";
import { useServerPermissions } from "../../hooks/useServerPermissions";
import { bridgeSyncHeaderState } from "../../components/channel/bridgeSyncHeaderState";
import Tooltip from "../../components/ui/Tooltip";

// A whole literal (Tailwind scans source text): the warning square pixel a Badge shrinks to.
const DOT_CLASS = "inline-block size-1.5 shrink-0 rounded-[2px] bg-warning";

/**
 * The warning Badge of a bridged channel whose sync stopped, whichever chat app it is connected to
 * (raft-design channel.md): Sync paused, Sync waiting or Sync blocked, with the provider's own reason in
 * its tooltip (worded for a member when the person can't open Settings › IM bridges). `compact`: only
 * its warning pixel, for a row whose channel name would not fit beside the full Badge; the tooltip and
 * the accessible name stay the Badge's (Kirby #74, the InboxItem rule).
 */
export const ChannelBridgeSyncBadge = forwardRef<HTMLSpanElement, {
  channel: Pick<Channel, "type" | "bridge">;
  compact?: boolean;
  className?: string;
  /** Show the tooltip from the start (the visual cases: screenshots can't hover). */
  tooltipDefaultOpen?: boolean;
}>(function ChannelBridgeSyncBadge({ channel, compact = false, className, tooltipDefaultOpen }, ref) {
  const { formatMessage } = useIntl();
  const { isAdminOrOwner } = useServerPermissions();
  const state = bridgeSyncHeaderState(channel, isAdminOrOwner ? "manager" : "member");
  if (!state || !channel.bridge) return null;
  const label = formatMessage({
    id: state.kind === "paused"
      ? "message.chatPanel.slackSyncPaused"
      : state.kind === "waiting" ? "message.chatPanel.slackSyncWaiting" : "message.chatPanel.slackSyncStalled",
  });
  const tooltip = state.kind === "waiting" && state.reasonId
    ? formatMessage({ id: state.tooltipId }, { reason: formatMessage({ id: state.reasonId }) })
    : formatMessage({ id: state.tooltipId }, { reason: "" });
  const testId = `channel-${channel.bridge.provider}-sync-${state.kind}`;
  return (
    <Tooltip content={tooltip} {...(tooltipDefaultOpen ? { defaultOpen: true } : {})}>
      {compact ? (
        <span ref={ref} role="img" aria-label={label} className={className ? `${DOT_CLASS} ${className}` : DOT_CLASS} data-testid={testId} data-compact="" />
      ) : (
        <Badge ref={ref} appearance="soft" variant="warning" className={className ? `shrink-0 ${className}` : "shrink-0"} data-testid={testId}>
          {label}
        </Badge>
      )}
    </Tooltip>
  );
});
