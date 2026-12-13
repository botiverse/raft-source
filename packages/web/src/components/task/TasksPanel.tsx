import {
  Button,
  TaskBoardColumn,
  TaskBoardColumnBadge,
  TaskBoardColumnChevron,
  TaskBoardColumnCount,
  TaskBoardColumnEmpty,
  TaskBoardColumnEmptyAllowed,
  TaskBoardColumnEmptyBlocked,
  TaskBoardColumnEmptyIdle,
  TaskBoardColumnHeading,
  TaskBoardColumnItems,
  TaskBoardColumnPanel,
  TaskBoardColumnTrigger,
  TaskDraggable,
  TaskDropPlaceholder,
  TaskDropZone,
} from "@botiverse/raft-ui";
import { useCallback, useMemo } from "react";
import { useIntl } from "react-intl";
import { ChevronDown, Hash } from "lucide-react";
import type { Task, TaskStatus } from "../../store/taskStore";
import { useTaskStore } from "../../store/taskStore";
import { useChannelStore } from "../../store/channelStore";
import { useAgentStore } from "../../store/agentStore";
import { findLoungeAgentId } from "../../store/storedChannel";
import { formatLoungeTitle, loungeTitleFromAgents, useAgentLoungeEnabled } from "../agent/agentLounge";
import { LoungeAvatar } from "../agent/LoungeAvatar";
import { loungeSlugAgent } from "../agent/loungeTargets";
import TaskCard, { TaskCardSkeleton } from "./TaskCard";
import { TASK_STATUS_UI, toRuiTaskStatus } from "./taskStatusUi";
import type { BoardDropData, TaskBoardOwnMove } from "./useTaskBoardDrag";
import AvatarSlot from "../ui/AvatarSlot";
import { ListToolbarTagFilter } from "../ui/ListToolbarTagFilter";
import { BoardColumnCards } from "./BoardColumnCards";
import { LoadMoreSentinel } from "./tasksPage/LoadMoreSentinel";
import type { IdentityOption } from "./useTaskIdentityOptions";
import { dmPeerLabel } from "../../utils/taskConversation";
import { channelDisplayName } from "../agent/channelDisplayName";

/**
 * Identity reference shape used by Creator + Assignee filters. Encoded in
 * URL as `<type>:<id>` (`user:abc-123` / `agent:def-456`). The Assignee
 * filter additionally accepts the literal `unassigned` to match tasks with
 * no claimer.
 *
 * Why a single reusable encoding: Creator and Assignee filters each carry
 * a multi-select list of humans + agents drawn from the same server-scoped
 * pool. Encoding the participant kind in the value keeps a `user:abc` and
 * `agent:abc` from colliding (theoretically possible since UUID namespaces
 * are independent across the two tables).
 */
type IdentityFilterValue = string;

/**
 * A lane's cards while it loads (`count` TaskCardSkeletons, `gap` apart as
 * the loaded cards are), or, for a lane that had none last time, its empty
 * box held invisible: whether it is empty is not known yet.
 */
function LanePlaceholders({ count, gapClassName, empty }: {
  count: number;
  gapClassName: string;
  empty: React.ReactNode;
}) {
  if (count === 0) return empty;
  return (
    <div className={`flex flex-col ${gapClassName}`} aria-hidden="true" data-testid="task-lane-placeholders">
      {Array.from({ length: count }, (_, index) => <TaskCardSkeleton key={index} />)}
    </div>
  );
}

/** Board cards sit `gap-2` apart (TaskBoardColumnItems); the virtualizer must match. */
const BOARD_CARD_GAP = 8;

/**
 * One draggable board card (raft-ui TaskDnd). It is not a drop target: a
 * column's order is the sort's, not the person's, so a card lands on a column
 * and never "between two cards", where it would only jump back to its sorted
 * place (stdrc 11-10; Raft DS › Drag and drop: where the order isn't the
 * person's, the target is the column). Pointer (6px), touch (hold 500ms, then
 * move) and keyboard activation come from TaskDndProvider, so a click or tap
 * still opens the card.
 */
function BoardTaskItem({
  task,
  children,
}: {
  task: Task;
  status: TaskStatus;
  children: React.ReactNode;
}) {
  return (
    <TaskDraggable
      id={task.id}
      data-testid="task-board-draggable-card"
      data-task-id={task.id}
    >
      {children}
    </TaskDraggable>
  );
}

