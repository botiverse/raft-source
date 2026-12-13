import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from "react";
import { ScrollAreaGutters, VirtualList, useScrollAreaContainer } from "@botiverse/raft-ui";
import type { VirtualListApi, VirtualListItemRenderProps } from "@botiverse/raft-ui";

import type { Task, TaskStatus } from "../../store/taskStore";
import type { TaskBoardOwnMove } from "./useTaskBoardDrag";

/** A card before it is measured (a title, a line of description, the footer). */
const ESTIMATED_CARD_PX = 116;
/** The shortest a card is: a one-line title and the footer. */
const MIN_CARD_PX = 56;
/**
 * Room inside the column's scroller around the cards, taken back by its
 * negative margins: the scroller clips, and a card's focus ring and its
 * current / selected outline are drawn outside it.
 */
const RING_ROOM_PX = 4;

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "a[href]",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

/** What sits after the cards: a page loading and the end the next page is read at. */
type Footer = ReactNode;

const getTaskKey = (task: Task) => task.id;

/**
 * A board column's cards: raft-ui's VirtualList, the column's own scroller
 * (the board scrolls sideways, each column up and down on its own, its
 * heading staying put), with ScrollArea's overlay scrollbar over it, as the
 * message timeline's. A short column is as tall as its cards; a long one
 * stops at the board's height and scrolls.
 *
 * A card moving to another column (a status change) leaves the rows in view
 * where they are: scrolled down, the list keeps the row at the top of the
 * view in place when its items change (`keepAnchorOnItemsChange`). At the
 * top it does not: a card arriving first (newest activity, a drag cancelled
 * back) is then shown, not kept above the view. Tab from the last card
 * mounted goes on to the next card, which the list brings in first; Shift+Tab
 * the same way up.
 *
 * A card the person drops here (`ownMoveRef` naming this column's `status`)
 * is scrolled into view once it is among the cards, at the nearest edge and
 * only if it isn't in view already; the list reaches a row it hasn't rendered
 * by its key. That runs after the list has kept its rows in place for the same
 * change, so the kept rows can't leave the moved card above the view. A column
 * partly off the side of the board is scrolled in as well.
 */
export function BoardColumnCards({ tasks, renderTask, footer, gap, status, ownMoveRef }: {
  tasks: readonly Task[];
  renderTask: (task: Task) => ReactNode;
  footer?: Footer;
  /** Space between two cards, in px. */
  gap: number;
  /** The column's status, which a dropped card names (`ownMoveRef`). */
  status: TaskStatus;
  /** The card the person just dropped, until a column shows it (useTaskBoardDrag). */
  ownMoveRef?: RefObject<TaskBoardOwnMove | null>;
}) {
  const apiRef = useRef<VirtualListApi>(null);
  const [atTop, setAtTop] = useState(true);
  const onScroll = useCallback(() => {
    const list = apiRef.current?.listElRef.current;
    if (list) setAtTop(list.scrollTop <= 1);
  }, []);
  const { containerProps, guttersProps } = useScrollAreaContainer<HTMLDivElement>();

  // After the list's own layout effect for these items (a child's runs first), so after its anchor.
  useLayoutEffect(() => {
    const move = ownMoveRef?.current;
    if (!ownMoveRef || !move || move.status !== status || !tasks.some((task) => task.id === move.taskId)) return;
    ownMoveRef.current = null;
    // No `align`: only as far as needed. The ring room keeps the card's outline in view.
    apiRef.current?.scrollTo({ key: move.taskId, scrollMarginTop: RING_ROOM_PX, scrollMarginBottom: RING_ROOM_PX });
    // The board scrolls sideways: a column dropped on at the window's edge is brought in too (nearest, only if needed).
    apiRef.current?.listElRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [ownMoveRef, status, tasks]);

  const renderRow = useCallback(({ item, index, domRef, style, key }: VirtualListItemRenderProps<Task> & { key: string | undefined }) => (
    <div
      key={key}
      ref={domRef ?? undefined}
      style={index ? { ...style, paddingTop: gap } : style}
      data-task-row-index={index}
      data-testid="task-virtual-row"
    >
      {renderTask(item)}
    </div>
  ), [gap, renderTask]);

  const onKeyDownCapture = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab" || event.defaultPrevented) return;
    const list = apiRef.current?.listElRef.current;
    const rows = Array.from(list?.querySelectorAll<HTMLElement>("[data-task-row-index]") ?? [])
      .sort((a, b) => Number(a.dataset.taskRowIndex) - Number(b.dataset.taskRowIndex));
    const edgeRow = event.shiftKey ? rows[0] : rows[rows.length - 1];
    if (!edgeRow) return;
    const focusable = Array.from(edgeRow.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
    const edgeControl = event.shiftKey ? focusable[0] : focusable[focusable.length - 1];
    if (event.target !== edgeControl) return;
    const targetIndex = Number(edgeRow.dataset.taskRowIndex) + (event.shiftKey ? -1 : 1);
    if (targetIndex < 0 || targetIndex >= tasks.length) return;
    event.preventDefault();
    apiRef.current?.scrollTo({ index: targetIndex, align: event.shiftKey ? "end" : "start" });
    requestAnimationFrame(() => {
      const targetRow = list?.querySelector<HTMLElement>(`[data-task-row-index="${targetIndex}"]`);
      const controls = Array.from(targetRow?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? []);
      (event.shiftKey ? controls[controls.length - 1] : controls[0])?.focus();
    });
  }, [tasks.length]);

  return (
    <VirtualList<Task>
      componentRef={apiRef}
      domRef={containerProps.ref}
      header={<ScrollAreaGutters {...guttersProps} />}
      items={tasks}
      getKey={getTaskKey}
      itemEstimatedSize={ESTIMATED_CARD_PX + gap}
      itemMinSize={MIN_CARD_PX}
      itemResizable
      keepAnchorOnItemsChange={!atTop}
      onScroll={onScroll}
      paddingTop={RING_ROOM_PX}
      paddingBottom={RING_ROOM_PX}
      footer={footer ? <div className="stack-y-2 pt-2">{footer}</div> : undefined}
      // The cards are the tab stops; the column is not one more.
      focusable={false}
      onKeyDownCapture={onKeyDownCapture}
      // As tall as its cards, at most what the column leaves it: it shrinks in the column's flex.
      className={`${containerProps.className} -m-1 h-auto min-h-0 px-1`}
      style={containerProps.style}
      data-task-column-scroller=""
      data-testid="task-virtual-window"
      data-total-count={tasks.length}
    >
      {renderRow}
    </VirtualList>
  );
}
