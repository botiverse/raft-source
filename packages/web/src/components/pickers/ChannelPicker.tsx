// ChannelPicker — controlled picker over channels (and DMs, when the caller
// passes them), rendered as DS picker list rows.
//
// `multiple` shows a check per row and toggles. A single picker either
// chooses on press (`single="choose"`: plain button rows, the press is the
// action, as forwarding on a phone) or holds one value in a form
// (`single="radio"`: a radio group, with a None row when it may be empty).
// Candidates are passed in, already filtered and ordered;
// `useChannelPickerCandidates` derives them from the channel store. A button
// picker may also list `pending` rows: a channel the caller can get but this
// client doesn't hold yet, drawn as any row and toggled once it is got.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Checkbox, IconTile, RadioGroup, RadioGroupItem } from "@botiverse/raft-ui";
import type { Channel } from "../../store/channelStore";
import { useChannelStore } from "../../store/channelStore";
import { useAppBotAgent } from "../../store/agentStore";
import AppBadge from "../agent/AppBadge";
import { DmPeerAvatarSlot } from "../layout/DmPeerAvatarSlot";
import { ChannelIcon } from "../channel/channelKindIcon";
import { isPickerOptionBlocked, togglePickerValue } from "./pickerSelection";
import { AgentConversationAvatar, LoungeAvatar } from "../agent/LoungeAvatar";
import { useAgentLoungeEnabled, useLoungeTitleLookup } from "../agent/agentLounge";
import { dmChannelLabel, isAgentDm, useChannelDestinationLabel } from "./channelDestinationLabel";
import { canForwardToLounge } from "../message/forwardComposerModel";
import { docOf } from "../../utils/ownerDocument";

export function channelPickerLabel(channel: Channel) {
  return channel.type === "dm" ? dmChannelLabel(channel) : channel.name;
}

export function channelIcon(channel: Channel) {
  // A DM's face is read live, so a changed avatar shows here at once.
  if (channel.type === "dm") {
    return (
      <DmPeerAvatarSlot
        context="compact-row"
        peerType={channel.peerType}
        peerId={channel.peerId}
        peerAvatarUrl={channel.peerAvatarUrl}
      />
    );
  }
  return <ChannelIcon channel={channel} size={14} />;
}

export type ChannelPickerScope = "joined" | "visible";

/** Channels the client already holds: every visible, active, non-thread,
 *  non-DM channel ("visible"), or only those the viewer has joined. Then,
 *  while Lounges are on, the agents' Lounges held here (`loungeChannels`):
 *  every active one ("visible"), or those the viewer may post in (nobody is a
 *  member of a Lounge; "joined" asks where they can take part). A Lounge not
 *  held here is not listed: the picker has no search to find an agent's by. */
export function useChannelPickerCandidates(scope: ChannelPickerScope): Channel[] {
  const channels = useChannelStore((s) => s.channels);
  const loungeChannels = useChannelStore((s) => s.loungeChannels);
  const loungesOn = useAgentLoungeEnabled();
  return useMemo(() => [
    ...channels.filter((channel) => (
      !channel.archivedAt
      && channel.type !== "thread"
      && channel.type !== "dm"
      && (scope === "visible" || channel.joined === true)
    )),
    ...(loungesOn ? loungeChannels.filter((lounge) => (scope === "visible" ? !lounge.archivedAt : canForwardToLounge(lounge))) : []),
  ], [channels, loungeChannels, loungesOn, scope]);
}

// DS ListRow in a picker: no frame, the row presses like any list row; the
// chosen value is the check (and a bolder name), never a colour wash.
export const CHANNEL_PICKER_ROW_CLASS = "flex min-h-11 w-full min-w-0 items-center gap-3 rounded-control px-2 py-1.5 text-left text-subhead text-foreground outline-none focus-visible:shadow-focus";

