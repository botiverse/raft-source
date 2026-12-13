import { useCallback } from "react";
import { useIntl } from "react-intl";
import type { ReactNode } from "react";
import { ListFilter } from "lucide-react";
import { PrivateIcon, ThreadIcon } from "@botiverse/ricons";
import { ComboboxTagFilter } from "@botiverse/raft-ui/wip";
import { AgentLoungeIcon } from "../agent/agentLounge";
import { ChannelKindIcon } from "../channel/channelKindIcon";
import type { ForwardKind } from "./forwardKinds";

const KIND_LABEL = {
  private: "message.forwardComposer.kind.private",
  channel: "message.forwardComposer.kind.channel",
  conversation: "message.forwardComposer.conversations",
  lounge: "message.forwardComposer.kind.lounge",
} as const satisfies Record<ForwardKind, string>;
/** Each kind by the icon its rows carry: the private chat's lock, the channel's #, the thread mark, the Lounge's sofa. */
const KIND_ICON = {
  private: <PrivateIcon aria-hidden />,
  channel: <ChannelKindIcon type="channel" size={16} />,
  conversation: <ThreadIcon aria-hidden />,
  lounge: <AgentLoungeIcon aria-hidden />,
} as const satisfies Record<ForwardKind, ReactNode>;
const FILTER_ICON = <ListFilter aria-hidden data-icon="inline-start" />;

/**
 * The Forward picker's filter by kind of destination (#proj-chat:60474c8f):
 * the DS filter of several values, a TagFilter (Select › Filters; Artea chose
 * tags, #proj-raft-ui:#346). Unset it reads "Destinations"; applied, a tag
 * per kind with its ×, and a × that clears it. The trigger's name lists the
 * kinds with the catalog's list mark, never "and": a kind's own name can hold
 * one (Threads & tasks / 消息列和任务). It only hides rows: what is ticked
 * stays ticked.
 */
export function ForwardKindFilter({ kinds, value, onChange }: {
  /** The kinds offered: no Lounge while Lounges are off. */
  kinds: readonly ForwardKind[];
  value: ForwardKind[];
  onChange: (value: ForwardKind[]) => void;
}) {
  const { formatMessage } = useIntl();
  const name = formatMessage({ id: "message.forwardComposer.kindFilter" });
  const labelOf = useCallback((kind: ForwardKind) => formatMessage({ id: KIND_LABEL[kind] }), [formatMessage]);
  const valueLabel = useCallback(
    (labels: readonly string[]) => formatMessage(
      { id: "message.forwardComposer.kindFilterValue" },
      { value: labels.reduce((first, second) => formatMessage({ id: "message.forwardComposer.kindFilterList" }, { first, second })) },
    ),
    [formatMessage],
  );
  const removeLabel = useCallback((label: string) => formatMessage({ id: "message.forwardComposer.kindRemove" }, { name: label }), [formatMessage]);
  const renderItem = useCallback((kind: ForwardKind) => (
    <span className="flex min-w-0 items-center gap-2.5" data-testid={`forward-kind-${kind}`}>
      <span className="flex size-4 shrink-0 items-center justify-center [&_svg]:size-4">{KIND_ICON[kind]}</span>
      <span className="truncate">{labelOf(kind)}</span>
    </span>
  ), [labelOf]);
  return (
    <ComboboxTagFilter<ForwardKind>
      name={name}
      icon={FILTER_ICON}
      items={kinds}
      value={value}
      onValueChange={onChange}
      labelOf={labelOf}
      renderItem={renderItem}
      valueLabel={valueLabel}
      clearLabel={formatMessage({ id: "message.forwardComposer.clear" })}
      clearFilterLabel={formatMessage({ id: "message.forwardComposer.kindFilterClear" })}
      removeLabel={removeLabel}
      // Its line under the search is its own: room for every kind's tag, not TagFilter's 320px.
      className="max-w-full"
      testId="forward-kind-filter"
    />
  );
}
