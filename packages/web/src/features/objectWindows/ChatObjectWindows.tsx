import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { useNavigate } from "react-router-dom";

import { openObjectWindowInMain, registerObjectWindowKind, setObjectWindowTitle } from "./objectWindowStore";
import { raiseMainWindow } from "./raiseMainWindow";
import type { ObjectWindowRenderProps } from "./objectWindowStore";
import { useObjectWindowEdge } from "./objectWindowEdge";
import { resolveObjectWindowMainServer, useObjectWindowServer } from "./objectWindowServer";
import { ObjectWindowFrameBar } from "./ObjectWindowFrameBar";
import { ObjectWindowOtherServerPlaceholder } from "./ObjectWindowOtherServerPlaceholder";
import { CHAT_OBJECT_WINDOW_KIND, chatWindowPayloadOf, formatChatWindowTitle, replaceChatWindow } from "./chatWindowOpening";
import { onThreadWindowOpened } from "./threadWindowOpening";
import { ChatWindowRightColumn } from "./ChatWindowRightColumn";
import { trackChannelTabSelected } from "../../analytics/entries";
import { useChannelStore } from "../../store/channelStore";
import type { Channel } from "../../store/channelStore";
import { findStoredChannel } from "../../store/storedChannel";
import { useAgentStore } from "../../store/agentStore";
import { useServerStore } from "../../store/serverStore";
import { useProfileStore } from "../../store/profileStore";
import type { OpenThreadRequest } from "../../store/threadStore";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { resolveAgentDmProfileSource } from "../../components/layout/agentDmProfileSource";
import { useDmPeerAvatar } from "../../components/layout/dmPeerAvatar";
import { DmPeerAvatarSlot } from "../../components/layout/DmPeerAvatarSlot";
import { ChannelIcon } from "../../components/channel/channelKindIcon";
import type { ChannelKindSource } from "../../components/channel/channelKind";
import { LoungeAvatar } from "../../components/agent/LoungeAvatar";
import { useLoungeTitle } from "../../components/agent/agentLounge";
import { showToast } from "../../components/toastBridge";
import { ChatPanel } from "../channel/ChatPanel";
import type { AgentConversationSide } from "../channel/AgentConversationHeading";
import { channelDisplayName } from "../../components/agent/channelDisplayName";

/**
 * Tracks each open Chat object window's local side-thread state and last known
 * conversation snapshot (channel/DM/Lounge name, icon/avatar, and `"channel"` vs
 * `"dm"` route kind) by payload object identity so frame bars stay populated and
 * `openInMain` routes accurately even while the main window is on another server.
 */
const openLocalThreads = new WeakMap<object, OpenThreadRequest | null>();
const cachedFrameSnapshots = new WeakMap<object, ChatWindowFrameSnapshot>();
const NO_PAYLOAD = {};

type ChatWindowFrameSnapshot =
  | {
      kind: "channel";
      conversationName: string;
      channel: ChannelKindSource & { id: string };
      serverPublicPageLive: boolean;
    }
  | {
      kind: "dm";
      conversationName: string;
      peerType: Channel["peerType"];
      peerId: string | null | undefined;
      avatarUrl: string | null;
    }
  | {
      kind: "lounge";
      conversationName: string;
      loungeAgentId: string;
      avatarUrl: string | null;
    };

function snapshotsMatch(a: ChatWindowFrameSnapshot | null, b: ChatWindowFrameSnapshot | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind || a.conversationName !== b.conversationName) return false;
  if (a.kind === "dm" && b.kind === "dm") {
    return a.peerType === b.peerType && a.peerId === b.peerId && a.avatarUrl === b.avatarUrl;
  }
  if (a.kind === "lounge" && b.kind === "lounge") {
    return a.loungeAgentId === b.loungeAgentId && a.avatarUrl === b.avatarUrl;
  }
  if (a.kind === "channel" && b.kind === "channel") {
    return a.channel.id === b.channel.id
      && a.channel.type === b.channel.type
      && a.channel.conversionJob === b.channel.conversionJob
      && a.channel.hasExternalRelation === b.channel.hasExternalRelation
      && a.channel.guestVisible === b.channel.guestVisible
      && a.channel.archivedAt === b.channel.archivedAt
      && a.channel.bridge === b.channel.bridge
      && a.serverPublicPageLive === b.serverPublicPageLive;
  }
  return false;
}

