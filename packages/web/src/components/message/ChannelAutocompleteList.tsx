import { memo } from "react";
import type { MouseEvent, ReactNode, RefObject } from "react";
import { useIntl } from "react-intl";
import {
  Badge,
  ComposerSuggestionAside,
  ComposerSuggestionContent,
  ComposerSuggestionGroup,
  ComposerSuggestionIcon,
  ComposerSuggestionList,
  ComposerSuggestionMeta,
  ComposerSuggestionTitle,
} from "@botiverse/raft-ui";
import type { Channel } from "../../store/channelStore";
import { ChannelIcon } from "../channel/channelKindIcon";
import { AgentLoungeIcon } from "../agent/agentLounge";
import { useChannelDisplayName } from "../agent/channelDisplayName";
import { AutocompleteOptionRow } from "./AutocompleteOptionRow";

const preventOptionMouseDown = (event: MouseEvent<HTMLElement>) => {
  // Keep focus in the textarea so clicking an option inserts at the active caret.
  event.preventDefault();
};

const ChannelAutocompleteRow = memo(function ChannelAutocompleteRow({
  channel,
  title,
  isLounge,
  flatIndex,
  highlighted,
  archivedLabel,
  onSelect,
}: {
  channel: Channel;
  /** What the row is called (a Lounge by its agent, never its slug), and whether it is a Lounge (its sofa). */
  title: string;
  isLounge: boolean;
  flatIndex: number;
  highlighted: boolean;
  archivedLabel: string;
  onSelect: (channel: Channel) => void;
}) {
  const isArchived = Boolean(channel.archivedAt);
  return (
    <AutocompleteOptionRow
      value={channel}
      flatIndex={flatIndex}
      highlighted={highlighted}
      onMouseDown={preventOptionMouseDown}
      onSelect={onSelect}
    >
      <ComposerSuggestionIcon variant="framed">
        {isLounge ? <AgentLoungeIcon size={12} aria-hidden /> : <ChannelIcon channel={channel} size={12} />}
      </ComposerSuggestionIcon>
      <ComposerSuggestionContent>
        <ComposerSuggestionTitle>{title}</ComposerSuggestionTitle>
        {channel.description && (
          <ComposerSuggestionMeta>{channel.description}</ComposerSuggestionMeta>
        )}
        {isArchived && (
          <ComposerSuggestionAside>
            <Badge appearance="soft" variant="muted">
              {archivedLabel}
            </Badge>
          </ComposerSuggestionAside>
        )}
      </ComposerSuggestionContent>
    </AutocompleteOptionRow>
  );
});

export function ChannelAutocompleteList({
  visible,
  channels,
  highlightedIndex,
  popupRef,
  onSelect,
}: {
  visible: boolean;
  channels: readonly Channel[];
  highlightedIndex: number;
  popupRef: RefObject<HTMLDivElement | null>;
  onSelect: (channel: Channel) => void;
}): ReactNode {
  const { formatMessage } = useIntl();
  const displayName = useChannelDisplayName();
  if (!visible || channels.length === 0) return null;
  const archivedLabel = formatMessage({ id: "message.composer.archivedBadge" });
  return (
    <ComposerSuggestionList
      ref={popupRef}
      data-testid="channel-autocomplete-popover"
    >
      <ComposerSuggestionGroup>
        {channels.map((ch, i) => {
          const named = displayName(ch);
          return (
            <ChannelAutocompleteRow
              key={ch.id}
              channel={ch}
              title={named.text}
              isLounge={named.isLounge}
              flatIndex={i}
              highlighted={i === highlightedIndex}
              archivedLabel={archivedLabel}
              onSelect={onSelect}
            />
          );
        })}
      </ComposerSuggestionGroup>
    </ComposerSuggestionList>
  );
}
