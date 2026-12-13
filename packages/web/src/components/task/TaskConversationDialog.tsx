import { Suspense, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { ArrowLeft, ArrowRight, ChevronDown, Users, X } from "lucide-react";
import type { KeyboardEvent, MutableRefObject, ReactNode } from "react";
import {
  DialogSurface,
  DropdownMenuItem,
  PanelAction,
  PanelActions,
  PanelHeader as PanelHead,
  TextLink,
} from "@botiverse/raft-ui";
import { RAFT_TASK_REF_SEPARATOR, extractQuoteReplyPreviewText } from "@botiverse/raft-shared";

import api from "../../api/client";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import { useAgentStore } from "../../store/agentStore";
import { useAuthStore } from "../../store/authStore";
import { selectChannelMessageBucket, useMessageStore } from "../../store/messageStore";
import type { Message } from "../../store/messageStore";
import { useServerStore } from "../../store/serverStore";
import type { Task } from "../../store/taskStore";
import { useThreadStore } from "../../store/threadStore";
import { resolveMessageSenderMemberFromList } from "../../utils/messageSenderMember";
import { useDetailSlotThreadOpener } from "../layout/detailSlotThread";
import { FOLLOWERS_HEAD_WIDTH, shownOwnActions, useHeadWidth } from "../layout/headFit";
import { ExpandToggleAction } from "../layout/RowExpandAction";
import { useThreadAgentFollowerStore } from "../../store/threadAgentFollowerStore";
import { taskSourceDisplay } from "../../utils/taskConversation";
import InlineMarkdownPreview from "../markdown/InlineMarkdownPreview";
import ThreadOverflowMenu from "../message/ThreadOverflowMenu";
import { TruncatedTooltip } from "../message/TruncatedTooltip";
import { ThreadPanel } from "../../features/thread/ThreadPanel";
import { buildThreadParentContextRequest } from "../message/messageContextRequest";
import { useShownHiddenForMe } from "../message/localMessageDeletes";
import AvatarSlot from "../ui/AvatarSlot";
import Tooltip from "../ui/Tooltip";
import ThreadAgentFollowers from "../thread/ThreadAgentFollowers";
import { SkeletonTextBar } from "../ui/Skeleton";

import { StatusBadge, TASK_STATUS_UI } from "./StatusBadge";
import { useTaskAssigneeIdentity } from "./TaskAssignee";
import { TaskHeadInView } from "./TaskHeadInView";
import TaskHeadPullDown from "./TaskHeadPullDown";
import { PullDownJumpButton } from "./PullDownJumpButton";
import TaskModalHead, { TaskModalHeadSkeleton } from "./TaskModalHead";
import { BAR_LABEL_CLASS, BAR_NAME_CLASS, BAR_REF_CLASS } from "./taskConversationBarClasses";
import { useTaskDeleteMenu } from "./TaskDeleteMenu";
import { PropertyRow } from "./TaskProperties";
import { TaskFocusContext } from "./tasksPage/taskFocus";
import { TaskConversationEmptyState, TaskLegacyDiscussion, TaskReadOnlyDiscussionNotice } from "./TaskConversationReadOnly";
import type { TaskDiscussionAccess } from "./TaskConversationReadOnly";
import { useTaskConversationFollow } from "./useTaskConversationFollow";
import { taskConversationBarProps, useTaskConversationModel, useTaskConversationModelContext } from "./useTaskConversationModel";
import type { TaskConversationModel } from "./useTaskConversationModel";
import { useTaskConversationRef } from "./useTaskConversationRef";
import { useTaskSurface } from "../../features/thread/taskSurface";
import type { TabContentProps, TabToolRowProps } from "../../workspace/tabModule";
import { useTaskTabSurface } from "./taskTab/taskTabSurfaceContext";
import { lazyPanel } from "../../boot/deferredUi";
import type { ProfilePanelProps } from "../profile/ProfilePanel";

const ProfilePanel = lazyPanel<ProfilePanelProps>(() => import("../profile/ProfilePanel"));

/**
 * Task v2: the task dialog (reply-design §6, kept as a centered dialog).
 *
 * The task owns its conversation (channels.type = 'task'), so the dialog is
 * keyed by the task, not by a message: the bar names the task by its ref, the
 * head holds the title, the description and the properties (Status, Assignee,
 * Source, Created by with its time; "Earlier discussion" for a pre-v2 task) and
 * is the first row of the timeline, as a thread's root is, and the rows after
 * it are the conversation itself — lifecycle lines as compact event rows
 * between the replies — with the thread composer (mentions,
 * attachments) at the bottom. ThreadPanel renders that timeline: it is a
 * sub-conversation surface, and a task conversation is one without a parent
 * message (`threadIdentity.parentTaskId`).
 *
 * A task without its own conversation yet (created lazily, like a thread
 * before its first reply; or a pre-v2 task) opens empty, its composer ready;
 * the first send, Follow or Unfollow creates the conversation (POST
 * /tasks/:id/conversation, via the task surface's ensureConversationChannel) and
 * the dialog moves onto it. One created elsewhere (an agent's reply, a
 * lifecycle line) arrives on the task (`task:updated`) and is bound below.
 * The Agent followers, typing and read position need the conversation and
 * wait for it, as a thread's do before its first reply.
 *
 * An avatar (a sender's, a mention's, the assignee's) opens that person's or
 * agent's profile here, beside the conversation, as it does in a channel or
 * a thread: the app's own profile panel sits behind this dialog (and a task
 * window has none), so the dialog keeps its profile as an embedded page stack,
 * as the channel members page does. Where the dialog is narrower than a
 * conversation and a panel side by side, the profile covers it, with Back.
 */
export default function TaskConversationDialog(props: TaskConversationViewProps) {
  const view = <TaskConversationView {...props} />;
  if (props.page) {
    return <div className="flex h-full min-h-0 w-full flex-col bg-layer-canvas" data-testid="task-conversation-window">{view}</div>;
  }
  if (props.presentation === "mobile-modal") {
    return <div className="absolute inset-0 z-cover flex flex-col bg-layer-canvas" data-testid="task-thread-modal">{view}</div>;
  }
  return (
    <DialogSurface
      className="h-[min(86vh,900px)] max-h-[calc(100dvh-2rem)] w-[min(960px,calc(100vw-2rem))]"
      data-testid="task-thread-modal"
    >
      {view}
    </DialogSurface>
  );
}

interface TaskConversationViewProps {
  presentation: "modal" | "mobile-modal";
  onClose: () => void;
  /** In Activity's or Tasks's detail slot (`TaskContentSlot`): the content fills
   *  the page with no dialog frame; × closes the slot. */
  page?: boolean;
  /** In Activity's or Search's detail slot (TaskContentSlot): a person opens
   *  the app's profile panel beside it, as in a thread there, not its own. */
  appProfiles?: boolean;
}

/** The task's conversation with no frame: what the dialog, its page and a
 *  phone's sheet show. Its task is the task surface's (taskSurface.ts). */
export function TaskConversationView({ presentation, onClose, page = false, appProfiles = false }: TaskConversationViewProps) {
  const model = useTaskConversationModel({ appProfiles });
  const mobile = presentation === "mobile-modal";
  const bar = model.task
    ? <TaskConversationBar {...taskConversationBarProps(model)} task={model.task} onClose={onClose} mobile={mobile} />
    : <TaskConversationLoadingBar onClose={onClose} mobile={mobile} />;
  return <TaskConversationBody model={model} presentation={presentation} page={page} appProfiles={appProfiles} bar={bar} />;
}

/**
 * Below the bar: the timeline (the head its first row) and the profiles open
 * beside it. `bar` is drawn above the timeline; a task tab draws it in its
 * row instead (`bar` null). A legacy task in a tab (`legacy`) has the head and
 * one line where the discussion would be: no conversation, no composer.
 */
export function TaskConversationBody({ model, presentation, page, appProfiles, bar, legacy = false }: {
  model: TaskConversationModel;
  presentation: "modal" | "mobile-modal";
  page: boolean;
  appProfiles: boolean;
  bar: ReactNode;
  /** A task tab's legacy task (from the old task list): no ThreadPanel. */
  legacy?: boolean;
}) {
  const { slot, task, profiles } = model;
  const { profile, close: closeProfile } = profiles;
  const mobile = presentation === "mobile-modal";
  // Escape where the dialog is not the desktop task dialog (a phone, a window); in that dialog,
  // focus anywhere, its onClose asks the profile first (useTaskProfileStack). A surface with
  // its own Escape (a task tab) asks the profile there.
  const ownEscape = !!model.surface.registerEscape;
  const onKeyDown = useCallback((event: KeyboardEvent) => {
    if (ownEscape || !profile || event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    closeProfile();
  }, [closeProfile, ownEscape, profile]);
  const conversation = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="task-conversation-dialog" data-task-id={slot?.taskId ?? undefined}>
      {bar}
      {task && legacy ? (
        <TaskLegacyDiscussion
          head={(
            <TaskHeadInView onChange={model.onHeadInViewChange}>
              <TaskConversationHead task={task} onLeave={model.leave} divider onOpenProfile={model.openProfile} history={false} />
            </TaskHeadInView>
          )}
          startCommandRef={model.startCommandRef}
          onScrollStart={model.headPanelOpen ? model.closeHeadPanel : undefined}
        />
      ) : task ? (
        <TaskConversationTimeline
          task={task}
          discussion={model.discussion}
          presentation={presentation}
          page={page}
          conversationChannelId={model.conversationChannelId}
          focusedMessageId={slot?.focusedMessageId ?? null}
          focusNonce={slot?.focusNonce ?? 0}
          onLeave={model.leave}
          appProfiles={appProfiles}
          searchCommandRef={model.searchCommandRef}
          startCommandRef={model.startCommandRef}
          onHeadInViewChange={model.onHeadInViewChange}
          onMessagesScrollStart={model.headPanelOpen ? model.closeHeadPanel : undefined}
          onOpenProfile={model.openProfile}
        />
      ) : (
        // Matches the loaded head, which is the conversation's first row.
        <TaskModalHeadSkeleton />
      )}
    </div>
  );
  return (
    <div className="@container/task-dialog relative flex min-h-0 flex-1" onKeyDown={onKeyDown}>
      {conversation}
      {profile ? (
        <div
          className="absolute inset-0 z-cover flex min-h-0 flex-col bg-layer-canvas @min-[720px]/task-dialog:static @min-[720px]/task-dialog:w-[400px] @min-[720px]/task-dialog:shrink-0 @min-[720px]/task-dialog:border-l @min-[720px]/task-dialog:border-line-hairline"
          data-testid="task-conversation-profile"
        >
          <Suspense fallback={null}>
            <ProfilePanel
              key={`${profile.type}:${profile.id}`}
              target={profile}
              channelId={task?.channelId ?? null}
              presentation="embedded"
              // Back for a profile opened from another, as on the members
              // page; off a phone the first one has only ×. On a phone it has
              // Back too, which returns to the conversation: the panel's own
              // phone Back would step the browser's history, out of the dialog.
              onBack={profiles.stack.length > 1 ? profiles.back : mobile ? closeProfile : undefined}
              onClose={closeProfile}
              onOpenProfile={profiles.openNested}
            />
          </Suspense>
        </div>
      ) : null}
    </div>
  );
}

/** The task's row in its tab: today's task bar (TaskConversationBar), without the ref and the way out (`inTab`). */
export function TaskTabToolRow({ tab }: TabToolRowProps<"task">) {
  const surface = useTaskTabSurface();
  const model = useTaskConversationModelContext();
  const mobile = tab.layout === "phone";
  if (!model?.task) return <TaskConversationLoadingBar onClose={surface.markClosed} mobile={mobile} inTab />;
  // A delete from its ⋯ (useTaskDeleteMenu) closes the tab: the person deleted it here.
  return <TaskConversationBar {...taskConversationBarProps(model)} task={model.task} onClose={surface.markClosed} mobile={mobile} inTab />;
}

/**
 * The task's body in its tab: today's conversation (the head, the timeline and
 * its composer, the profiles beside it), as the dialog shows it on a desktop
 * (`wide`, `narrow`) or on a phone; a legacy task's head and the one line
 * saying it has no discussion. Its layers' Escape (a profile, the
 * pulled-down head, the in-task search) goes to the shell's registerEscape,
 * through the tab's surface. The shell asks only the focused pane's front
 * tab: each closes wherever focus is, as the desktop dialog's profile does,
 * and none reads the key's event.
 */
export function TaskTabContent({ tab, registerEscape }: TabContentProps<"task">) {
  const surface = useTaskTabSurface();
  const model = useTaskConversationModelContext();
  useEffect(() => surface.attachEscape(registerEscape), [registerEscape, surface]);
  if (!model) return null;
  // A legacy task (from the old task list) has no conversation, and nothing here asks for one: its head and one line.
  // A status or assignee change gives it one (the server's, as on the board): it is then an ordinary task, with
  // its discussion (the head remounts under the timeline, so focus goes back to the page).
  return <TaskConversationBody model={model} presentation={tab.layout === "phone" ? "mobile-modal" : "modal"} page={false} appProfiles={false} bar={null}
    legacy={!!model.task?.isLegacy} />;
}

/** The bar while the task loads. In a task tab (`inTab`) it has no way out: the tab has its own ×. */
export function TaskConversationLoadingBar({ onClose, mobile, inTab = false }: { onClose: () => void; mobile: boolean; inTab?: boolean }) {
  const { formatMessage } = useIntl();
  return (
    <PanelHead>
      {mobile && !inTab ? (
        <PanelAction onClick={onClose} aria-label={formatMessage({ id: "task.modal.close" })} data-testid="task-modal-mobile-back">
          <ArrowLeft />
        </PanelAction>
      ) : null}
      <div className={BAR_NAME_CLASS} aria-hidden="true" data-testid="task-modal-bar-loading">
        <div className={BAR_LABEL_CLASS}><SkeletonTextBar className="w-16" /></div>
        {!inTab ? <div className={BAR_REF_CLASS}><SkeletonTextBar className="w-28" /></div> : null}
      </div>
      {!mobile && !inTab ? (
        <PanelActions>
          <PanelAction onClick={onClose} aria-label={formatMessage({ id: "task.modal.close" })} data-testid="task-modal-close">
            <X />
          </PanelAction>
        </PanelActions>
      ) : null}
    </PanelHead>
  );
}

/**
 * The bar: the task's ref (`#channel:#7`), then the actions in the thread
 * panel's order — the Agent followers (removable by the task's creator or a
 * channel manager), the More menu (the thread's rows, in its order: Search in
 * Task, View in Channel, Follow / Unfollow Task), and the way out.
 *
 * A task tab's row is this bar (`inTab`, xxchan and Kirby, #proj-workspace:4a79be72):
 * the same followers, ⋯ and pull-down, without what the tab already shows: the
 * ref (the tab's label) and the way out (the tab's ×; a phone's Back). A legacy
 * task's ⋯ has View in Channel and Delete task, by the same rules: nothing that
 * needs a conversation.
 */
export function TaskConversationBar({ task, conversationChannelId, onClose, onLeave, mobile, inTab = false, searchCommandRef, startCommandRef, headInView, headPanelOpen, onHeadPanelOpenChange, onOpenProfile }: {
  task: Task;
  conversationChannelId: string | null;
  /** The way out (× or a phone's Back), and where a delete done here goes. */
  onClose: () => void;
  onLeave: () => void;
  mobile: boolean;
  /** A task tab's row: no ref, no way out. */
  inTab?: boolean;
  searchCommandRef: MutableRefObject<(() => void) | null>;
  /** Whether any of the head (the timeline's first row) is on screen. */
  headInView: boolean;
  /** The head pulled down over the messages, once it has scrolled away. */
  startCommandRef: MutableRefObject<(() => void) | null>;
  headPanelOpen: boolean;
  onHeadPanelOpenChange: (open: boolean) => void;
  onOpenProfile: (kind: "agent" | "human", id: string) => void;
}) {
  const { formatMessage } = useIntl();
  const nav = useAppNavigate();
  const follow = useTaskConversationFollow(task, conversationChannelId);
  // A legacy task in a tab (from the old task list) has no conversation, and Follow would ask for one (the server
  // refuses): no Follow. With `follow` absent the menu falls back to a thread's, which is none without a parent
  // message (parentMessageId null below). Search in Task and the Agent followers wait on a conversation already.
  const legacy = inTab && !!task.isLegacy;
  const deleteMenu = useTaskDeleteMenu(task, onClose);
  const ref = useTaskConversationRef(task) ?? "";
  const registerEscape = useTaskSurface().registerEscape;
  // Search in Task: there is nothing to search before the conversation exists
  // (the row is omitted, as a thread's rows are without their anchor).
  const search = useCallback(() => searchCommandRef.current?.(), [searchCommandRef]);
  // View in Channel: leave the dialog for the task's place in its channel —
  // the message it hangs under (its source, or a pre-v2 task's host), or the
  // channel itself for a task created without one (its Tasks card).
  const viewInChannel = useCallback(() => {
    const anchorId = task.sourceMessageId ?? task.hostMessageId ?? null;
    onLeave();
    if (task.channelType === "dm") {
      if (anchorId) nav.toDmMessage(task.channelId, anchorId);
      else nav.toDm(task.channelId);
    } else if (anchorId) {
      nav.toMessage(task.channelId, anchorId);
    } else {
      nav.toChannel(task.channelId);
    }
  }, [nav, onLeave, task.channelId, task.channelType, task.hostMessageId, task.sourceMessageId]);
  const viewInChannelLabel = formatMessage({ id: "message.threadPanel.viewInChannel" });
  // The ref's place (`#channel`, `dm:@peer`) and its number after it (`:#7`); a bare `#7` has no place.
  const placeEnd = ref.lastIndexOf(RAFT_TASK_REF_SEPARATOR);
  const place = placeEnd > 0 ? ref.slice(0, placeEnd) : null;
  const label = formatMessage({ id: "task.modal.taskWithNumber" }, { taskNumber: task.taskNumber });
  // The head has scrolled away: the bar names the task, its title and its state, and selecting
  // it pulls the head down over the messages (Kirby, for artin,
  // #proj-mobile:75baab6e). Scrolling back up to it lost the reader's place.
  // In every presentation, now that the head scrolls on a desktop too
  // (stdrc, #wg-task-v2:795535c1).
  const summarized = !headInView;
  const panelOpen = summarized && headPanelOpen;
  const panelId = useId();
  const summaryRef = useRef<HTMLButtonElement>(null);
  const closePanel = useCallback(() => onHeadPanelOpenChange(false), [onHeadPanelOpenChange]);
  // A surface with its own Escape (a task tab) closes the pulled-down head with it, wherever focus is
  // (taskSurface.ts): its handler ignores the key's event. The summary's own focused Escape stays as today.
  useEffect(() => (panelOpen && registerEscape ? registerEscape(() => {
    closePanel();
    return true;
  }) : undefined), [closePanel, panelOpen, registerEscape]);
  // The panel's way back: close it and scroll to the top, where the head is back in its place (tasks.md).
  const backToTop = useCallback(() => {
    closePanel();
    startCommandRef.current?.();
  }, [closePanel, startCommandRef]);
  // Beside the Tasks list, its Expand (the thread's Focus Mode; TasksRoute).
  const focus = useContext(TaskFocusContext);
  // The head always fits (#189 rule 6), as the thread's: in a narrow column the followers fold into ⋯.
  const [measure, headWidth, headElement] = useHeadWidth();
  const roster = useThreadAgentFollowerStore((state) => (conversationChannelId ? state.rosters[conversationChannelId] : undefined));
  const hasFollowers = !!roster && (roster.error || (roster.loaded && roster.agents.length > 0));
  const followersShown = shownOwnActions({ width: mobile ? 0 : headWidth, lead: 0, own: hasFollowers ? [FOLLOWERS_HEAD_WIDTH] : [], controls: (focus ? 1 : 0) + (mobile || inTab ? 0 : 1), menuItems: 1 }) > 0;
  const [followersOpen, setFollowersOpen] = useState(false);
  const openFollowers = useCallback(() => setFollowersOpen(true), []);
  const foldedFollowers = useMemo(() => (followersShown ? undefined : { open: followersOpen, onOpenChange: setFollowersOpen, anchor: headElement }), [followersOpen, followersShown, headElement]);
  return (
    // The panel hangs from the bar, over the conversation's own chrome; what follows the bar is what follows a head
    // in a clipped column (index.css, `data-slot`).
    <div className="relative z-chrome shrink-0" data-slot="task-conversation-bar">
      <PanelHead ref={measure}>
        {mobile && !inTab ? (
          <PanelAction onClick={onClose} aria-label={formatMessage({ id: "task.modal.close" })} data-testid="task-modal-mobile-back">
            <ArrowLeft />
          </PanelAction>
        ) : null}
        {/* One line on a desktop (a 44px head): the label, then the ref after it; on a phone the ref over the label.
            The label comes first in the DOM too, so focus moves in reading order (the ref holds a link). */}
        <div className={BAR_NAME_CLASS}>
          {summarized ? (
            <button
              ref={summaryRef}
              type="button"
              onClick={() => onHeadPanelOpenChange(!panelOpen)}
              onKeyDown={(event) => {
                if (event.key !== "Escape" || !panelOpen) return;
                event.stopPropagation();
                closePanel();
              }}
              className="-ml-1 flex max-w-full min-w-0 items-center gap-1.5 rounded-control px-1 text-left outline-none active:overlay-medium focus-visible:shadow-focus"
              aria-expanded={panelOpen}
              aria-controls={panelOpen ? panelId : undefined}
              data-testid="task-modal-bar-summary"
            >
              <span className="shrink-0 text-subhead font-bold" data-testid="task-modal-bar-label">{label}</span>
              {/* The title too, cut to the room left; the whole of it on hover (cindyz, #wg-task-v2:37dd627b). */}
              <TruncatedTooltip content={task.title} className="min-w-0 shrink-[100] truncate text-subhead" testId="task-modal-bar-title">
                {task.title}
              </TruncatedTooltip>
              <StatusBadge status={task.status} size="sm" className="shrink-0" data-testid="task-modal-bar-status">
                {formatMessage({ id: TASK_STATUS_UI[task.status]?.labelId ?? "task.status.todo" })}
              </StatusBadge>
              <TaskBarAssignee task={task} />
              <ChevronDown
                aria-hidden
                className={`size-3.5 shrink-0 text-foreground-hint motion-safe:transition-transform motion-safe:duration-220 motion-safe:ease-slide ${panelOpen ? "rotate-180" : ""}`}
              />
            </button>
          ) : (
            <div className={BAR_LABEL_CLASS} data-testid="task-modal-bar-label">{label}</div>
          )}
          {/* The place does what View in Channel does, as a thread head's channel name: a link (a button, which a
              line's ellipsis can't cut into) that underlines on hover only, ellipsizing itself where it is all there
              is room for; the number after it in what is left. */}
          {!inTab ? <div className={`${BAR_REF_CLASS} flex`} data-testid="task-modal-bar-ref">
            {place ? (
              <>
                <Tooltip content={viewInChannelLabel}>
                  <TextLink onClick={viewInChannel} className="max-w-full shrink-0 truncate" data-testid="task-modal-bar-channel-link">
                    {place}
                  </TextLink>
                </Tooltip>
                <span className="min-w-0 overflow-hidden text-ellipsis whitespace-pre">{ref.slice(placeEnd)}</span>
              </>
            ) : ref}
          </div> : null}
        </div>
        <PanelActions>
          {conversationChannelId && <ThreadAgentFollowers threadChannelId={conversationChannelId} variant="header" subject="task" onOpenProfile={onOpenProfile}
            folded={foldedFollowers} />}
          <ThreadOverflowMenu
            subject="task"
            foldedItems={hasFollowers && !followersShown ? (
              <DropdownMenuItem onClick={openFollowers} data-testid="task-overflow-followers"><Users />{formatMessage({ id: "thread.followers.title" })}</DropdownMenuItem>
            ) : undefined}
            threadChannelId={conversationChannelId}
            parentMessageId={null}
            follow={legacy ? undefined : follow}
            onSearch={conversationChannelId ? search : undefined}
            viewInChannelLabel={viewInChannelLabel}
            onViewInChannel={viewInChannel}
            trailingItems={deleteMenu.menuItems}
          />
          {deleteMenu.dialog}
          {focus && !mobile ? <ExpandToggleAction pressed={focus.focused} onPressedChange={focus.toggle} testId="task-focus-mode" /> : null}
          {!mobile && !inTab ? (
            <PanelAction onClick={onClose} aria-label={formatMessage({ id: "task.modal.close" })} data-testid="task-modal-close">
              <X />
            </PanelAction>
          ) : null}
        </PanelActions>
      </PanelHead>
      {panelOpen ? (
        <TaskHeadPullDown id={panelId} label={label} barRef={summaryRef} onClose={closePanel}>
          <TaskConversationHead task={task} onLeave={onLeave} divider={false} onOpenProfile={onOpenProfile} history={!legacy}
            titleTrailing={<PullDownJumpButton label={formatMessage({ id: "task.modal.backToTop" })} onClick={backToTop} testId="task-head-pull-down-top" />} />
        </TaskHeadPullDown>
      ) : null}
    </div>
  );
}

/** The assignee in the bar's summary: the avatar, named for screen
 *  readers, and the name beside it only where the bar has room for it whole
 *  (Kirby: a cut name says less than the face). */
function TaskBarAssignee({ task }: { task: Task }) {
  const { formatMessage } = useIntl();
  const { identity, viewerId } = useTaskAssigneeIdentity(task);
  if (!task.claimedById || !task.claimedByType) return null;
  const name = viewerId && task.claimedByType === "user" && task.claimedById === viewerId
    ? formatMessage({ id: "task.sidePanel.you" })
    : identity?.displayName || identity?.name || task.claimedByName || "";
  return (
    <span className="flex min-w-0 items-center gap-1" data-testid="task-modal-bar-assignee">
      <span role="img" aria-label={name} className="flex shrink-0" data-testid="task-modal-bar-assignee-avatar">
        {task.claimedByType === "agent" ? (
          <AvatarSlot context="compact-list" type="agent" agentAvatarUrl={identity?.avatarUrl ?? null} />
        ) : (
          <AvatarSlot
            context="compact-list"
            type="human"
            humanAvatarUrl={identity?.avatarUrl ?? null}
          />
        )}
      </span>
      <span aria-hidden className="hidden min-w-0 truncate text-callout text-foreground-muted @[22rem]:inline" data-testid="task-modal-bar-assignee-name">{name}</span>
    </span>
  );
}

/** The task's head (title, description, properties, History) with the
 *  dialog's own property rows. One component wherever it shows: as the
 *  conversation's first row, and pulled down from the bar. */
function TaskConversationHead({ task, onLeave, divider, onOpenProfile, titleTrailing, history = true }: {
  task: Task;
  onLeave: () => void;
  divider: boolean;
  /** Off for a legacy task in its tab: the server keeps no history for it (TaskProperties). */
  history?: boolean;
  titleTrailing?: ReactNode;
  onOpenProfile: (kind: "agent" | "human", id: string) => void;
}) {
  const propertyRows = useMemo(() => ({
    sourceRow: <TaskSourceProperty task={task} onLeave={onLeave} />,
    // Created at rides on Created by (its tooltip): a row of its own took
    // reading room from the conversation (cindyz, #wg-task-v2:37dd627b).
    trailingRows: <TaskEarlierDiscussionProperty task={task} onLeave={onLeave} />,
    createdAt: task.createdAt || undefined,
    history,
  }), [history, onLeave, task]);
  return (
    <Suspense fallback={null}>
      <TaskModalHead task={task} propertyRows={propertyRows} divider={divider} onOpenProfile={onOpenProfile} titleTrailing={titleTrailing} />
    </Suspense>
  );
}

function TaskConversationTimeline({ task, discussion, presentation, page, conversationChannelId, focusedMessageId, focusNonce, onLeave, appProfiles, searchCommandRef, startCommandRef, onHeadInViewChange, onMessagesScrollStart, onOpenProfile }: {
  task: Task;
  /** What this server may do with the task's discussion (TaskConversationReadOnly). */
  discussion: TaskDiscussionAccess;
  presentation: "modal" | "mobile-modal";
  page: boolean;
  /** The messages open the app's profile panel themselves (MessageItem's own way). */
  appProfiles: boolean;
  conversationChannelId: string | null;
  focusedMessageId: string | null;
  /** The jump to `focusedMessageId` (the task modal slot's `focusNonce`). */
  focusNonce: number;
  onLeave: () => void;
  searchCommandRef: MutableRefObject<(() => void) | null>;
  startCommandRef: MutableRefObject<(() => void) | null>;
  onHeadInViewChange: (inView: boolean) => void;
  /** The reader starts scrolling the messages (a wheel or a drag). */
  onMessagesScrollStart?: () => void;
  /** An avatar, a sender's name or a mention in the conversation. */
  onOpenProfile: (kind: "agent" | "human", id: string) => void;
}) {
  const identity = useMemo(() => ({
    parentMessageId: null,
    parentTaskId: task.id,
    parentChannelId: task.channelId,
    threadChannelId: conversationChannelId,
    focusedMessageId,
    focusNonce,
  }), [conversationChannelId, focusedMessageId, focusNonce, task.channelId, task.id]);
  // The head is the first row of the conversation and scrolls away with it,
  // as a thread's root message does: first on a phone (Artea, #wg-task-v2
  // task #7: pinned, it left the replies a sliver of the screen), then on a
  // desktop and in a task window too (stdrc, #wg-task-v2:795535c1). The bar
  // keeps the task's status while the head is out of view. The rule
  // under it is the hairline under a thread's root (stdrc, same message).
  const parentSlot = (
    <TaskHeadInView onChange={onHeadInViewChange}>
      <TaskConversationHead task={task} onLeave={onLeave} divider onOpenProfile={onOpenProfile} />
    </TaskHeadInView>
  );
  const emptyState = <TaskConversationEmptyState task={task} access={discussion} />;
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="task-conversation-timeline"
      onWheel={onMessagesScrollStart}
      onTouchMove={onMessagesScrollStart}
    >
      <ThreadPanel
        key={task.id}
        presentation={presentation}
        mobilePage={page}
        threadIdentity={identity}
        hideHeader
        hideParentMessage
        emptyState={emptyState}
        readOnlyComposerNotice={discussion === "writable" ? undefined : <TaskReadOnlyDiscussionNotice />}
        searchCommandRef={searchCommandRef}
        startCommandRef={startCommandRef}
        parentSlot={parentSlot}
        onOpenProfile={appProfiles ? undefined : onOpenProfile}
      />
    </div>
  );
}

