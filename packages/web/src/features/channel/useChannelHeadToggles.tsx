import { useCallback, useMemo } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { ListTodo, Paperclip, Phone, UserRound } from "lucide-react";

import type { ColumnMenuItem } from "../../components/layout/ColumnOverflowMenu";
import { parsePhoneHeadOrder, phoneHeadFold, phoneHeadPrimary, shownOwnActions, useHeadWidth } from "../../components/layout/headFit";
import type { PhoneHeadAction, PhoneHeadShown } from "../../components/layout/headFit";
import { usePhoneHeadVariant } from "../../components/layout/usePhoneHeadVariant";
import { useRowExpand, useRowPlanned } from "../../components/layout/rowPlanStore";
import ChannelFilesToggle from "../../components/task/ChannelFilesToggle";
import ChannelTasksToggle from "../../components/task/ChannelTasksToggle";
import { headOffersTasks } from "../../components/task/taskChannelWrite";
import { OverflowMenuTrigger } from "../../components/ui/OverflowSheet";
import { trackConversationHeaderAction } from "../../analytics/entries";
import type { Channel } from "../../store/channelStore";
import { useAgentVoiceCallAction } from "../agent/agentVoiceCallEntry";
import type { CallableAgent } from "../agent/agentVoiceCallEntry";

/** Where Tasks or Files was toggled from: the header's own button, or its item in the ⋯ (channel_tab_selected). */
export type HeadToggleSurface = "side_card_toggle" | "more_menu";

/** Peer profile entry shown in a DM object window's header, which has no clickable avatar. A head whose avatar is the conversation menu has View profile there instead. */
export interface HeadProfileAction {
  kind: "agent" | "human";
  id: string;
  conversation: "channel" | "dm";
  onOpen: (kind: "agent" | "human", id: string) => void;
}

/**
 * The room the avatar's menu button (AgentConversationMenu) takes beside the title, more than a plain avatar: the gap
 * before its chevron (6), the chevron (14) and its end inset (6); its start inset is pulled back.
 */
const CONVERSATION_MENU_EXTRA_WIDTH = 26;
/** In a Chat object window, whose head has no avatar otherwise: the face too (27) and the gap after the button (12). */
const CONVERSATION_MENU_WINDOW_WIDTH = CONVERSATION_MENU_EXTRA_WIDTH + 39;

interface HeadToggles {
  nodes: ReactNode[];
  items: ColumnMenuItem[];
}

/**
 * The conversation head's own buttons between Search and Settings (an agent DM's Call, Tasks, Files), each also
 * as a ⋯ item, and how many of Search, those and Settings fold into ⋯ so the head always fits (#189 rule 6): the
 * last first; ⋯ and Expand never fold. On a phone all but one fold, at every width (phoneHeadFold): Search, or with
 * `mobile_phone_header_action_v0` on, the first its order names that the head has (`primary`, phoneHeadPrimary: Tasks,
 * Details where the head has no Tasks), or `none`: ⋯ alone with every button in it, a head of two too; `pending` while
 * the flag is read with nothing remembered (phoneHeadActionMemory). `compact`: the head is folded, a phone's width or some of its buttons in ⋯ (conversation_header_action_selected, and
 * channel_tab_selected through `onToggleTasks` / `onToggleFiles`).
 */