function ChatWindowView({ name, payload, server }: ObjectWindowRenderProps<unknown>) {
  const { formatMessage } = useIntl();
  const nav = useAppNavigate();
  const chat = useMemo(() => chatWindowPayloadOf(payload), [payload]);
  const channelId = chat?.channelId ?? null;

  const ensureChannel = useChannelStore((s) => s.ensureChannel);
  const openDM = useChannelStore((s) => s.openDM);
  const openLounge = useChannelStore((s) => s.openLounge);
  const agents = useAgentStore((s) => s.agents);
  const currentServer = useServerStore((s) => s.current);

  const {
    isOtherServer,
    serverName: ownerServerName,
    canSwitch: canSwitchToOwner,
    switchToServer: handleSwitchToOwnerServer,
  } = useObjectWindowServer(server);

  const storedChannel = useChannelStore((s) => (channelId ? findStoredChannel(s, channelId) ?? null : null));
  const channel = isOtherServer ? null : storedChannel;
  const missingChannelId = !isOtherServer && channelId && !channel ? channelId : null;

  const ensureRequestedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!missingChannelId || ensureRequestedRef.current === missingChannelId) return;
    ensureRequestedRef.current = missingChannelId;
    void ensureChannel(missingChannelId);
    return () => {
      ensureRequestedRef.current = null;
    };
  }, [ensureChannel, missingChannelId]);

  const loungeTitle = useLoungeTitle(channel?.loungeAgentId);
  const dmAvatarSnapshot = useMemo(
    () => (channel?.type === "dm" ? channel : { peerType: undefined, peerId: undefined, peerAvatarUrl: undefined }),
    [channel],
  );
  const { avatarUrl: liveDmAvatarUrl } = useDmPeerAvatar(dmAvatarSnapshot);

  const liveSnapshot = useMemo<ChatWindowFrameSnapshot | null>(() => {
    if (!channel) return null;
    if (channel.type === "dm") {
      const dmAgent = channel.peerType === "agent" && channel.peerId
        ? agents.find((candidate) => candidate.id === channel.peerId)
        : undefined;
      const agentProfile = dmAgent ? resolveAgentDmProfileSource(dmAgent) : null;
      const displayName = agentProfile?.displayName ?? channel.peerDisplayName ?? channel.peerName ?? channel.name;
      return {
        kind: "dm",
        conversationName: `@${displayName}`,
        peerType: channel.peerType,
        peerId: channel.peerId,
        avatarUrl: liveDmAvatarUrl,
      };
    }
    if (channel.loungeAgentId) {
      const loungeAgent = agents.find((candidate) => candidate.id === channel.loungeAgentId);
      return {
        kind: "lounge",
        conversationName: loungeTitle ?? "",
        loungeAgentId: channel.loungeAgentId,
        avatarUrl: loungeAgent?.avatarUrl ?? null,
      };
    }
    return {
      kind: "channel",
      conversationName: channelDisplayName(channel, { formatMessage }).label,
      channel: {
        id: channel.id,
        type: channel.type,
        conversionJob: channel.conversionJob,
        hasExternalRelation: channel.hasExternalRelation,
        guestVisible: channel.guestVisible,
        archivedAt: channel.archivedAt,
        bridge: channel.bridge,
      },
      serverPublicPageLive: currentServer?.publicPageLive === true,
    };
  }, [agents, channel, currentServer?.publicPageLive, formatMessage, liveDmAvatarUrl, loungeTitle]);

  const keyed: object = typeof payload === "object" && payload !== null ? payload : NO_PAYLOAD;
  useEffect(() => {
    if (!liveSnapshot) return;
    if (snapshotsMatch(cachedFrameSnapshots.get(keyed) ?? null, liveSnapshot)) return;
    cachedFrameSnapshots.set(keyed, liveSnapshot);
  }, [keyed, liveSnapshot]);

  const activeSnapshot = liveSnapshot ?? cachedFrameSnapshots.get(keyed) ?? null;
  const conversationName = activeSnapshot?.conversationName ?? "";
  const frameIconKind = activeSnapshot?.kind === "dm" || activeSnapshot?.kind === "lounge" ? "avatar" as const : "tile" as const;
  const frameIcon = useMemo(() => {
    if (!activeSnapshot) return <ChannelIcon channelId={isOtherServer ? null : channelId} />;
    if (activeSnapshot.kind === "dm") {
      return (
        <DmPeerAvatarSlot
          context="compact-row"
          peerType={activeSnapshot.peerType}
          peerId={isOtherServer ? undefined : (activeSnapshot.peerId ?? undefined)}
          peerAvatarUrl={activeSnapshot.avatarUrl}
        />
      );
    }
    if (activeSnapshot.kind === "lounge") {
      return (
        <LoungeAvatar
          agentId={isOtherServer ? undefined : activeSnapshot.loungeAgentId}
          fallbackAvatarUrl={activeSnapshot.avatarUrl}
          context="compact-row"
        />
      );
    }
    return <ChannelIcon channel={activeSnapshot.channel} serverPublicPageLive={activeSnapshot.serverPublicPageLive} />;
  }, [activeSnapshot, channelId, isOtherServer]);

  useEffect(() => {
    if (!conversationName) return;
    setObjectWindowTitle(name, formatChatWindowTitle(conversationName, ownerServerName || null), payload);
  }, [conversationName, name, ownerServerName, payload]);

  const [localThread, setLocalThread] = useState<OpenThreadRequest | null>(null);
  const [localSideCards, setLocalSideCards] = useState<{ tasks: boolean; files: boolean }>({ tasks: false, files: false });
  const [collapsedCards, setCollapsedCards] = useState<{ tasks: boolean; files: boolean }>({ tasks: false, files: false });
  useEffect(() => {
    openLocalThreads.set(keyed, localThread);
  }, [keyed, localThread]);
  useEffect(() => () => {
    openLocalThreads.delete(keyed);
    cachedFrameSnapshots.delete(keyed);
  }, [keyed]);

  const handleOpenLocalThread = useCallback((request: OpenThreadRequest) => {
    openLocalThreads.set(keyed, request);
    setLocalThread(request);
  }, [keyed]);
  const handleCloseLocalThread = useCallback(() => {
    openLocalThreads.set(keyed, null);
    setLocalThread(null);
  }, [keyed]);
  useEffect(() => onThreadWindowOpened((parentChannelId, parentMessageId) => {
    const current = openLocalThreads.get(keyed);
    if (!current || current.parentMessageId !== parentMessageId || current.parentChannelId !== parentChannelId) return;
    openLocalThreads.set(keyed, null);
    setLocalThread((prev) => (
      prev && prev.parentMessageId === parentMessageId && prev.parentChannelId === parentChannelId
        ? null
        : prev
    ));
  }), [keyed]);
  const handleLocalThreadFocusedMessageConsumed = useCallback(() => {
    const current = openLocalThreads.get(keyed);
    if (current?.focusedMessageId) {
      openLocalThreads.set(keyed, { ...current, focusedMessageId: undefined });
    }
    setLocalThread((prev) => (prev?.focusedMessageId ? { ...prev, focusedMessageId: undefined } : prev));
  }, [keyed]);

  const handleToggleSideCard = useCallback((card: "tasks" | "files") => {
    setLocalSideCards((prev) => {
      const nextOpen = !prev[card];
      if (nextOpen) setCollapsedCards((current) => (current[card] ? { ...current, [card]: false } : current));
      return { ...prev, [card]: nextOpen };
    });
  }, []);
  const handleCloseTasksCard = useCallback(() => {
    trackChannelTabSelected("tasks", "side_card_close", true);
    setLocalSideCards((prev) => (prev.tasks ? { ...prev, tasks: false } : prev));
  }, []);
  const handleCloseFilesCard = useCallback(() => {
    trackChannelTabSelected("files", "side_card_close", true);
    setLocalSideCards((prev) => (prev.files ? { ...prev, files: false } : prev));
  }, []);
  const handleToggleCardCollapse = useCallback((card: "tasks" | "files", collapsed: boolean) => {
    setCollapsedCards((prev) => (prev[card] === collapsed ? prev : { ...prev, [card]: collapsed }));
  }, []);

  const handleOpenInMain = useCallback(() => openObjectWindowInMain(name), [name]);
  const handleOpenProfileInMain = useCallback((kind: "agent" | "human", id: string) => {
    void raiseMainWindow();
    useProfileStore.getState().openProfile(kind, id, { openSource: "channel" });
  }, []);
  const handleSearchChannelInMain = useCallback((searchChannelId: string) => {
    void raiseMainWindow();
    nav.toSearch(undefined, { channelId: searchChannelId, deferUntilQuery: true });
  }, [nav]);

  const handleSwitchAgentSide = useCallback(async (nextSide: AgentConversationSide) => {
    if (!channel) return;
    const agentId = channel.type === "dm" ? channel.peerId : channel.loungeAgentId;
    if (!agentId) return;
    if (nextSide === "lounge") {
      try {
        const opened = await openLounge(agentId);
        replaceChatWindow(name, opened.channel.id);
      } catch {
        showToast({ title: formatMessage({ id: "agent.lounge.openFailed" }), type: "error" });
      }
      return;
    }
    let dmId = useChannelStore.getState().dmChannels.find((dm) => dm.peerType === "agent" && dm.peerId === agentId)?.id;
    if (!dmId) {
      try {
        dmId = (await openDM(agentId)).id;
      } catch {
        showToast({ title: formatMessage({ id: "agent.lounge.openPrivateFailed" }), type: "error" });
        return;
      }
    }
    replaceChatWindow(name, dmId);
  }, [channel, formatMessage, name, openDM, openLounge]);

  const inWindow = useMemo(
    () => ({
      onOpenInMain: handleOpenInMain,
      onSwitchAgentSide: handleSwitchAgentSide,
      sideCards: {
        tasks: localSideCards.tasks,
        files: localSideCards.files,
        onToggle: handleToggleSideCard,
      },
    }),
    [handleOpenInMain, handleSwitchAgentSide, handleToggleSideCard, localSideCards.files, localSideCards.tasks],
  );
  const edge = useObjectWindowEdge();

  if (!chat) return null;
  return (
    <div className="relative isolate flex h-dvh min-h-0 flex-col bg-layer-canvas" data-testid="chat-object-window">
      <ObjectWindowFrameBar
        icon={frameIcon}
        iconKind={frameIconKind}
        title={conversationName}
        testId="chat-window-frame-bar"
      />
      {isOtherServer && server ? (
        <ObjectWindowOtherServerPlaceholder
          kind="chat"
          serverName={ownerServerName ?? server.name}
          canSwitch={canSwitchToOwner}
          onSwitch={handleSwitchToOwnerServer}
        />
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="chat-window-main-pane">
            <ChatPanel
              channel={channel}
              ownsUrl={false}
              inWindow={inWindow}
              openThreadParentMessageId={localThread?.parentMessageId ?? null}
              onOpenThread={handleOpenLocalThread}
              onOpenProfile={handleOpenProfileInMain}
              onSearchChannel={handleSearchChannelInMain}
            />
          </div>
          <ChatWindowRightColumn
            channel={channel}
            localThread={localThread}
            sideCards={localSideCards}
            collapsedCards={collapsedCards}
            onToggleCollapse={handleToggleCardCollapse}
            onCloseTasks={handleCloseTasksCard}
            onCloseFiles={handleCloseFilesCard}
            onCloseThread={handleCloseLocalThread}
            onFocusedMessageConsumed={handleLocalThreadFocusedMessageConsumed}
            onOpenProfile={handleOpenProfileInMain}
          />
        </div>
      )}
      {edge ? (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 z-raised border border-line-seam"
          data-testid="chat-object-window-edge"
        />
      ) : null}
    </div>
  );
}

