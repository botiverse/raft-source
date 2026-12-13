import { useCallback, useMemo } from "react";
import { UserPlus } from "lucide-react";
import { useIntl } from "react-intl";
import { Checkbox, Button, Spinner, IconTile, TextLink } from "@botiverse/raft-ui";
import type { Channel } from "../../store/channelStore";
import { useAgentStore, useAppBotAgent } from "../../store/agentStore";
import AppBadge from "../agent/AppBadge";
import { DmPeerAvatarSlot } from "../layout/DmPeerAvatarSlot";
import ChannelPicker, { CHANNEL_PICKER_ROW_CLASS } from "../pickers/ChannelPicker";
import type { ChannelPickerPendingEntry } from "../pickers/ChannelPicker";
import { channelSide, useChannelDestinationLabel } from "../pickers/channelDestinationLabel";
import { AgentConversationAvatar, LoungeAvatar } from "../agent/LoungeAvatar";
import { loungeTitleFromAgents, useAgentLoungeEnabled, useLoungeTitleLookup } from "../agent/agentLounge";
import { resolveAgentLounge, useAgentLoungeTargetLookup } from "../agent/loungeTargets";
import { forwardToast } from "./forwardToast";
import { channelForwardKind, forwardKindShown, searchTargetForwardKind } from "./forwardKinds";
import type { ForwardKind } from "./forwardKinds";
import SectionEyebrow from "../ui/SectionEyebrow";
import { ThreadMark } from "../thread/ConversationAvatar";
import { ChannelIcon } from "../channel/channelKindIcon";
import { ForwardConversationTargetTitle } from "./ForwardConversationTargetTitle";
import {
  MAX_FORWARD_DESTINATIONS,
  canForwardToLounge,
  isConversationTarget,
  localSelectionKey,
  searchSelectionKey,
} from "./forwardComposerModel";
import type { ForwardSearchTarget, SelectedDestination } from "./forwardComposerModel";

// A channel is a place, not a face: the neutral DS channel tile (raft-ui
// IconTile at the 27px step, the compact-row avatars' size beside it).
const FORWARD_TARGET_HINT_CLASS = "flex shrink-0 items-center gap-1 text-caption text-foreground-hint";
const FORWARD_GROUP_EYEBROW_CLASS = "flex h-6 items-center px-1 pt-1";

type Props = {
  currentServerId: string;
  isSearchMode: boolean;
  lowerQuery: string;
  searchResults: ForwardSearchTarget[];
  /** Recent threads and task discussions (the current one first): a group above Recent; empty, no group. */
  conversationTargets?: ForwardSearchTarget[];
  searchLoading: boolean;
  searchFailed: boolean;
  filteredTargets: Channel[];
  channelTargets: Channel[];
  dmTargets: Channel[];
  /**
   * Agents' Lounges this client holds and one can forward to (none while Lounges are off): in search,
   * each beside its agent's row. An agent found whose Lounge isn't held gets a row too, opened on pick.
   */
  loungeTargets?: Channel[];
  /** The kinds of destination shown (none: all): the filter only hides rows, what is ticked stays ticked. */
  kinds?: ForwardKind[];
  clearKinds?: () => void;
  channelLocalMembership: Record<string, boolean | undefined>;
  selectedDestinations: Map<string, SelectedDestination>;
  joinInFlight: boolean;
  isMobile: boolean;
  mobileMultiSelect: boolean;
  chooseDestination: (entry: SelectedDestination, disabled: boolean) => void;
  retrySearch: (query: string) => void;
  /** A search across servers that some servers didn't answer: said under the rows the rest gave. */
  searchPartialFailure?: string | null;
};

/** A search target's name. An App (a DM with one, or a new DM to one) shows the App badge after it. */
function ForwardSearchTargetTitle({ target }: { target: ForwardSearchTarget }) {
  const appBot = useAppBotAgent(target.type === "agent" || (target.type === "dm" && target.subtitle === "agent") ? target.id : null);
  if (!appBot) return <span className="min-w-0 flex-1 truncate">{target.title}</span>;
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1.5">
      <span className="min-w-0 truncate">{target.title}</span>
      <AppBadge className="shrink-0" appName={appBot.managedByApp?.name} botName={appBot.displayName || appBot.name} />
    </span>
  );
}