export function useChannelHeadToggles({ cards, channel = null, tasksOpen, filesOpen, onToggleTasks, onToggleFiles, callAgent, profile: windowProfile = null, conversationMenu, icon, phone, inWindow = false }: {
  cards: boolean;
  /**
   * The conversation: whether its head offers Tasks as the mobile App decides it (taskChannelWrite `headOffersTasks`),
   * what a phone's head may show beside ⋯. Tasks is still in ⋯ wherever `cards` is.
   */
  channel?: Channel | null;
  tasksOpen: boolean;
  filesOpen: boolean;
  onToggleTasks: (surface: HeadToggleSurface, compact: boolean) => void;
  onToggleFiles: (surface: HeadToggleSurface, compact: boolean) => void;
  /** An agent DM's agent: its Call button, first, where the viewer may call it (agentVoiceCallEntry). */
  callAgent?: CallableAgent | null;
  /** Profile trigger rendered inside Chat object windows for Human DM, Agent DM, and Agent Lounge. */
  profile?: HeadProfileAction | null;
  /**
   * The head's avatar is the menu of the agent's two conversations (an agent DM's and its Lounge's,
   * AgentConversationMenu): room the title's side keeps for it before the buttons fold. And an icon before its title
   * (a channel's).
   */
  conversationMenu: boolean;
  icon: boolean;
  phone: boolean;
  /** True when rendered in a Chat object window (Open in main window stands in the trailing control slot). */
  inWindow?: boolean;
}) {
  const { formatMessage } = useIntl();
  // One way to the profile in a head: the avatar's menu has View profile, so the window's own Profile button stands down.
  const profile = conversationMenu ? null : windowProfile;
  const tasksLabel = formatMessage({ id: tasksOpen ? "task.sidePanel.close" : "task.sidePanel.open" });
  const filesLabel = formatMessage({ id: filesOpen ? "message.chatPanel.filesCard.close" : "message.chatPanel.filesCard.open" });
  const onCall = useAgentVoiceCallAction(callAgent);
  const planned = useRowPlanned();
  const [measure, width] = useHeadWidth();
  const containerProps = useMemo(() => ({ ref: measure }), [measure]);
  const expand = useRowExpand("conversation");
  // How many of the head's own buttons fold: Search, Profile (object windows), Call, Tasks and Files where it has them, Settings.
  const own = 2 + (profile ? 1 : 0) + (onCall ? 1 : 0) + (cards ? 2 : 0);
  // A phone's head is not measured: Search and ⋯ at every phone width, the rest in ⋯ (phoneHeadFold). A Chat object
  // window, however narrow, folds by its width as before.
  const phoneHead = phone && !inWindow;
  const measuredFold = (inWindow || planned) && width > 0
    ? own - shownOwnActions({ width, lead: icon ? 1 : 0, own: Array.from({ length: own }, () => 32), controls: inWindow || expand.shown ? 1 : 0, menuItems: 0, content: conversationMenu ? (inWindow ? CONVERSATION_MENU_WINDOW_WIDTH : CONVERSATION_MENU_EXTRA_WIDTH) : 0 })
    : 0;
  const fold = phoneHead ? phoneHeadFold(own) : measuredFold;
  // The one button beside ⋯ on a phone, where the flag picks one other than Search (null: Search, as before). Until
  // the flag is read, the variant remembered for this server; with none remembered the button's place stays empty
  // (`pending`), so it never turns from Search into Tasks under the finger.
  const phoneHeadAction = usePhoneHeadVariant(phoneHead);
  const phoneOrder = useMemo(() => parsePhoneHeadOrder(phoneHeadAction.variant), [phoneHeadAction.variant]);
  const primary = useMemo<PhoneHeadShown | null>(() => {
    if (!phoneHead) return null;
    if (phoneHeadAction.pending) return fold === 0 ? null : "pending";
    if (phoneOrder.length === 0) return null;
    const available: PhoneHeadAction[] = ["search"];
    if (onCall) available.push("call");
    if (cards && headOffersTasks(channel ?? undefined)) available.push("tasks");
    if (cards) available.push("files");
    available.push("details");
    return phoneHeadPrimary(phoneOrder, available, fold);
  }, [cards, channel, fold, onCall, phoneHead, phoneHeadAction.pending, phoneOrder]);
  const compact = phone || fold > 0;
  const toggleTasks = useCallback(() => onToggleTasks("side_card_toggle", compact), [compact, onToggleTasks]);
  const toggleFiles = useCallback(() => onToggleFiles("side_card_toggle", compact), [compact, onToggleFiles]);
  const menuTasks = useCallback(() => onToggleTasks("more_menu", compact), [compact, onToggleTasks]);
  const menuFiles = useCallback(() => onToggleFiles("more_menu", compact), [compact, onToggleFiles]);
  const openProfileFromHead = useCallback(() => {
    if (!profile) return;
    trackConversationHeaderAction("open_profile", "header", profile.conversation, compact);
    profile.onOpen(profile.kind, profile.id);
  }, [compact, profile]);
  const openProfileFromMenu = useCallback(() => {
    if (!profile) return;
    trackConversationHeaderAction("open_profile", "more_menu", profile.conversation, compact);
    profile.onOpen(profile.kind, profile.id);
  }, [compact, profile]);
  // An agent DM's Call (conversation_header_action_selected start_call).
  const callFromHead = useCallback(() => {
    trackConversationHeaderAction("start_call", "header", "dm", compact);
    onCall?.();
  }, [compact, onCall]);
  const callFromMenu = useCallback(() => {
    trackConversationHeaderAction("start_call", "more_menu", "dm", compact);
    onCall?.();
  }, [compact, onCall]);
  const cardToggles = useMemo<HeadToggles>(() => (cards ? {
    nodes: [<ChannelTasksToggle key="tasks" open={tasksOpen} onToggle={toggleTasks} />, <ChannelFilesToggle key="files" open={filesOpen} onToggle={toggleFiles} />],
    items: [
      { id: "tasks", label: tasksLabel, icon: <ListTodo />, onSelect: menuTasks, testId: "channel-header-overflow-tasks" },
      { id: "files", label: filesLabel, icon: <Paperclip />, onSelect: menuFiles, testId: "channel-header-overflow-files" },
    ],
  } : { nodes: [], items: [] }), [cards, filesLabel, filesOpen, menuFiles, menuTasks, tasksLabel, tasksOpen, toggleFiles, toggleTasks]);
  const callLabel = formatMessage({ id: "agent.voice.call.action" });
  const profileLabel = formatMessage({ id: "objectWindow.chat.openProfile" });
  const withCall = useMemo(() => {
    if (!onCall) return null;
    const node = <OverflowMenuTrigger key="call" labelId="agent.voice.call.action" onClick={callFromHead} icon={<Phone />} testId="agent-dm-call" />;
    const item: ColumnMenuItem = { id: "call", label: callLabel, icon: <Phone />, onSelect: callFromMenu, testId: "channel-header-overflow-call" };
    return { nodes: [node, ...cardToggles.nodes], items: [item, ...cardToggles.items] };
  }, [callFromHead, callFromMenu, callLabel, cardToggles, onCall]);
  // The head's toggles, with Profile (in object windows) and Call where it has them (`own` counts them).
  const baseToggles = withCall ?? cardToggles;
  const toggles = useMemo<HeadToggles>(() => {
    if (!profile) return baseToggles;
    const profileNode = (
      <OverflowMenuTrigger
        key="profile"
        labelId="objectWindow.chat.openProfile"
        onClick={openProfileFromHead}
        icon={<UserRound />}
        testId="chat-window-open-profile"
      />
    );
    const profileItem: ColumnMenuItem = {
      id: "profile",
      label: profileLabel,
      icon: <UserRound />,
      onSelect: openProfileFromMenu,
      testId: "channel-header-overflow-profile",
    };
    return { nodes: [profileNode, ...baseToggles.nodes], items: [profileItem, ...baseToggles.items] };
  }, [baseToggles, openProfileFromHead, openProfileFromMenu, profile, profileLabel]);
  return { cardToggles, containerProps, toggles, fold, primary, compact };
}