type ChannelPickerCommon = {
  channels: readonly Channel[];
  value: readonly string[];
  disabled?: boolean;
  optionTestIdPrefix?: string;
  /** What a row shows at its end: where an agent's conversation goes ("Private chat"), drawn by the list that knows its hint style. */
  rowEnd?: (channel: Channel) => ReactNode;
};
/**
 * A row for a channel this client doesn't hold yet, drawn as a channel row
 * (never checked). A press gets the channel (`resolve`) and toggles it as its
 * own row would; null gets nothing (the resolver says why). `key` names the
 * row (its test id); it is never a value.
 */
export type ChannelPickerPendingEntry = {
  /** Unlike any channel id listed. */
  key: string;
  title: string;
  /** The row's face, where a channel row's icon goes. */
  media: ReactNode;
  end?: ReactNode;
  resolve: () => Promise<Channel | null>;
};
/** Rows a press toggles or chooses; `toggled` is the channel whose row was pressed. */
type ChannelButtonPickerProps = ChannelPickerCommon & {
  onChange: (next: string[], toggled: Channel) => void;
  /** Accessible name per row from its name (the destination label, or a pending row's title); defaults to the name. */
  optionAriaLabel?: (name: string) => string;
  /** Rows after the channels' for channels not held yet. */
  pending?: readonly ChannelPickerPendingEntry[];
} & (
  /** `maxItems` caps the value length; unselected rows are blocked at the cap. */
  | { multiple: true; maxItems?: number; single?: never }
  /** A single picker has no cap to set. */
  | { multiple: false; maxItems?: never; single: "choose" }
);
/** One value held in a form: a radio group, each row named by its label. */
type ChannelRadioPickerProps = ChannelPickerCommon & {
  multiple: false;
  single: "radio";
  onChange: (next: string[]) => void;
  /** A leading row that clears the value, for an optional field. */
  noneLabel?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
};
type ChannelPickerProps = ChannelButtonPickerProps | ChannelRadioPickerProps;

/**
 * An agent's two conversations, each its own row, drawn as the sidebar and
 * the conversation's head draw them: the Lounge as the agent's face with the
 * sofa, "{Name}'s Lounge", "Visible to everyone"; while Lounges are on, the
 * DM as the face with the lock, "Private chat". With Lounges off a DM row is
 * as it always was (design/patterns/lists.md#an-agents-two-conversations).
 */
function ChannelRowSide({ channel, end }: { channel: Channel; end: ReactNode }) {
  const loungeTitle = useLoungeTitleLookup();
  if (channel.loungeAgentId) {
    return (
      <>
        <span className="shrink-0"><LoungeAvatar agentId={channel.loungeAgentId} context="compact-row" /></span>
        <span className="min-w-0 flex-1 truncate">{loungeTitle(channel.id) ?? channel.name}</span>
        {end}
      </>
    );
  }
  return (
    <>
      <span className="shrink-0"><AgentConversationAvatar agentId={channel.peerId!} side="private" context="compact-row" /></span>
      <ChannelRowName channel={channel} />
      {end}
    </>
  );
}

function ChannelRowContent({ channel, end = null }: { channel: Channel; end?: ReactNode }) {
  const loungesOn = useAgentLoungeEnabled();
  if (channel.loungeAgentId || (loungesOn && isAgentDm(channel))) return <ChannelRowSide channel={channel} end={end} />;
  return (
    <>
      {channel.type === "dm" ? (
        <span className="shrink-0">{channelIcon(channel)}</span>
      ) : (
        <IconTile size="sm">{channelIcon(channel)}</IconTile>
      )}
      <ChannelRowName channel={channel} />
      {end}
    </>
  );
}

function ChannelRowName({ channel }: { channel: Channel }) {
  // A DM with an App bot shows the App badge after the name.
  const appBot = useAppBotAgent(channel.type === "dm" && channel.peerType === "agent" ? channel.peerId : null);
  return (
    <>
      {appBot ? (
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="min-w-0 truncate">{channelPickerLabel(channel)}</span>
          <AppBadge className="shrink-0" appName={appBot.managedByApp?.name} botName={channel.peerDisplayName || channel.peerName || channel.name} />
        </span>
      ) : (
        <span className="min-w-0 flex-1 truncate">{channelPickerLabel(channel)}</span>
      )}
    </>
  );
}