/**
 * One status column in the board view: a TaskDropZone rendered as the
 * TaskBoardColumn, so the column's `data-drop-state` (idle / allowed /
 * blocked) drives the recipe's empty text and collapsed outline. The column is
 * sorted, not ordered by hand, so it is itself the place a card lands
 * (`dragInto`): while a card it takes is over it, the whole column takes
 * `fill-subtle` (`data-drag-into`) and no gap opens between its cards. The
 * dragged card stays in its column, dimmed (`data-drag-origin`), while the
 * overlay carries it.
 */
export function BoardColumn({
  status,
  collapsed,
  onToggleCollapsed,
  statusTasks,
  blockedReason,
  openTask,
  isChannelMode,
  hasMore = false,
  loadingPage = false,
  onLoadMore,
  renderFooterEnd,
  count,
  renderTitleEnd,
  loadMoreOnScroll = false,
  loadMoreFailed = false,
  pendingFirstPage = false,
  currentTaskId = null,
  selectedTaskIds,
  placeholders,
  ownMoveRef,
}: {
  status: TaskStatus;
  collapsed: boolean;
  onToggleCollapsed: (status: TaskStatus) => void;
  statusTasks: Task[];
  /** Why the dragged card can't be dropped here, when the board knows. */
  blockedReason: string | undefined;
  openTask: (task: Task, event?: React.MouseEvent) => void;
  isChannelMode: boolean;
  /** Server-mode lazy paging: more pages exist for this status lane. */
  hasMore?: boolean;
  loadingPage?: boolean;
  onLoadMore?: () => void;
  /** Extra read-only facts per card (the channel Tasks panel shows the assignee). */
  renderFooterEnd?: (task: Task) => React.ReactNode;
  /** The column's total from the server (the Tasks page); else the cards shown. */
  count?: number | null;
  /** Inline after each card's title (the Tasks page: its number of messages). */
  renderTitleEnd?: (task: Task) => React.ReactNode;
  /** The next page is read when the end of the column scrolls into view, not on a button. */
  loadMoreOnScroll?: boolean;
  loadMoreFailed?: boolean;
  /** Its first page is still to be read: a placeholder, not "No … tasks". */
  pendingFirstPage?: boolean;
  /** The task open beside the board. */
  currentTaskId?: string | null;
  /** Cards selected on the Tasks page. */
  selectedTaskIds?: ReadonlySet<string>;
  /** The board is still loading: this many card placeholders (0: the empty
   *  box, held invisible), and no count until it is known. */
  placeholders?: number;
  /** The card the person just dropped on the board: this column shows it once it is here (BoardColumnCards). */
  ownMoveRef?: React.RefObject<TaskBoardOwnMove | null>;
}) {
  const { formatMessage } = useIntl();
  const ruiStatus = toRuiTaskStatus(status);
  const statusLabel = formatMessage({ id: TASK_STATUS_UI[status].labelId });
  const columnDropId = `task-status:${status}`;
  const columnDropData = useMemo<BoardDropData>(() => ({ status }), [status]);
  const handleOpenChange = useCallback(() => onToggleCollapsed(status), [onToggleCollapsed, status]);
  const renderTask = useCallback((task: Task) => (
    <BoardTaskItem task={task} status={status}>
      <TaskCard
        task={task}
        onOpen={openTask}
        showChannelName={!isChannelMode}
        footerEnd={renderFooterEnd?.(task)}
        titleEnd={renderTitleEnd?.(task)}
        current={currentTaskId === task.id}
        selected={selectedTaskIds?.has(task.id) ?? false}
      />
    </BoardTaskItem>
  ), [currentTaskId, isChannelMode, openTask, renderFooterEnd, renderTitleEnd, selectedTaskIds, status]);
  // The column's next page: read as its end scrolls into view, or on a press.
  const pageEnd = hasMore && loadMoreOnScroll && onLoadMore ? (
    <>
      {loadingPage && statusTasks.length > 0 ? <TaskCardSkeleton /> : null}
      <LoadMoreSentinel onLoadMore={onLoadMore} loading={loadingPage} failed={loadMoreFailed} testId={`task-load-more-${status}`} />
    </>
  ) : hasMore ? (
    <Button
      type="button"
      size="md"
      variant="outline"
      disabled={loadingPage}
      onClick={onLoadMore}
      className="w-full"
      data-testid={`task-load-more-${status}`}
    >
      {loadingPage ? formatMessage({ id: "common.loading" }) : formatMessage({ id: "task.panel.loadMore" })}
    </Button>
  ) : null;
  return (
    <TaskBoardColumn
      render={
        <TaskDropZone
          id={columnDropId}
          data={columnDropData}
          dragInto
          data-drop-collapsed={collapsed ? "true" : undefined}
        />
      }
      open={!collapsed}
      onOpenChange={handleOpenChange}
      // At most the board's height: past it the cards scroll (BoardColumnCards), the heading stays.
      className="max-h-full min-h-0"
      data-testid={`task-board-column-${status}`}
    >
      <TaskBoardColumnTrigger
        aria-label={formatMessage(
          { id: collapsed ? "task.status.showGroup" : "task.status.hideGroup" },
          { status: statusLabel },
        )}
      >
        <TaskBoardColumnHeading>
          <TaskBoardColumnBadge status={ruiStatus}>
            {statusLabel}
          </TaskBoardColumnBadge>
          {placeholders === undefined ? <TaskBoardColumnCount>{count ?? statusTasks.length}</TaskBoardColumnCount> : null}
        </TaskBoardColumnHeading>
        <TaskBoardColumnChevron><ChevronDown aria-hidden /></TaskBoardColumnChevron>
      </TaskBoardColumnTrigger>
      <TaskBoardColumnPanel className="flex min-h-0 flex-col">
        <TaskBoardColumnItems className="min-h-0">
          {placeholders !== undefined ? (
            <LanePlaceholders
              count={placeholders}
              gapClassName="gap-2"
              empty={(
                <TaskBoardColumnEmpty className="invisible" aria-hidden="true">
                  <TaskBoardColumnEmptyIdle>
                    {formatMessage({ id: "task.status.emptyGroup" }, { status: statusLabel })}
                  </TaskBoardColumnEmptyIdle>
                </TaskBoardColumnEmpty>
              )}
            />
          ) : statusTasks.length === 0 ? (
            loadingPage || pendingFirstPage ? (
              <TaskCardSkeleton />
            ) : (
              <>
                <TaskBoardColumnEmpty>
                  <TaskBoardColumnEmptyIdle>
                    {formatMessage({ id: "task.status.emptyGroup" }, { status: statusLabel })}
                  </TaskBoardColumnEmptyIdle>
                  <TaskBoardColumnEmptyAllowed>
                    {formatMessage({ id: "task.status.dropToSet" }, { status: statusLabel })}
                  </TaskBoardColumnEmptyAllowed>
                  <TaskBoardColumnEmptyBlocked>
                    {blockedReason ?? formatMessage({ id: "task.status.cannotMoveTo" }, { status: statusLabel })}
                  </TaskBoardColumnEmptyBlocked>
                </TaskBoardColumnEmpty>
                {/* While a card the column takes is held over it, raft-ui hides the empty box: this takes its place, at
                    the card's height, where the card lands. Without it the column shrank to its heading under the
                    hand, which then left it, so the box came back, and the dashed box flickered (#wg-task-v2:#41). */}
                <TaskDropPlaceholder id={columnDropId} />
              </>
            )
          ) : (
            // The cards scroll in the column, the page's end after them.
            <BoardColumnCards
              tasks={statusTasks}
              renderTask={renderTask}
              gap={BOARD_CARD_GAP}
              footer={pageEnd}
              status={status}
              ownMoveRef={ownMoveRef}
            />
          )}
          {statusTasks.length === 0 ? pageEnd : null}
        </TaskBoardColumnItems>
      </TaskBoardColumnPanel>
    </TaskBoardColumn>
  );
}

