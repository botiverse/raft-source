import { deferredPanel } from "../../boot/deferredUi";
import type { ReactNode } from "react";
import { Children, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { Search, Settings } from "lucide-react";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  PanelAction,
  PanelToggleAction,
  helperText,
} from "@botiverse/raft-ui";
import { prepareChannelDetailsOpen } from "./channelDetails";
import { MemberAvatarPreloader } from "./MemberAvatarPreloader";
import { PHONE_MEDIA_QUERY } from "../ui/NarrowDialog";
import { useMediaQuery } from "../../hooks/effectPrimitives";
import { useGuestConnectDialog } from "./useGuestConnectDialog";
import type { ChannelAgent, ChannelExternalMember, ChannelHuman } from "../../hooks/useChannelMembers";
import { useAgentStore } from "../../store/agentStore";
import { useAuthStore } from "../../store/authStore";
import { useChannelStore } from "../../store/channelStore";
import { findStoredChannel } from "../../store/storedChannel";
import { useServerStore } from "../../store/serverStore";
import { canUseChannelMemberAction } from "../../utils/channelMemberPermissions";
import { useChannelAuthority } from "../../hooks/useChannelAuthority";
import { authorityAllows } from "../../store/channelAuthorityStore";
import { channelKeepsPrivateForExternal, useChannelExternalInvites, useExternalInviteManagement } from "./externalInvites";
import { clearChannelSwitchInterceptor, setChannelSwitchInterceptor } from "../../navigation/channelSwitchGuard";
import { ColumnOverflowMenu } from "../layout/ColumnOverflowMenu";
import type { ColumnMenuItem } from "../layout/ColumnOverflowMenu";
import type { PhoneHeadShown } from "../layout/headFit";
import { OverflowMenuTrigger } from "../ui/OverflowSheet";
import Tooltip from "../ui/Tooltip";
import { trackConversationHeaderAction } from "../../analytics/entries";
import { useObjectWindow } from "../../features/objectWindows/objectWindowContext";

const ChannelOverflowDetails = deferredPanel(() => import("./ChannelOverflowDetails").then((mod) => ({ default: mod.ChannelOverflowDetails })));
/**
 * The channel header's own buttons and the channel details (raft-design channel.md, Kirby's redesign that stdrc
 * approved, task #proj-raft-ui:#232, #proj-raft-ui:dae8db07).
 *
 * The header: Search, the toggles between (Tasks, Files), then Settings, a toggle pressed while the details are
 * open; they fold into ⋯ where the head is too narrow (#189 rule 6), and on a phone all but one do (headFit
 * `phoneHeadFold`): Search, or the one `mobile_phone_header_action_v0` picks (`primary`: Tasks, or the details where
 * the head has no Tasks), the rest in ⋯ in the head's order. The details are a column of the conversation's
 * row, like a thread or a profile (ChannelDetailsSurface): no scrim, the conversation stays in reach; on a phone a
 * pushed page titled Details. They read first: the channel's name and description (Edit turns them into fields in
 * place), its members (MembersStrip; the heading row opens the member list inside the column, with Back), the
 * announcement, its servers, Channel settings, Your preferences, then the actions. A DM and an Agent Lounge show
 * Your preferences alone. Every control maps to an existing API; visibility is trimmed by the caller with the same
 * RBAC predicates as before (optional props left undefined omit their row). Closing with an unsaved name or
 * description, or leaving the channel then, asks first (the unsaved-changes prompt).
 */
