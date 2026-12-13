import { useCallback, useEffect, useEffectEvent, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import { useNavigate } from "react-router-dom";
import { ThreadIcon } from "@botiverse/ricons";

import { openObjectWindowInMain, registerObjectWindowKind, setObjectWindowTitle } from "./objectWindowStore";
import type { ObjectWindowRenderProps } from "./objectWindowStore";
import { useObjectWindowEdge } from "./objectWindowEdge";
import { resolveObjectWindowMainServer, useObjectWindowServer } from "./objectWindowServer";
import { raiseMainWindow } from "./raiseMainWindow";
import { ObjectWindowFrameBar } from "./ObjectWindowFrameBar";
import { ObjectWindowOtherServerPlaceholder } from "./ObjectWindowOtherServerPlaceholder";
import { formatChatWindowTitle } from "./chatWindowOpening";
import { THREAD_OBJECT_WINDOW_KIND, threadWindowKey, threadWindowPayloadOf } from "./threadWindowOpening";
import { useChannelStore } from "../../store/channelStore";
import { findStoredChannel } from "../../store/storedChannel";
import { useAgentStore } from "../../store/agentStore";
import { useProfileStore } from "../../store/profileStore";
import { resolveAgentDmProfileSource } from "../../components/layout/agentDmProfileSource";
import { useLoungeTitle } from "../../components/agent/agentLounge";
import { ThreadPanel } from "../thread/DeferredThreadPanel";
import { channelDisplayName } from "../../components/agent/channelDisplayName";

/**
 * Caches each standalone Thread window's last resolved frame title, route
 * kind, and unconsumed focused reply id by payload object identity so switching
 * servers keeps the frame bar populated and `openInMain` reconstructs `?thread=`
 * accurately.
 */
const cachedFrameSnapshots = new WeakMap<object, ThreadWindowFrameSnapshot>();
const activeFocusedMessages = new WeakMap<object, string | null>();
const NO_PAYLOAD = {};

interface ThreadWindowFrameSnapshot {
  frameTitle: string;
  parentRouteKind: "channel" | "dm";
}

function navigateMainToThreadParent(
  navigate: ReturnType<typeof useNavigate>,
  payload: unknown,
  parentChannelId: string,
  preferredRouteKind: "channel" | "dm" | undefined,
  search: string,
): void {
  const { accessible, server: targetServer } = resolveObjectWindowMainServer(payload);
  void raiseMainWindow();
  if (!accessible || !targetServer) return;
  const routeKind = preferredRouteKind
    ?? (useChannelStore.getState().dmChannels.some((dm) => dm.id === parentChannelId) ? "dm" : "channel");
  const pathname = `/s/${encodeURIComponent(targetServer.slug)}/${routeKind}/${encodeURIComponent(parentChannelId)}`;
  void navigate({ pathname, search });
}

function ThreadWindowView({ name, payload, server }: ObjectWindowRenderProps<unknown>) {
  const { formatMessage } = useIntl();
  const navigate = useNavigate();
  const thread = useMemo(() => threadWindowPayloadOf(payload), [payload]);
  const parentChannelId = thread?.parentChannelId ?? null;
  const parentMessageId = thread?.parentMessageId ?? null;

  const agents = useAgentStore((s) => s.agents);

  const {
    isOtherServer,
    serverName: ownerServerName,
    canSwitch: canSwitchToOwner,
    switchToServer: handleSwitchToOwnerServer,
  } = useObjectWindowServer(server);

  const storedParentChannel = useChannelStore((s) => (parentChannelId ? findStoredChannel(s, parentChannelId) ?? null : null));
  const parentChannel = isOtherServer ? null : storedParentChannel;

  const loungeTitle = useLoungeTitle(parentChannel?.loungeAgentId);

  const liveSnapshot = useMemo<ThreadWindowFrameSnapshot | null>(() => {
    if (!parentChannel) return null;
    let placeLabel: string;
    if (parentChannel.type === "dm") {
      const dmAgent = parentChannel.peerType === "agent" && parentChannel.peerId
        ? agents.find((candidate) => candidate.id === parentChannel.peerId)
        : undefined;
      const agentProfile = dmAgent ? resolveAgentDmProfileSource(dmAgent) : null;
      const displayName = agentProfile?.displayName ?? parentChannel.peerDisplayName ?? parentChannel.peerName ?? parentChannel.name;
      placeLabel = `@${displayName}`;
    } else if (parentChannel.loungeAgentId) {
      placeLabel = loungeTitle ?? "";
    } else {
      placeLabel = channelDisplayName(parentChannel, { formatMessage }).label;
    }
    return {
      frameTitle: formatMessage({ id: "objectWindow.thread.frameTitle" }, { place: placeLabel }),
      parentRouteKind: parentChannel.type === "dm" ? "dm" : "channel",
    };
  }, [agents, formatMessage, loungeTitle, parentChannel]);

  const keyed: object = typeof payload === "object" && payload !== null ? payload : NO_PAYLOAD;
  useEffect(() => {
    if (!liveSnapshot) return;
    const prev = cachedFrameSnapshots.get(keyed);
    if (prev?.frameTitle === liveSnapshot.frameTitle && prev.parentRouteKind === liveSnapshot.parentRouteKind) return;
    cachedFrameSnapshots.set(keyed, liveSnapshot);
  }, [keyed, liveSnapshot]);

  const activeSnapshot = liveSnapshot ?? cachedFrameSnapshots.get(keyed) ?? null;
  const frameTitle = activeSnapshot?.frameTitle ?? formatMessage({ id: "message.threadPanel.thread" });

  useEffect(() => {
    if (!frameTitle) return;
    setObjectWindowTitle(name, formatChatWindowTitle(frameTitle, ownerServerName || null), payload);
  }, [frameTitle, name, ownerServerName, payload]);

  const [focusedMessageId, setFocusedMessageId] = useState<string | null>(() => thread?.focusedMessageId ?? null);
  useEffect(() => {
    activeFocusedMessages.set(keyed, focusedMessageId);
  }, [focusedMessageId, keyed]);
  useEffect(() => () => {
    cachedFrameSnapshots.delete(keyed);
    activeFocusedMessages.delete(keyed);
  }, [keyed]);

  const handleFocusedMessageConsumed = useCallback(() => {
    activeFocusedMessages.set(keyed, null);
    setFocusedMessageId((prev) => (prev === null ? prev : null));
  }, [keyed]);

  const threadIdentity = useMemo(
    () => (parentChannelId && parentMessageId ? {
      parentChannelId,
      parentMessageId,
      threadChannelId: thread?.threadChannelId ?? null,
      focusedMessageId,
      parentTaskId: null,
    } : null),
    [focusedMessageId, parentChannelId, parentMessageId, thread?.threadChannelId],
  );

  const handleOpenInMain = useCallback(() => openObjectWindowInMain(name), [name]);
  const handleViewInChannel = useCallback((locateParent: boolean) => {
    if (!parentChannelId || !parentMessageId) return;
    const search = locateParent ? `?msg=${encodeURIComponent(parentMessageId)}` : "";
    navigateMainToThreadParent(
      navigate,
      payload,
      parentChannelId,
      activeSnapshot?.parentRouteKind ?? thread?.parentRouteKind,
      search,
    );
  }, [activeSnapshot?.parentRouteKind, navigate, parentChannelId, parentMessageId, payload, thread?.parentRouteKind]);

  const handleOpenProfileInMain = useCallback((kind: "agent" | "human", id: string) => {
    void raiseMainWindow();
    useProfileStore.getState().openProfile(kind, id, {
      openSource: "thread",
      channelId: parentChannelId,
    });
  }, [parentChannelId]);

  const inWindow = useMemo(
    () => ({
      onOpenInMain: handleOpenInMain,
      onViewInChannel: handleViewInChannel,
    }),
    [handleOpenInMain, handleViewInChannel],
  );
  const edge = useObjectWindowEdge();

  if (!thread || !threadIdentity) return null;
  return (
    <div className="relative isolate flex h-dvh min-h-0 flex-col bg-layer-canvas" data-testid="thread-object-window">
      <ObjectWindowFrameBar
        icon={<ThreadIcon />}
        iconKind="tile"
        title={frameTitle}
        testId="thread-window-frame-bar"
      />
      {isOtherServer && server ? (
        <ObjectWindowOtherServerPlaceholder
          kind="chat"
          serverName={ownerServerName ?? server.name}
          canSwitch={canSwitchToOwner}
          onSwitch={handleSwitchToOwnerServer}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="thread-window-main-pane">
          <ThreadPanel
            key={threadWindowKey(thread.parentChannelId, thread.parentMessageId)}
            threadIdentity={threadIdentity}
            presentation="side"
            edge="inset"
            inWindow={inWindow}
            onFocusedMessageConsumed={handleFocusedMessageConsumed}
            onOpenProfile={handleOpenProfileInMain}
          />
        </div>
      )}
      {edge ? (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 z-raised border border-line-seam"
          data-testid="thread-object-window-edge"
        />
      ) : null}
    </div>
  );
}

/**
 * Registers the `"thread"` object window kind for standalone Thread windows.
 * Mounted once beside `ObjectWindowsHost` and `ChatObjectWindows` in `AppObjectWindows`.
 */
export function ThreadObjectWindows() {
  const navigate = useNavigate();
  const openInMain = useEffectEvent((payload: unknown) => {
    const thread = threadWindowPayloadOf(payload);
    if (!thread) return;
    const cachedSnapshot = typeof payload === "object" && payload !== null ? cachedFrameSnapshots.get(payload) : undefined;
    const params = new URLSearchParams();
    params.set("thread", threadWindowKey(thread.parentChannelId, thread.parentMessageId));
    const hasTrackedFocus = typeof payload === "object" && payload !== null && activeFocusedMessages.has(payload);
    const focused = hasTrackedFocus ? (activeFocusedMessages.get(payload) ?? null) : (thread.focusedMessageId ?? null);
    if (focused && focused !== thread.parentMessageId) {
      params.set("msg", focused);
    }
    navigateMainToThreadParent(
      navigate,
      payload,
      thread.parentChannelId,
      cachedSnapshot?.parentRouteKind ?? thread.parentRouteKind,
      `?${params.toString()}`,
    );
  });

  useEffect(() => registerObjectWindowKind<unknown>(THREAD_OBJECT_WINDOW_KIND, ThreadWindowView, {
    openInMain: (payload) => openInMain(payload),
  }), []);

  return null;
}
