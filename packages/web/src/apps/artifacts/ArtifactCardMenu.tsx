import { useCallback, useRef } from "react";
import type { KeyboardEvent, MouseEvent, ReactElement, ReactNode, SyntheticEvent } from "react";
import { ContextMenu, ContextMenuTrigger } from "@botiverse/raft-ui";
import type { ArtifactCard } from "@botiverse/raft-shared";

import { ArtifactMenuContent } from "./ArtifactHomeMenu";
import { artifactMenuFromKeyboard, artifactMenuKey } from "./artifactMenuKeys";

/** The trigger's inline `-webkit-touch-callout: none` undone: a long press is the message's, as before. */
const TOUCH_AS_BEFORE_STYLE = { WebkitTouchCallout: "inherit" } as const;

/** raft-ui's trigger (Base UI) does nothing with this event, and it goes on to the message as before. */
function leaveToMessage(event: SyntheticEvent) {
  (event as SyntheticEvent & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
}

/**
 * Messages being selected where the card is (select mode): its message row says so (MessageItem's
 * `data-selection-active`, set while selection is scoped to that conversation). The app reads the row, not core's
 * selection store (app module boundary).
 */
function selectingAt(element: Element): boolean {
  return element.closest('[data-selection-active="true"]') !== null;
}

/** Text selected in the card: a right-click on it is the message's (its menu quotes the selection). */
function selectionIn(element: HTMLElement): boolean {
  const selection = element.ownerDocument.defaultView?.getSelection?.() ?? null;
  return !!selection && !selection.isCollapsed && selection.rangeCount > 0 && selection.containsNode(element, true);
}

/**
 * A message's Artifact card as the trigger of the Artifact's own menu (raft-design: an object embedded in a message has
 * its own context menu): a right-click on the card, or Shift+F10 or the ContextMenu key while its title has focus,
 * opens the Artifact's menu at the pointer, with the home page's items and words (ArtifactMenuContent): Open, Open in
 * new page (new window), Copy link. No Settle here: the home page's settle (ArtifactHomeSettleContext) is not around a
 * conversation, and the card does not say whether the reader may comment. Anywhere else in the message, and the hover
 * toolbar's More, it stays the message's menu, and so do:
 * - a long press on a touch screen (on a phone the only way to the message's menu, and a message may be all card):
 *   raft-ui's own long press is left out, and the touch goes on to the message row, as does the `contextmenu` a
 *   touch fires on Android;
 * - while messages are being selected (select mode): the menu is off and the row's own rule applies, as before;
 * - a right-click with text selected in the card.
 * Its text stays selectable as before (raft-ui's trigger makes it unselectable, for its long press).
 */
export function ArtifactCardMenu({ card, onOpen, render, children }: {
  card: ArtifactCard;
  /** Open it in place, as its title does; `from` is the title, where focus goes back. */
  onOpen: (from: HTMLElement) => void;
  /** The card element, without children. */
  render: ReactElement;
  children: ReactNode;
}) {
  const trigger = useRef<HTMLDivElement | null>(null);
  // A finger on the card: the `contextmenu` Android fires for its long press is the message's.
  const touching = useRef(false);
  const open = useCallback(() => {
    const root = trigger.current;
    const from = root?.querySelector<HTMLElement>("[data-artifact-open]") ?? root;
    if (from) onOpen(from);
  }, [onOpen]);
  const handleTouchStart = useCallback((event: SyntheticEvent) => {
    touching.current = true;
    leaveToMessage(event);
  }, []);
  const handleTouchEnd = useCallback(() => {
    touching.current = false;
  }, []);
  const handleContextMenu = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const native = event.nativeEvent as globalThis.PointerEvent;
    if (touching.current || native.pointerType === "touch" || selectingAt(event.currentTarget) || selectionIn(event.currentTarget)) leaveToMessage(event);
  }, []);
  // In select mode the keyboard's menu key and the browser's keyboard `contextmenu` are left alone too, as before.
  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (!selectingAt(event.currentTarget)) artifactMenuKey(event);
  }, []);
  const handleContextMenuCapture = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (!selectingAt(event.currentTarget)) artifactMenuFromKeyboard(event);
  }, []);
  return (
    <ContextMenu>
      <ContextMenuTrigger
        ref={trigger}
        render={render}
        className="select-auto"
        style={TOUCH_AS_BEFORE_STYLE}
        onKeyDown={handleKeyDown}
        onContextMenuCapture={handleContextMenuCapture}
        onContextMenu={handleContextMenu}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
      >
        {children}
      </ContextMenuTrigger>
      <ArtifactMenuContent card={card} place="message" onOpen={open} home={null} trigger={trigger} />
    </ContextMenu>
  );
}
