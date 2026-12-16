import { useCallback, useEffect, useMemo } from "react";
import { useMatch } from "react-router-dom";
import type { ChannelId, ChannelLoungeAgent, MessageId } from "@botiverse/raft-shared";

import { Button, Text } from "@botiverse/raft-ui";
import { X } from "lucide-react";
import { useIntl } from "react-intl";
import { requestArtifactHostOpen, requestArtifactHostOpenPerson, setArtifactShareHost } from "../../apps/artifacts";
import type { ArtifactAgentFollowerRowProps, ArtifactHostConversation, ArtifactMessagePlace, ArtifactOpenMessageOptions, ArtifactPerson, ArtifactShareHost, ArtifactUploadLimitsHost } from "../../apps/artifacts";
import { deferredDialog } from "../../boot/deferredUi";
import { hostOpensMessages, hostOpensPeople, isHostShell } from "../../embed";
import { buildMessagePath } from "../../utils/messagePath";
import { trackUploadLimitHit } from "../../analytics/paywall";
import { useServerStore } from "../../store/serverStore";
import { readMonthlyUploadQuota } from "../../utils/monthlyUploadQuota";
import { openUploadUpgrade, openUpgradeIfMonthUsedUp } from "../../utils/uploadUpgrade";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { useChannelStore } from "../../store/channelStore";
import { findStoredChannel } from "../../store/storedChannel";
import { useStoredChannel } from "../../store/useStoredChannel";
import type { Channel } from "../../store/channelStore";
import { useMessageStore } from "../../store/messageStore";
import { useProfileStore } from "../../store/profileStore";
import { raiseMainWindow, useObjectWindow } from "../../features/objectWindows";
import { openMessagePlace } from "../../utils/messagePlace";
import { openConversationAgentProfile } from "../../utils/profilePanelUrl";
import { directTaskConversationChannelId } from "../../utils/taskConversation";
import { AgentLoungeIcon, useLoungeRefName, useLoungeRefNameLookup, useLoungeTitleForChannel, useLoungeTitleLookup } from "../agent/agentLounge";
import { AgentActivityInfo, agentStatusFallbackActivity } from "../agent/channelMemberParts";
import { useChannelDisplayName, useChannelDisplayNameOf } from "../agent/channelDisplayName";
import { ChannelIcon } from "../channel/channelKindIcon";
import { ChannelMemberRow } from "../channel/ChannelMemberList";
import { setCachedAgentProfile } from "../profile/profileFallbackCache";
import type { Agent } from "../../store/agentStore";
import AvatarSlot from "../ui/AvatarSlot";
import Tooltip from "../ui/Tooltip";
import { DirectMessageIcon } from "@botiverse/ricons";

// Core's side of workspace Artifacts' "Send to conversation" (S5, F29): the
// Forward dialog, with the Artifact as what it forwards (#proj-workspace:#99).
// Also the viewer's original message (#proj-workspace:#72): its conversation
// as the reader's own list names it, and the way to it. The app draws the
// line and the Artifact's part of the dialog; it reads no core store itself
// (module boundary).

/** Loaded when first opened, as Forward is from a channel panel. */
const ForwardDialog = deferredDialog(() => import("./ArtifactForwardDialog"));
/** The public page's Send to conversation (#proj-workspace:#128): the same dialog, the link as what it sends. */
const LinkSendDialog = deferredDialog(() => import("./ArtifactLinkSendDialog").then((module) => ({ default: module.ArtifactLinkSendDialog })));

/** A conversation in the reader's own lists (the sidebar's): joined channels, the public ones listed, DMs, Lounges. */
function findConversation(state: Parameters<typeof findStoredChannel>[0], conversationId: string): Channel | undefined {
  return findStoredChannel(state, conversationId);
}

