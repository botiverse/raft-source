import { useMemo } from "react";
import { useIntl } from "react-intl";
import { useChannelStore } from "../store/channelStore";
import { useThreadStore } from "../store/threadStore";
import { loadThreadRefContext } from "../utils/threadRefContext";
import { useAppNavigate } from "./useAppNavigate";
import type { RefNavContext } from "../utils/refTarget";
import { useServerStore } from "../store/serverStore";
import type { MessageId } from "../i18n/messages";
import { useLegacyTaskPanelStore } from "../store/legacyTaskPanelStore";
import { useProfileStore } from "../store/profileStore";
import { openTaskByChannelNumber } from "../utils/openTaskRef";
import { openTaskConversationDialog } from "../components/task/useOpenTask";
import { ensureLoungeChannel, useLoungeRefAgents } from "../components/agent/agentLounge";

/**
 * Builds the RefNavContext consumed by the shared resolve/navigate layer
 * (utils/refTarget.ts) and the Activity Diagnostics tokenizer.
 *
 * `summaries` / `followedThreads` are exposed as live getters so the
 * click-time thread resolution sees fresh thread state without forcing this
 * hook (and every linkified row) to re-render on thread-store churn.
 *
 * `loadThreadContext` mirrors MessageItem.handleOpenThreadRef exactly:
 * GET /messages/context/:shortId?channelId=… → { targetMessageId }.
 */
export function useRefNavigation(
  onThreadUnavailable?: (message: MessageId) => void,
): RefNavContext {
  const channels = useChannelStore((s) => s.channels);
  const dmChannels = useChannelStore((s) => s.dmChannels);
  const loungeChannels = useChannelStore((s) => s.loungeChannels);
  const loungeAgents = useLoungeRefAgents();
  const { formatMessage } = useIntl();
  const serverSlug = useServerStore((s) => s.current?.slug ?? "");
  const openThread = useThreadStore((s) => s.openThread);
  const closeThread = useThreadStore((s) => s.closeThread);
  const closeProfile = useProfileStore((s) => s.closeProfile);
  const openLegacyTask = useLegacyTaskPanelStore((s) => s.openLegacyTask);
  const nav = useAppNavigate();

  return useMemo<RefNavContext>(() => {
    return {
      serverSlug,
      getAuthority: () => {
        const currentAuthority = useServerStore.getState();
        return {
          serverSlug: currentAuthority.current?.slug,
          serverEpoch: currentAuthority.serverEpoch,
        };
      },
      channels,
      get summaries() {
        return useThreadStore.getState().summaries;
      },
      get followedThreads() {
        return useThreadStore.getState().followedThreads;
      },
      loadThreadContext: loadThreadRefContext,
      toChannel: (channelId) => nav.toChannel(channelId),
      toDm: (dmChannelId) => nav.toDm(dmChannelId),
      toMessage: (channelId, messageId) => nav.toMessage(channelId, messageId),
      toDmMessage: (dmChannelId, messageId) => nav.toDmMessage(dmChannelId, messageId),
      // Stryker disable next-line ArrowFunction: forwarding is covered by openThread payload/source contracts.
      openThread: (request) => openThread(request),
      openTask: (channelId, taskNumber) => openTaskByChannelNumber({
        closeProfile,
        closeThread,
        toChannelTasks: (taskChannelId) => nav.toChannel(taskChannelId, { chatTab: "tasks" }),
        openLegacyTask,
        openTaskConversation: openTaskConversationDialog,
      }, channelId, taskNumber),
      lounges: { agents: loungeAgents, channels: [...loungeChannels, ...dmChannels] },
      loadLounge: (lounge) => ensureLoungeChannel(lounge, formatMessage),
      onThreadUnavailable,
    };
  }, [channels, closeProfile, closeThread, dmChannels, formatMessage, loungeAgents, loungeChannels, nav, openLegacyTask, openThread, onThreadUnavailable, serverSlug]);
}