/** The message a task was created from, as a property: who said it, its first
 *  line and when; selecting it leaves the dialog for that message. A task with
 *  no recorded source says so, muted (#wg-task-v2:#23). */
export function TaskSourceProperty({ task, onLeave }: { task: Task; onLeave: () => void }) {
  const { formatMessage } = useIntl();
  const nav = useAppNavigate();
  const { formatMessageTime } = useTimeFormatter();
  const display = taskSourceDisplay(task);
  const sourceId = display?.kind === "message" ? display.id : null;
  const cached = useMessageStore((s) => (sourceId
    ? selectChannelMessageBucket(s, task.channelId).find((m) => m.id === sourceId) ?? null
    : null));
  const [fetched, setFetched] = useState<{ id: string; message: Message | null } | null>(null);
  useEffect(() => {
    if (!sourceId || cached || fetched?.id === sourceId) return;
    let cancelled = false;
    const request = buildThreadParentContextRequest(sourceId, task.channelId);
    api.get(request.url, request.config)
      .then(({ data }) => {
        if (cancelled) return;
        const messages = ((data as { messages?: Message[] } | null)?.messages ?? []);
        setFetched({ id: sourceId, message: messages.find((m) => m.id === sourceId) ?? null });
      })
      .catch(() => {
        if (!cancelled) setFetched({ id: sourceId, message: null });
      });
    return () => {
      cancelled = true;
    };
  }, [cached, fetched?.id, sourceId, task.channelId]);
  const served = cached ?? (fetched?.id === sourceId ? fetched.message : null);
  // Deleted for me (#proj-chat:#65): the store still holds it; it reads as the one muted line, no author or time.
  const hiddenForMe = useShownHiddenForMe(sourceId, served);
  const source = hiddenForMe ? null : served;
  const agents = useAgentStore((s) => s.agents);
  const members = useServerStore((s) => s.members);
  const currentUser = useAuthStore((s) => s.user);

  const goToSource = useCallback(() => {
    if (!sourceId) return;
    // Leave the dialog: the source lives in the channel behind it.
    onLeave();
    if (task.channelType === "dm") nav.toDmMessage(task.channelId, sourceId);
    else nav.toMessage(task.channelId, sourceId);
  }, [nav, onLeave, sourceId, task.channelId, task.channelType]);

  if (display?.kind === "notRecorded") {
    return (
      <PropertyRow label={formatMessage({ id: "task.source.label" })} testId="task-modal-source">
        <span className="text-foreground-muted" data-testid="task-modal-source-not-recorded">{formatMessage({ id: "task.source.notRecorded" })}</span>
      </PropertyRow>
    );
  }
  if (!sourceId) return null;
  const agent = source?.senderType === "agent" ? agents.find((a) => a.id === source.senderId) : null;
  const member = source?.senderType === "user"
    ? resolveMessageSenderMemberFromList(source, members, currentUser) ?? null
    : null;
  const sender = agent?.displayName || agent?.name || member?.displayName || member?.name || source?.senderDisplayName || source?.senderName || "";
  const preview = extractQuoteReplyPreviewText(source?.content ?? "").split("\n").find((line) => line.trim())?.trim() ?? "";
  return (
    <PropertyRow label={formatMessage({ id: "task.source.label" })} testId="task-modal-source">
      <button
        type="button"
        onClick={goToSource}
        // A shape beside plain facts hangs its padding outward (DS alignment).
        // Its texts sit on the facts' baseline (the first one gives the
        // button its baseline); the avatar and the arrow, marks, are centered
        // in it (raft-design foundations/alignment.md).
        className="-ml-1.5 flex max-w-[calc(100%+0.375rem)] min-w-0 items-baseline gap-1.5 [&>[data-avatar-context]]:self-center rounded-control px-1.5 py-0.5 text-left outline-none hover:overlay-medium active:overlay-medium focus-visible:shadow-focus"
        aria-label={formatMessage({ id: "task.source.open" })}
        data-testid="task-modal-source-open"
      >
        {source ? (
          source.senderType === "agent" ? (
            <AvatarSlot context="compact-list" type="agent" agentAvatarUrl={agent?.avatarUrl ?? null} />
          ) : (
            <AvatarSlot
              context="compact-list"
              type="human"
              humanAvatarUrl={member?.avatarUrl ?? null}
            />
          )
        ) : null}
        {sender ? <span className="shrink-0 font-semibold text-foreground" data-testid="task-modal-source-author">{sender}</span> : null}
        <span className="min-w-0 truncate text-foreground-muted" data-testid="task-modal-source-preview">
          {source
            ? <InlineMarkdownPreview markdown={preview} />
            : formatMessage({ id: hiddenForMe ? "message.deleted.forMeOnly" : "task.source.unloaded" })}
        </span>
        {source?.createdAt ? (
          <time dateTime={source.createdAt} className="shrink-0 font-mono text-mono-meta text-foreground-hint" data-testid="task-modal-source-time">
            {formatMessageTime(source.createdAt)}
          </time>
        ) : null}
        <ArrowRight aria-hidden className="size-3.5 shrink-0 self-center text-foreground-hint" />
      </button>
    </PropertyRow>
  );
}

