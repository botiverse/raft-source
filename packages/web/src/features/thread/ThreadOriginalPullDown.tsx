import { useCallback } from "react";
import type { MouseEvent, RefObject } from "react";
import { useIntl } from "react-intl";
import { Text, TextLink } from "@botiverse/raft-ui";

import { PullDownJumpButton } from "../../components/task/PullDownJumpButton";
import TaskChipList from "../../components/task/TaskChipList";
import TaskHeadPullDown from "../../components/task/TaskHeadPullDown";
import { useOpenTask } from "../../components/task/useOpenTask";
import AvatarSlot from "../../components/ui/AvatarSlot";
import InlineMarkdownPreview from "../../components/markdown/InlineMarkdownPreview";
import type { Message } from "../../store/messageStore";
import type { Task } from "../../store/taskStore";
import { formatMessageTime } from "../../utils/timeFormatting";
import { threadTaskSummaryParts } from "./threadTaskSummary";
import type { ThreadTaskSummary } from "./threadTaskSummary";

/**
 * The thread head's pull-down (#triage:#659, approved by artin): once the message the thread started from has
 * scrolled away, the head names it (conversation.md, Threads) and, with its tasks in the subtitle ("3 tasks · 1
 * waiting on you"), pulls it down over the replies with the same task list as under it, so the reader sees what
 * the request became and opens a task without losing their place. The task details' pull-down (TaskHeadPullDown;
 * raft-design tasks.md, Pulling the task head down) with its rules: no scrim, nothing under it moves, it closes on
 * a second tap on the title, a tap or focus outside it, Esc, a swipe up at its end, the reader scrolling the
 * replies, and the message scrolling back into view.
 */

/**
 * The task parts of the subtitle, each after a " · "; the waiting count in the attention ink. With `onOpenWaiting`
 * the count is a TextLink to what waits on the reader (#triage:#818): the head opens the task, or the list of them.
 */
export function ThreadTaskSummaryText({ summary, onOpenWaiting }: { summary: ThreadTaskSummary; onOpenWaiting?: () => void }) {
  const { formatMessage } = useIntl();
  const parts = threadTaskSummaryParts(summary, formatMessage);
  if (!parts.tasks) return null;
  return (
    <span className="shrink-0 whitespace-pre" data-testid="thread-header-task-summary">
      {" · "}
      {parts.tasks}
      {parts.waiting ? (
        <>
          {" · "}
          {onOpenWaiting ? (
            <TextLink variant="strong" onClick={onOpenWaiting} className="text-attention-strong" data-testid="thread-header-task-waiting">
              {parts.waiting}
            </TextLink>
          ) : (
            <span className="font-semibold text-attention-strong" data-testid="thread-header-task-waiting">{parts.waiting}</span>
          )}
        </>
      ) : null}
    </span>
  );
}

/** What in the message keeps its own tap: a link, a mention, an image or a file, and the jump button itself. */
const MESSAGE_OWN_TAP_SELECTOR = "a, button, img, video, audio, [role='button'], [role='link'], [data-mention]";

export interface ThreadOriginalSender {
  name: string;
  type: "agent" | "human";
  avatarUrl: string | null;
}

/**
 * The pull-down itself: the message (sender, time, at most 3 lines) and its tasks (the list under it, completed ones
 * folded). The message is the way back to it (artin, #proj-mobile:e5d7dd27; raft-design conversation.md, Threads):
 * a tap on it, not on a link, mention, image or file in it, closes the panel and scrolls the thread back to the
 * message (the title's old command), and the `chevrons-up` button at the end of its sender line says so and is the
 * keyboard's way. Rendered inside the head, so it hangs from the head's bottom edge over the replies.
 */
export function ThreadOriginalPullDown({ id, message, sender, tasks, barRef, onClose, onJump }: {
  id: string;
  message: Message;
  sender: ThreadOriginalSender;
  tasks: readonly Task[];
  barRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onJump: () => void;
}) {
  const { formatMessage } = useIntl();
  const openTask = useOpenTask("conversation", message.channelId);
  const jumpLabel = formatMessage({ id: "message.threadPanel.jumpToOriginal" });
  // What in the message has a tap of its own keeps it; the button is the keyboard's way, so the block takes no focus.
  const onMessageClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest(MESSAGE_OWN_TAP_SELECTOR)) return;
    // A drag that selected some of its words ends in a click too: that reader is copying, not going back.
    const selection = event.currentTarget.ownerDocument.getSelection();
    if (selection && !selection.isCollapsed && selection.rangeCount > 0
      && event.currentTarget.contains(selection.getRangeAt(0).commonAncestorContainer)) return;
    onJump();
  }, [onJump]);
  return (
    <TaskHeadPullDown id={id} label={formatMessage({ id: "message.threadPanel.originalPanel" })} barRef={barRef} onClose={onClose}>
        <div className="flex flex-col gap-2.5 px-(--surface-inset) pt-3.5 pb-3" data-testid="thread-original-pull-down">
          {/* Not a button: it holds links and mentions. The jump button at the sender line's end is its keyboard way. */}
          <div
            className="-mx-2 -my-1.5 flex min-w-0 cursor-pointer gap-2.5 rounded-control px-2 py-1.5 hover:overlay-subtle active:overlay-medium"
            onClick={onMessageClick}
            data-testid="thread-original-pull-down-message"
          >
            <span className="shrink-0 pt-0.5">
              {sender.type === "agent"
                ? <AvatarSlot context="compact-row" type="agent" agentAvatarUrl={sender.avatarUrl} />
                : <AvatarSlot context="compact-row" type="human" humanAvatarUrl={sender.avatarUrl} />}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-baseline gap-2">
                <span className="min-w-0 truncate text-callout font-semibold text-foreground">{sender.name}</span>
                <Text.Mono render={<time dateTime={message.createdAt} />} size="meta" variant="note" className="shrink-0">
                  {formatMessageTime(message.createdAt)}
                </Text.Mono>
                <span className="ml-auto flex h-0 shrink-0 items-center self-center">
                  <PullDownJumpButton label={jumpLabel} onClick={onJump} testId="thread-original-pull-down-jump" />
                </span>
              </div>
              <p className="line-clamp-3 text-body text-foreground wrap-anywhere" data-testid="thread-original-pull-down-text">
                <InlineMarkdownPreview markdown={message.content ?? ""} />
              </p>
            </div>
          </div>
          <TaskChipList tasks={tasks} onOpenTask={openTask} foldDone testId="thread-original-pull-down-tasks" />
          {tasks.length === 0 ? (
            <Text.Sans render={<span />} size="caption" variant="note" className="min-w-0 truncate" data-testid="thread-original-pull-down-empty">
              {formatMessage({ id: "message.threadPanel.originalNoTasks" })}
            </Text.Sans>
          ) : null}
        </div>
    </TaskHeadPullDown>
  );
}
