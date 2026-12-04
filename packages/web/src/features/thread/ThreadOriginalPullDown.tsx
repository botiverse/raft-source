import type { RefObject } from "react";
import { useIntl } from "react-intl";
import { Text, TextLink } from "@botiverse/raft-ui";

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

/** The task parts of the subtitle, each after a " · "; the waiting count in the attention ink. */
export function ThreadTaskSummaryText({ summary }: { summary: ThreadTaskSummary }) {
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
          <span className="font-semibold text-attention-strong" data-testid="thread-header-task-waiting">{parts.waiting}</span>
        </>
      ) : null}
    </span>
  );
}

export interface ThreadOriginalSender {
  name: string;
  type: "agent" | "human";
  avatarUrl: string | null;
}

/**
 * The pull-down itself: the message (sender, time, at most 3 lines), its tasks (the list under it, completed ones
 * folded), and Jump to this message, which closes it and scrolls the thread back to the message (the title's old
 * command). Rendered inside the head, so it hangs from the head's bottom edge over the replies.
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
  const openTask = useOpenTask();
  return (
    <TaskHeadPullDown id={id} label={formatMessage({ id: "message.threadPanel.originalPanel" })} barRef={barRef} onClose={onClose}>
        <div className="flex flex-col gap-2.5 px-(--surface-inset) pt-3.5 pb-3" data-testid="thread-original-pull-down">
          <div className="flex min-w-0 gap-2.5">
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
              </div>
              <p className="line-clamp-3 text-body text-foreground wrap-anywhere" data-testid="thread-original-pull-down-text">
                <InlineMarkdownPreview markdown={message.content ?? ""} />
              </p>
            </div>
          </div>
          <TaskChipList tasks={tasks} onOpenTask={openTask} foldDone testId="thread-original-pull-down-tasks" />
          <div className="flex min-w-0 items-center justify-between gap-2">
            {tasks.length === 0 ? (
              <Text.Sans render={<span />} size="caption" variant="note" className="min-w-0 truncate" data-testid="thread-original-pull-down-empty">
                {formatMessage({ id: "message.threadPanel.originalNoTasks" })}
              </Text.Sans>
            ) : <span />}
            <TextLink onClick={onJump} className="shrink-0 text-caption" data-testid="thread-original-pull-down-jump">
              {formatMessage({ id: "message.threadPanel.jumpToOriginal" })}
            </TextLink>
          </div>
        </div>
    </TaskHeadPullDown>
  );
}