function useOpenMessage(): ReturnType<ArtifactShareHost["useOpenMessage"]> {
  const nav = useAppNavigate();
  const slug = useServerStore((s) => s.current?.slug);
  const inObjectWindow = useObjectWindow() !== null;
  return useCallback((at: ArtifactMessagePlace, messageId: MessageId, options?: ArtifactOpenMessageOptions) => {
    // The message route opens the conversation (or the thread or task conversation) at the message and highlights it.
    const channel = findConversation(useChannelStore.getState(), at.conversationId);
    const dm = channel?.type === "dm";
    // In the App that opens messages itself (`hostOpen=message`, embed.ts; Lagoon, #proj-workspace:#351): it is asked
    // (`#host=open&to=`) with the address nav would go to, and opens it over the Artifact page, which stays mounted.
    if (hostOpensMessages() && slug) {
      const address = buildMessagePath(`/s/${slug}`, at.conversationId, messageId, {
        routeKind: dm ? "dm" : "channel",
        threadParentMessageId: at.threadRootId,
        taskId: at.task?.taskId ?? null,
      });
      if (requestArtifactHostOpen(address)) {
        options?.onOpened?.();
        return;
      }
    }
    if (at.task) {
      openMessagePlace(
        {
          kind: "task",
          parentChannelId: at.conversationId,
          parentRouteKind: dm ? "dm" : "channel",
          taskId: at.task.taskId,
          conversationChannelId: directTaskConversationChannelId({
            conversationChannelId: at.task.conversationChannelId,
            channelType: channel?.type,
          }),
          messageId,
        },
        nav,
        { replace: options?.replace, onNavigated: options?.onOpened },
      );
      if (inObjectWindow) void raiseMainWindow();
      return;
    }
    const navOptions = options?.replace || options?.onOpened
      ? { ...(options.replace ? { replace: true } : {}), ...(options.onOpened ? { onNavigated: options.onOpened } : {}) }
      : undefined;
    if (at.threadRootId) nav.toThreadMessage(at.conversationId, at.threadRootId, messageId, dm ? "dm" : "channel", navOptions);
    else if (dm) nav.toDmMessage(at.conversationId, messageId, navOptions);
    else nav.toMessage(at.conversationId, messageId, navOptions);
    if (inObjectWindow) void raiseMainWindow();
  }, [inObjectWindow, nav, slug]);
}

/**
 * A person the Artifact names (who is here, who read it), opened by the app's
 * rule for a person: inside the server's layout, the profile panel beside what
 * is open, as a message's avatar and a mention open it (MessageItem's
 * handleNavigateAgent / handleNavigateHuman: an agent on the reader's first
 * tab, `ordered-first`); on the Artifact's own page (`/artifacts/<id>`, outside
 * the layout, so no panel to open it in), the profile's address, as Working now
 * goes there (a desktop shows it in the Members page's panel, a phone as its
 * own page). The reader is opened like anyone else (their own avatar opens
 * their profile in a message too). From an object window (the Artifact's mini
 * window) the profile opens in the main window, which comes forward, as a link
 * there brings it (features/objectWindows): opening the panel is a store
 * change, so the main router's move is not counted on to raise it (it moves
 * not at all for a profile already open, and the press's 1s raise window
 * can pass first).
 *
 * In an embedded mobile WebView (`isHostShell()`, #proj-workspace:#523 / #524):
 * - When the App declared `hostOpen=...,person` (`hostOpensPeople()`, 1.41.0+),
 *   tapping asks the App with `#host=open&to=/s/<slug>/(agent|human)/<id>` so
 *   the App opens its native profile card over the Artifact without unmounting
 *   the page or Porthole sandbox.
 * - When the App did not declare `person` (shipped 1.39.1 / 1.40.0, which treat
 *   leaving `/artifacts/<id>` as a close), return `null` so every Artifact actor
 *   surface degrades cleanly to plain text.
 */
