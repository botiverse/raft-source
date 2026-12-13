import { useIntl } from "react-intl";
import { BellOff } from "lucide-react";
import Tooltip from "../../components/ui/Tooltip";

export function ActivityMutedBadge() {
  const { formatMessage } = useIntl();
  // Icon-only indicator; the tooltip keeps the meaning discoverable.
  return (
    <Tooltip content={formatMessage({ id: "message.chatPanel.activityMuted" })}>
    <span
      // self-center: an icon with no text has no baseline, so on a head row aligned on the baseline
      // (AgentConversationHeading) it would sit on the name's baseline; centred on the row instead.
      className="inline-flex shrink-0 items-center self-center leading-none text-foreground-hint"
      data-testid="activity-muted-badge"
    >
      <BellOff size={12} />
    </span>
    </Tooltip>
  );
}