/**
 * A pre-v2 task talked in the replies of its host message before it had its
 * own conversation. That discussion stays there; this row leads to it, with
 * its size. Hidden once it is known to have no replies.
 */
function TaskEarlierDiscussionProperty({ task, onLeave }: { task: Task; onLeave: () => void }) {
  const { formatMessage } = useIntl();
  const nav = useAppNavigate();
  const openThread = useThreadStore((s) => s.openThread);
  const hostId = task.hostMessageId ?? null;
  const summary = useThreadStore((s) => (hostId ? s.summaries[hostId] ?? null : null));
  // Without its own conversation, the task's served count IS its host thread's.
  const servedCount = !task.conversationChannelId ? task.conversationReplyCount : undefined;
  const [lookup, setLookup] = useState<{ hostId: string; replyCount: number; threadChannelId: string | null } | null>(null);
  const known = summary
    ? { replyCount: summary.replyCount, threadChannelId: summary.threadChannelId }
    : lookup?.hostId === hostId ? lookup : null;
  useEffect(() => {
    if (!hostId || summary || lookup?.hostId === hostId) return;
    let cancelled = false;
    api.get(`/channels/${task.channelId}/threads/${hostId}`)
      .then(({ data }) => {
        if (cancelled) return;
        const body = data as { threadChannelId?: string | null; replyCount?: number } | null;
        setLookup({ hostId, replyCount: body?.replyCount ?? 0, threadChannelId: body?.threadChannelId ?? null });
      })
      .catch(() => {
        // No thread (404) or not visible: nothing earlier to show.
        if (!cancelled) setLookup({ hostId, replyCount: 0, threadChannelId: null });
      });
    return () => {
      cancelled = true;
    };
  }, [hostId, lookup?.hostId, summary, task.channelId]);

  const replyCount = known?.replyCount ?? servedCount;
  const openInDetailSlot = useDetailSlotThreadOpener();
  const open = useCallback(() => {
    if (!hostId) return;
    // In a detail slot it takes the slot's place (detailSlotThread.ts).
    if (openInDetailSlot?.({ parentChannelId: task.channelId, parentMessageId: hostId, threadChannelId: known?.threadChannelId ?? null })) return;
    onLeave();
    if (task.channelType === "dm") nav.toDmMessage(task.channelId, hostId);
    else nav.toMessage(task.channelId, hostId);
    void openThread({
      parentChannelId: task.channelId,
      parentMessageId: hostId,
      threadChannelId: known?.threadChannelId ?? null,
      intent: "thread",
    });
  }, [hostId, known?.threadChannelId, nav, onLeave, openInDetailSlot, openThread, task.channelId, task.channelType]);

  if (!hostId || (known && known.replyCount === 0)) return null;
  return (
    <PropertyRow label={formatMessage({ id: "task.properties.earlierDiscussion" })} testId="task-modal-earlier-discussion">
      <button
        type="button"
        onClick={open}
        className="-ml-1.5 flex min-w-0 max-w-[calc(100%+0.375rem)] items-baseline gap-1 rounded-control px-1.5 py-0.5 text-left outline-none hover:overlay-medium active:overlay-medium focus-visible:shadow-focus"
        aria-label={formatMessage({ id: "task.earlierDiscussion.open" })}
        data-testid="task-modal-earlier-discussion-open"
      >
        <span className="min-w-0 truncate">
          {replyCount !== undefined
            ? formatMessage({ id: "task.earlierDiscussion.replies" }, { count: replyCount })
            : formatMessage({ id: "task.earlierDiscussion.view" })}
        </span>
        <ArrowRight aria-hidden className="size-3.5 shrink-0 self-center text-foreground-hint" />
      </button>
    </PropertyRow>
  );
}
