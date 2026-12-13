import { useCallback, useMemo } from "react";
import { useIntl } from "react-intl";
import {
  Select,
  SelectContent,
  SelectIcon,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectList,
  SelectTrigger,
  SelectValue,
} from "@botiverse/raft-ui";
import { channelDisplayName } from "../../../components/agent/channelDisplayName";
import FormField from "../../../components/ui/FormField";
import { useChannelStore } from "../../../store/channelStore";

/**
 * Settings' "Connect a channel" (v3 4.5, last line): the Raft channel, above the channel's own IM bridge dialog. Only
 * this server's regular channels that are not archived and not linked yet; the server checks again on save.
 */
export function ImBridgeChannelField({
  linkedChannelIds,
  value,
  onValueChange,
  disabled,
}: {
  linkedChannelIds: ReadonlySet<string>;
  value: string | null;
  onValueChange: (channelId: string) => void;
  disabled?: boolean;
}) {
  const { formatMessage } = useIntl();
  const channels = useChannelStore((store) => store.channels);
  const items = useMemo(() => channels
    .filter((channel) => (channel.type === "channel" || channel.type === "private") && !channel.archivedAt && !linkedChannelIds.has(channel.id))
    .map((channel) => ({ value: channel.id, label: channelDisplayName(channel, { formatMessage }).label }))
    .sort((a, b) => a.label.localeCompare(b.label)), [channels, formatMessage, linkedChannelIds]);
  const change = useCallback((next: string | null) => { if (next) onValueChange(next); }, [onValueChange]);
  return (
    <FormField label={formatMessage({ id: "settings.imBridges.dialog.raftChannel" })}>
      <Select<string> chrome="field" value={value} onValueChange={change} items={items} disabled={disabled}>
        <SelectTrigger data-testid="im-bridge-dialog-raft-channel">
          <SelectValue placeholder={formatMessage({ id: "settings.imBridges.dialog.chooseRaftChannel" })} />
          <SelectIcon />
        </SelectTrigger>
        <SelectContent>
          <SelectList>
            {items.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                <SelectItemText>{item.label}</SelectItemText>
                <SelectItemIndicator />
              </SelectItem>
            ))}
          </SelectList>
        </SelectContent>
      </Select>
    </FormField>
  );
}