function useOpenPerson(): ReturnType<ArtifactShareHost["useOpenPerson"]> {
  const nav = useAppNavigate();
  const slug = useServerStore((s) => s.current?.slug);
  const inServerLayout = useMatch("/s/:serverSlug/*") !== null;
  const inObjectWindow = useObjectWindow() !== null;
  const hostShell = isHostShell();
  const opensPeopleInHost = hostOpensPeople();
  const open = useCallback((person: ArtifactPerson) => {
    if (hostShell) {
      if (!opensPeopleInHost || !slug) return;
      const segment = person.type === "agent" ? "agent" : "human";
      requestArtifactHostOpenPerson(`/s/${encodeURIComponent(slug)}/${segment}/${encodeURIComponent(person.id)}`);
      return;
    }
    if (!inServerLayout) {
      if (person.type === "agent") nav.toAgent(person.id);
      else nav.toHuman(person.id);
    } else {
      const { openProfile } = useProfileStore.getState();
      if (person.type === "agent") openConversationAgentProfile(openProfile, person.id);
      else openProfile("human", person.id);
    }
    if (inObjectWindow) void raiseMainWindow();
  }, [hostShell, inObjectWindow, inServerLayout, nav, opensPeopleInHost, slug]);
  if (hostShell && (!opensPeopleInHost || !slug)) return null;
  return open;
}

/**
 * As the sidebar names it: a DM by the other person's display name, else
 * their handle; an agent's Lounge by its title (`loungeTitle`, "{Name}'s
 * Lounge"), never its reserved slug.
 */
function describe(channel: Channel, loungeTitle: string | null = null, loungeAgentName: string | null = null): ArtifactHostConversation {
  if (loungeTitle) return { id: channel.id, name: loungeTitle, type: "channel", lounge: true, loungeAgentName };
  if (channel.type === "dm") {
    return {
      id: channel.id,
      name: channel.peerDisplayName || channel.peerName || channel.name,
      type: "dm",
      dmPeerName: channel.peerName || null,
    };
  }
  return {
    id: channel.id,
    name: channel.name,
    type: channel.type === "private" ? "private" : channel.type === "joint" ? "joint" : "channel",
  };
}

/**
 * A page outside the server layout (the Artifact's own page) has no list loaded yet: load the
 * sidebar's (coalesced with the layout's own first load, which is already out when it has one).
 */
function useConversationListsLoaded(wanted: boolean): void {
  const loading = useChannelStore((s) => s.loading);
  useEffect(() => {
    if (!wanted || !loading) return;
    void useChannelStore.getState().loadChannels();
    void useChannelStore.getState().loadDMChannels();
  }, [wanted, loading]);
}

function useConversation(conversationId: ChannelId | null): ArtifactHostConversation | null {
  const channel = useChannelStore((s) => (conversationId ? findConversation(s, conversationId) : undefined));
  const loungeTitle = useLoungeTitleForChannel(conversationId);
  const loungeAgentName = useLoungeRefName(conversationId);
  useConversationListsLoaded(conversationId !== null);
  return useMemo(() => (channel ? describe(channel, loungeTitle, loungeAgentName) : null), [channel, loungeTitle, loungeAgentName]);
}

/**
 * useConversation for many at once ("Linked from"'s discussions, #proj-workspace:#336 step 2): each
 * conversation as the reader's own lists have it, null while it isn't there; a new function as the
 * lists change, so what it names follows them.
 */
function useConversationNames(): (conversationId: ChannelId) => ArtifactHostConversation | null {
  const channels = useChannelStore((s) => s.channels);
  const dmChannels = useChannelStore((s) => s.dmChannels);
  const loungeChannels = useChannelStore((s) => s.loungeChannels);
  const loungeTitleOf = useLoungeTitleLookup();
  const loungeRefNameOf = useLoungeRefNameLookup();
  useConversationListsLoaded(true);
  return useCallback((conversationId: ChannelId) => {
    const channel = findConversation({ channels, dmChannels, loungeChannels }, conversationId);
    return channel ? describe(channel, loungeTitleOf(conversationId), loungeRefNameOf(conversationId)) : null;
  }, [channels, dmChannels, loungeChannels, loungeTitleOf, loungeRefNameOf]);
}

