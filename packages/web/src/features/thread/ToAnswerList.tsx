import { memo, useCallback, useId, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { AtSign, Check, CircleCheckBig, CircleHelp, Hash, KeyRound, ListTodo, Lock, MessageCircleQuestionMark, TriangleAlert, Users } from "lucide-react";
import { currentTimeMs } from "@botiverse/raft-shared";
import type { ToAnswerItem } from "@botiverse/raft-shared";
import {
  Badge,
  Banner,
  BannerAction,
  BannerTitle,
  Button,
  InboxItem,
  InboxItemBody,
  InboxItemContent,
  InboxItemContext,
  InboxItemHeading,
  InboxItemLeading,
  InboxItemMetadata,
  InboxItemTitle,
  InboxItemTrigger,
  Text,
  helperText,
} from "@botiverse/raft-ui";
import { InboxItemListGroup, InboxItemListHeading } from "@botiverse/raft-ui/wip";
import { DirectMessageIcon, ThreadIcon } from "@botiverse/ricons";

import AvatarSlot from "../../components/ui/AvatarSlot";
import EmptyState from "../../components/ui/EmptyState";
import { useActionCardMsgTextResolver } from "../../components/actions/ActionCardSpecRenderer";
import { useOpenMessage } from "../../hooks/useOpenMessage";
import { useAgentStore } from "../../store/agentStore";
import { subscribeLiveTime } from "../../hooks/liveTimeClock";
import type { ToAnswerEnded } from "../../store/toAnswerStore";
import { ActivityInboxSkeleton } from "./ActivityInboxSkeleton";
import { ActivityRowTime } from "./ActivityRowTime";
import { useDayGroups } from "./useActivityDayGroups";

const KIND_ICON = { question: CircleHelp, confirm: CircleCheckBig, request: KeyRound } as const;
const KIND_LABEL_ID = { question: "thread.toAnswer.kind.question", confirm: "thread.toAnswer.kind.confirm", request: "thread.toAnswer.kind.request" } as const;

const createdAtOf = (item: ToAnswerItem) => item.createdAt;

/** Days until `expiresAt`, rounded up; null without one, or past it. */
function daysLeft(expiresAt: string | null, now: number): number | null {
  if (!expiresAt) return null;
  const left = Date.parse(expiresAt) - now;
  return Number.isFinite(left) && left > 0 ? Math.ceil(left / 86_400_000) : null;
}

/** Where the card is, as Activity's context line: the conversation's mark and name (a thread or task: its channel). */
function Where({ conversation, id }: { conversation: ToAnswerItem["conversation"]; id: string }) {
  const { formatMessage } = useIntl();
  let icon: ReactNode;
  let text: string;
  const channelName = (name: string, type: string) => type === "dm" ? formatMessage({ id: "thread.toAnswer.where.dm" }) : `#${name}`;
  switch (conversation.type) {
    case "dm":
      icon = <DirectMessageIcon />;
      text = formatMessage({ id: "thread.toAnswer.where.dm" });
      break;
    case "thread":
      icon = <ThreadIcon />;
      text = conversation.parent
        ? formatMessage({ id: "thread.toAnswer.where.thread" }, { channel: channelName(conversation.parent.name, conversation.parent.type) })
        : formatMessage({ id: "thread.toAnswer.where.threadAlone" });
      break;
    case "task":
      icon = <ListTodo />;
      text = conversation.parent
        ? formatMessage({ id: "thread.toAnswer.where.task" }, { channel: channelName(conversation.parent.name, conversation.parent.type) })
        : formatMessage({ id: "thread.toAnswer.where.taskAlone" });
      break;
    case "private":
      icon = <Lock />;
      text = conversation.name;
      break;
    default:
      icon = <Hash />;
      text = conversation.name;
  }
  return (
    <InboxItemContext id={id} className="[&>svg]:size-3 [&>svg]:shrink-0" data-testid="to-answer-where">
      {icon}
      <span className="min-w-0 truncate">{text}</span>
    </InboxItemContext>
  );
}

function RequesterAvatar({ requester }: { requester: ToAnswerItem["requester"] }) {
  const avatarUrl = useAgentStore((s) => requester?.type === "agent" ? s.agents.find((agent) => agent.id === requester.id)?.avatarUrl ?? null : null);
  return requester?.type === "agent"
    ? <AvatarSlot context="list-row" type="agent" agentAvatarUrl={avatarUrl} />
    : <AvatarSlot context="list-row" type="human" humanPlaceholder />;
}

/** The words of an ended row: who answered, or how it stopped waiting. */
function endedLine(how: ToAnswerEnded, formatMessage: ReturnType<typeof useIntl>["formatMessage"]): string {
  if (how.state === "executed") {
    return how.byName ? formatMessage({ id: "thread.toAnswer.ended.answeredBy" }, { name: how.byName }) : formatMessage({ id: "thread.toAnswer.ended.answered" });
  }
  if (how.state === "withdrawn") return formatMessage({ id: "thread.toAnswer.ended.withdrawn" });
  if (how.state === "expired") return formatMessage({ id: "thread.toAnswer.ended.expired" });
  if (how.state === "closed") {
    return how.byName ? formatMessage({ id: "thread.toAnswer.ended.closedBy" }, { name: how.byName }) : formatMessage({ id: "thread.toAnswer.ended.closed" });
  }
  return formatMessage({ id: "thread.toAnswer.ended.other" });
}

/**
 * One card waiting on the person (mockup placement A, #triage:#654): who asks,
 * where, the first question (or a request card's title and note), its kind,
 * asked of them or of anyone, further questions, a deadline. A press opens the
 * conversation at the card. An ended row says how and fades, then leaves.
 */
const ToAnswerRow = memo(function ToAnswerRow({ item, ended, onOpen }: {
  item: ToAnswerItem;
  ended: ToAnswerEnded | undefined;
  onOpen: (item: ToAnswerItem) => void;
}) {
  const { formatMessage } = useIntl();
  const titleId = useId();
  const bodyId = useId();
  const timeId = useId();
  const whereId = useId();
  const badgesId = useId();
  const KindIcon = KIND_ICON[item.kind];
  const requesterName = item.requester?.name ?? formatMessage({ id: "thread.toAnswer.requesterGone" });
  // Days left, re-read on the shared live clock (the row itself is memoized).
  const readLeft = () => daysLeft(item.expiresAt, currentTimeMs());
  const left = useSyncExternalStore(subscribeLiveTime, readLeft, readLeft);
  const handleOpen = useCallback(() => onOpen(item), [item, onOpen]);
  const msgText = useActionCardMsgTextResolver();
  const body = ended ? (
    <span className="inline-flex items-center gap-1" data-testid="to-answer-ended">
      <Check className="size-3.5" aria-hidden />
      {endedLine(ended, formatMessage)}
    </span>
  ) : item.kind === "request" && item.request ? (
    item.text
      ? formatMessage({ id: "thread.toAnswer.requestWithNote" }, { title: msgText(item.request.title), note: item.text })
      : msgText(item.request.title)
  ) : (
    item.text
  );
  return (
    <InboxItem
      data-testid="to-answer-row"
      data-message-id={item.messageId}
      data-ended={ended ? ended.state : undefined}
      className={ended ? "opacity-55 transition-opacity duration-700" : undefined}
    >
      <InboxItemTrigger
        data-testid="to-answer-open"
        // Who asks, where, what, its kind and whom it asks, and when: what the row shows, read in order.
        aria-labelledby={`${titleId} ${whereId} ${bodyId} ${badgesId} ${timeId}`}
        onClick={handleOpen}
      />
      <InboxItemLeading>
        <RequesterAvatar requester={item.requester} />
      </InboxItemLeading>
      <InboxItemContent>
        <Where conversation={item.conversation} id={whereId} />
        <InboxItemHeading>
          <InboxItemTitle id={titleId} className="pl-0">{requesterName}</InboxItemTitle>
          <ActivityRowTime at={item.createdAt} wordsId={timeId} />
        </InboxItemHeading>
        <InboxItemBody id={bodyId} className="line-clamp-2" data-testid="to-answer-body">{body}</InboxItemBody>
        <InboxItemMetadata id={badgesId}>
          <Badge appearance="soft">
            <KindIcon aria-hidden />
            {formatMessage({ id: KIND_LABEL_ID[item.kind] })}
          </Badge>
          {item.addressee === "you" ? (
            <Badge variant="you" data-testid="to-answer-you">
              <AtSign aria-hidden />
              {formatMessage({ id: "thread.toAnswer.asksYou" })}
            </Badge>
          ) : (
            <Badge appearance="soft" variant="muted" data-testid="to-answer-anyone">
              <Users aria-hidden />
              {formatMessage({ id: "thread.toAnswer.anyone" })}
            </Badge>
          )}
          {item.moreQuestions > 0 ? (
            <Badge appearance="outline">{formatMessage({ id: "thread.toAnswer.moreQuestions" }, { count: item.moreQuestions })}</Badge>
          ) : null}
          {left !== null && left <= 30 && item.kind === "request" ? (
            <Text.Sans size="small" variant="note" render={<span />}>{formatMessage({ id: "thread.toAnswer.expiresIn" }, { count: left })}</Text.Sans>
          ) : null}
        </InboxItemMetadata>
      </InboxItemContent>
    </InboxItem>
  );
});

/** The "To answer" list under Activity's toolbar: the cards by day, or why there are none. */
export function ToAnswerList({ items, ended, status, phone, onRetry }: {
  items: readonly ToAnswerItem[];
  ended: Readonly<Record<string, ToAnswerEnded>>;
  status: "idle" | "loading" | "loaded" | "failed";
  phone: boolean;
  onRetry: () => void;
}) {
  const { formatMessage } = useIntl();
  const openMessage = useOpenMessage();
  const groups = useDayGroups(items, createdAtOf);
  const onOpen = useCallback((item: ToAnswerItem) => {
    void openMessage(item.conversation.id, item.messageId);
  }, [openMessage]);
  const DayHeading = phone ? "h2" : "h3";
  if (items.length === 0 && (status === "loading" || status === "idle")) return <ActivityInboxSkeleton phone={phone} />;
  if (items.length === 0 && status === "failed") {
    return (
      <div className="px-(--column-margin) py-3">
        <Banner status="warning" role="alert" data-testid="to-answer-load-failed">
          <TriangleAlert aria-hidden />
          <BannerTitle>{formatMessage({ id: "thread.loadFailed" })}</BannerTitle>
          <BannerAction>
            <Button type="button" size="md" variant="default" onClick={onRetry}>{formatMessage({ id: "thread.loadFailedRetry" })}</Button>
          </BannerAction>
        </Banner>
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <EmptyState
        className="flex flex-1 flex-col items-center justify-center"
        icon={<MessageCircleQuestionMark width={36} height={36} />}
        title={formatMessage({ id: "thread.empty.toAnswerTitle" })}
        description={helperText(formatMessage({ id: "thread.empty.toAnswerDescription" }), { why: "recovery", about: "to answer list" })}
        data-testid="to-answer-empty"
      />
    );
  }
  return (
    <div className={`flex flex-col gap-0.5 ${phone ? "pt-2 pb-1" : "py-1"}`} data-layout="list" data-testid="to-answer-list">
      {groups.map((group) => (
        <InboxItemListGroup key={group.day}>
          {group.label ? (
            <InboxItemListHeading render={<DayHeading>{group.label}</DayHeading>} className={`sticky z-sticky bg-layer-canvas ${phone ? "top-[49px]" : "top-0"}`} />
          ) : null}
          {group.rows.map((item) => (
            <ToAnswerRow key={item.messageId} item={item} ended={ended[item.messageId]} onOpen={onOpen} />
          ))}
        </InboxItemListGroup>
      ))}
    </div>
  );
}
