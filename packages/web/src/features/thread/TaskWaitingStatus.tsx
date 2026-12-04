import { memo, useContext, useSyncExternalStore } from "react";
import { useIntl } from "react-intl";
import { InboxItemHoverTarget, TaskStatusBadge, TaskStatusIcon } from "@botiverse/raft-ui";
import type { TaskWaitingOnYou } from "@botiverse/raft-shared";
import Tooltip from "../../components/ui/Tooltip";
import { toRuiTaskStatus } from "../../components/task/taskStatusUi";
import type { TaskStatus } from "../../store/taskStore";
import { subscribeLiveTime } from "../../hooks/liveTimeClock";
import { formatShortRelativeTime } from "../../utils/relativeTime";
import { TaskWaitingStatusOpenContext, taskWaitingDetail } from "./taskWaitingDetail";

/** The hold on the chip is its tooltip's, not the row's menu (DS Tooltip › Touch screens). */
const TRIGGER_PROPS = { openOnLongPress: true } as const;
// raft-ui InboxItemStatus's two forms: the word, and under a 320px row its pixel.
const WORD_CLASS = "shrink-0 @max-[320px]/inbox-item-row:hidden";
const PIXEL_CLASS = "hidden items-center @max-[320px]/inbox-item-row:inline-flex";

/**
 * A task row's status chip while the task waits on the reader
 * (utils/taskWaiting.ts): the same chip, in the status's colour, says
 * "Waiting on you" instead of the status name. One chip, not a second mark:
 * the row's excerpt needs the room. It is state, not activity: it moves
 * nothing, counts nothing, and a muted row keeps the chip's usual quiet look.
 * Its tooltip leads with the status, then who handed it over, when and why:
 * on hover, and on a touch screen on a press and hold of the chip (it takes
 * the hold from the row's menu there; a tap still opens the row). The same
 * words are in the chip as hidden text, so the row's trigger names them, for
 * the keyboard and screen readers (`id` goes in its aria-labelledby).
 */
export const TaskWaitingStatus = memo(function TaskWaitingStatus({ waiting, status, statusLabel, id }: {
  waiting: TaskWaitingOnYou;
  /** The row's task status: the chip's colour. */
  status: TaskStatus;
  /** The status name, as the chip says it when nothing waits. */
  statusLabel: string;
  id: string;
}) {
  const defaultOpen = useContext(TaskWaitingStatusOpenContext);
  const { formatMessage, locale } = useIntl();
  // The row around it is memoized and has no clock: this re-renders alone when its time's words change.
  const readKey = () => formatShortRelativeTime(waiting.since, locale) ?? "";
  useSyncExternalStore(subscribeLiveTime, readKey, readKey);
  const line = taskWaitingDetail(formatMessage, locale, waiting, statusLabel);
  const label = formatMessage({ id: "activity.list.waiting.label" });
  const named = formatMessage({ id: "activity.list.waiting.named" }, { detail: line });
  const ruiStatus = toRuiTaskStatus(status);
  const content = <span data-testid="conversation-card-waiting-detail">{line}</span>;
  return (
    <>
      <Tooltip defaultOpen={defaultOpen} triggerProps={TRIGGER_PROPS} content={content}>
        <InboxItemHoverTarget
          id={id}
          render={<TaskStatusBadge status={ruiStatus} size="sm" className={WORD_CLASS} />}
          data-status={status}
          data-testid="conversation-card-task-badge"
          data-waiting={waiting.via}
        >
          <span aria-hidden>{label}</span>
          <span className="sr-only">{named}</span>
        </InboxItemHoverTarget>
      </Tooltip>
      <Tooltip triggerProps={TRIGGER_PROPS} content={content}>
        <InboxItemHoverTarget className={PIXEL_CLASS} role="img" aria-label={named} data-slot="inbox-item-status-pixel">
          <TaskStatusIcon status={ruiStatus} />
        </InboxItemHoverTarget>
      </Tooltip>
    </>
  );
});
