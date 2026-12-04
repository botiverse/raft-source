import type { ComponentType } from "react";
import { AtSign, Bookmark, Inbox, ListTodo, MessageCircleQuestionMark, MessageSquareDot, Pin } from "lucide-react";
import type { ActivityFilterChoice } from "../../store/activityFilterPreference";
import { ArtifactIcon } from "@botiverse/ricons";

/**
 * The Filter menu: read filters and To answer (the cards waiting on you, shown
 * only where `to_answer_list` is on: `flagged`), personal scopes (Pinned,
 * Saved), then object types (Tasks, Artifacts).
 */
export const ACTIVITY_FILTER_MENU: readonly { choice: ActivityFilterChoice; separated?: boolean; flagged?: true }[] = [
  { choice: "all" },
  { choice: "unread" },
  { choice: "mentions" },
  { choice: "toAnswer", flagged: true },
  { choice: "pinned", separated: true },
  { choice: "saved" },
  // Object types (#proj-workspace:#444): Tasks and Artifacts.
  { choice: "tasks", separated: true },
  { choice: "artifacts" },
];

// Lucide's icons and raft-ui's ArtifactIcon (an object Lucide has none for) both take these.
type ActivityFilterIcon = ComponentType<{ className?: string; "aria-hidden"?: boolean }>;

export const ACTIVITY_FILTER_ICON: Record<ActivityFilterChoice, ActivityFilterIcon> = {
  all: Inbox,
  unread: MessageSquareDot,
  mentions: AtSign,
  toAnswer: MessageCircleQuestionMark,
  pinned: Pin,
  saved: Bookmark,
  tasks: ListTodo,
  artifacts: ArtifactIcon,
};

export const ACTIVITY_FILTER_LABEL_ID = {
  all: "thread.filter.all",
  unread: "thread.filter.unread",
  mentions: "thread.filter.mentions",
  toAnswer: "thread.filter.toAnswer",
  pinned: "thread.filter.pinned",
  saved: "thread.filter.saved",
  tasks: "thread.filter.tasks",
  artifacts: "thread.filter.artifacts",
} as const satisfies Record<ActivityFilterChoice, string>;
