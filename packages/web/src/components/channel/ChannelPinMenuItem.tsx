import { Pin, PinOff } from "lucide-react";
import { useIntl } from "react-intl";
import { ContextMenuItem, ContextMenuItemLabel } from "@botiverse/raft-ui";

export default function ChannelPinMenuItem({
  isPinned,
  onToggle,
  pinLabel,
  unpinLabel,
}: {
  isPinned: boolean;
  onToggle: () => void;
  pinLabel?: string;
  unpinLabel?: string;
}) {
  const { formatMessage } = useIntl();
  const resolvedPinLabel = pinLabel ?? formatMessage({ id: "layout.sidebar.pin" });
  const resolvedUnpinLabel = unpinLabel ?? formatMessage({ id: "layout.sidebar.unpin" });

  return (
    <ContextMenuItem onClick={onToggle}>
      {isPinned ? <PinOff /> : <Pin />}
      <ContextMenuItemLabel>{isPinned ? resolvedUnpinLabel : resolvedPinLabel}</ContextMenuItemLabel>
    </ContextMenuItem>
  );
}