const NO_CONVERSATION_TARGETS: ForwardSearchTarget[] = [];
const NO_LOUNGE_TARGETS: Channel[] = [];
const NO_PENDING_LOUNGES: ChannelPickerPendingEntry[] = [];
const NO_KINDS: ForwardKind[] = [];
const NO_MATCH_CLASS = "py-4 text-center text-callout text-foreground-hint";

/** A search row that is an agent, or a DM with one: its id is the agent's. */
function isAgentSearchTarget(target: ForwardSearchTarget) {
  return target.type === "agent" || (target.type === "dm" && target.subtitle === "agent");
}

export default function ForwardComposerTargetList({
  currentServerId,
  isSearchMode,
  lowerQuery,
  searchResults,
  conversationTargets = NO_CONVERSATION_TARGETS,
  searchLoading,
  searchFailed,
  filteredTargets,
  channelTargets,
  dmTargets,
  loungeTargets = NO_LOUNGE_TARGETS,
  kinds = NO_KINDS,
  clearKinds,
  channelLocalMembership,
  selectedDestinations,
  joinInFlight,
  isMobile,
  mobileMultiSelect,
  chooseDestination,
  retrySearch,
  searchPartialFailure = null,
}: Props) {
  const { formatMessage } = useIntl();
  const showCheckbox = !isMobile || mobileMultiSelect;
  const handleRetrySearch = useCallback(() => retrySearch(lowerQuery), [retrySearch, lowerQuery]);
  const shownLocal = useMemo(
    () => (kinds.length ? filteredTargets.filter((target) => forwardKindShown(kinds, channelForwardKind(target))) : filteredTargets),
    [filteredTargets, kinds],
  );
  const shownConversations = forwardKindShown(kinds, "conversation") ? conversationTargets : NO_CONVERSATION_TARGETS;
  const shownLounges = forwardKindShown(kinds, "lounge") ? loungeTargets : NO_LOUNGE_TARGETS;
  /** The filter left nothing: say so, with the way back. */
  const filteredEmpty = (
    <div className="flex flex-col items-center gap-2 py-4" data-testid="forward-kind-filter-empty">
      <p className={NO_MATCH_CLASS}>{formatMessage({ id: "message.forwardComposer.kindFilterEmpty" })}</p>
      <TextLink onClick={clearKinds}>{formatMessage({ id: "message.forwardComposer.kindFilterClear" })}</TextLink>
    </div>
  );
  const loungesOn = useAgentLoungeEnabled();
  const loungeTitle = useLoungeTitleLookup();
  const loungeFor = useAgentLoungeTargetLookup();
  const agents = useAgentStore((s) => s.agents);
  const destinationLabel = useChannelDestinationLabel();
  // The end of a local row says where an agent's conversation goes, in the hint style of "New DM".
  const sideHintFor = useCallback((side: "lounge" | "private") => (
    <span className={FORWARD_TARGET_HINT_CLASS} data-testid={`channel-picker-side-${side}`}>
      {formatMessage({ id: side === "lounge" ? "agent.lounge.audienceHint" : "agent.lounge.switch.privateChat" })}
    </span>
  ), [formatMessage]);
  const sideHint = useCallback((channel: Channel) => {
    const side = channelSide(channel, loungesOn);
    return side ? sideHintFor(side) : null;
  }, [loungesOn, sideHintFor]);

  const renderSearchTarget = (target: ForwardSearchTarget, position = -1) => {
    const key = searchSelectionKey(target.serverId ?? currentServerId, target);
    // A search across servers names each row's server (two #general apart), and says it to a screen reader too.
    const named = target.serverName ? formatMessage({ id: "message.forwardComposer.targetInServer" }, { target: target.title, server: target.serverName }) : target.title;
    const selected = selectedDestinations.has(key);
    const selectedResolvedChannelId = selectedDestinations.get(key)?.resolvedChannelId;
    const joinedChannelId = target.requiredAction === "join_channel"
      ? channelTargets.find((channel) => channel.id === target.channelId)?.id
        ?? (target.channelId && channelLocalMembership[target.channelId] === true ? target.channelId : undefined)
      : undefined;
    const existingDmId = target.requiredAction === "create_dm"
      ? dmTargets.find((channel) => channel.peerId === target.id)?.id
      : undefined;
    const resolvedChannelId = selectedResolvedChannelId ?? joinedChannelId ?? existingDmId;
    const unavailable = !target.canForwardNow && target.requiredAction === null;
    const disabled = joinInFlight || unavailable || (!selected && selectedDestinations.size >= MAX_FORWARD_DESTINATIONS);
    // On this server, while Lounges are on, an agent's row is its private chat: say so, as its Lounge's row says its own.
    const privateSide = loungesOn && isAgentSearchTarget(target) && (!target.serverId || target.serverId === currentServerId);
    const label = privateSide ? formatMessage({ id: "agent.lounge.privateChatTarget" }, { name: target.title }) : target.title;
    const toggle = () => chooseDestination({ key, label, searchTarget: target, resolvedChannelId }, disabled);
    return (
      <div
        key={key}
        role={showCheckbox ? "checkbox" : "button"}
        tabIndex={disabled ? -1 : 0}
        aria-checked={showCheckbox ? selected : undefined}
        aria-disabled={disabled}
        aria-label={formatMessage({ id: showCheckbox ? "message.forwardComposer.selectTargetAria" : "message.forwardComposer.forwardToAria" }, { target: named })}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key !== " " && event.key !== "Enter") return;
          event.preventDefault();
          toggle();
        }}
        className={`${CHANNEL_PICKER_ROW_CLASS} ${
          unavailable ? "cursor-not-allowed text-foreground-disabled" : `hover:bg-fill-subtle ${selected ? "font-bold" : "font-medium"}`
        }`}
        data-testid={`forward-search-target-${target.type}-${target.id}`}
      >
        {showCheckbox && <Checkbox checked={selected} disabled={disabled} tabIndex={-1} aria-hidden className="pointer-events-none" />}
        {isConversationTarget(target) ? (
          <IconTile size="sm"><ThreadMark task={target.type === "task"} /></IconTile>
        ) : target.type === "channel" ? (
          <IconTile size="sm">
            {/* The current server's channel by its id (another server's: by its type). */}
            <ChannelIcon
              channelId={target.serverId ? null : target.channelId ?? target.id}
              type={target.channelType === "private" || target.channelType === "joint" ? target.channelType : "channel"}
            />
          </IconTile>
        ) : privateSide ? (
          <span className="shrink-0"><AgentConversationAvatar agentId={target.id} side="private" context="compact-row" /></span>
        ) : (
          <span className="shrink-0">
            {/* A person or agent (or a DM with one) on this server: their face is read live, the search's copy is the fallback. */}
            <DmPeerAvatarSlot
              context="compact-row"
              peerType={target.type === "agent" || (target.type === "dm" && target.subtitle === "agent") ? "agent" : "user"}
              peerId={!target.serverId || target.serverId === currentServerId ? target.id : undefined}
              peerAvatarUrl={target.avatarUrl}
            />
          </span>
        )}
        {isConversationTarget(target) ? (
          // Only the recent group's first row can be the conversation the forward was opened from.
          <ForwardConversationTargetTitle target={target} isMobile={isMobile} current={position === 0 && target.current === true} />
        ) : (
          <ForwardSearchTargetTitle target={target} />
        )}
        {target.serverName ? (
          // The conversation's name comes first: the server's gives way (at most 40% of the row).
          <span className="flex min-w-0 max-w-[40%] items-center text-caption text-foreground-hint" data-testid="forward-search-target-server"><span className="truncate">{target.serverName}</span></span>
        ) : null}
        {target.requiredAction === "join_channel" && !resolvedChannelId && (
          <span className={FORWARD_TARGET_HINT_CLASS}>
            {formatMessage({ id: "message.forwardComposer.notJoined" })}
          </span>
        )}
        {privateSide && !(target.requiredAction === "create_dm" && !resolvedChannelId) ? (
          <span className={FORWARD_TARGET_HINT_CLASS} data-testid="forward-search-target-private">
            {formatMessage({ id: "agent.lounge.switch.privateChat" })}
          </span>
        ) : null}
        {target.requiredAction === "create_dm" && !resolvedChannelId && (
          <span className={FORWARD_TARGET_HINT_CLASS}>
            <UserPlus size={12} />
            {formatMessage({ id: "message.forwardComposer.newDm" })}
          </span>
        )}
      </div>
    );
  };

  // Local destinations go through the shared ChannelPicker. Its value is the
  // listed channels already selected; the cap leaves room for selections made
  // from search (new DMs, unjoined channels), so the overall limit still holds.
  const localSelectedIds = useMemo(
    () => filteredTargets
      .filter((target) => selectedDestinations.has(localSelectionKey(currentServerId, target.id)))
      .map((target) => target.id),
    [filteredTargets, selectedDestinations, currentServerId],
  );
  const localMaxItems = MAX_FORWARD_DESTINATIONS - (selectedDestinations.size - localSelectedIds.length);
  const localOptionAriaLabel = useCallback(
    (name: string) => formatMessage(
      { id: showCheckbox ? "message.forwardComposer.selectTargetAria" : "message.forwardComposer.forwardToAria" },
      { target: name },
    ),
    [formatMessage, showCheckbox],
  );
  const chooseLocalTarget = useCallback((_next: string[], target: Channel) => {
    // A Lounge by its agent: one just opened from search may not be in the lists the label reads yet.
    const label = target.loungeAgentId
      ? loungeTitleFromAgents(formatMessage, target.loungeAgentId, useAgentStore.getState().agents)
      : destinationLabel(target);
    chooseDestination({ key: localSelectionKey(currentServerId, target.id), label, localTarget: target }, false);
  }, [chooseDestination, currentServerId, destinationLabel, formatMessage]);
  const loungeSelectedIds = useMemo(
    () => loungeTargets
      .filter((lounge) => selectedDestinations.has(localSelectionKey(currentServerId, lounge.id)))
      .map((lounge) => lounge.id),
    [currentServerId, loungeTargets, selectedDestinations],
  );
  /** Each Lounge as the one-row list its picker takes (stable, for the picker's props). */
  const loungeRows = useMemo(() => new Map(loungeTargets.map((lounge) => [lounge.id, [lounge]])), [loungeTargets]);
  /** For each agent found on this server, its Lounge as the one-row pending list its picker takes while not held. */
  const unheldLoungeRows = useMemo(() => new Map(searchResults
    .filter((target) => isAgentSearchTarget(target) && (!target.serverId || target.serverId === currentServerId))
    .map((target): [string, ChannelPickerPendingEntry[]] => [target.id, [{
      key: `lounge-agent-${target.id}`,
      title: loungeTitleFromAgents(formatMessage, target.id, agents),
      media: <LoungeAvatar agentId={target.id} context="compact-row" />,
      end: sideHintFor("lounge"),
      resolve: async () => {
        const channel = await resolveAgentLounge(target.id, formatMessage);
        if (!channel || canForwardToLounge(channel)) return channel;
        forwardToast.error(formatMessage({ id: "message.forwardComposer.destinationUnavailable" }));
        return null;
      },
    }]])), [agents, currentServerId, formatMessage, searchResults, sideHintFor]);
  const loungePickerProps = showCheckbox
    ? { multiple: true as const, maxItems: MAX_FORWARD_DESTINATIONS - (selectedDestinations.size - loungeSelectedIds.length) }
    : { multiple: false as const, single: "choose" as const };
  const loungePickerCommon = {
    value: loungeSelectedIds,
    onChange: chooseLocalTarget,
    ...loungePickerProps,
    optionAriaLabel: localOptionAriaLabel,
    optionTestIdPrefix: "forward-target-",
    rowEnd: sideHint,
  };
  /** A Lounge's row in search, as a Recent row (same key, so choosing it either way is one choice). */
  const renderLoungeRow = (lounge: Channel) => (
    <ChannelPicker key={`lounge-${lounge.id}`} channels={loungeRows.get(lounge.id) ?? NO_LOUNGE_TARGETS} {...loungePickerCommon} disabled={joinInFlight} />
  );
  /**
   * The Lounge of an agent found by search, as a Lounge row. Not held here, it
   * is a row drawn as a held Lounge's that opens it (made the first time) on
   * pick and then chooses its channel; a failure says so and picks nothing.
   * One picker either way, so once held its own row takes the place (and the
   * focus) of the one that opened it.
   */
  const renderAgentLounge = (agentId: string, held: Channel | undefined) => (
    <ChannelPicker
      key={`lounge-agent-${agentId}`}
      channels={held ? loungeRows.get(held.id) ?? NO_LOUNGE_TARGETS : NO_LOUNGE_TARGETS}
      pending={held ? NO_PENDING_LOUNGES : unheldLoungeRows.get(agentId) ?? NO_PENDING_LOUNGES}
      {...loungePickerCommon}
      // A phone's single pick has no cap: the not-held row is still blocked when the list is full.
      disabled={joinInFlight || (!held && selectedDestinations.size >= MAX_FORWARD_DESTINATIONS)}
    />
  );

  if (!isSearchMode) {
    const recent = (
      <ChannelPicker
        channels={shownLocal}
        value={localSelectedIds}
        onChange={chooseLocalTarget}
        // A phone's single pick forwards on press; a cap only means something with several.
        {...(showCheckbox ? { multiple: true as const, maxItems: localMaxItems } : { multiple: false as const, single: "choose" as const })}
        disabled={joinInFlight}
        optionAriaLabel={localOptionAriaLabel}
        optionTestIdPrefix="forward-target-"
        rowEnd={sideHint}
      />
    );
    if (kinds.length && shownLocal.length === 0 && shownConversations.length === 0) return filteredEmpty;
    if (shownConversations.length === 0) return recent;
    // Layout A: recent threads and tasks above Recent, each under its own title.
    return (
      <>
        <div role="group" aria-labelledby="forward-conversation-group-title" data-testid="forward-conversation-group">
          <SectionEyebrow as="div" id="forward-conversation-group-title" className={FORWARD_GROUP_EYEBROW_CLASS}>
            {formatMessage({ id: "message.forwardComposer.conversations" })}
          </SectionEyebrow>
          {shownConversations.map((target, position) => renderSearchTarget(target, position))}
        </div>
        <div role="group" aria-labelledby="forward-recent-group-title">
          <SectionEyebrow as="div" id="forward-recent-group-title" className={FORWARD_GROUP_EYEBROW_CLASS}>
            {formatMessage({ id: "message.forwardComposer.recent" })}
          </SectionEyebrow>
          {recent}
        </div>
      </>
    );
  }
  if (searchLoading) return <div className="flex items-center justify-center py-4"><Spinner size="md"  aria-label={formatMessage({ id: "common.loadingLabel" })} /></div>;
  if (searchFailed) {
    return (
      <div className="flex flex-col items-center gap-2 py-4 text-center">
        <p className="text-callout text-foreground-muted">{formatMessage({ id: "message.forwardComposer.searchFailed" })}</p>
        <Button type="button" size="md" variant="outline" onClick={handleRetrySearch}>{formatMessage({ id: "message.forwardComposer.tryAgain" })}</Button>
      </div>
    );
  }
  const partial = searchPartialFailure ? (
    <p className="px-1 py-2 text-caption text-foreground-hint" role="status" data-testid="forward-search-partial-failure">{searchPartialFailure}</p>
  ) : null;
  if (searchResults.length === 0) {
    return (
      <>
        <p className={NO_MATCH_CLASS}>{formatMessage({ id: "message.forwardComposer.noMatchingDestinations" })}</p>
        {partial}
      </>
    );
  }
  // Every agent found on this server has its Lounge right after its row (the private chat first, as
  // the sidebar counts them), held here or not; one matched by its own title alone comes after the results.
  // A row the filter hides still places its agent's Lounge, when Lounges are shown.
  const loungeByAgent = new Map(shownLounges.map((lounge) => [lounge.loungeAgentId, lounge]));
  const placedLounges = new Set<string>();
  const loungesShown = forwardKindShown(kinds, "lounge");
  const rows = searchResults.flatMap((target) => {
    const row = forwardKindShown(kinds, searchTargetForwardKind(target)) ? [renderSearchTarget(target)] : [];
    if (!loungesShown || !isAgentSearchTarget(target) || (target.serverId && target.serverId !== currentServerId)) return row;
    const held = loungeByAgent.get(target.id);
    const placed = held?.id ?? `agent:${target.id}`;
    if (placedLounges.has(placed)) return row;
    if (held) {
      placedLounges.add(placed);
      return [...row, renderAgentLounge(target.id, held)];
    }
    // Not held here (never opened, or not made yet): a row that opens it on pick. A held Lounge
    // that isn't a destination (archived, read-only) is in neither list, and gets none.
    if (loungeFor(target.id)?.channel !== null) return row;
    placedLounges.add(placed);
    return [...row, renderAgentLounge(target.id, undefined)];
  });
  const titleMatches = shownLounges.filter((lounge) => !placedLounges.has(lounge.id)
    && (loungeTitle(lounge.id) ?? "").toLowerCase().includes(lowerQuery));
  if (kinds.length && rows.length === 0 && titleMatches.length === 0) return <>{filteredEmpty}{partial}</>;
  return <>{rows}{titleMatches.map(renderLoungeRow)}{partial}</>;
}
