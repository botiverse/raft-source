// The task dialog's read-only discussion (a task from before its channel
// became joint, seen from a participant server: `readOnlyReason`): the notice
// in the composer's place, and the empty state.
//
// Raft DS › Banner `info` for the notice: nothing is wrong and nothing is to
// recover, the reader learns why the composer is off (the read-only Keyboard
// Shortcuts list says the same kind of thing the same way).

import { useIntl } from "react-intl";
import { Banner, BannerDescription, helperText } from "@botiverse/raft-ui";
import { ThreadIcon } from "@botiverse/ricons";
import { Info } from "lucide-react";

import type { Task } from "../../store/taskStore";
import EmptyState from "../ui/EmptyState";

/**
 * What this server may do with a task's discussion:
 *  - `writable`: read it and write into it;
 *  - `readOnly`: a historical joint task on a participant server: its
 *    discussion reads here, from this server's own local conversation, and
 *    nobody writes into it (or reacts in it) from here;
 *  - `elsewhere`: such a task whose open answered 403 (joint_task_read_only):
 *    nothing to read on this server, the discussion stays on the host server.
 */
export type TaskDiscussionAccess = "writable" | "readOnly" | "elsewhere";

/** Where a read-only task's composer would be: why nobody writes into its discussion from this server. */
export function TaskReadOnlyDiscussionNotice() {
  const { formatMessage } = useIntl();
  return (
    <Banner status="info" size="sm" data-testid="task-conversation-read-only">
      <Info aria-hidden />
      <BannerDescription>{helperText(formatMessage({ id: "task.conversation.readOnlyNotice" }), { why: "audience", about: "task discussion" })}</BannerDescription>
    </Banner>
  );
}

/**
 * A task dialog with no discussion to show. A pre-v2 task's earlier
 * discussion is its message's replies (linked from the properties); its own
 * conversation starts with the first message here, which only a writable task
 * invites. A read-only task with nothing to read on this server: its
 * discussion stays on the host server.
 */
export function TaskConversationEmptyState({ task, access }: { task: Pick<Task, "hostMessageId">; access: TaskDiscussionAccess }) {
  const { formatMessage } = useIntl();
  const elsewhere = access === "elsewhere";
  return (
    <EmptyState
      className="flex flex-1 flex-col items-center justify-center p-6"
      icon={<ThreadIcon width={36} height={36} />}
      title={formatMessage({ id: elsewhere ? "task.conversation.elsewhereTitle" : "task.conversation.emptyTitle" })}
      description={elsewhere
        ? helperText(formatMessage({ id: "task.conversation.elsewhereBody" }), { why: "audience", about: "task discussion" })
        : task.hostMessageId && access === "writable"
          ? helperText(formatMessage({ id: "task.conversation.emptyBody" }), { why: "recovery", about: "task discussion" })
          : undefined}
      data-testid={elsewhere ? "task-conversation-elsewhere" : "task-conversation-empty"}
    />
  );
}