/**
 * The Creator / Assignee filter (Raft DS › TagFilter): a tag per person or
 * agent chosen, searched by name. Its shortcuts, "me" (Created by me /
 * Assigned to me) and, for Assignee, Unassigned, are plain rows in an
 * unlabelled first group, then everyone A–Z after the separator (stdrc
 * 2026-05-18 #proj-task:572c5ba6 msg=806c19c0: Unassigned first, no avatar).
 * A shortcut's tag says its own word, never the person's name; "me" carries
 * the viewer's real identity value, so the viewer's own row is left out of
 * the people (stdrc 2026-05-19 msg=58495043): one person, one value, one tag.
 * One list open at a time is the parent's (`isOpen`).
 */
export function IdentityFilterChip({
  icon,
  label,
  options,
  selected,
  onChange,
  includeUnassigned = false,
  selfOption = null,
  isOpen,
  onOpenChange,
  testId,
}: {
  icon: React.ReactNode;
  label: string;
  options: IdentityOption[];
  selected: readonly IdentityFilterValue[];
  onChange: (next: IdentityFilterValue[]) => void;
  includeUnassigned?: boolean;
  /** The "me" shortcut: its key is the viewer's own identity value, its label the shortcut's word. */
  selfOption?: { key: IdentityFilterValue; label: string } | null;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  testId: string;
}) {
  const { formatMessage } = useIntl();
  const selfKey = selfOption?.key ?? null;
  const selfLabel = selfOption?.label ?? null;
  const unassignedLabel = formatMessage({ id: "task.filter.unassigned" });
  const byKey = useMemo(() => new Map(options.map((option) => [option.key, option])), [options]);
  const groups = useMemo(() => {
    const shortcuts = [...(selfKey ? [selfKey] : []), ...(includeUnassigned ? ["unassigned"] : [])];
    const people = options
      .filter((option) => option.key !== selfKey)
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }))
      .map((option) => option.key);
    return [{ items: shortcuts }, { items: people }].filter((group) => group.items.length > 0);
  }, [includeUnassigned, options, selfKey]);
  const labelOf = useCallback((key: IdentityFilterValue) => {
    if (key === selfKey && selfLabel) return selfLabel;
    if (key === "unassigned" && includeUnassigned) return unassignedLabel;
    return byKey.get(key)?.label ?? key;
  }, [byKey, includeUnassigned, selfKey, selfLabel, unassignedLabel]);
  // A person is found by name or @handle; the "me" row by its word and the viewer's own name and handle.
  const searchTextOf = useCallback((key: IdentityFilterValue) => {
    const option = byKey.get(key);
    const person = option ? [option.label, `@${option.handle}`] : [];
    return [...(key === selfKey || !option ? [labelOf(key)] : []), ...person].join(" ");
  }, [byKey, labelOf, selfKey]);
  const renderItem = useCallback((key: IdentityFilterValue) => {
    const option = key === selfKey ? undefined : byKey.get(key);
    if (!option) return <span className="truncate">{labelOf(key)}</span>;
    return (
      <span className="flex min-w-0 items-center gap-2">
        <AvatarSlot
          context="menu-item"
          type={option.type === "agent" ? "agent" : "human"}
          agentAvatarUrl={option.type === "agent" ? option.avatarUrl ?? null : null}
          humanAvatarUrl={option.type === "user" ? option.avatarUrl ?? null : null}
        />
        <span className="truncate">{option.label}</span>
      </span>
    );
  }, [byKey, labelOf, selfKey]);
  return (
    <ListToolbarTagFilter<IdentityFilterValue>
      name={label}
      icon={icon}
      groups={groups}
      value={selected}
      onValueChange={onChange}
      labelOf={labelOf}
      searchTextOf={searchTextOf}
      renderItem={renderItem}
      searchable
      open={isOpen}
      onOpenChange={onOpenChange}
      testId={testId}
    />
  );
}

