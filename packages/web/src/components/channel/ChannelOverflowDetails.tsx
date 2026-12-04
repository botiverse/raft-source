import type { MutableRefObject } from "react";
import { Suspense } from "react";
import { useIntl } from "react-intl";
import { deferredDialog, deferredPanel } from "../../boot/deferredUi";
import { PanelLoading } from "../layout/PanelLoading";
import type { MessageId } from "../../i18n/messages";
import type { Channel } from "../../store/channelStore";
import type { ChannelAgent, ChannelExternalMember, ChannelHuman } from "../../hooks/useChannelMembers";
import { ChannelAnnouncementField } from "./ChannelAnnouncementField";
import { ChannelPreferencesSection } from "./ChannelPreferencesSection";
import { ChannelDetailsIdentity, ChannelDetailsSurface } from "./ChannelDetailsSurface";
import { MembersStrip } from "./MembersStrip";
import type { ChannelOverflowMenuProps } from "./ChannelOverflowMenu";

const EditChannelDialog = deferredDialog(() => import("../../features/channel/EditChannelDialog").then((mod) => ({ default: mod.EditChannelDialog })));
const ChannelMembers = deferredPanel(() => import("../../features/channel/ChannelMembers").then((module) => ({ default: module.ChannelMembers })));

const NO_CHANNEL_AGENTS: ChannelAgent[] = [];
const NO_CHANNEL_HUMANS: ChannelHuman[] = [];
const NO_CHANNEL_EXTERNAL_MEMBERS: ChannelExternalMember[] = [];

export interface ChannelOverflowDetailsProps {
  channelId: string;
  channelName: string;
  channel: Channel | null | undefined;
  isDmChannel: boolean;
  phone: boolean;
  view: "root" | "members";
  membersInitialView: "add" | undefined;
  closeLabelId: MessageId;
  returnFocus: () => HTMLElement | null;
  onCloseDetails: () => boolean | void;
  onClose: () => void;
  onGuardedClose: () => boolean;
  onBackToRoot: () => void;
  onOpenMembers: () => void;
  onAddMembers: () => void;
  showMembers: boolean;
  canAddMembers: boolean;
  guestConnectOpen: (() => void) | null;
  members: ChannelOverflowMenuProps["members"];
  prefetchedMembers: {
    channelAgents: ChannelAgent[];
    channelHumans: ChannelHuman[];
    channelExternalMembers: ChannelExternalMember[];
    loading: boolean;
    addMembers: (input: { userIds: string[]; agentIds: string[] }) => Promise<unknown>;
    addAgent: (agentId: string) => Promise<void>;
    removeAgent: (agentId: string) => Promise<void>;
    addHuman: (userId: string) => Promise<void>;
    removeHuman: (userId: string) => Promise<void>;
    changeMemberRole: (targetType: "user" | "agent", memberId: string, role: "member" | "admin") => Promise<void>;
    roleChangeFailed: boolean;
  } | undefined;
  settings: ChannelOverflowMenuProps["settings"];
  externalMembersKeepPrivate: boolean;
  settingsDirtyRef: MutableRefObject<boolean>;
  settingsSaveAndCloseAvailableRef: MutableRefObject<boolean>;
  settingsSaveRef: MutableRefObject<(() => Promise<boolean>) | null>;
  activityMute: ChannelOverflowMenuProps["activityMute"];
  collapseLongMessages: ChannelOverflowMenuProps["collapseLongMessages"];
  onStopAllAgents: ChannelOverflowMenuProps["onStopAllAgents"];
}

/**
 * Deferred body of ChannelOverflowMenu's details surface: keeps ChannelDetailsSurface,
 * ChannelAnnouncementField (raft-ui ChoiceList), ChannelPreferencesSection (raft-ui Select),
 * and MembersStrip out of the startup bundle until the user opens channel details.
 */