export interface ChannelOverflowMenuProps {
  channelId: string;
  channelName: string;
  /** Opens channel search. Rendered as the header icon (v2). */
  onSearch: () => void;
  /** Header toggles between Search and Settings: the Tasks and Files cards (one node each, in an array to fold). */
  middleActions?: ReactNode;
  /** `middleActions` as ⋯ items, in their order: what each becomes once folded (#189 rule 6). */
  middleItems?: readonly ColumnMenuItem[];
  /**
   * How many of the head's own buttons (Search, the middle ones, Settings) fold into a ⋯ after them, the last first,
   * where the head is too narrow for them (#189 rule 6; ChatPanel measures it).
   */
  fold?: number;
  /**
   * The one own button left on a phone's head (headFit `phoneHeadPrimary`): `search`, a middle item's id, `details`
   * (Settings), `none` (⋯ alone), or `pending` (the flag still being read, nothing remembered: the button's place is
   * kept empty); every other is in ⋯, in the head's order. Null or omitted: `fold` decides.
   */
  primary?: PhoneHeadShown | null;
  /** What the header's entries record (conversation_header_action_selected): a channel (a Lounge too) or a DM. */
  conversation: "channel" | "dm";
  /** The header is folded: a phone's width, or some of its buttons folded into ⋯ (ChatPanel). */
  compact: boolean;
  /** A button before Search (Show announcement while hidden): first in the head, first to fold into ⋯; `fold` counts it. */ lead?: { node: ReactNode; item: ColumnMenuItem };
  /** Activity-mute switch, rendered in the settings panel's preferences
   *  group between Pin and collapse (final11: Mute is a per-user
   *  preference). Omit when the server does not support it. */
  activityMute?: {
    muted: boolean;
    busy: boolean;
    onToggle: () => void;
  };
  /** Collapse-long-messages switch, rendered in the settings panel's
   *  preferences group next to Pin. Omit when the server does not
   *  support it. */
  collapseLongMessages?: {
    enabled: boolean;
    busy: boolean;
    onToggle: () => void;
  };
  /** Show the members section (false e.g. for #all with
   *  hideHumansFromMembers). */
  showMembers?: boolean;
  /** Already-prefetched channel roster from ChatPanel. Passing it here keeps
   *  the details from issuing a second request only after opening. */
  members?: {
    agents: ChannelAgent[];
    humans: ChannelHuman[];
    externalMembers: ChannelExternalMember[];
    loading: boolean;
    addMembers: (input: { userIds: string[]; agentIds: string[] }) => Promise<unknown>;
    addAgent: (agentId: string) => Promise<void>;
    removeAgent: (agentId: string) => Promise<void>;
    addHuman: (userId: string) => Promise<void>;
    removeHuman: (userId: string) => Promise<void>;
    changeMemberRole: (targetType: "user" | "agent", memberId: string, role: "member" | "admin") => Promise<void>;
    roleChangeFailed: boolean;
  };
  /** Settings entry follows the existing management/leave policy.
   *  Individual actions retain their own capability checks. */
  settings?: {
    initialName: string;
    initialDescription: string;
    onLeaveChannel?: () => Promise<void> | void;
  };
  /** Stop all agents, a row of the actions card. Omit unless joined && canManageAgents. */
  onStopAllAgents?: () => void;
  /** Controlled open state: used when another surface (the archived channel banner's Unarchive link, the channel's
   *  name in the header) must open the details directly.
   *  Omit for the self-triggered usage. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export default function ChannelOverflowMenu({
  channelId,
  channelName,
  onSearch,
  middleActions,
  middleItems,
  fold = 0, lead,
  primary = null,
  conversation,
  compact,
  activityMute,
  collapseLongMessages,
  showMembers = false,
  members,
  settings,
  onStopAllAgents,
  open: controlledOpen,
  onOpenChange,
}: ChannelOverflowMenuProps) {
  const { formatMessage } = useIntl();
  const phone = useMediaQuery(PHONE_MEDIA_QUERY);
  const isObjectWindow = useObjectWindow() !== null;
  const [internalOpen, setInternalOpen] = useState(false);
  const [showUnsavedPrompt, setShowUnsavedPrompt] = useState(false);
  const [unsavedCanSave, setUnsavedCanSave] = useState(true);
  const [unsavedBusy, setUnsavedBusy] = useState(false);
  // Drawer-internal page navigation (task #187): "members" swaps the
  // sheet into the members page (bare mode — the sheet SIZE is fixed);
  // the root view stays mounted underneath so a dirty settings draft
  // survives root → members → back. membersInitialView lets the strip's
  // dashed 「+」 tile land DIRECTLY in the add flow (v2: one hop fewer).
  const [view, setView] = useState<"root" | "members">("root");
  const [membersInitialView, setMembersInitialView] = useState<"add" | undefined>(undefined);
  const open = controlledOpen ?? internalOpen;
  // v2 identity header: visibility badge reads the live channel. DMs live in
  // the store's dmChannels list, so look there too (task #703: this sheet IS
  // the DM settings surface as well — same component as channels).
  const channel = useChannelStore((s) =>
    findStoredChannel(s, channelId));
  const isDmChannel = channel?.type === "dm";
  // A DM and an Agent Lounge are not channels: their Search and their details are named without the word (Search this
  // conversation, Details and settings).
  const namedChannel = conversation !== "dm" && !isDmChannel && !channel?.loungeAgentId;
  const currentUserId = useAuthStore((s) => s.user?.id);
  const currentServerId = useServerStore((s) => s.current?.id);
  const serverMembers = useServerStore((s) => s.members);
  const isAllChannel = channel?.name === "all" && channel?.type === "channel";
  // A DM has no channel authority to read; a channel's is hidden until the server has said.
  const authority = useChannelAuthority(isDmChannel || conversation === "dm" ? null : channelId);
  const canAddMembers = canUseChannelMemberAction({
    currentUserId,
    currentServerId,
    channelServerId: channel?.serverId,
    channelHumans: members?.humans ?? [],
    serverMembers,
    hasChannelMemberCapability: authorityAllows(authority, "addChannelMembers"),
    isAllChannel,
  }) && !channel?.archivedAt;
  // A Guest of this channel: the strip's add tile opens Connect your servers (useGuestConnectDialog).
  const guestConnect = useGuestConnectDialog(channel, !canAddMembers && !channel?.archivedAt);
  // A channel with a Guest or an open external invite stays private
  // (#wg-rbac:#16; the server refuses with external_members_keep_private).
  // The channel row's `hasExternalRelation` says it for every non-guest member
  // (channel admins too). Without it (an older server) the guests in the
  // roster and, for host owners and admins, the open invites read while the
  // drawer is open; anyone else learns it from the server's refusal.
  const hasExternalRelation = channel?.hasExternalRelation;
  const externalInviteManagement = useExternalInviteManagement(channel);
  const { invites: externalInvites } = useChannelExternalInvites(
    channelId,
    hasExternalRelation === undefined && externalInviteManagement && open,
  );
  const externalMembersKeepPrivate = channelKeepsPrivateForExternal(channel, externalInvites, members?.humans ?? []);
  // task #187: the flat settings panel carries no Drawer chrome, so the
  // host drawer owns the unsaved-draft guard — a close attempt while a
  // draft exists opens the save/discard prompt (final6) instead of
  // silently blocking or discarding. Refs keep dirtiness and the save
  // callback out of this component's render cycle.
  const settingsDirtyRef = useRef(false);
  const settingsSaveAndCloseAvailableRef = useRef(true);
  const settingsSaveRef = useRef<(() => Promise<boolean>) | null>(null);
  const postCloseActionRef = useRef<(() => void) | null>(null);
  const setOpen = useCallback((next: boolean) => {
    if (!next) {
      settingsDirtyRef.current = false;
      settingsSaveAndCloseAvailableRef.current = true;
      postCloseActionRef.current = null;
      setView("root");
      setMembersInitialView(undefined);
    } else {
      prepareChannelDetailsOpen(channelId, { focusSideCard: !isObjectWindow });
    }
    if (onOpenChange) onOpenChange(next);
    else setInternalOpen(next);
  }, [channelId, isObjectWindow, onOpenChange]);
  const close = useCallback(() => setOpen(false), [setOpen]);
  const handleOpen = useCallback(() => setOpen(true), [setOpen]);
  // The members page ✕ rides the same draft guard as every other close
  // affordance; row → profile keeps the historical unguarded close (the
  // old drawer panel behavior).
  /** Closes, or asks first with an unsaved draft; true when it closed. */
  const guardedClose = useCallback((postCloseAction?: () => void): boolean => {
    if (settingsDirtyRef.current) {
      postCloseActionRef.current = postCloseAction ?? null;
      setUnsavedCanSave(settingsSaveAndCloseAvailableRef.current);
      setShowUnsavedPrompt(true);
      return false;
    }
    close();
    postCloseAction?.();
    return true;
  }, [close]);
  // The details stand beside the conversation, so searching it leaves them open (they were a modal sheet).
  const handleSearch = useCallback(() => {
    trackConversationHeaderAction("search", "header", conversation, compact);
    onSearch();
  }, [compact, conversation, onSearch]);
  const handleMenuSearch = useCallback(() => {
    trackConversationHeaderAction("search", "more_menu", conversation, compact);
    onSearch();
  }, [compact, conversation, onSearch]);
  // task #156: the sheet is keyed to a channel, but every nav.* call
  // (sidebar rows, #channel links, permalinks, agent/human entries, the
  // desktop search overlay) commits the route BEFORE this component's
  // channelId prop changes — by then the form has already remounted and
  // the draft is gone. The sheet therefore registers a pre-navigation
  // interceptor while mounted: an in-conversation navigation that would
  // leave the current channel becomes a postCloseAction parked behind the
  // same keep/discard/save prompt every other close affordance uses.
  // Navigations to the SAME channel (permalink inside it, its own sidebar
  // row) are let through untouched.
  const channelIdRef = useRef(channelId);
  channelIdRef.current = channelId;
  const openRef = useRef(open);
  openRef.current = open;
  const openUnsavedPromptForNavigation = useCallback((proceed: () => void) => {
    postCloseActionRef.current = proceed;
    setUnsavedCanSave(settingsSaveAndCloseAvailableRef.current);
    setShowUnsavedPrompt(true);
  }, []);
  useEffect(() => {
    if (isObjectWindow) return;
    const sameChannelTarget = (targetPath: string) =>
      new RegExp(`/(?:channel|dm)/${channelIdRef.current}(?:$|[?#])`).test(targetPath);
    const interceptor = (targetPath: string, proceed: () => void) => {
      if (openRef.current && settingsDirtyRef.current && !sameChannelTarget(targetPath)) {
        openUnsavedPromptForNavigation(proceed);
        return true;
      }
      return false;
    };
    setChannelSwitchInterceptor(interceptor);
    // Unregister only if the slot still holds THIS interceptor — a later
    // mount's unmount must not clear a newer registration.
    return () => clearChannelSwitchInterceptor(interceptor);
  }, [isObjectWindow, openUnsavedPromptForNavigation]);