export default function ChannelPicker(props: ChannelPickerProps) {
  return props.single === "radio" ? <ChannelRadioPicker {...props} /> : <ChannelButtonPicker {...props} />;
}

// The radio ends 16px inside the frame (Card p-1 + pr-3), where a member row's radio and checkbox end.
const RADIO_ROW_CLASS = `${CHANNEL_PICKER_ROW_CLASS.replace("px-2", "pl-2 pr-3")} hover:bg-fill-subtle`;
/** The None row's value: no channel id is empty. */
const NONE = "";

function ChannelRadioPicker({
  channels,
  value,
  onChange,
  noneLabel,
  disabled = false,
  optionTestIdPrefix = "channel-picker-option-",
  rowEnd,
  "aria-labelledby": labelledBy,
  "aria-describedby": describedBy,
}: ChannelRadioPickerProps) {
  const choose = useCallback((id: string) => {
    if (!disabled) onChange(id === NONE ? [] : [id]);
  }, [disabled, onChange]);
  // DS RadioGroup: the whole row is the radio's <label>, which names it; the
  // chosen row is the ink dot, at the row's end as the checkboxes are.
  return (
    <RadioGroup value={value[0] ?? NONE} onValueChange={choose} disabled={disabled} aria-labelledby={labelledBy} aria-describedby={describedBy}>
      {noneLabel !== undefined ? (
        <label className={RADIO_ROW_CLASS} data-testid={`${optionTestIdPrefix}none`}>
          <span className="min-w-0 flex-1 truncate">{noneLabel}</span>
          <RadioGroupItem value={NONE} />
        </label>
      ) : null}
      {channels.map((channel) => (
        <label key={channel.id} className={RADIO_ROW_CLASS} data-testid={`${optionTestIdPrefix}${channel.id}`}>
          <ChannelRowContent channel={channel} end={rowEnd?.(channel)} />
          <RadioGroupItem value={channel.id} />
        </label>
      ))}
    </RadioGroup>
  );
}

const NO_PENDING: readonly ChannelPickerPendingEntry[] = [];

/** A button picker's row: a checkbox (multiple) or a button that presses with Space or Enter as with a click. */
function ChannelButtonRow({ rowKey, multiple, selected, disabled, busy = false, ariaLabel, testId, onPress, children }: {
  rowKey: string;
  multiple: boolean;
  selected: boolean;
  disabled: boolean;
  busy?: boolean;
  ariaLabel: string;
  testId: string;
  onPress: (rowKey: string, row: HTMLElement) => void;
  children: ReactNode;
}) {
  return (
    <div
      role={multiple ? "checkbox" : "button"}
      tabIndex={disabled ? -1 : 0}
      aria-checked={multiple ? selected : undefined}
      aria-disabled={disabled}
      aria-busy={busy || undefined}
      aria-label={ariaLabel}
      onClick={(event) => { if (!disabled) onPress(rowKey, event.currentTarget); }}
      onKeyDown={(event) => {
        if (event.key !== " " && event.key !== "Enter") return;
        event.preventDefault();
        if (!disabled) onPress(rowKey, event.currentTarget);
      }}
      className={`${CHANNEL_PICKER_ROW_CLASS} hover:bg-fill-subtle ${selected ? "font-bold" : "font-medium"}`}
      data-testid={testId}
    >
      {multiple && <Checkbox checked={selected} disabled={disabled} tabIndex={-1} aria-hidden className="pointer-events-none" />}
      {children}
    </div>
  );
}

