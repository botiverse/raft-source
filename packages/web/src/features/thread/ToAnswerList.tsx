import { memo, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import { AtSign, Check, CircleCheckBig, CircleHelp, Hash, KeyRound, ListTodo, MessageCircleQuestionMark, TriangleAlert, Users } from "lucide-react";
import { currentTimeMs, isClosedActionCard } from "@botiverse/raft-shared";
import type { ToAnswerItem } from "@botiverse/raft-shared";
import {
  Badge,
  Banner,
  BannerAction,
  BannerTitle,
  Button,
  InboxItem,
  InboxItemActions,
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
  toast,
} from "@botiverse/raft-ui";
import { InboxItemListGroup, InboxItemListHeading } from "@botiverse/raft-ui/wip";
import { DirectMessageIcon, PrivateIcon, ThreadIcon } from "@botiverse/ricons";

import AvatarSlot from "../../components/ui/AvatarSlot";
import EmptyState from "../../components/ui/EmptyState";
import { useActionCardMsgTextResolver } from "../../components/actions/ActionCardSpecRenderer";
import { readActionCardFormSubmitFailure } from "../../components/actions/actionCardCommon";
import { closeActionCard } from "../../components/actions/questionCardClose";
import { useUndoableSubmit } from "../../components/actions/questionSubmitUndo";
import { QuestionSubmitStatus, QuestionSubmittedUndo } from "../../components/actions/QuestionSubmittedUndo";
import DismissBackdrop from "../../components/ui/DismissBackdrop";
import { capturePointAnchor, ignoreOpeningRightRelease } from "../../components/ui/popupAnchor";
import type { PopupAnchorTarget } from "../../components/ui/popupAnchor";
import { trackActivityAction } from "../../analytics/entries";
import { useLongPress } from "../../hooks/useLongPress";
import type { LongPressCoords } from "../../hooks/useLongPress";
import { LONG_PRESS_OWNER_PROPS } from "../../lib/longPressOwner";
import { isChatNewWindowClick } from "../objectWindows";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { useAgentStore } from "../../store/agentStore";
import { AgentLoungeIcon } from "../../components/agent/agentLounge";
import { useChannelDisplayNameOf } from "../../components/agent/channelDisplayName";
import { useSearchContentStore } from "../../store/searchContentStore";
import { useServerStore } from "../../store/serverStore";
import { isActivityMasterDetailViewport } from "../../components/thread/activityLayout";
import { openMessagePlace, resolveMessagePlace } from "../../utils/messagePlace";
import type { MessagePlace } from "../../utils/messagePlace";
import { noteMessageOpenIntent } from "../../utils/messageNotFoundTrace";
import { subscribeLiveTime } from "../../hooks/liveTimeClock";
import { endToAnswerRow, useToAnswerStore } from "../../store/toAnswerStore";
import type { ToAnswerEnded } from "../../store/toAnswerStore";
import { ActivityInboxSkeleton } from "./ActivityInboxSkeleton";
import { ActivityRowTime } from "./ActivityRowTime";
import { ToAnswerRowMenu } from "./ToAnswerRowMenu";
import { canCloseToAnswerItem, openToAnswerItemInWindow, openToAnswerPlaceInActivity, toAnswerItemPlace } from "./toAnswerRowActions";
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
  // The channel it is in (a thread's or task's: its parent), named as everywhere: a Lounge by its agent, never its slug.
  const sub = conversation.type === "thread" || conversation.type === "task";
  const place = sub ? conversation.parent : conversation.type === "dm" ? undefined : conversation;
  const placeName = useChannelDisplayNameOf(place && place.type !== "dm" ? { id: place.id, name: place.name } : null);
  const parentName = (type: string) => type === "dm"
    ? formatMessage({ id: "thread.toAnswer.where.dm" })
    : placeName?.label ?? "";
  switch (conversation.type) {
    case "dm":
      icon = <DirectMessageIcon />;
      text = formatMessage({ id: "thread.toAnswer.where.dm" });
      break;
    case "thread":
      icon = <ThreadIcon />;
      text = conversation.parent
        ? formatMessage({ id: "thread.toAnswer.where.thread" }, { channel: parentName(conversation.parent.type) })
        : formatMessage({ id: "thread.toAnswer.where.threadAlone" });
      break;
    case "task":
      icon = <ListTodo />;
      text = conversation.parent
        ? formatMessage({ id: "thread.toAnswer.where.task" }, { channel: parentName(conversation.parent.type) })
        : formatMessage({ id: "thread.toAnswer.where.taskAlone" });
      break;
    case "private":
      icon = <PrivateIcon />;
      text = conversation.name;
      break;
    default:
      icon = placeName?.isLounge ? <AgentLoungeIcon /> : <Hash />;
      text = placeName?.text ?? conversation.name;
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
 * Closing a question card from its row menu: as the card's own × does
 * (questionCardClose.ts), the close waits QUESTION_SUBMIT_UNDO_MS with
 * "Closed · Undo" in the row, then one request; Undo sends nothing. Leaving
 * or hiding the page, or the row going away, sends it at once. While the
 * request is out the row says "Closed" (no Undo, no Close card); once it
 * answers, the row ends "Closed" as an event would end it (fades, then
 * leaves). Nothing is sent for a card that ended meanwhile, a row the list no
 * longer holds (a refetch dropped it, sign-out), or once the list is another
 * server's. A refusal is a toast.
 */
function useToAnswerRowClose(item: ToAnswerItem, ended: boolean) {
  const { formatMessage } = useIntl();
  const [sending, setSending] = useState(false);
  // The server whose list the close was started in.
  const serverIdRef = useRef<string | null>(null);
  const send = useCallback(async (_close: true, leaving: boolean) => {
    const list = useToAnswerStore.getState();
    if (list.serverId !== serverIdRef.current) return;
    if (!list.items.some((listed) => listed.messageId === item.messageId)) return;
    // Ended meanwhile (answered, withdrawn, expired): nothing to close.
    if (list.ended[item.messageId]) return;
    setSending(true);
    try {
      const out = await closeActionCard(item.messageId, leaving);
      // Ended already (by anyone, any way): the row says how the card says it ended, not "closed" by this press.
      const ended = out?.alreadyEnded ? out.metadata : null;
      const byName = ended?.state === "executed" ? ended.executedByUserName?.trim() : undefined;
      endToAnswerRow(item.messageId, ended && !isClosedActionCard(ended) ? { state: ended.state, ...(byName ? { byName } : {}) } : { state: "closed" });
    } catch (err) {
      const failure = readActionCardFormSubmitFailure(err, formatMessage({ id: "actionCard.executeFailed" }));
      // Answered first: the row says so, by whom as the card has it (the first end shown is the one kept).
      if (failure.kind === "already_executed") {
        const byName = failure.metadata.executedByUserName?.trim();
        endToAnswerRow(item.messageId, { state: "executed", ...(byName ? { byName } : {}) });
      } else if (failure.kind === "failed" || failure.kind === "ended") toast.error(failure.message);
    } finally {
      setSending(false);
    }
  }, [formatMessage, item.messageId]);
  const undoable = useUndoableSubmit(send, true, !ended);
  const startWait = undoable.start;
  const start = useCallback(() => {
    serverIdRef.current = useToAnswerStore.getState().serverId;
    startWait(true);
  }, [startWait]);
  return { waiting: undoable.waiting, sending, start, undo: undoable.undo };
}

/**
 * One card waiting on the person (mockup placement A, #triage:#654): who asks,
 * where, the first question (or a request card's title and note), its kind,
 * asked of them or of anyone, further questions, a deadline. A press opens the
 * card's conversation at the card in Activity's detail slot, as an ordinary
 * Activity row opens its conversation (`onActivate`); the row looks open while
 * it is shown there. An ended row says how and fades, then leaves.
 * A right-click or a long press opens its menu (ToAnswerRowMenu), as the
 * other Activity rows open theirs.
 */
const ToAnswerRow = memo(function ToAnswerRow({ item, ended, active, onActivate, onOpen, onOpenedElsewhere }: {
  item: ToAnswerItem;
  ended: ToAnswerEnded | undefined;
  /** Open in the detail slot: raft-ui's active look, for as long as it is open. */
  active: boolean;
  /** A press on the row: `detail` is the click's count (2: a double click). */
  onActivate: (item: ToAnswerItem, detail: number) => void;
  /** Opens it at once (the menu's Open). */
  onOpen: (item: ToAnswerItem) => void;
  /** A press that opened its window instead: a single click still waiting opens nothing. */
  onOpenedElsewhere: () => void;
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
  const rowRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [menuAnchor, setMenuAnchor] = useState<PopupAnchorTarget | null>(null);
  // iOS can land a synthetic click after the long-press touchend; it must not dismiss the menu that press just opened.
  const menuTouchOpenedAtRef = useRef(0);
  // The row's menu opening (activity_action_selected open_menu, row_menu): a long press or a right-click.
  const handleLongPress = useCallback((coords: LongPressCoords) => {
    trackActivityAction("open_menu", "row_menu");
    menuTouchOpenedAtRef.current = Date.now();
    setMenuAnchor(capturePointAnchor(coords.x, coords.y, coords.target));
  }, []);
  const longPress = useLongPress(handleLongPress);
  const longPressSuppressClickRef = longPress.suppressClickRef;
  const { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel } = longPress;
  const handleContextMenu = useCallback((event: ReactMouseEvent) => {
    event.preventDefault();
    // Android Chrome also fires contextmenu after a long press that already opened (and recorded) the menu.
    if (!longPressSuppressClickRef.current) trackActivityAction("open_menu", "row_menu");
    const target = event.currentTarget instanceof Element ? event.currentTarget : null;
    ignoreOpeningRightRelease(event.clientX, event.clientY);
    setMenuAnchor(capturePointAnchor(event.clientX, event.clientY, target));
  }, [longPressSuppressClickRef]);
  const closeMenu = useCallback(() => setMenuAnchor(null), []);
  const dismissMenu = useCallback(() => {
    if (Date.now() - menuTouchOpenedAtRef.current < 500) return;
    setMenuAnchor(null);
  }, []);
  const openRow = useCallback(() => onOpen(item), [item, onOpen]);
  const handleOpen = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    // The press that opened the menu opens nothing.
    if (longPressSuppressClickRef.current) {
      longPressSuppressClickRef.current = false;
      return;
    }
    // Raft Desktop's chat windows: a Cmd/Ctrl-click opens (or raises) the conversation's window, as the other rows'.
    if (isChatNewWindowClick(event) && openToAnswerItemInWindow(item, event.currentTarget, formatMessage) !== "disabled") {
      onOpenedElsewhere();
      return;
    }
    onActivate(item, event.detail);
  }, [formatMessage, item, longPressSuppressClickRef, onActivate, onOpenedElsewhere]);
  const closable = canCloseToAnswerItem(item);
  const close = useToAnswerRowClose(item, ended !== undefined);
  const msgText = useActionCardMsgTextResolver();
  const body = ended ? (
    <span className="inline-flex items-center gap-1" data-testid="to-answer-ended">
      <Check className="size-3.5" aria-hidden />
      {endedLine(ended, formatMessage)}
    </span>
  ) : close.sending ? (
    // Sent, not yet answered: the row already reads as it will end ("Closed"), with no Undo.
    <span className="inline-flex items-center gap-1" data-to-answer-close-sending="">
      <Check className="size-3.5" aria-hidden />
      {endedLine({ state: "closed" }, formatMessage)}
    </span>
  ) : item.kind === "request" && item.request ? (
    item.text
      ? formatMessage({ id: "thread.toAnswer.requestWithNote" }, { title: msgText(item.request.title), note: item.text })
      : msgText(item.request.title)
  ) : (
    item.text
  );
  return (
    <>
      <InboxItem
        ref={rowRef}
        data-testid="to-answer-row"
        data-message-id={item.messageId}
        data-ended={ended ? ended.state : undefined}
        active={active}
        className={ended ? "opacity-55 transition-opacity duration-700" : undefined}
        onContextMenu={handleContextMenu}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchCancel}
        // The hold is the row's menu: the tooltips inside leave it alone (DS Tooltip › Touch screens).
        {...LONG_PRESS_OWNER_PROPS}
      >
        <InboxItemTrigger
          ref={triggerRef}
          data-testid="to-answer-open"
          aria-current={active ? "true" : undefined}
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
          {close.waiting ? (
            // "Closed · Undo" in the row while the close waits, as the card's own (QuestionCardCloseControl).
            <InboxItemActions>
              <QuestionSubmittedUndo said="closed" onUndo={close.undo} scope={rowRef} returnFocus={triggerRef} />
            </InboxItemActions>
          ) : null}
        </InboxItemContent>
        {closable ? <QuestionSubmitStatus said="closed" waiting={close.waiting} /> : null}
      </InboxItem>
      {/* Beside the row, not in it: a portal's events bubble through React's tree, and a right-click on the
          backdrop or a touch on an item must not reach the row's own menu gestures. */}
      {menuAnchor ? (
        <>
          <DismissBackdrop onDismiss={dismissMenu} trapContextMenu />
          <ToAnswerRowMenu
            item={item}
            anchor={menuAnchor}
            onClose={closeMenu}
            onOpen={openRow}
            onCloseCard={closable && !ended && !close.waiting && !close.sending ? close.start : undefined}
          />
        </>
      ) : null}
    </>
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
  const nav = useAppNavigate();
  const groups = useDayGroups(items, createdAtOf);
  const opened = useToAnswerStore((s) => s.opened);
  const contentSlot = useSearchContentStore((s) => s.slot);
  const openSlotKey = contentSlot ? `${contentSlot.kind}:${contentSlot.id}` : null;
  const openedMessageId = opened && opened.slot === openSlotKey ? opened.messageId : null;
  // Only the latest press opens, and none once the list is gone: a task's
  // conversation is looked up first, and a late answer must not open it.
  const latestRef = useRef(0);
  const activateTimerRef = useRef<number | null>(null);
  const clearActivateTimer = useCallback(() => {
    if (activateTimerRef.current === null) return;
    window.clearTimeout(activateTimerRef.current);
    activateTimerRef.current = null;
  }, []);
  useEffect(() => () => {
    latestRef.current += 1;
    clearActivateTimer();
  }, [clearActivateTimer]);
  // A press that opens nothing here (its window opened): nothing earlier opens either.
  const cancelPending = useCallback(() => {
    latestRef.current += 1;
    clearActivateTimer();
  }, [clearActivateTimer]);
  // Where the card is: at once from the row, or looked up (a task's
  // conversation). Null when, by the answer, a later press came, the list is
  // gone, the server changed, or something else was opened in the slot.
  const placeOf = useCallback(async (item: ToAnswerItem): Promise<MessagePlace | null> => {
    clearActivateTimer();
    const request = ++latestRef.current;
    const known = toAnswerItemPlace(item);
    if (known) return known;
    const { serverEpoch } = useServerStore.getState();
    const slotAtPress = useSearchContentStore.getState().slot;
    const place = await resolveMessagePlace(item.conversation.id, item.messageId);
    if (request !== latestRef.current) return null;
    if (useServerStore.getState().serverEpoch !== serverEpoch) return null;
    if (useSearchContentStore.getState().slot !== slotAtPress) return null;
    return place;
  }, [clearActivateTimer]);
  // Opens the card in Activity's detail slot, as an ordinary row opens its conversation.
  const openPlace = useCallback((item: ToAnswerItem, place: MessagePlace) => {
    const slot = openToAnswerPlaceInActivity(place, item.conversation.id);
    useToAnswerStore.setState({ opened: { messageId: item.messageId, slot: `${slot.kind}:${slot.id}` } });
  }, []);
  const onOpen = useCallback(async (item: ToAnswerItem) => {
    const place = await placeOf(item);
    if (place) openPlace(item, place);
  }, [openPlace, placeOf]);
  // A double click: the card in its conversation's own page, as an ordinary
  // row's (`navigateToChat`); a task's opens in the slot, as it has no place
  // in a timeline to go to.
  const goToCard = useCallback(async (item: ToAnswerItem) => {
    const place = await placeOf(item);
    if (!place) return;
    if (place.kind === "task") {
      openPlace(item, place);
      return;
    }
    noteMessageOpenIntent(item.messageId, "activity");
    openMessagePlace(place, nav);
  }, [nav, openPlace, placeOf]);
  const openNow = useCallback((item: ToAnswerItem) => {
    void onOpen(item);
  }, [onOpen]);
  // A press as an ordinary Activity row's (ThreadsInbox `handleActivate`): on
  // a phone it opens at once (a page pushed in place of the list); beside the
  // list a single click opens it in the detail slot after 220ms, so a double
  // click doesn't also, and a double click goes to the card in its
  // conversation's own page.
  const onActivate = useCallback((item: ToAnswerItem, detail: number) => {
    clearActivateTimer();
    if (!isActivityMasterDetailViewport()) {
      void onOpen(item);
      return;
    }
    if (detail >= 2) {
      void goToCard(item);
      return;
    }
    activateTimerRef.current = window.setTimeout(() => {
      activateTimerRef.current = null;
      void onOpen(item);
    }, 220);
  }, [clearActivateTimer, goToCard, onOpen]);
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
            <ToAnswerRow
              key={item.messageId}
              item={item}
              ended={ended[item.messageId]}
              active={item.messageId === openedMessageId}
              onActivate={onActivate}
              onOpen={openNow}
              onOpenedElsewhere={cancelPending}
            />
          ))}
        </InboxItemListGroup>
      ))}
    </div>
  );
}