export function ChannelOverflowDetails({
  channelId,
  channelName,
  channel,
  isDmChannel,
  phone,
  view,
  membersInitialView,
  closeLabelId,
  returnFocus,
  onCloseDetails,
  onClose,
  onGuardedClose,
  onBackToRoot,
  onOpenMembers,
  onAddMembers,
  showMembers,
  canAddMembers,
  guestConnectOpen,
  members,
  prefetchedMembers,
  settings,
  externalMembersKeepPrivate,
  settingsDirtyRef,
  settingsSaveAndCloseAvailableRef,
  settingsSaveRef,
  activityMute,
  collapseLongMessages,
  onStopAllAgents,
}: ChannelOverflowDetailsProps) {
  const { formatMessage } = useIntl();
  const membersStrip = showMembers ? (
    <MembersStrip
      channelAgents={members?.agents ?? NO_CHANNEL_AGENTS}
      channelHumans={members?.humans ?? NO_CHANNEL_HUMANS}
      channelExternalMembers={members?.externalMembers ?? NO_CHANNEL_EXTERNAL_MEMBERS}
      loading={members?.loading ?? true}
      onOpen={onOpenMembers}
      onAdd={canAddMembers ? onAddMembers : guestConnectOpen ?? undefined}
      addConnects={!canAddMembers && guestConnectOpen !== null}
    />
  ) : null;

  return (
    <ChannelDetailsSurface
      open
      onClose={onCloseDetails}
      closeLabelId={closeLabelId}
      returnFocus={returnFocus}
      page={view === "members" ? (
        <Suspense fallback={<PanelLoading label={formatMessage({ id: "layout.main.loading" })} />}>
          <ChannelMembers
            presentation="page"
            channelId={channelId}
            initialView={membersInitialView}
            prefetchedMembers={prefetchedMembers}
            onBack={onBackToRoot}
            onClose={onGuardedClose}
            onRequestClose={onClose}
          />
        </Suspense>
      ) : null}
    >
      {/* The root view stays MOUNTED (hidden) while the members page shows, so an unsaved name or description
          survives the round trip. */}
      <div className={view === "members" ? "hidden" : undefined}>
        {/* Keyed by channel: ChatPanel is not remounted per channel, so open details survive a channel switch.
            Without the key the form kept the previous channel's name and description as its "draft", and Save
            would have renamed the new channel to the old one's name. */}
        {settings ? (
          <EditChannelDialog
            key={channelId}
            channelId={channelId}
            initialName={settings.initialName}
            initialDescription={settings.initialDescription}
            onLeaveChannel={settings.onLeaveChannel}
            onClose={onClose}
            externalMembersKeepPrivate={externalMembersKeepPrivate}
            dirtyRef={settingsDirtyRef}
            saveAndCloseAvailableRef={settingsSaveAndCloseAvailableRef}
            saveRef={settingsSaveRef}
            activityMute={activityMute}
            collapseLongMessages={collapseLongMessages}
            onStopAllAgents={onStopAllAgents}
            membersSlot={membersStrip}
          />
        ) : !isDmChannel && !channel?.loungeAgentId ? (
          /* Someone who hasn't joined: the channel read-only and its members. */
          <div className="stack-y-6">
            <ChannelDetailsIdentity channel={channel} channelName={channelName} description={channel?.description} />
            {membersStrip}
          </div>
        ) : null}

        {/* task #703 / #proj-chat:#47: a DM shares these details: no name or description, Pinned content right
            above Your preferences (either participant may pin while not archived). Mute only when ChatPanel passes
            it (a DM with an App bot, or a mute stored). An Agent Lounge shows Your preferences once joined. */}
        {isDmChannel ? (
          <div className="stack-y-6">
            <ChannelAnnouncementField
              channelId={channelId}
              channelName={channelName}
              channelType={channel?.type}
              canEdit={!channel?.archivedAt}
              onOpened={phone ? onClose : undefined}
            />
            <ChannelPreferencesSection
              channelId={channelId}
              conversationKind="dm"
              isPanel
              activityMute={activityMute}
              collapseLongMessages={collapseLongMessages}
            />
          </div>
        ) : (!!channel?.loungeAgentId && !settings && (activityMute || collapseLongMessages)) ? (
          <ChannelPreferencesSection
            channelId={channelId}
            conversationKind="lounge"
            isPanel
            activityMute={activityMute}
            collapseLongMessages={collapseLongMessages}
          />
        ) : null}
      </div>
    </ChannelDetailsSurface>
  );
}