function ChannelButtonPicker({
  channels,
  value,
  onChange,
  multiple,
  maxItems,
  disabled: pickerDisabled = false,
  optionAriaLabel,
  optionTestIdPrefix = "channel-picker-option-",
  rowEnd,
  pending = NO_PENDING,
}: ChannelButtonPickerProps) {
  const destinationLabel = useChannelDestinationLabel();
  const ariaLabel = (name: string) => optionAriaLabel?.(name) ?? name;
  /** Pending rows whose channel is being got (disabled meanwhile). */
  const [resolving, setResolving] = useState<ReadonlySet<string>>(() => new Set());
  /**
   * A pending row pressed while focused: once got, its channel's row is
   * another node, so focus moves there, not to the page; looked up in the
   * row's own document (the picker may be in a popped-out window).
   */
  const focusRow = useRef<{ channelId: string; doc: Document } | null>(null);
  /** The value and onChange when a pending row's channel arrives, not when it was pressed. */
  const current = useRef({ value, onChange });
  useEffect(() => {
    current.current = { value, onChange };
  });
  useEffect(() => {
    const target = focusRow.current;
    if (!target) return;
    const row = target.doc.querySelector<HTMLElement>(`[data-testid="${CSS.escape(`${optionTestIdPrefix}${target.channelId}`)}"]`);
    if (!row) return;
    focusRow.current = null;
    row.focus();
  });

  const rowsById = useMemo(() => new Map(channels.map((channel) => [channel.id, channel] as const)), [channels]);
  /** A channel row toggles its channel; a pending row gets its channel first, then toggles it. */
  const press = useCallback(async (key: string, row: HTMLElement) => {
    // The picker's own rows (its `channels` prop), not the store: a key names one of them or a pending entry.
    const listed = rowsById.get(key);
    if (listed) {
      onChange(togglePickerValue(value, listed.id, multiple), listed);
      return;
    }
    const entry = pending.find((candidate) => candidate.key === key);
    if (!entry) return;
    const doc = docOf(row);
    const focused = doc.activeElement === row;
    setResolving((keys) => new Set(keys).add(key));
    let channel: Channel | null = null;
    try {
      channel = await entry.resolve();
    } catch {
      // A resolver that throws gets nothing, as null does: the row must not stay disabled.
      channel = null;
    } finally {
      setResolving((keys) => {
        const next = new Set(keys);
        next.delete(key);
        return next;
      });
    }
    if (!channel) return;
    if (focused) focusRow.current = { channelId: channel.id, doc };
    const latest = current.current;
    // A pending row picks its channel: already picked meanwhile (from elsewhere), it stays picked.
    if (multiple && latest.value.includes(channel.id)) return;
    latest.onChange(togglePickerValue(latest.value, channel.id, multiple), channel);
  }, [multiple, onChange, pending, rowsById, value]);

  return (
    <>
      {channels.map((channel) => (
        <ChannelButtonRow
          key={channel.id}
          multiple={multiple}
          selected={value.includes(channel.id)}
          disabled={pickerDisabled || isPickerOptionBlocked(value, channel.id, maxItems)}
          ariaLabel={ariaLabel(destinationLabel(channel))}
          testId={`${optionTestIdPrefix}${channel.id}`}
          rowKey={channel.id}
          onPress={press}
        >
          <ChannelRowContent channel={channel} end={rowEnd?.(channel)} />
        </ChannelButtonRow>
      ))}
      {pending.map((entry) => (
        <ChannelButtonRow
          key={entry.key}
          multiple={multiple}
          selected={false}
          disabled={pickerDisabled || resolving.has(entry.key) || isPickerOptionBlocked(value, entry.key, maxItems)}
          busy={resolving.has(entry.key)}
          ariaLabel={ariaLabel(entry.title)}
          testId={`${optionTestIdPrefix}${entry.key}`}
          rowKey={entry.key}
          onPress={press}
        >
          <span className="shrink-0">{entry.media}</span>
          <span className="min-w-0 flex-1 truncate">{entry.title}</span>
          {entry.end}
        </ChannelButtonRow>
      ))}
    </>
  );
}