function conversationOf(conversationId: string): ArtifactHostConversation | null {
  const channel = findConversation(useChannelStore.getState(), conversationId);
  return channel ? describe(channel) : null;
}

/**
 * Save as Artifact's copy counts against the monthly upload quota: it is an
 * upload entry like the composer's (a used-up month opens the upgrade dialog
 * instead), and a refusal for the quota on Free opens it too. Either way the
 * paywall is met on the `artifact` surface, so its checkout says so.
 */
const uploadLimits: ArtifactUploadLimitsHost = {
  openIfUsedUp: (sizeBytes) => openUpgradeIfMonthUsedUp("save_artifact", [sizeBytes]),
  quotaRefused: (details, file) => {
    const { billing, current } = useServerStore.getState();
    if ((billing?.plan || current?.plan || "free") !== "free") return false;
    const quota = readMonthlyUploadQuota(details);
    if (!quota) return false;
    trackUploadLimitHit({ limit: "monthly_quota", entry: "save_artifact", response: "upgrade_dialog", sizes: [file.sizeBytes] });
    openUploadUpgrade("upload_monthly_quota", { kind: "monthly_quota", quota, files: [{ name: file.name, size: file.sizeBytes }] }, "artifact");
    return true;
  },
};

/**
 * Fork in Raft's start for "Send to conversation"'s note (#proj-workspace:#140): written into the note's draft
 * as the dialog opens, before its note box mounts and reads the draft, and only into an empty one: a note the
 * reader already wrote there stays theirs.
 */
function startNote(draftKey: string, text: string): void {
  const { drafts, setDraft } = useMessageStore.getState();
  if (!(drafts[draftKey] ?? "").trim()) setDraft(draftKey, text);
}

/**
 * Conversation scope icon (#proj-workspace:#375): draws the channel's own ChannelIcon (never substituting the
 * public-page globe) or, for a DM in the store, the peer's AvatarSlot.
 */
function ConversationScopeIcon({
  conversationId,
  type,
  size = "inline",
}: {
  conversationId: string | null;
  type: "channel" | "private" | "joint" | "dm";
  size?: "inline" | "item";
}) {
  const channel = useStoredChannel(conversationId);
  useConversationListsLoaded(conversationId !== null);
  if (type === "dm") {
    if (channel?.type === "dm") {
      return (
        <span aria-hidden="true" className="inline-flex shrink-0 items-center">
          <AvatarSlot
            context={size === "item" ? "choice-row" : "picker-trigger"}
            type={channel.peerType === "agent" ? "agent" : "human"}
            agentAvatarUrl={channel.peerAvatarUrl}
            humanAvatarUrl={channel.peerAvatarUrl}
          />
        </span>
      );
    }
    return <DirectMessageIcon aria-hidden />;
  }
  return (
    <ChannelIcon
      channel={channel}
      channelId={conversationId}
      type={type}
      serverPublicPageLive={false}
      size={size === "item" ? 16 : 14}
    />
  );
}

/**
 * The app's useLoungeTitle: channelDisplayName's title for a Lounge (by the server's `loungeAgent`, its id, or its
 * slug when not held here), else null.
 */
function useLoungeTitleOf(conversationId: string | null, name?: string | null, loungeAgent?: ChannelLoungeAgent | null): string | null {
  const named = useChannelDisplayNameOf(conversationId ? { id: conversationId, name: name ?? "", loungeAgent } : null);
  return named?.isLounge ? named.text : null;
}

/** useLoungeTitleOf for a list's rows. */
function useLoungeTitlesOf(): (conversationId: string, name?: string | null, loungeAgent?: ChannelLoungeAgent | null) => string | null {
  const displayName = useChannelDisplayName();
  return useCallback((conversationId: string, name?: string | null, loungeAgent?: ChannelLoungeAgent | null) => {
    const named = displayName({ id: conversationId, name: name ?? "", loungeAgent });
    return named.isLounge ? named.text : null;
  }, [displayName]);
}