/**
 * Registers the `"chat"` object window kind (Channel, DM, Agent DM, and Agent Lounge).
 * Mounted once beside `ObjectWindowsHost` and `ArtifactObjectWindows` in `AppObjectWindows`.
 */
export function ChatObjectWindows() {
  const navigate = useNavigate();
  const openInMain = useEffectEvent((payload: unknown) => {
    const chat = chatWindowPayloadOf(payload);
    if (!chat) return;
    const localThread = (typeof payload === "object" && payload !== null ? openLocalThreads.get(payload) : null) ?? null;
    const { accessible, server: targetServer } = resolveObjectWindowMainServer(payload);
    void raiseMainWindow();
    if (!accessible || !targetServer) return;
    const slug = targetServer.slug;
    const { dmChannels } = useChannelStore.getState();
    const cachedSnapshot = typeof payload === "object" && payload !== null ? cachedFrameSnapshots.get(payload) : undefined;
    const routeKind = cachedSnapshot
      ? (cachedSnapshot.kind === "dm" ? "dm" : "channel")
      : (dmChannels.some((dm) => dm.id === chat.channelId) ? "dm" : "channel");
    const pathname = `/s/${encodeURIComponent(slug)}/${routeKind}/${encodeURIComponent(chat.channelId)}`;
    const params = new URLSearchParams();
    if (localThread?.parentMessageId) {
      const anchorChannelId = localThread.parentChannelId || chat.channelId;
      params.set("thread", `${anchorChannelId}:${localThread.parentMessageId}`);
      if (localThread.focusedMessageId && localThread.focusedMessageId !== localThread.parentMessageId) {
        params.set("msg", localThread.focusedMessageId);
      }
    }
    const search = params.toString();
    void navigate({ pathname, search: search ? `?${search}` : "" });
  });

  useEffect(() => registerObjectWindowKind<unknown>(CHAT_OBJECT_WINDOW_KIND, ChatWindowView, {
    openInMain: (payload) => openInMain(payload),
  }), []);

  return null;
}
