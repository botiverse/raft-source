import { useIntl } from "react-intl";
import {
  MessageActionCard,
  MessageActionCardContent,
  MessageActionCardHeader,
  MessageActionCardHeaderMeta,
  MessageActionCardHeaderTitle,
  MessageReferenceText,
} from "@botiverse/raft-ui";

import { useAuthStore } from "../../store/authStore";
import type { Message } from "../../store/messageStore";
import { MessageMarkdownBody } from "../message/MessageMarkdownBody";
import type { MessageMarkdownRefProps } from "../message/MessageMarkdownBody";
import { sameParty } from "./taskHandoffNotice";
import type { TaskHandoffNotice } from "./taskHandoffNotice";
import { useTaskPartyIdentity } from "./useTaskPartyIdentity";

/**
 * The body of a task handed to someone (by someone else than its new
 * assignee, with or without a reason), in the task's conversation. The hand-off is the message of whoever made it (their avatar,
 * name and time head the row, as any message's do; MessageItem draws them);
 * this card says what happened, to which task, and why:
 *
 *   Assigned to xxchan                      (Reassigned from tygg to yezizp,
 *   #12 Ship the deck                        when someone else moved the task;
 *   <the reason, when there is one>          Assigned back to Otter, when it
 *                                            goes back to whoever handed it
 *                                            to the actor)
 *
 * People are named by display name, not handle (raft-design
 * people-and-agents/writing-about-agents.md); the person reading, when the
 * task went to them, as the yellow "you" sticker a mention of them is.
 * With `reasonMarkdown`, the reason is drawn as a message body is (its refs,
 * mentions and links open as they do there; no read receipts); without it,
 * as its plain text. The line's text stays the record for agents and
 * notifications.
 */
export function TaskHandoffCard({ message, notice, previous, back = false, taskTitle, reasonMarkdown, bodyFontSizeClass, jointSurface = false }: {
  message: Pick<Message, "id" | "channelId">;
  notice: TaskHandoffNotice;
  /**
   * Who held the task before (taskHandoffTimeline, which reads older lines
   * too); undefined: the line's own `previousAssignee`.
   */
  previous: TaskHandoffNotice["actor"] | null | undefined;
  /** It goes back to whoever handed it to the actor (taskHandoffTimeline). */
  back?: boolean;
  /** The task's title, when this client has the task; the card shows only its number without it. */
  taskTitle?: string | null;
  /** How the conversation's messages resolve and open refs, mentions and links. */
  reasonMarkdown?: MessageMarkdownRefProps;
  /** The reader's message body size (getMessageBodyFontSizeClass): the reason reads as a message body does. */
  bodyFontSizeClass: string;
  /** In a joint channel (or its thread): a party from the other server resolves through the actors table. */
  jointSurface?: boolean;
}) {
  const { formatMessage } = useIntl();
  const viewerId = useAuthStore((s) => s.user?.id ?? null);
  const heldBy = previous !== undefined ? previous : notice.previousAssignee ?? null;
  // Someone else's task was moved: whoever held it was not the one moving it.
  const reassignedBySomeoneElse = heldBy !== null && !sameParty(heldBy, notice.actor);
  const actor = useTaskPartyIdentity(notice.actor, jointSurface);
  const from = useTaskPartyIdentity(reassignedBySomeoneElse ? heldBy : null, jointSurface);
  const to = useTaskPartyIdentity(notice.assignee, jointSurface);
  const label = reassignedBySomeoneElse
    ? formatMessage({ id: "task.handoff.reassignedLabel" }, { by: actor.name, from: from.name, to: to.name, taskNumber: notice.taskNumber })
    : formatMessage({ id: back ? "task.handoff.backLabel" : "task.handoff.label" }, { from: actor.name, to: to.name, taskNumber: notice.taskNumber });
  const assigneeIsViewer = notice.assignee.type === "user" && viewerId !== null && notice.assignee.id === viewerId;
  const toName = assigneeIsViewer
    ? <MessageReferenceText key="to" variant="primary" className="cursor-default" data-testid="task-handoff-you">{to.name}</MessageReferenceText>
    : to.name;
  const title = reassignedBySomeoneElse
    ? formatMessage({ id: "task.handoff.reassignedFromTo" }, { from: from.name, to: toName })
    : formatMessage({ id: back ? "task.handoff.assignedBackTo" : "task.handoff.assignedTo" }, { name: toName });
  const task = taskTitle
    ? formatMessage({ id: "task.handoff.task" }, { taskNumber: notice.taskNumber, title: taskTitle })
    : formatMessage({ id: "task.handoff.taskNumber" }, { taskNumber: notice.taskNumber });
  return (
    <div
      role="group"
      aria-label={label}
      className="py-1"
      data-testid="task-handoff-card"
      data-message-id={message.id}
    >
      <MessageActionCard>
        {/* Without a reason the card is its header alone, spaced as a folded card's is. */}
        <MessageActionCardHeader className={notice.reason ? undefined : "pb-3"}>
          <MessageActionCardHeaderTitle>
            <span className="break-words" data-testid="task-handoff-title">{title}</span>
            <MessageActionCardHeaderMeta className="truncate" data-testid="task-handoff-task">
              {task}
            </MessageActionCardHeaderMeta>
          </MessageActionCardHeaderTitle>
        </MessageActionCardHeader>
        {notice.reason ? (
          <MessageActionCardContent>
            {reasonMarkdown ? (
              <div className={`break-words text-foreground ${bodyFontSizeClass}`} data-testid="task-handoff-reason">
                <MessageMarkdownBody
                  {...reasonMarkdown}
                  content={notice.reason}
                  readReceiptChannelId={message.channelId}
                  readReceiptMessageSeq={undefined}
                  readReceiptEnabled={false}
                />
              </div>
            ) : (
              <p className={`m-0 whitespace-pre-wrap break-words text-foreground ${bodyFontSizeClass}`} data-testid="task-handoff-reason">
                {notice.reason}
              </p>
            )}
          </MessageActionCardContent>
        ) : null}
      </MessageActionCard>
    </div>
  );
}