/** The distinct conversations `tasks` are in, as `id\tname` lines (a Lounge's name is its reserved slug). */
function taskConversationsKey(tasks: readonly Task[]): string {
  const named = new Map<string, string>();
  for (const task of tasks) if (!named.has(task.channelId)) named.set(task.channelId, task.channelName ?? "");
  return [...named].map(([id, name]) => `${id}\t${name}`).sort().join("\n");
}

/**
 * The Channel filter (server-wide Tasks views, Raft DS › TagFilter): the
 * server's channels, then the reader's DMs by peer (`@Martin`, as a DM task's
 * row names it; the board lists the reader's own DMs' tasks, #triage:#726),
 * under their own headings (DS Select: group values by kind, huxijin
 * #triage:9ca62b20 card aaa22c1f), searched by name (stdrc 2026-05-18
 * #proj-task:572c5ba6 msg=d6a82cc9). Named "Channels & DMs", as its list is
 * (huxijin #triage:9ca62b20). One list open at a time is the parent's.
 *
 * While Lounges are on, a third heading lists the Lounges that hold the tasks
 * the page has read (and any one picked): taken from the tasks, not from the
 * Lounges this client holds, so a Lounge never opened here is still one to
 * pick. Each is named and drawn as its agent's Lounge.
 */
export function ChannelFilterChip({
  selected,
  onChange,
  isOpen,
  onOpenChange,
  testId,
}: {
  selected: readonly string[];
  onChange: (next: string[]) => void;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  testId: string;
}) {
  const { formatMessage } = useIntl();
  const channels = useChannelStore((s) => s.channels);
  const dmChannels = useChannelStore((s) => s.dmChannels);
  const loungeChannels = useChannelStore((s) => s.loungeChannels);
  const dmlessLounges = useChannelStore((s) => s.dmlessLounges);
  const agents = useAgentStore((s) => s.agents);
  const loungesOn = useAgentLoungeEnabled();
  // The tasks' conversations, as one key: a task changing within them leaves the list as it is.
  const serverTasks = useTaskStore((s) => s.serverTasks);
  const taskConversations = useMemo(() => (loungesOn ? taskConversationsKey(serverTasks) : ""), [loungesOn, serverTasks]);
  const channelsHeading = formatMessage({ id: "task.filter.channels.groupChannels" });
  const dmsHeading = formatMessage({ id: "task.filter.channels.groupDms" });
  const loungesHeading = formatMessage({ id: "task.filter.channels.groupLounges" });
  const lounges = useMemo(() => {
    if (!loungesOn) return [];
    const held = { channels, dmChannels, loungeChannels, dmlessLounges };
    const named = new Map(taskConversations ? taskConversations.split("\n").map((line) => {
      const tab = line.indexOf("\t");
      return [line.slice(0, tab), line.slice(tab + 1)] as const;
    }) : []);
    for (const id of selected) if (!named.has(id)) named.set(id, "");
    // A Lounge is a public channel: the stores say whose it is, else its reserved name does (the agent it
    // names, or at least the name it was made from). Never the bare "Lounge", never the slug itself.
    const options = [...named].flatMap(([id, name]) => {
      const fromSlug = loungeSlugAgent(name, agents);
      const agentId = findLoungeAgentId(held, id) ?? fromSlug?.agentId ?? null;
      if (!agentId && !fromSlug) return [];
      const label = agentId
        ? loungeTitleFromAgents(formatMessage, agentId, agents)
        : formatLoungeTitle(formatMessage, fromSlug?.slugName ?? null);
      return [{ id, agentId, label }];
    });
    // Two options never share a name: one that would gets the start of its channel id.
    const counts = new Map<string, number>();
    for (const option of options) counts.set(option.label, (counts.get(option.label) ?? 0) + 1);
    return options
      .map((option) => ((counts.get(option.label) ?? 0) > 1 ? { ...option, label: formatMessage({ id: "task.filter.channels.loungeTwin" }, { title: option.label, id: option.id.slice(0, 4) }) } : option))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [agents, channels, dmChannels, dmlessLounges, formatMessage, loungeChannels, loungesOn, selected, taskConversations]);
  const { groups, labels, searchTexts } = useMemo(() => {
    const rooms = [...channels]
      .filter((channel) => channel.type === "channel" || channel.type === "private")
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((channel) => ({ id: channel.id, label: channelDisplayName(channel, { formatMessage }).label, search: [channel.name] }));
    // A DM is named by its peer ("@martin") and found by the peer's display name too.
    const dms = dmChannels
      .flatMap((channel) => (channel.peerName ? [{ id: channel.id, peerName: channel.peerName, displayName: channel.peerDisplayName ?? null }] : []))
      .sort((a, b) => a.peerName.localeCompare(b.peerName))
      .map((dm) => {
        const label = dmPeerLabel(dm.peerName);
        return { id: dm.id, label, search: dm.displayName ? [label, dm.displayName] : [label] };
      });
    const all = [...rooms, ...dms, ...lounges.map((lounge) => ({ id: lounge.id, label: lounge.label, search: [] }))];
    return {
      groups: [
        { label: channelsHeading, items: rooms.map((room) => room.id) },
        { label: dmsHeading, items: dms.map((dm) => dm.id) },
        { label: loungesHeading, items: lounges.map((lounge) => lounge.id) },
      ].filter((group) => group.items.length > 0),
      labels: new Map(all.map((option) => [option.id, option.label])),
      searchTexts: new Map(all.map((option) => [option.id, [option.label, ...option.search].join(" ")])),
    };
  }, [channels, channelsHeading, dmChannels, dmsHeading, formatMessage, lounges, loungesHeading]);
  const labelOf = useCallback((id: string) => labels.get(id) ?? id, [labels]);
  const searchTextOf = useCallback((id: string) => searchTexts.get(id) ?? labelOf(id), [labelOf, searchTexts]);
  // A Lounge is drawn as everywhere else: its agent's face with the Lounge mark.
  const renderItem = useCallback((id: string) => {
    const lounge = lounges.find((option) => option.id === id);
    if (!lounge) return <span className="truncate">{labelOf(id)}</span>;
    return (
      <span className="flex min-w-0 items-center gap-2">
        <LoungeAvatar agentId={lounge.agentId} context="menu-item" />
        <span className="truncate">{lounge.label}</span>
      </span>
    );
  }, [labelOf, lounges]);
  return (
    <ListToolbarTagFilter<string>
      name={formatMessage({ id: "task.filter.channels" })}
      icon={<Hash />}
      groups={groups}
      value={selected}
      onValueChange={onChange}
      labelOf={labelOf}
      searchTextOf={searchTextOf}
      renderItem={renderItem}
      searchable
      open={isOpen}
      onOpenChange={onOpenChange}
      testId={testId}
    />
  );
}