function followerAgentStatus(status: string | null | undefined): Agent["status"] {
  return status === "active" || status === "online"
    ? "active"
    : status === "stopped" ? "stopped" : "inactive";
}

/** Core's member-list row for an Artifact's following agent (#proj-workspace:#515): reuses ChannelMemberRow + AgentActivityInfo, omitting × when !canRemove. */
function CoreArtifactAgentFollowerRow({ agent, removing, onRemove, onOpenProfile }: ArtifactAgentFollowerRowProps) {
  const { formatMessage } = useIntl();
  const currentServerId = useServerStore((state) => state.current?.id);
  const agentLabel = agent.displayName || agent.name;
  const serverLabel = agent.serverName || agent.serverSlug;
  const removeLabel = formatMessage({ id: "thread.followers.remove" }, { agent: agentLabel });

  const handleRowClick = useCallback(() => {
    if (!onOpenProfile) return;
    setCachedAgentProfile(currentServerId, {
      ...agent,
      status: followerAgentStatus(agent.status),
      description: null,
      model: "",
      runtime: "",
      serverRole: null,
      reasoningEffort: null,
      executionMode: "cloud",
      envVars: null,
      machineId: null,
      creatorType: null,
      creatorId: null,
      creator: null,
      createdAgents: [],
      deletedAt: null,
      createdAt: "",
    });
    onOpenProfile();
  }, [agent, currentServerId, onOpenProfile]);

  const handleRemoveClick = useCallback(() => {
    if (!agent.canRemove) return;
    onRemove(agent.id, agentLabel);
  }, [agent.canRemove, agent.id, agentLabel, onRemove]);

  return (
    <div data-testid="artifact-follower-row">
      <ChannelMemberRow
        type="agent"
        agentId={agent.id}
        agentAvatarUrl={agent.avatarUrl}
        agentFallbackActivity={agentStatusFallbackActivity(followerAgentStatus(agent.status))}
        name={(
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="min-w-0 shrink truncate">{agentLabel}</span>
            {agent.isCurrentServer === false && serverLabel ? (
              <Text.Sans render={<span />} size="caption" variant="note" data-testid="artifact-follower-origin-server" className="min-w-0 shrink-[999] truncate font-normal">
                {serverLabel}
              </Text.Sans>
            ) : null}
          </span>
        )}
        secondary={<AgentActivityInfo agentId={agent.id} fallbackStatus={followerAgentStatus(agent.status)} />}
        onRowClick={onOpenProfile ? handleRowClick : undefined}
        trailing={agent.canRemove ? (
          <Tooltip content={removeLabel}>
            <Button
              type="button"
              size="icon-md"
              variant="ghost"
              disabled={removing}
              onClick={handleRemoveClick}
              aria-label={removeLabel}
              data-testid="artifact-follower-remove"
            >
              <X size={14} />
            </Button>
          </Tooltip>
        ) : undefined}
      />
    </div>
  );
}

export const coreArtifactShareHost: ArtifactShareHost = { ForwardDialog, LinkSendDialog, useOpenMessage, useOpenPerson, useConversation, useConversationNames, conversationOf, uploadLimits, startNote,
  // Agent Lounge: a Lounge named after its agent and drawn with its glyph, never by its reserved slug.
  useLoungeTitle: useLoungeTitleOf, useLoungeTitles: useLoungeTitlesOf, LoungeIcon: AgentLoungeIcon, ConversationIcon: ConversationScopeIcon, AgentFollowerRow: CoreArtifactAgentFollowerRow };

/** Registered once, when the channel panel's module loads (ChatPanel imports this). */
export function installArtifactShareHost(): void {
  setArtifactShareHost(coreArtifactShareHost);
}