  const handleOpenMembers = useCallback(() => {
    setMembersInitialView(undefined);
    setView("members");
  }, []);
  const handleAddMembers = useCallback(() => {
    if (!canAddMembers) return;
    setMembersInitialView("add");
    // The add picker opens straight away: fetch the agent roster it lists.
    void useAgentStore.getState().loadAgents();
    setView("members");
  }, [canAddMembers]);
  const handleBackToRoot = useCallback(() => setView("root"), []);
  const prefetchedMembers = useMemo(() => members ? {
    channelAgents: members.agents,
    channelHumans: members.humans,
    channelExternalMembers: members.externalMembers,
    loading: members.loading,
    addMembers: members.addMembers,
    addAgent: members.addAgent,
    removeAgent: members.removeAgent,
    addHuman: members.addHuman,
    removeHuman: members.removeHuman,
    changeMemberRole: members.changeMemberRole,
    roleChangeFailed: members.roleChangeFailed,
  } : undefined, [members]);
  const handleKeepEditing = useCallback(() => {
    postCloseActionRef.current = null;
    setShowUnsavedPrompt(false);
  }, []);
  const handleUnsavedPromptOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen || unsavedBusy) return;
    handleKeepEditing();
  }, [unsavedBusy, handleKeepEditing]);
  const handleDiscardAndClose = useCallback(() => {
    const postCloseAction = postCloseActionRef.current;
    postCloseActionRef.current = null;
    setShowUnsavedPrompt(false);
    close();
    postCloseAction?.();
  }, [close]);
  const handleSaveAndClose = useCallback(async () => {
    setUnsavedBusy(true);
    try {
      const saved = (await settingsSaveRef.current?.()) ?? true;
      if (saved) {
        const postCloseAction = postCloseActionRef.current;
        postCloseActionRef.current = null;
        setShowUnsavedPrompt(false);
        close();
        postCloseAction?.();
      }
    } finally {
      setUnsavedBusy(false);
    }
  }, [close]);

  const handleToggle = useCallback(() => {
    if (open) guardedClose();
    else handleOpen();
  }, [guardedClose, handleOpen, open]);
  const closeDetails = useCallback(() => guardedClose(), [guardedClose]);
  // Settings opening the details is `open_details`, as the name's (ChatPanel); a click that closes them `close_details`.
  const handleSettings = useCallback(() => {
    trackConversationHeaderAction(open ? "close_details" : "open_details", "header", conversation, compact);
    handleToggle();
  }, [compact, conversation, handleToggle, open]);
  const handleMenuSettings = useCallback(() => {
    trackConversationHeaderAction(open ? "close_details" : "open_details", "more_menu", conversation, compact);
    handleToggle();
  }, [compact, conversation, handleToggle, open]);
  const handleMenuOpenChange = useCallback((menuOpen: boolean) => {
    if (menuOpen) trackConversationHeaderAction("open_menu", "header", conversation, compact);
  }, [compact, conversation]);
  // Escape closing the details gives focus back to what opened them; the gear when that is gone.
  const gearRef = useRef<HTMLButtonElement | null>(null);
  const gear = useCallback(() => gearRef.current, []);

  // The head always fits (#189 rule 6): its own buttons fold into a ⋯ after them, the last first.
  const middle = Children.toArray(middleActions);
  const foldable = middleItems && middleItems.length === middle.length;
  const total = 2 + middle.length;
  const leadItem = lead && fold > 0 ? lead.item : null; // the lead folds first, then the rest, the last first
  const shown = total - Math.min(foldable ? fold - (lead && fold > 0 ? 1 : 0) : 0, total);
  const searchLabelId = namedChannel ? "message.chatPanel.searchChannel" : "message.chatPanel.searchConversation";
  const searchLabel = formatMessage({ id: searchLabelId });
  // The toggle keeps one name and says its state with aria-pressed; the folded ⋯ item, which has no state, says it.
  const settingsLabel = formatMessage({ id: namedChannel ? "message.chatPanel.overflow.open" : "message.chatPanel.overflow.openConversation" });
  const closeLabelId = namedChannel ? "message.chatPanel.overflow.close" : "message.chatPanel.overflow.closeConversation";
  const settingsItemLabel = open ? formatMessage({ id: closeLabelId }) : settingsLabel;
  // A phone's head that the flag gives one button: that one shows, wherever it is in the head's order.
  const picked = foldable && primary ? (primary === "details" ? "settings" : primary) : null;
  const folded = useMemo(() => [...(leadItem ? [leadItem] : []), ...[
    { id: "search", label: searchLabel, icon: <Search />, onSelect: handleMenuSearch, testId: "channel-header-overflow-search" },
    ...(middleItems ?? []),
    { id: "settings", label: settingsItemLabel, icon: <Settings />, onSelect: handleMenuSettings, testId: "channel-header-overflow-settings" },
  ].slice(picked ? 0 : shown).filter(({ id }) => id !== picked)], [handleMenuSearch, handleMenuSettings, leadItem, middleItems, picked, searchLabel, settingsItemLabel, shown]);
  const searchShown = picked ? picked === "search" : shown > 0;
  const middleShown = picked ? middle.filter((_, index) => middleItems?.[index]?.id === picked) : middle.slice(0, Math.max(0, shown - 1));
  const settingsShown = picked ? picked === "settings" : shown === total;

  return (
    <>
      {lead && !leadItem ? lead.node : null}
      {searchShown ? (
        <OverflowMenuTrigger
          labelId={searchLabelId}
          onClick={handleSearch}
          icon={<Search size={22} />}
          testId="channel-topbar-search"
        />
      ) : null}
      {middleShown}
      {picked === "pending" ? (
        /* The button's place, kept until the flag says which (useChannelHeadToggles): nothing moves under the finger. */
        <PanelAction aria-hidden disabled tabIndex={-1} className="invisible" data-testid="channel-head-primary-placeholder" />
      ) : null}
      {settingsShown ? (
        /* A toggle, pressed while the details are open, as Tasks and Files are (raft-design channel.md). */
        <Tooltip content={settingsLabel}>
          <PanelToggleAction
            ref={gearRef}
            pressed={open}
            onPressedChange={handleSettings}
            aria-label={settingsLabel}
            data-testid="channel-overflow-trigger"
          >
            <Settings />
          </PanelToggleAction>
        </Tooltip>
      ) : null}
      {guestConnect.dialog}
      <ColumnOverflowMenu items={folded} testId="channel-header-overflow" onOpenChange={handleMenuOpenChange} />
      {showMembers && members && (
        <MemberAvatarPreloader
          channelAgents={members.agents}
          channelHumans={members.humans}
          loading={members.loading}
        />
      )}
      {open ? (
        <Suspense fallback={null}>
          <ChannelOverflowDetails
            channelId={channelId}
            channelName={channelName}
            channel={channel}
            isDmChannel={isDmChannel}
            phone={phone}
            view={view}
            membersInitialView={membersInitialView}
            closeLabelId={closeLabelId}
            returnFocus={gear}
            onCloseDetails={closeDetails}
            onClose={close}
            onGuardedClose={guardedClose}
            onBackToRoot={handleBackToRoot}
            onOpenMembers={handleOpenMembers}
            onAddMembers={handleAddMembers}
            showMembers={showMembers}
            canAddMembers={canAddMembers}
            guestConnectOpen={guestConnect.open}
            members={members}
            prefetchedMembers={prefetchedMembers}
            settings={settings}
            externalMembersKeepPrivate={externalMembersKeepPrivate}
            settingsDirtyRef={settingsDirtyRef}
            settingsSaveAndCloseAvailableRef={settingsSaveAndCloseAvailableRef}
            settingsSaveRef={settingsSaveRef}
            activityMute={activityMute}
            collapseLongMessages={collapseLongMessages}
            onStopAllAgents={onStopAllAgents}
          />
        </Suspense>
      ) : null}

      {/* Closing the details with unsaved settings asks first. Only name/description drafts can be saved here; an
          invitation draft must be sent from its own form or explicitly discarded. Three actions, so a raft-ui Dialog
          at size="sm" directly instead of the two-action ConfirmDialog (a confirmation is a small Dialog; AlertDialog
          is only for the cases Raft Chat lists). Escape, × and a backdrop press dismiss it like Keep editing (gated
          while a save is in flight). Keep is ghost, Discard (loses the draft,
          reversible) orange, Save pink. With Save it is a choice, titled Unsaved changes with Discard changes; the
          invitation-only prompt has two buttons, so it is a question, Discard changes? with Discard (DS Writing ›
          Actions and their dialogs). */}
      <Dialog
        open={showUnsavedPrompt}
        onOpenChange={handleUnsavedPromptOpenChange}
      >
        <DialogContent
          size="sm"
          layer={1}
          aria-busy={unsavedBusy || undefined}
          data-testid="channel-overflow-unsaved-prompt"
          // layer={1}: stacks over the details on z-dialog-layer, as ConfirmDialog's `layer={1}` does.
        >
          <DialogHeader>
            <DialogTitle>
              {formatMessage({ id: unsavedCanSave ? "message.chatPanel.overflow.unsavedTitle" : "agent.detail.editProfile.discardTitle" })}
            </DialogTitle>
            <DialogClose disabled={unsavedBusy} aria-label={formatMessage({ id: "common.confirm.closeDialog" })} />
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              {helperText(formatMessage({
                id: unsavedCanSave
                  ? "message.chatPanel.overflow.unsavedMessage"
                  : "message.chatPanel.overflow.unsavedInvitationMessage",
              }), { why: "consequence", about: "unsaved changes" })}
            </DialogDescription>
          </DialogBody>
          <DialogFooter>
            <Button
              onClick={handleKeepEditing}
              disabled={unsavedBusy}
              size="lg"
              variant="ghost"
            >
              {formatMessage({ id: "message.chatPanel.overflow.keepEditing" })}
            </Button>
            <Button
              onClick={handleDiscardAndClose}
              disabled={unsavedBusy}
              size="lg"
              variant="warning"
              data-testid="channel-overflow-unsaved-discard"
            >
              {formatMessage({ id: unsavedCanSave ? "message.chatPanel.overflow.discardChanges" : "agent.detail.editProfile.discard" })}
            </Button>
            {unsavedCanSave && (
              <Button
                onClick={handleSaveAndClose}
                disabled={unsavedBusy}
                size="lg"
                variant="accent"
                data-testid="channel-overflow-unsaved-save"
              >
                {unsavedBusy
                  ? formatMessage({ id: "channel.edit.saving" })
                  : formatMessage({ id: "message.chatPanel.overflow.saveAndClose" })}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
